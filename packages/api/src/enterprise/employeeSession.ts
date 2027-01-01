import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import { isReservedTenantId, SYSTEM_TENANT_ID, tenantStorage } from '@librechat/data-schemas';
import type {
  OpenIDFamilyRecord,
  OpenIDFamilyKey,
  OpenIDFamilyIdentity,
} from '@librechat/data-schemas';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { OpenIDFamilyConfig, OpenIDFamilyService } from '../auth/openid/family';
import type { EmployeeFileStore, FileResult } from './employeeFiles';
import type { OpenIDRequest } from '../auth/openid/types';
import { OpenIDFamilyError } from '../auth/openid/familyErrors';
import { employeeFiles, fileRefs } from './employeeFiles';

export const EMPLOYEE_TURN_TIMEOUT = 195000;

// Private publisher protocol v1. Bound unclaimed receipts and concurrent primary
// reads separately from the long-running configuration publisher commands.
const claimWindow = 30_000;
const maxConnections = 4096;
const maxChecks = 32;
const maxBody = 8192;
const nonce = () => randomBytes(32).toString('base64url');
const secret = z
  .string()
  .regex(/^[\w-]{43}$/)
  .refine((s) => Buffer.from(s, 'base64url').toString('base64url') === s);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = (max = 512) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) => value.trim() === value && !/\p{Cc}/u.test(value));
const identity = z
  .object({
    applicationId: id(),
    familyId: id(),
    lifecycleRevision: z.number().int().positive().safe(),
    appUserId: id(),
    openidSubject: id(),
    openidIssuer: id(2048),
    tenantId: z.union([z.literal(''), id()]),
  })
  .strict();
const readBinding = identity.extend({ expiresAtMs: z.number().int().positive().safe() }).strict();
const binding = readBinding
  .extend({
    connectionId: secret,
    requestHash: hash,
  })
  .strict();
const command = z.discriminatedUnion('op', [
  z.object({ op: z.literal('claim'), receipt: secret, requestHash: hash }).strict(),
  z.object({ op: z.literal('check'), binding }).strict(),
  z.object({ op: z.literal('checkRead'), binding: readBinding }).strict(),
  z
    .object({
      op: z.literal('checkChatSources'),
      binding: readBinding,
      servers: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,160}$/)).max(24),
    })
    .strict(),
]);
const fileCommand = z
  .object({ op: z.enum(['checkFiles', 'restoreFiles']), binding: readBinding, files: fileRefs })
  .strict();

type Identity = z.infer<typeof identity>;
type Binding = z.infer<typeof binding>;
type RecordView = OpenIDFamilyIdentity &
  OpenIDFamilyKey &
  Pick<
    OpenIDFamilyRecord,
    'lifecycleRevision' | 'absoluteExpiresAt' | 'status' | 'outstandingRefreshAttempt'
  >;
type Dependencies = {
  socketPath?: string;
  family: Pick<OpenIDFamilyService, 'assertRequestCurrent'>;
  getConfig: () => Promise<OpenIDFamilyConfig | undefined>;
  find: (key: OpenIDFamilyKey) => Promise<RecordView | null>;
  files?: EmployeeFileStore;
  sources?: (
    identity: OpenIDFamilyIdentity & OpenIDFamilyKey,
    servers: string[],
  ) => Promise<string[] | null>;
};
type Receipt = {
  binding: Binding;
  claimUntil: number;
  claimed: boolean;
};
type Result = { ok: false } | { ok: true; online: boolean; binding?: Binding; servers?: string[] };
export interface EmployeeSessions {
  open(
    req: OpenIDRequest,
    pathname: string,
    token: string,
    body: string | Buffer,
    signal: AbortSignal,
  ): Promise<{ receipt: string; mayDeliver: () => Promise<boolean>; close: () => void }>;
  serve(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

function principal(row: Partial<Identity>) {
  return {
    applicationId: row.applicationId,
    familyId: row.familyId,
    lifecycleRevision: row.lifecycleRevision,
    appUserId: row.appUserId,
    openidSubject: row.openidSubject,
    openidIssuer: row.openidIssuer,
    tenantId: row.tenantId ?? '',
  };
}

async function read(req: IncomingMessage): Promise<unknown> {
  if (
    req.headers['content-type']?.split(';')[0].trim() !== 'application/json' ||
    Number(req.headers['content-length']) > maxBody
  ) {
    return null;
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk) || (size += chunk.length) > maxBody) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

/** A receipt is usable only by the authenticated host publisher on its private Unix socket. */
export function createEmployeeSessions({
  socketPath,
  family,
  getConfig,
  find,
  files,
  sources,
}: Dependencies): EmployeeSessions | undefined {
  if (!socketPath) return;
  const pending = new Map<string, Receipt>();
  const connections = new Map<string, Receipt>();
  let active = 0;
  let activeFiles = 0;

  const application = async () => {
    const config = await getConfig();
    if (!config?.enabled || !config.applicationId?.trim()) {
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
    return config.applicationId.trim();
  };

  // The maps hold only non-credential metadata. In particular there is no request,
  // token, browser cookie or user-controlled body retained for later verification.
  function register(subject: Identity, requestHash: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const now = Date.now();
    if (connections.size >= maxConnections) {
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
    const receipt = nonce();
    const connectionId = nonce();
    const entry: Receipt = {
      binding: { ...subject, requestHash, connectionId, expiresAtMs: now + EMPLOYEE_TURN_TIMEOUT },
      claimUntil: now + claimWindow,
      claimed: false,
    };
    pending.set(receipt, entry);
    connections.set(connectionId, entry);
    const close = () => {
      pending.delete(receipt);
      connections.delete(connectionId);
      signal.removeEventListener('abort', close);
      clearTimeout(timer);
    };
    const timer = setTimeout(close, EMPLOYEE_TURN_TIMEOUT);
    timer.unref();
    signal.addEventListener('abort', close, { once: true });
    const mayDeliver = async () => {
      if (!entry.claimed || connections.get(connectionId) !== entry) return false;
      const result = await verify({ op: 'check', binding: entry.binding });
      return result.ok && result.online;
    };
    return { receipt, mayDeliver, close };
  }

  async function open(
    req: OpenIDRequest,
    pathname: string,
    token: string,
    body: string | Buffer,
    signal: AbortSignal,
  ) {
    if (!req.user) throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    const [applicationId, verified] = await Promise.all([
      application(),
      family.assertRequestCurrent({ req, user: req.user }),
    ]);
    if (!verified) throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    const subject = identity.parse(
      principal({
        ...verified,
        tenantId: verified.tenantId ?? '',
        applicationId,
      }),
    );
    const requestHash = createHash('sha256')
      .update('v1\nPOST\n')
      .update(pathname)
      .update('\n')
      .update(token)
      .update('\n')
      .update(body)
      .digest('hex');
    return register(subject, requestHash, signal);
  }

  async function expires(b: Identity): Promise<number> {
    if (b.applicationId !== (await application())) return 0;
    const row = await find({
      applicationId: b.applicationId,
      familyId: b.familyId,
      appUserId: b.appUserId,
      tenantId: b.tenantId,
    });
    if (!row || row.status !== 'live' || !isDeepStrictEqual(principal(row), principal(b))) return 0;
    if (row.outstandingRefreshAttempt) {
      throw new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
    }
    return row.absoluteExpiresAt.getTime();
  }

  async function verify(input: unknown): Promise<Result> {
    const parsed = command.safeParse(input);
    if (!parsed.success) return { ok: false };
    const data = parsed.data;
    if (data.op === 'claim') {
      const entry = pending.get(data.receipt);
      // Consume synchronously before any await, including on a transcript mismatch.
      pending.delete(data.receipt);
      if (
        !entry ||
        entry.claimUntil <= Date.now() ||
        entry.binding.requestHash !== data.requestHash
      ) {
        return { ok: false };
      }
      const b = entry.binding;
      b.expiresAtMs = Math.min(b.expiresAtMs, await expires(b));
      const now = Date.now();
      if (
        connections.get(b.connectionId) !== entry ||
        now >= entry.claimUntil ||
        !(b.expiresAtMs > now)
      ) {
        return { ok: false };
      }
      const result = { ok: true, online: true, binding: b } as const;
      if (Buffer.byteLength(JSON.stringify(result)) > maxBody) return { ok: false };
      entry.claimed = true;
      return result;
    }

    // MT supplies either the original claim or a sealed delegation's read-only
    // identity. Only the former can look up the original live connection.
    const b = data.binding;
    const now = Date.now();
    if (b.expiresAtMs <= now || b.expiresAtMs > now + EMPLOYEE_TURN_TIMEOUT) return { ok: false };
    const local = data.op === 'check' ? connections.get(data.binding.connectionId) : undefined;
    if (local && (!local.claimed || !isDeepStrictEqual(local.binding, b))) return { ok: false };
    const until = await expires(b);
    if (!(b.expiresAtMs <= until) || b.expiresAtMs <= Date.now()) return { ok: false };
    if (data.op === 'checkChatSources') {
      if (!sources || new Set(data.servers).size !== data.servers.length) return { ok: false };
      if (b.tenantId === SYSTEM_TENANT_ID || isReservedTenantId(b.tenantId)) return { ok: false };
      // The socket has no HTTP tenant context. Resolve roles only in the
      // partition of the freshly verified family, including tenantless users.
      const allowed = await tenantStorage.run(
        { userId: b.appUserId, tenantId: b.tenantId || undefined },
        async () => sources(b, data.servers),
      );
      if (!allowed || b.expiresAtMs <= Date.now() || b.expiresAtMs > (await expires(b)))
        return { ok: false };
      return {
        ok: true,
        online: false,
        servers: data.servers.filter((name) => allowed.includes(name)),
      };
    }
    if (data.op === 'checkRead') return { ok: true, online: false };
    return {
      ok: true,
      online: local != null && connections.get(data.binding.connectionId) === local,
    };
  }

  async function verifyFiles(input: unknown): Promise<FileResult> {
    const parsed = fileCommand.safeParse(input);
    if (!parsed.success || !files) return { ok: false };
    const { op, binding, files: refs } = parsed.data;
    const check = { op: 'checkRead', binding };
    if (!(await verify(check)).ok) return { ok: false };
    return employeeFiles(
      files,
      { id: binding.appUserId, tenantId: binding.tenantId },
      refs,
      op === 'restoreFiles',
      async () => (await verify(check)).ok,
    );
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, result: Result | FileResult) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        connection: 'close',
      });
      res.end(JSON.stringify(result));
    };
    const fileRequest = req.url === '/employee-files';
    if (req.method !== 'POST' || (!fileRequest && req.url !== '/employee-session'))
      return reply(404, { ok: false });
    if (fileRequest ? activeFiles >= 4 : active >= maxChecks) return reply(503, { ok: false });
    if (fileRequest) activeFiles++;
    else active++;
    try {
      const input = await read(req);
      if (!input || typeof input !== 'object' || Array.isArray(input))
        return reply(422, { ok: false });
      reply(200, fileRequest ? await verifyFiles(input) : await verify(input));
    } catch {
      reply(503, { ok: false });
    } finally {
      if (fileRequest) activeFiles--;
      else active--;
    }
  }
  return { open, serve };
}
