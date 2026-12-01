import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Constants, normalizeServerName } from 'librechat-data-provider';
import type { IUser, OIDCTokens } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
type SkillRequest = Request<Record<string, string>> & { user?: Partial<IUser> };
import { extractOpenIDTokenInfo } from '~/utils/oidc';

interface Settings {
  url: string;
  timeoutMs?: number;
  mcpServers?: Record<string, string>;
  skills?: Record<string, string>;
}
interface Scope {
  userId: string;
  token?: string;
  decision?: Promise<ReadonlySet<string>>;
}
const decisionSchema = z.object({ resource_ids: z.array(z.string().min(1).max(160)).max(10000) });

export class EnterpriseAccessError extends Error {
  readonly code = 'ENTERPRISE_ACCESS_DENIED';
  get statusCode(): number {
    return this.status;
  }

  constructor(readonly status = 403) {
    super('Enterprise resource access could not be authorized.');
  }
}

type Handler = (req: SkillRequest, res: Response, next: NextFunction) => void;
export interface EnterpriseAccess {
  configure(value?: Settings): void;
  loadConfig<T extends { enterpriseAccess?: Settings }>(
    config: T | null | undefined,
  ): T | Record<string, never>;
  run(user: Partial<IUser> | undefined, next: NextFunction, authorization?: string): void;
  runRequest(
    req: SkillRequest,
    next: NextFunction,
    getAccessCredential: () => Promise<OIDCTokens | null>,
  ): Promise<void>;
  allows(kind: 'mcp' | 'skill', id: string, userId?: string): Promise<boolean>;
  filterIds<T>(kind: 'mcp' | 'skill', ids: T[], userId?: string): Promise<T[]>;
  filterServers<T>(servers: Record<string, T>, userId: string): Promise<Record<string, T>>;
  assertTool(name: string): Promise<void>;
  skillGate(
    handler: Handler,
    param?: string,
  ): (req: SkillRequest, res: Response, next: NextFunction) => Promise<Response | void>;
  checkResource(kind: string, id: string, userId: string, native: boolean): Promise<boolean>;
  filterResources<T>(kind: string, ids: T[], userId?: string): Promise<T[]>;
}

/** Isolated MT adapter. Only configuration and verified auth users enter at host wiring. */
export function createEnterpriseAccess(
  request: (url: string, options: RequestInit) => Promise<globalThis.Response> = fetch,
): EnterpriseAccess {
  const storage = new AsyncLocalStorage<Scope>();
  let settings: Settings | undefined;

  function configure(value?: Settings) {
    settings = value;
  }
  function loadConfig<T extends { enterpriseAccess?: Settings }>(
    config: T | null | undefined,
  ): T | Record<string, never> {
    // A failed config read must never switch an enabled gate off.
    if (config != null) configure(config.enterpriseAccess);
    return config ?? {};
  }
  function run(user: Partial<IUser> | undefined, next: NextFunction, authorization?: string) {
    const id = user?.id?.toString();
    if (!settings || !id) return next();
    const candidate = authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
    // Native bearer-only OIDC requests may not carry a session token snapshot.
    // MT still verifies the issuer, audience and access-token purpose; LC tokens cannot grant access.
    const token = extractOpenIDTokenInfo(user)?.accessToken ?? candidate;
    return storage.run({ userId: id, token }, next);
  }
  async function runRequest(
    req: SkillRequest,
    next: NextFunction,
    getAccessCredential: () => Promise<OIDCTokens | null>,
  ): Promise<void> {
    const user = req.user;
    if (!settings || !user?.id || (user.provider !== 'openid' && !user.openidId)) {
      run(user, next, req.headers.authorization);
      return;
    }
    try {
      // The host supplies the native request-bound provider with access_token preference.
      // Never recover with an ID token, raw Authorization header, or captured user snapshot.
      const credential = await getAccessCredential();
      if (!credential?.access_token) {
        throw new EnterpriseAccessError(401);
      }
      const source = user as Partial<IUser> & { toObject?: () => Partial<IUser> };
      // Auth-cache records may be shared. A refreshed request must not mutate another request.
      const currentUser = {
        ...(typeof source.toObject === 'function' ? source.toObject() : source),
        id: user.id,
        federatedTokens: { ...credential },
      };
      req.user = currentUser;
      run(currentUser, next);
    } catch (error) {
      next(error);
    }
  }
  async function read(scope: Scope): Promise<ReadonlySet<string>> {
    if (!settings || !scope.token) throw new EnterpriseAccessError(401);
    try {
      const response = await request(settings.url, {
        headers: { Authorization: `Bearer ${scope.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(settings.timeoutMs ?? 3000),
      });
      if (!response.ok)
        throw new EnterpriseAccessError(
          [401, 403].includes(response.status) ? response.status : 503,
        );
      const text = await response.text();
      if (text.length > 1024 * 1024) throw new EnterpriseAccessError(503);
      return new Set(decisionSchema.parse(JSON.parse(text)).resource_ids);
    } catch (error) {
      if (error instanceof EnterpriseAccessError) throw error;
      throw new EnterpriseAccessError(503);
    }
  }
  async function allows(kind: 'mcp' | 'skill', id: string, userId?: string): Promise<boolean> {
    const map = kind === 'mcp' ? settings?.mcpServers : settings?.skills;
    const resource = map && Object.prototype.hasOwnProperty.call(map, id) ? map[id] : undefined;
    if (!resource) return true;
    const scope = storage.getStore();
    if (!scope || (userId != null && scope.userId !== userId)) return false;
    scope.decision ??= read(scope);
    return (await scope.decision).has(resource);
  }
  async function filterIds<T>(kind: 'mcp' | 'skill', ids: T[], userId?: string): Promise<T[]> {
    const allowed = await Promise.all(ids.map((id) => allows(kind, String(id), userId)));
    return ids.filter((_, index) => allowed[index]);
  }
  async function filterServers<T>(
    servers: Record<string, T>,
    userId: string,
  ): Promise<Record<string, T>> {
    const names = await filterIds('mcp', Object.keys(servers), userId);
    return Object.fromEntries(names.map((name) => [name, servers[name]]));
  }
  async function assertTool(name: string): Promise<void> {
    for (const server of Object.keys(settings?.mcpServers ?? {})) {
      if (
        name.endsWith(Constants.mcp_delimiter + normalizeServerName(server)) &&
        !(await allows('mcp', server))
      ) {
        throw new EnterpriseAccessError();
      }
    }
  }
  function skillGate(
    handler: (req: SkillRequest, res: Response, next: NextFunction) => void,
    param = 'id',
  ) {
    return async (req: SkillRequest, res: Response, next: NextFunction) => {
      try {
        const id = req.params[param];
        if (typeof id !== 'string' || !(await allows('skill', id, req.user?.id)))
          throw new EnterpriseAccessError();
        return handler(req, res, next);
      } catch (error) {
        const status = error instanceof EnterpriseAccessError ? error.status : 503;
        return res.status(status).json({
          code: 'ENTERPRISE_ACCESS_DENIED',
          message: 'Enterprise resource access could not be authorized.',
        });
      }
    };
  }
  async function checkResource(kind: string, id: string, userId: string, native: boolean) {
    return native && (kind !== 'skill' || (await allows('skill', id, userId)));
  }
  async function filterResources<T>(kind: string, ids: T[], userId?: string): Promise<T[]> {
    return kind === 'skill' ? filterIds('skill', ids, userId) : ids;
  }
  return {
    configure,
    loadConfig,
    run,
    runRequest,
    allows,
    filterIds,
    filterServers,
    assertTool,
    skillGate,
    checkResource,
    filterResources,
  };
}

/** One adapter per LC process, with decisions held only in authenticated request scope. */
export const enterpriseAccess: EnterpriseAccess = createEnterpriseAccess();
