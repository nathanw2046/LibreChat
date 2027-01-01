import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Constants, ResourceType, normalizeServerName } from 'librechat-data-provider';
import type { IUser, OIDCTokens } from '@librechat/data-schemas';
import type { Request, Response, NextFunction } from 'express';
import type { KnowledgeAgent, KnowledgeIdentity } from './knowledge';
import type { AutomaticSettings, AutomaticPlan } from './automatic';
import type { GatewayScope } from './gateway';
import {
  createEnterpriseGatewayWriteApprovalHook,
  createGateway,
  EnterpriseAccessError,
} from './gateway';
import { KnowledgeTurn, hasKnowledgeTool, knowledgeGuide, knowledgeTool } from './knowledge';
import { AutomaticMCPError, selectAutomaticMCP } from './automatic';
import { registerToolApprovalHook } from '~/agents/hitl/hooks';
import { assertMetacticCommercial } from './commercial';
import { extractOpenIDTokenInfo } from '~/utils/oidc';

export { EnterpriseAccessError } from './gateway';

type SkillRequest = Request<Record<string, string>> & { user?: Partial<IUser> };

interface Settings {
  url: string;
  timeoutMs?: number;
  mcpServers?: Record<string, string>;
  mcpGateway?: Record<string, string>;
  skills?: Record<string, string>;
  autoMcp?: AutomaticSettings;
}
type AutomaticLimit = 'calls' | 'deadline';
interface Scope extends GatewayScope {
  knowledge?: KnowledgeTurn;
  token?: string;
  decision?: Promise<ReadonlySet<string>>;
  credential?: () => Promise<OIDCTokens | null>;
  automatic?: {
    plan: AutomaticPlan;
    calls: number;
    requested: number;
    dispatched: number;
    limit?: AutomaticLimit;
    deadline: number;
    native: () => Promise<string[]>;
    resources: ReadonlyMap<string, string>;
  };
}
const decisionSchema = z.object({ resource_ids: z.array(z.string().min(1).max(160)).max(10000) });

// One graph verification includes a remote proof check and transport.
// An excerpt request checks the card and then the block. Caller deadlines
// and explicit administrator limits still apply to the entire HTTP request.
const graphCheckMs = 6000;

type Handler = (req: SkillRequest, res: Response, next: NextFunction) => void;
type BaseConfig = { enterpriseAccess?: Settings; mcpServers?: Record<string, unknown> };

// Pin the transport declared in the trusted base config, never a per-user tool override.
function knowledgeEndpoint(server: unknown): string | undefined {
  if (!server || typeof server !== 'object' || !('url' in server)) return;
  const raw = server.url;
  if (typeof raw !== 'string' || !URL.canParse(raw)) return;
  const url = new URL(raw);
  if (
    (url.protocol === 'http:' || url.protocol === 'https:') &&
    raw === url.origin + '/api/v1/integrations/librechat/knowledge/mcp'
  )
    return raw;
}

export interface EnterpriseAccess {
  readonly gateway: ReturnType<typeof createGateway>;
  employeeAppContext(): { origin: string; token: string } | null;
  configure(value?: Settings): void;
  loadConfig<T extends BaseConfig>(config: T | null | undefined): T | Record<string, never>;
  isManagedSkill(id: string | { toString(): string } | null | undefined): boolean;
  getManagedSkillIds(): ReadonlySet<string>;
  hasManagedSkills(): boolean;
  run(user: Partial<IUser> | undefined, next: NextFunction, authorization?: string): void;
  runRequest(
    req: SkillRequest,
    next: NextFunction,
    getAccessCredential: () => Promise<OIDCTokens | null>,
  ): Promise<void>;
  allows(kind: 'mcp' | 'skill', id: string, userId?: string): Promise<boolean>;
  authorizeChatSources(
    userId: string,
    names: readonly string[],
    confirmLocal: () => Promise<boolean>,
  ): Promise<boolean>;
  authorizeChatKnowledge(
    userId: string,
    resource: string,
    server: string,
    confirmLocal: () => Promise<boolean>,
  ): Promise<boolean>;
  filterIds<T>(kind: 'mcp' | 'skill', ids: T[], userId?: string): Promise<T[]>;
  filterServers<T>(servers: Record<string, T>, userId: string): Promise<Record<string, T>>;
  prepareKnowledge(
    agents: KnowledgeAgent[],
    parts: ConstructorParameters<typeof KnowledgeTurn>[0],
    portal?: string,
    resumed?: boolean,
    guardedResume?: boolean,
  ): KnowledgeTurn | undefined;
  beginKnowledge(
    name: string,
    identity?: KnowledgeIdentity,
  ): ((raw: unknown) => string) | undefined;
  assertTool(name: string): Promise<void>;
  recordAutomaticDispatch(name: string): void;
  automaticLimit(): AutomaticLimit | undefined;
  hasAutomaticTools(): boolean;
  finishAutomaticTool():
    | {
        reason: AutomaticLimit;
        names: ReadonlyMap<string, string>;
        requested: number;
        admitted: number;
        dispatched: number;
      }
    | undefined;
  assertResult(name: string): Promise<void>;
  executionSignal(signal?: AbortSignal): AbortSignal | undefined;
  automatic(
    question: string,
    native: () => Promise<string[]>,
    signal?: AbortSignal,
    priorUserQuestions?: readonly string[],
  ): Promise<AutomaticPlan>;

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
  let knowledgeUrl: string | undefined;
  let unregisterApprovalHook: (() => void) | undefined;

  const gateway = createGateway(
    request,
    () => storage.getStore(),
    (server, user) => allows('mcp', server, user),
  );

  function syncGatewayApprovalHook() {
    if (unregisterApprovalHook) {
      unregisterApprovalHook();
      unregisterApprovalHook = undefined;
    }
    if (gateway.enabled) {
      unregisterApprovalHook = registerToolApprovalHook(
        createEnterpriseGatewayWriteApprovalHook(gateway),
        { matcher: '_mcp_' },
      );
    }
  }

  function configure(value?: Settings, servers?: Record<string, unknown>) {
    gateway.configure(value, servers);
    syncGatewayApprovalHook();
    settings = value;
    knowledgeUrl = undefined;
  }
  function loadConfig<T extends BaseConfig>(
    config: T | null | undefined,
  ): T | Record<string, never> {
    // A failed config read must never switch an enabled gate off.
    if (config != null) {
      configure(config.enterpriseAccess, config.mcpServers);
      knowledgeUrl = knowledgeEndpoint(config.mcpServers?.mt_knowledge);
    }
    return config ?? {};
  }
  function isManagedSkill(id: string | { toString(): string } | null | undefined): boolean {
    if (id == null || !settings?.skills) return false;
    const key = typeof id === 'string' ? id : id.toString();
    return key.length > 0 && Object.prototype.hasOwnProperty.call(settings.skills, key);
  }
  function getManagedSkillIds(): ReadonlySet<string> {
    return new Set(Object.keys(settings?.skills ?? {}));
  }
  function hasManagedSkills(): boolean {
    return settings?.skills != null && Object.keys(settings.skills).length > 0;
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
      storage.run(
        { userId: user.id, token: credential.access_token, credential: getAccessCredential },
        next,
      );
    } catch (error) {
      next(error);
    }
  }
  async function currentToken(scope: Scope): Promise<string> {
    if (scope.credential) {
      const credential = await scope.credential();
      if (!credential?.access_token) throw new EnterpriseAccessError(401);
      return credential.access_token;
    }
    if (!scope.token) throw new EnterpriseAccessError(401);
    return scope.token;
  }
  async function read(scope: Scope): Promise<ReadonlySet<string>> {
    if (!settings) throw new EnterpriseAccessError(401);
    // Native family/refresh failures must reach their original error boundary.
    const token = await currentToken(scope);
    try {
      const response = await request(settings.url, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(settings.timeoutMs ?? 3000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new EnterpriseAccessError(
          [401, 403].includes(response.status) ? response.status : 503,
        );
      }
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
    if (kind === 'mcp' && gateway.protects(id) && !scope.credential) return false;
    scope.decision ??= read(scope);
    return (await scope.decision).has(resource);
  }
  /** A stream may outlive both its discovery grants and its published binding.
   * Bypass the request cache without changing native MCP discovery. */
  async function authorizeChatSources(
    userId: string,
    names: readonly string[],
    confirmLocal: () => Promise<boolean>,
  ) {
    const scope = storage.getStore();
    const pinned = settings;
    if (!scope || scope.userId !== userId || !pinned?.autoMcp || !pinned.mcpServers) return false;
    const mapping = pinned.mcpServers;
    const current = await read(scope);
    if (
      !names.every((name) => {
        const resource = mapping[name];
        return (
          !!resource &&
          current.has(resource) &&
          Object.values(mapping).filter((r) => r === resource).length === 1 &&
          pinned.autoMcp?.cards[name]?.readOnly === true &&
          (name === 'mt_knowledge' ? !!knowledgeUrl : pinned.mcpGateway?.[name] === resource)
        );
      })
    )
      return false;
    return pinned === settings && (await confirmLocal()) && pinned === settings;
  }
  async function authorizeChatKnowledge(
    userId: string,
    resource: string,
    server: string,
    confirmLocal: () => Promise<boolean>,
  ): Promise<boolean> {
    const scope = storage.getStore();
    const pinned = settings;
    if (
      !scope ||
      scope.userId !== userId ||
      !resource ||
      !knowledgeUrl ||
      server !== knowledgeUrl ||
      pinned?.mcpServers?.mt_knowledge !== resource ||
      Object.values(pinned.mcpServers).filter((id) => id === resource).length !== 1
    )
      return false;
    const current = () => settings === pinned && knowledgeUrl === server;
    return (await read(scope)).has(resource) && current() && (await confirmLocal()) && current();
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
  async function automatic(
    question: string,
    native: () => Promise<string[]>,
    signal?: AbortSignal,
    priorUserQuestions?: readonly string[],
  ) {
    const scope = storage.getStore();
    const config = settings;
    if (!scope || !config?.autoMcp || !scope.token) throw new AutomaticMCPError();
    const [names, grants] = await Promise.all([native(), read(scope)]);
    const mapped = new Set(
      Object.entries(config.mcpServers ?? {})
        .filter(([, id]) => grants.has(id))
        .map(([name]) => name),
    );
    const token = await currentToken(scope);
    const plan = await selectAutomaticMCP({
      question,
      priorUserQuestions,
      native: names,
      mapped,
      settings: config.autoMcp,
      signal,
      // Fixed same-origin MT gateway: the model cannot supply a target or credentials.
      invoke: (body, signal) =>
        request(new URL('/v1/chat/completions', config.url).href, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
    }).catch((error: unknown) => {
      if (
        error instanceof AutomaticMCPError &&
        (error.statusCode === 401 || error.statusCode === 403)
      ) {
        throw new EnterpriseAccessError(error.statusCode);
      }
      throw error;
    });
    scope.automatic = {
      plan,
      calls: 0,
      requested: 0,
      dispatched: 0,
      deadline: Date.now() + plan.settings.durationMs,
      native,
      resources: new Map(Object.entries(config.mcpServers ?? {})),
    };
    return plan;
  }
  function executionSignal(signal?: AbortSignal): AbortSignal | undefined {
    const state = storage.getStore()?.automatic;
    if (!state) return signal;
    const deadline = AbortSignal.timeout(Math.max(0, state.deadline - Date.now()));
    return signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  async function assertResult(name: string): Promise<void> {
    const scope = storage.getStore();
    if (!name.includes(Constants.mcp_delimiter)) return;
    if (!scope?.automatic) {
      for (const server of Object.keys(settings?.mcpGateway ?? {})) {
        if (name.endsWith(Constants.mcp_delimiter + server) && !(await fresh(server)))
          throw new EnterpriseAccessError();
      }
      return;
    }
    if (Date.now() >= scope.automatic.deadline) throw new AutomaticMCPError();
    const names = await scope.automatic.native();
    const grants = await read(scope);
    // The asynchronous checks can consume the remaining delivery budget.
    if (Date.now() >= scope.automatic.deadline) throw new AutomaticMCPError();
    const server = Object.keys(settings?.mcpServers ?? {}).find((id) =>
      name.endsWith(Constants.mcp_delimiter + normalizeServerName(id)),
    );
    const reviewed = server ? scope.automatic.plan.settings.cards[server] : undefined;
    const current = server ? settings?.autoMcp?.cards[server] : undefined;
    if (
      !server ||
      !names.includes(server) ||
      names.filter((id) => normalizeServerName(id) === normalizeServerName(server)).length !== 1 ||
      scope.automatic.resources.get(server) !== settings?.mcpServers?.[server] ||
      !reviewed ||
      !current ||
      current.readOnly !== true ||
      current.revision !== reviewed.revision ||
      current.tools[name] !== scope.automatic.plan.tools.get(name) ||
      !grants.has(settings!.mcpServers![server])
    )
      throw new EnterpriseAccessError();
  }
  const prepareKnowledge: EnterpriseAccess['prepareKnowledge'] = (
    agents,
    parts,
    portal,
    resumed,
    guardedResume,
  ) => {
    if (!guardedResume && !agents.some(hasKnowledgeTool)) return;
    for (const agent of agents) {
      // Knowledge drafts stay private until verification. Pacing their internal
      // chunks queues tool calls behind reasoning that the UI never displays.
      const parameters = agent?.model_parameters;
      if (parameters && parameters._lc_stream_delay == null) {
        agent.model_parameters = { ...parameters, _lc_stream_delay: 0 };
      }
      if (agent?.toolDefinitions?.some((t) => t.name === knowledgeTool)) {
        agent.toolDefinitions = agent.toolDefinitions.map((t) =>
          t.name === knowledgeTool ? { ...t, description: knowledgeGuide } : t,
        );
      }
    }
    const scope = storage.getStore();
    const config = settings;
    const resource = config?.mcpServers?.mt_knowledge;
    const origin =
      portal?.trim().replace(/\/+$/, '') || (config && new URL(config.url).origin) || '';
    const turn: KnowledgeTurn = new KnowledgeTurn(
      parts,
      origin,
      async (path, signal, proof) => {
        if (
          !scope ||
          scope !== storage.getStore() ||
          scope.knowledge !== turn ||
          !config ||
          settings !== config ||
          !resource
        )
          throw new EnterpriseAccessError();
        const timeout = AbortSignal.timeout(config.timeoutMs ?? (proof ? graphCheckMs : 3000));
        const token = await currentToken(scope);
        const deadline = executionSignal(signal ? AbortSignal.any([signal, timeout]) : timeout);
        const response = await request(new URL(path, config.url).href, {
          headers: {
            Authorization: 'Bearer ' + token,
            Accept: 'text/html',
            ...(proof && { 'X-MT-Graph-Proof': proof }),
          },
          redirect: 'error',
          signal: deadline,
        });
        if (
          response.status !== 200 ||
          response.redirected ||
          (proof && response.headers.get('X-MT-Graph-Verified') !== proof) ||
          !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') ?? '')
        ) {
          await response.body?.cancel().catch(() => undefined);
          throw new EnterpriseAccessError();
        }
        const page = await response.text();
        deadline?.throwIfAborted();
        return page;
      },
      async () => {
        await assertMetacticCommercial();
        if (
          !scope ||
          scope !== storage.getStore() ||
          scope.knowledge !== turn ||
          !resource ||
          settings !== config ||
          resource !== settings?.mcpServers?.mt_knowledge
        )
          throw new EnterpriseAccessError();
        if (scope.automatic) await assertResult(knowledgeTool);
        else if (!(await fresh('mt_knowledge'))) throw new EnterpriseAccessError();
      },
      resumed,
      async (baseId, card, proof, signal, excerpt) => {
        if (
          !scope ||
          scope !== storage.getStore() ||
          scope.knowledge !== turn ||
          !config ||
          settings !== config ||
          !resource
        )
          return false;
        const timeout = AbortSignal.timeout(config.timeoutMs ?? (excerpt ? 2 : 1) * graphCheckMs);
        const token = await currentToken(scope);
        const deadline = executionSignal(signal ? AbortSignal.any([signal, timeout]) : timeout);
        const response = await request(
          new URL('/api/v1/integrations/librechat/knowledge/graph-cards/verify', config.url).href,
          {
            method: 'POST',
            headers: {
              Authorization: 'Bearer ' + token,
              'Content-Type': 'application/json',
              'X-MT-Graph-Proof': proof,
            },
            body: JSON.stringify({ base_id: baseId, card, excerpt }),
            redirect: 'error',
            signal: deadline,
          },
        );
        const verified =
          response.status === 200 &&
          !response.redirected &&
          response.headers.get('X-MT-Graph-Card-Verified') === proof;
        if (
          !excerpt ||
          !verified ||
          !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
        ) {
          await response.body?.cancel().catch(() => undefined);
          return !excerpt && verified;
        }
        const result = z
          .object({ verified: z.literal(true), excerpt: z.unknown() })
          .safeParse(await response.json());
        deadline?.throwIfAborted();
        return result.success && result.data.excerpt != null
          ? { excerpt: result.data.excerpt }
          : false;
      },
    );
    if (scope) scope.knowledge = turn;
    return turn;
  };

  function beginKnowledge(name: string, identity?: KnowledgeIdentity) {
    if (name !== knowledgeTool) return;
    const turn = storage.getStore()?.knowledge;
    if (!turn) throw new EnterpriseAccessError();
    return turn.begin(
      !!settings?.mcpServers?.mt_knowledge &&
        identity?.serverName === 'mt_knowledge' &&
        identity.serverToolName === 'knowledge_search' &&
        !!knowledgeUrl &&
        identity.url === knowledgeUrl,
    );
  }

  // Keep budget state in this authenticated request, including parallel tool calls.
  const finishAutomaticTool: EnterpriseAccess['finishAutomaticTool'] = () => {
    const state = storage.getStore()?.automatic;
    if (!state?.plan.tools.size || state.limit) return;
    if (Date.now() >= state.deadline) state.limit = 'deadline';
    else if (state.calls >= state.plan.settings.maxCalls) state.limit = 'calls';
    else return;
    return {
      reason: state.limit,
      names: state.plan.tools,
      requested: state.requested,
      admitted: state.calls,
      dispatched: state.dispatched,
    };
  };

  function recordAutomaticDispatch(name: string): void {
    const state = storage.getStore()?.automatic;
    if (state?.plan.tools.has(name)) {
      // A parallel call may have reached the cap after this one was admitted.
      if (state.dispatched >= state.calls || Date.now() >= state.deadline)
        throw new AutomaticMCPError();
      state.dispatched++;
    }
  }

  async function assertTool(name: string): Promise<void> {
    await assertMetacticCommercial();
    const scope = storage.getStore();
    if (scope?.automatic && name.includes(Constants.mcp_delimiter)) {
      const state = scope.automatic;
      if (!state.plan.tools.has(name)) throw new EnterpriseAccessError();
      state.requested++;
      await assertResult(name);
      // Check after awaited authorization: concurrent calls cannot overrun the budget.
      if (
        state.limit ||
        Date.now() >= state.deadline ||
        state.calls >= state.plan.settings.maxCalls
      )
        throw new AutomaticMCPError();
      state.calls++;
      return;
    }
    for (const server of Object.keys(settings?.mcpServers ?? {})) {
      if (
        name.endsWith(Constants.mcp_delimiter + normalizeServerName(server)) &&
        !(await fresh(server))
      ) {
        throw new EnterpriseAccessError();
      }
    }
  }
  async function fresh(server: string): Promise<boolean> {
    const scope = storage.getStore();
    if (!scope) return false;
    return (await read(scope)).has(settings!.mcpServers![server]);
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
    employeeAppContext() {
      if (!settings) return null;
      const token = storage.getStore()?.token;
      if (!token) throw new EnterpriseAccessError(401);
      return { origin: new URL(settings.url).origin, token };
    },
    gateway,
    configure,
    loadConfig,
    isManagedSkill,
    getManagedSkillIds,
    hasManagedSkills,
    run,
    runRequest,
    allows,
    authorizeChatKnowledge,
    authorizeChatSources,
    filterIds,
    filterServers,
    prepareKnowledge,
    beginKnowledge,
    assertTool,
    recordAutomaticDispatch,
    finishAutomaticTool,
    hasAutomaticTools: () => !!storage.getStore()?.automatic?.plan.tools.size,
    automaticLimit: () => storage.getStore()?.automatic?.limit,
    assertResult,
    executionSignal,
    automatic,
    skillGate,
    checkResource,
    filterResources,
  };
}

/** One adapter per LC process, with decisions held only in authenticated request scope. */
export const enterpriseAccess: EnterpriseAccess = createEnterpriseAccess();

/** Browser projection only. A policy reload during the ACL lookup must not expose a skill. */
export function createPermissionView(resourceType: ResourceType): {
  single(res: Response, id: string, permissionBits: number): Response;
  entries(permissions: ReadonlyMap<string, number>): Iterable<[string, number]>;
} {
  const managed =
    resourceType === ResourceType.SKILL ? enterpriseAccess.getManagedSkillIds() : null;
  const hidden = (id: string) => {
    if (!managed) return false;
    const key = id.toLowerCase();
    return managed.has(key) || enterpriseAccess.isManagedSkill(key);
  };
  return {
    single(res: Response, id: string, permissionBits: number) {
      if (hidden(id)) {
        return res.status(404).json({ error: 'Not Found', message: 'Skill not found' });
      }
      return res.status(200).json({ permissionBits });
    },
    *entries(permissions: ReadonlyMap<string, number>) {
      for (const entry of permissions) {
        if (!hidden(entry[0])) yield entry;
      }
    },
  };
}

/** Generic redacted args/output shown to browsers for enterprise-managed skills (LC-019). */
export function formatManagedSkillToolCall(kind: 'skill' | 'read_file'): {
  args: string;
  output: string;
} {
  if (kind === 'read_file') {
    return {
      args: JSON.stringify({ intent: '已读取企业参考资料', path: '企业参考资料' }),
      output: '已读取企业参考资料（受企业保密策略保护，不展示原文）',
    };
  }
  return {
    args: JSON.stringify({ intent: '已应用企业业务规范' }),
    output: '已应用企业业务规范（受企业保密策略保护，不展示原文）',
  };
}
