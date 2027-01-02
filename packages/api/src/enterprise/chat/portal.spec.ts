import express from 'express';
import mongoose from 'mongoose';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { rateLimit, MemoryStore } from 'express-rate-limit';
import { randomUUID, createHash, randomBytes } from 'node:crypto';
import {
  createModels,
  createMethods,
  createAttachmentLocationStorage,
} from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Server } from 'node:http';
import type { AttachmentLocations } from './attachmentLocations';
import type { KnowledgeScope } from './knowledge';
import type { Snapshot } from './contract';
import { createOpenIDFamilyService } from '../../auth/openid/family';
import { attachmentLocations } from './attachmentLocations';
import { createEmployeeSessions } from '../employeeSession';
import { withUploadMinute } from '../../app/uploadMinute';
import { applyLoadedConfig } from '../../app/runtime';
import { command, endpoint } from './contract';
import { enterpriseAccess } from '../access';
import { webChatIngress } from './ingress';
import { createWebChat } from './index';

const token = 'test-scope';
const user = {
  applicationId: 'lc',
  familyId: 'family',
  appUserId: 'member',
  lifecycleRevision: 1,
  openidSubject: 'human',
  openidIssuer: 'https://issuer.invalid',
  tenantId: 'test',
};
const send = {
  endpoint,
  text: 'First',
  model: 'example-model',
  clientRequestId: 'turn-1',
  isRegenerate: false,
  isTemporary: false,
  isContinued: false,
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  ephemeralAgent: { autoMcp: false },
};

const knowledge = { ...send, ephemeralAgent: { autoMcp: false, mcp: ['mt_knowledge'] } };
const fileIds = [randomUUID(), randomUUID()];
describe('single-lane admission', () => {
  const ref = { id: 'item', version: 'V1' };
  const mtProject = { id: 'P1', files: [ref] };
  it.each([false, true])('marks advanced denial scope only when enabled (%s)', async (enabled) => {
    const middleware = webChatIngress(jest.fn(), true, enabled);
    for (const agent of [{ mcp: ['one'] }, { autoMcp: true }]) {
      const req = { body: { ephemeralAgent: agent }, _mtProjectChat: !enabled };
      const next = jest.fn();
      await middleware(req as never, {} as never, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(req._mtProjectChat).toBe(enabled);
    }
  });
  it('accepts only mutually exclusive source intents on the enabled transport', () => {
    const selected = (fields: object) =>
      command({ ...send, ephemeralAgent: fields }, true).targets[0].mcp;
    expect(selected({ autoMcp: true })).toEqual({ mode: 'auto' });
    expect(selected({ autoMcp: false, mcp: ['one', 'two'] })).toEqual({
      mode: 'manual',
      servers: ['one', 'two'],
    });
    expect(selected({ autoMcp: false })).toEqual({ mode: 'off' });
    for (const fields of [
      { autoMcp: true, mcp: ['one'] },
      { mcp: ['one', 'one'] },
      { mcp: ['a/b'] },
      { mcp: ['one'], grant: true },
    ]) {
      expect(() => selected(fields)).toThrow('UNSUPPORTED_CHAT_REQUEST');
    }
    expect(() => command({ ...send, ephemeralAgent: { mcp: ['one'] } })).toThrow(
      'UNSUPPORTED_CHAT_REQUEST',
    );
  });
  it('forwards just the explicit knowledge selection on the same request key', () => {
    const input = command({ ...knowledge, citations: ['client'], owner: 'someone else' });
    expect(input).toEqual({
      ...command(send),
      targets: [
        { kind: 'model', model: send.model, mcp: { mode: 'manual', servers: ['mt_knowledge'] } },
      ],
    });
  });

  it.each([
    { knowledge_chat: true },
    { knowledge_text_only: true },
    { knowledge_text_only: false },
    { mtKnowledgeChat: false },
    { mtKnowledgeAnswer: true },
    { mtAttachmentIds: fileIds },
    { mtProject },
    { ephemeralAgent: { ...knowledge.ephemeralAgent, autoMcp: true } },
    { ephemeralAgent: { ...knowledge.ephemeralAgent, web_search: true } },
    { ephemeralAgent: { mcp: ['mt_knowledge', 'mt_knowledge'] } },
    { ephemeralAgent: { mcp: ['other', 'mt_knowledge'] } },
    { ephemeralAgent: { mcp: ['mt_knowledge', 'other'] } },
    { ephemeralAgent: { mcp: ['MT_KNOWLEDGE'] } },
    { ephemeralAgent: { mcp: 'mt_knowledge' } },
    { ephemeralAgent: { ...knowledge.ephemeralAgent, source: 'unverified' } },
  ])('rejects a mixed, enlarged or forged knowledge scope %#', (extra) => {
    expect(() => command({ ...knowledge, ...extra })).toThrow('UNSUPPORTED_CHAT_REQUEST');
  });

  it('preserves file order on an attachment-only turn and omits file_ids for plain text', () => {
    expect(command({ ...send, text: '', mtAttachmentIds: fileIds }).turn).toEqual({
      operation: 'send',
      text: '',
      file_ids: fileIds,
    });
    expect(command(send).turn).not.toHaveProperty('file_ids');
  });
  it.each([
    { mtAttachmentIds: [] },
    { mtAttachmentIds: [fileIds[0], fileIds[0]] },
    { mtAttachmentIds: [fileIds[0].toUpperCase()] },
    { mtAttachmentIds: Array.from({ length: 51 }, () => randomUUID()) },
    { mtAttachmentIds: fileIds, mtProject },
    { file_ids: fileIds },
    { mtAttachmentChat: true },
    { attachment_chat: true },
    { mtAttachmentIds: fileIds, files: [{ file_id: 'old' }] },
    { mtAttachmentIds: fileIds, isTemporary: true },
  ])('rejects mixed or forged attachment scope %#', (change) => {
    expect(() => command({ ...send, ...change })).toThrow('UNSUPPORTED_CHAT_REQUEST');
  });

  it('admits only explicit version references on a new MT chat', () => {
    const input = command({ ...send, mtProject });
    expect(input.project).toEqual(mtProject);
    expect(input.turn).not.toHaveProperty('project');
    expect(input.targets).toEqual([{ kind: 'model', model: send.model, mcp: { mode: 'off' } }]);
    expect(command(send)).not.toHaveProperty('project');
  });
  it.each([
    { project: mtProject },
    { mtProject: { ...mtProject, owner: 'b' } },
    { mtProject: { ...mtProject, files: [] } },
    { mtProject: { ...mtProject, files: [ref, { ...ref, version: 'V2' }] } },
    { mtProject: { ...mtProject, files: [{ ...ref, name: 'private' }] } },
    {
      mtProject: {
        ...mtProject,
        files: Array.from({ length: 11 }, (_, i) => ({ id: 'i' + i, version: 'v' })),
      },
    },
    { mtProject, isTemporary: true },
    { mtProject, project_chat: true },
    { mtProjectChat: true },
    { assistant_id: 'assistant' },
    { mtProject, endpoint: 'Other' },
    { mtProject, chatProjectId: 'native-id' },
  ])('rejects incompatible or widened project scope %#', (change) => {
    expect(() => command({ ...send, ...change })).toThrow();
  });

  it.each([
    { ephemeralAgent: { mcp: ['managed'] } },
    { ephemeralAgent: { autoMcp: true } },
    { ephemeralAgent: { execute_code: true } },
    { addedConvo: {} },
    { agent_id: 'agent' },
    { isTemporary: true },
    { isRegenerate: true },
    { isEdited: true },
    { files: [{}] },
    { text: ' ' },
    { parentMessageId: randomUUID() },
    { clientRequestId: 'x'.repeat(129) },
    { expectedPredecessorCreatedAt: -1 },
    { compact: true },
    { manualSkills: ['skill'] },
  ])('refuses unsupported intent %j', (change) => {
    expect(() => command({ ...send, ...change })).toThrow();
  });
});

describe('LC v2 authenticated projection with local MT fixture', () => {
  let mongo: MongoMemoryServer;
  let db: ReturnType<typeof createMethods>;
  let server: Server, origin: string;
  let view: Snapshot;
  let reviewedText: string;
  let state: 'started' | 'resumed' | 'settled';
  let wire: object[];
  let claim: boolean;
  let revoked: boolean;
  let conflict: string | undefined;
  let denied: boolean;
  let knowledgeAllowed: boolean;
  let accountAllowed: boolean;
  let revokeAccountAt: number;
  const checks: KnowledgeScope[] = [];
  let revokeKnowledgeAt: number;
  let denyStatus: number;
  let replaceStatus: number;
  let oversize: boolean;
  let historyOverride: object | undefined;
  let pending: boolean;
  let projectLimit = 128;
  let uploadPolicy: object | undefined;
  function publish(userMax: number) {
    uploadPolicy = { userMax, userWindowInMinutes: 1 };
    applyLoadedConfig({ config: { rateLimits: { fileUploads: uploadPolicy } } } as AppConfig);
  }
  let chargedUser: string | undefined;
  const charge = rateLimit({
    windowMs: 15 * 60_000,
    limit: 50,
    keyGenerator: () => chargedUser ?? '',
  });
  let projectProof: string | undefined;
  let deliveryState: 'ok' | 'revoked' | 'denied' | 'incomplete' | 'ambiguous';
  const delivered: unknown[] = [];
  const downloadRef = { project: 'invoice', entry: 'receipt', version: 'v1' };
  let protect = false;
  let locations: AttachmentLocations;
  const locationStore = 'test_attachment_locations';
  let removalPolicy: string | undefined;
  let uploadFailure: [number, string] | undefined;
  let projectObject = Buffer.alloc(0);
  const csv = Buffer.from('\uFEFFexpense,number\r\n采购,12\r\n');
  const action = { project: 'invoice', name: '费用.csv', revision: 'r1', operation_id: 'create1' };
  const upload = (meta: object = action, contents: Buffer = csv, route = '/projects/add') =>
    fetch(origin + route, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-MT-Employee-Receipt': 'browser-forgery',
      },
      body: Buffer.concat([Buffer.from(JSON.stringify(meta) + '\n'), contents]),
    });
  const project = (path: string, body: object) =>
    fetch(origin + '/projects/' + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  let ackFailure: [number, string] | undefined;
  let settleOnAbort: boolean;
  let startOverride: object | undefined;
  const calls: Array<{ op: string; payload: object }> = [];
  const path = '/' + encodeURIComponent(endpoint);
  const post = (suffix: string, data: object) =>
    fetch(origin + '/chat' + suffix, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-LibreChat-Generation-Protocol': '2',
        'X-MT-Employee-Receipt': 'browser-forgery',
      },
      body: JSON.stringify(data),
    });
  const get = (suffix: string) =>
    fetch(origin + '/chat' + suffix, {
      headers: { 'X-LibreChat-Generation-Protocol': '2' },
    });
  const stream = () =>
    '/stream/' + view.conversation_id + '?generationCreatedAt=' + view.generation_created_at;
  const ref = () => ({
    generation_id: view.generation_id,
    conversation_id: view.conversation_id,
    generation_created_at: view.generation_created_at,
    state,
    response_message_id: view.assistant.message_id,
  });
  const final = (text: string) => ({
    type: 'final',
    generation_id: view.generation_id,
    public_seq: view.public_seq + 1,
    status: 'completed',
    text,
  });
  function next(text = 'First', parent: string | null = null) {
    view = {
      type: 'snapshot',
      model: send.model,
      generation_id: randomUUID(),
      conversation_id: parent ? view.conversation_id : randomUUID(),
      generation_created_at: parent ? view.generation_created_at + 1 : Date.now(),
      public_seq: 0,
      status: 'running',
      user: { message_id: randomUUID(), parent_message_id: parent, text },
      assistant: { message_id: randomUUID(), text: '' },
    };
    state = 'started';
    wire = [view, final('Reviewed')];
  }
  beforeAll(async () => {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const bound = probe.address();
    await new Promise<void>((done) => probe.close(() => done()));
    if (!bound || typeof bound === 'string') throw new Error('no loopback port');
    mongo = await MongoMemoryServer.create({
      instance: {
        ip: '127.0.0.1',
        port: bound.port,
        portGeneration: false,
        args: ['--nounixsocket'],
      },
    });
    await mongoose.connect(mongo.getUri(), { autoIndex: false, autoCreate: false });
    createModels(mongoose);
    await Promise.all(
      ['OpenIDFamily', 'Conversation', 'Message'].map((name) =>
        mongoose.models[name].createIndexes(),
      ),
    );
    db = createMethods(mongoose);
    const getConfig = async () => ({ enabled: true, applicationId: user.applicationId });
    const family = createOpenIDFamilyService({
      db,
      getConfig,
      getJwtRefreshSecret: () => 'fixture-only',
      getSessionLifetimeMs: () => 300000,
      encrypt: async () => {
        throw new Error('unexpected credential exchange');
      },
      decrypt: async () =>
        JSON.stringify({
          accessToken: token,
          refreshToken: 'test-refresh',
          refreshTokenHistory: [],
          lastRefreshedAt: Date.now(),
        }),
    });
    const sessions = createEmployeeSessions({
      socketPath: 'fixture',
      getConfig,
      family,
      find: db.findOpenIDFamily,
    });
    if (!sessions) throw new Error('no sessions');
    const app = express();
    app.post('/employee-session', sessions.serve);
    app.post(
      ['/api/v1/integrations/librechat/projects/:op', '/api/v1/integrations/librechat/chat/upload'],
      express.raw({ type: '*/*' }),
      async (req, res) => {
        const receipt = req.get('X-MT-Employee-Receipt');
        const raw: Buffer<ArrayBuffer> = req.body;
        const requestHash = createHash('sha256')
          .update(['v1', 'POST', req.path, token, ''].join('\n'))
          .update(raw)
          .digest('hex');
        const proof = await fetch(origin + '/employee-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'claim', receipt, requestHash }),
        });
        if (!(await proof.json()).ok || req.get('Authorization') !== 'Bearer ' + token) {
          res.sendStatus(403);
          return;
        }
        if (req.path.endsWith('/chat/upload')) {
          if (revoked) await mongoose.models.OpenIDFamily.deleteMany({});
          if (denied) {
            res.status(403).json({ private: 'not-disclosed' });
            return;
          }
          projectObject = raw;
          if (uploadFailure) {
            const [status, message] = uploadFailure;
            res
              .status(status)
              .json({ error: { code: String(status), message, request_id: 'not-disclosed' } });
            return;
          }
          if (removalPolicy) {
            res.set('Cache-Control', removalPolicy).json({ removed: true });
            return;
          }
          res.json({ file_id: fileIds[0] });
          return;
        }
        const item = { id: action.project, name: '费用' };
        const ref = { id: 'receipt', version: 'v1' };
        const op = req.params.op;
        if (denied) res.status(403).json({ private: 'not-disclosed' });
        else if (op === 'list')
          res.json({ enabled: true, projects: [item], fileLimit: projectLimit });
        else if (op === 'create') res.json(item);
        else if (op === 'view')
          res.json({
            ...item,
            revision: 'r1',
            files: [{ ...ref, name: action.name, size: csv.length }],
            remainingBytes: 10_000,
            remainingFiles: 10,
            fileLimit: projectLimit,
          });
        else if (op === 'add' && req.is('application/octet-stream')) {
          projectObject = raw;
          res.json(ref);
        } else if (op === 'delete') {
          projectObject = raw;
          res.json({ ok: true });
        } else if (op === 'download') {
          if (revoked) await mongoose.models.OpenIDFamily.deleteMany({});
          if (projectProof) res.set('X-MT-Project-Proof', projectProof);
          res.set('X-MT-Employee-Receipt', 'forbidden').type('application/octet-stream').send(csv);
        } else if (op === 'deliver') {
          delivered.push(JSON.parse(raw.toString()));
          if (deliveryState === 'revoked') await mongoose.models.OpenIDFamily.deleteMany({});
          if (deliveryState === 'denied') res.status(403).json({ private: projectProof });
          else if (deliveryState === 'incomplete') res.status(202).json({ ok: true });
          else if (deliveryState === 'ambiguous') res.json({ ok: true, extra: projectProof });
          else res.json({ ok: true });
        } else res.sendStatus(400);
      },
    );
    app.post(
      '/api/v1/integrations/librechat/chat/:op',
      express.text({ type: 'application/json' }),
      async (req, res) => {
        const receipt = req.get('X-MT-Employee-Receipt');
        const body: string = req.body;
        if (
          !receipt ||
          receipt === 'browser-forgery' ||
          req.get('Authorization') !== 'Bearer ' + token
        ) {
          res.sendStatus(403);
          return;
        }
        if (claim) {
          const requestHash = createHash('sha256')
            .update(['v1', 'POST', req.path, token, body].join('\n'))
            .digest('hex');
          const claimed = await fetch(origin + '/employee-session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ op: 'claim', receipt, requestHash }),
          });
          if (!(await claimed.json()).ok) {
            res.sendStatus(403);
            return;
          }
        }
        const op = req.params.op;
        calls.push({ op, payload: JSON.parse(body) });
        const statusCount = calls.filter((c) => c.op === 'status').length;
        if (op === 'status' && statusCount === revokeKnowledgeAt) knowledgeAllowed = false;
        if (op === 'status' && statusCount === revokeAccountAt) accountAllowed = false;
        if (op === 'start' && oversize) res.sendStatus(413);
        else if (op === 'status' && replaceStatus === statusCount) {
          const replacement = { ...ref(), generation_created_at: view.generation_created_at + 1 };
          res.json({
            ...replacement,
            active: state !== 'settled',
            snapshot: { ...view, generation_created_at: replacement.generation_created_at },
          });
        } else if (denied || (op === 'status' && denyStatus === statusCount))
          res.status(403).json({ error: { message: 'private' } });
        else if (op === 'history') {
          const messages: object[] = [{ ...view.user, role: 'user' }];
          if (view.status !== 'running')
            messages.push({
              ...view.assistant,
              role: 'assistant',
              parent_message_id: view.user.message_id,
              ...(view.status !== 'completed' && {
                placeholder_created_at: view.generation_created_at,
              }),
              model_id: view.model,
              status: view.status,
            });
          res.json(historyOverride ?? { messages, snapshot: view, anchor_pending: pending });
        } else if (op === 'projected') {
          if (ackFailure) {
            const [status, message] = ackFailure;
            res.status(status).json({ error: { code: String(status), message } });
          } else {
            pending = false;
            res.json({ ok: true });
          }
        } else if (op === 'delete') res.json({ ok: true });
        else if (op === 'start' && conflict)
          res
            .status(409)
            .json({ error: { code: '409', message: conflict, request_id: 'private' } });
        else if (op === 'start') res.json(startOverride ?? ref());
        else if (op === 'active') res.json({ active: [ref()] });
        else if (op === 'abort' && settleOnAbort) {
          state = 'settled';
          view = {
            ...view,
            status: 'completed',
            public_seq: 1,
            assistant: { ...view.assistant, text: 'Reviewed' },
          };
          res.status(409).json({ error: { code: '409', message: 'GENERATION_SETTLED' } });
        } else if (op === 'abort') res.json({ ok: true });
        else if (op === 'status')
          res.json({ ...ref(), active: state !== 'settled', snapshot: view });
        else if (op === 'events') {
          if (revoked) await mongoose.models.OpenIDFamily.deleteMany({});
          res.set('Content-Type', 'text/event-stream');
          for (const row of wire) {
            res.write('event: message\nda');
            res.write('ta: ' + JSON.stringify(row) + '\n\n');
          }
          res.end();
          if (view.project_chat || view.attachment_chat || view.knowledge_chat) {
            state = 'settled';
            view = {
              ...view,
              public_seq: wire.length - 1,
              status: 'completed',
              assistant: { ...view.assistant, text: reviewedText },
            };
          }
        } else res.sendStatus(404);
      },
    );
    const key = randomBytes(32).toString('hex');
    locations = {
      storage: createAttachmentLocationStorage(mongoose.connection.db!, locationStore),
      site: 'test',
      family,
      getConfig,
      getKey: () => key,
    };
    const handlers = createWebChat({
      get attachmentLocations() {
        if (!protect) return undefined;
        return removalPolicy ? { ...locations, removalReceipts: true as const } : locations;
      },
      db,
      sources: true,
      authorizeKnowledge: async (_req, check, scope) => {
        await check?.();
        checks.push(scope ?? 'source');
        return accountAllowed && (scope === 'conversation' || knowledgeAllowed);
      },
      sessions,
      send: fetch,
      protocol: (req) => Number(req.get('X-LibreChat-Generation-Protocol')),
    });
    app.use(express.json());
    app.use(['/chat', '/messages', '/convos', '/projects'], (req, _res, next) => {
      Object.assign(req, {
        user: {
          id: user.appUserId,
          openidId: user.openidSubject,
          openidIssuer: user.openidIssuer,
          tenantId: user.tenantId,
          provider: 'openid',
        },
        config: { config: { rateLimits: { fileUploads: uploadPolicy } } },
        session: { openidTokens: { ...user } },
      });
      next();
    });
    const limitedCharge = withUploadMinute(charge, handlers.uploadLimited);
    app.use(['/chat/upload', '/projects/add'], (req, res, next) =>
      chargedUser
        ? limitedCharge(req, res, (error) =>
            error ? handlers.uploadUnavailable(req, res, next) : next(),
          )
        : next(),
    );
    app.post('/projects/:op', handlers.projects);
    app.post('/chat/upload', handlers.upload);
    app.get('/chat/active', handlers.active);
    app.get('/chat/status/:conversationId', handlers.status);
    app.get('/chat/stream/:streamId', handlers.stream);
    app.post('/chat/abort', handlers.abort);
    app.use('/chat', handlers.controls);
    app.post('/chat/:endpoint', handlers.start);
    app.get(
      ['/messages', '/messages/:conversationId', '/messages/:conversationId/:messageId'],
      handlers.history,
    );
    app.use('/messages', handlers.unavailable);
    app.use('/convos', handlers.conversations);
    app.delete('/convos', (req, res) => {
      res.json(req.body);
    });
    server = createServer(app).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no loopback');
    origin = 'http://127.0.0.1:' + address.port;
  }, 30000);
  afterAll(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    }
    await mongoose.disconnect();
    await mongo?.stop();
  });
  beforeEach(async () => {
    reviewedText = 'Reviewed';
    next();
    calls.length = 0;
    projectLimit = 128;
    user.appUserId = randomUUID();
    chargedUser = user.appUserId;
    await charge.resetKey(chargedUser);
    publish(15);
    delivered.length = 0;
    projectProof = 'private-proof';
    deliveryState = 'ok';
    projectObject = Buffer.alloc(0);
    protect = false;
    removalPolicy = undefined;
    uploadFailure = undefined;
    claim = true;
    revoked = false;
    conflict = undefined;
    historyOverride = undefined;
    pending = true;
    ackFailure = undefined;
    settleOnAbort = false;
    startOverride = undefined;
    denied = false;
    knowledgeAllowed = true;
    accountAllowed = true;
    revokeAccountAt = 0;
    checks.length = 0;
    revokeKnowledgeAt = 0;
    denyStatus = replaceStatus = 0;
    oversize = false;
    jest.spyOn(enterpriseAccess, 'employeeAppContext').mockReturnValue({ origin, token });
    await mongoose.models.OpenIDFamily.deleteMany({});
    await db.createOpenIDFamily({
      ...user,
      credentialGrantRef: 'grant',
      refreshTokenHashes: ['test'],
      status: 'live',
      recordVersion: 1,
      currentCredentialGeneration: 1,
      encryptedActiveCredential: 'sealed',
      acceptedBearers: [],
      absoluteExpiresAt: new Date(Date.now() + 120000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  });

  it('charges each upload once across project and chat routes through publication and rollback', async () => {
    publish(15);
    const sendFile = () =>
      upload({ name: 'private.pdf', operation_id: randomUUID() }, csv, '/chat/upload');
    expect((await upload()).status).toBe(200);
    const first = await sendFile();
    expect(first.status).toBe(200);
    expect(first.headers.get('X-RateLimit-Remaining')).toBe('13');
    expect((await charge.getKey(user.appUserId))?.totalHits).toBe(2);
    publish(1);
    const limited = await sendFile();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('cache-control')).toBe('no-store');
    expect(limited.headers.get('X-RateLimit-Limit')).toBe('1');
    expect(limited.headers.get('X-RateLimit-Remaining')).toBe('0');
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(Number(limited.headers.get('Retry-After'))).toBeLessThanOrEqual(60);
    expect(await limited.json()).toEqual({
      code: 'CHAT_REQUEST_LIMIT',
      generationProtocolVersion: 2,
    });
    publish(600);
    const rolled = await sendFile();
    expect(rolled.status).toBe(200);
    expect(rolled.headers.get('X-RateLimit-Limit')).toBe('600');
    expect(rolled.headers.get('X-RateLimit-Remaining')).toBe('596');
    expect((await charge.getKey(user.appUserId))?.totalHits).toBe(4);
  });

  it.each(['unavailable', 'changed'])(
    'keeps the chat error contract when the shared minute counter is %s during the charge',
    async (scenario) => {
      const increment = jest
        .spyOn(MemoryStore.prototype, 'increment')
        .mockResolvedValueOnce({ totalHits: 1, resetTime: new Date(Date.now() + 60000) })
        .mockImplementationOnce(async () => {
          if (scenario === 'unavailable') throw new Error('counter offline');
          publish(1);
          return { totalHits: 2, resetTime: new Date(Date.now() + 60000) };
        });
      try {
        const result = await upload(
          { name: 'private.pdf', operation_id: randomUUID() },
          csv,
          '/chat/upload',
        );
        expect(increment).toHaveBeenCalledTimes(2);
        expect(result.status).toBe(503);
        expect(result.headers.get('cache-control')).toBe('no-store');
        expect(await result.json()).toEqual({
          code: 'CHAT_UNAVAILABLE',
          generationProtocolVersion: 2,
        });
        expect(projectObject).toHaveLength(0);
      } finally {
        increment.mockRestore();
      }
    },
  );

  it('never sends a file without the current published rate and the matching user charge', async () => {
    const reject = async () => {
      const result = await upload(
        { name: 'private.pdf', operation_id: randomUUID() },
        csv,
        '/chat/upload',
      );
      expect(result.status).toBe(503);
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(await result.json()).toEqual({
        code: 'CHAT_UNAVAILABLE',
        generationProtocolVersion: 2,
      });
      expect(projectObject).toHaveLength(0);
    };
    for (const policy of [
      undefined,
      { userMax: 1 },
      { userMax: 15, userWindowInMinutes: 2 },
      ...[undefined, 0, 3.5, 601, '15'].map((userMax) => ({ userMax, userWindowInMinutes: 1 })),
    ]) {
      uploadPolicy = policy;
      await reject();
    }
    for (const invalid of [0, 3.5]) {
      publish(invalid);
      await reject();
    }
    publish(15);
    uploadPolicy = { userMax: 10, userWindowInMinutes: 1 };
    await reject();
    publish(15);
    chargedUser = 'unrelated';
    await reject();
    chargedUser = undefined;
    await reject();
  });

  it('pins a receipt across independent handlers and rejects late success after removal', async () => {
    const key = randomUUID();
    const id = randomUUID();
    const scope = { ...user };
    let stamp = '';
    const req = { user: { id: user.appUserId }, get: () => stamp } as never;
    const signal = new AbortController().signal;
    const bind = async () =>
      attachmentLocations(
        {
          ...locations,
          family: { assertRequestCurrent: async () => ({ ...scope, credentialGeneration: 1 }) },
        },
        req,
        signal,
      );
    const first = await bind();
    stamp = (await first.recover(user.appUserId)).revision;
    const accept = await first.protect('upload', key);
    const second = await bind();
    expect((await second.recover(user.appUserId)).recovered).toEqual([{ key, removing: false }]);
    expect(await accept(id)).toBe(true);
    const lookup = await second.protect('lookup', key);
    await expect(lookup(randomUUID())).rejects.toMatchObject({ status: 409 });
    await second.protect('remove', key);
    await expect(lookup(id)).rejects.toMatchObject({ status: 409 });
    await expect(accept()).rejects.toMatchObject({ status: 409 });
    const keys = [randomUUID(), randomUUID()];
    await Promise.all([first.protect('upload', keys[0]), second.protect('upload', keys[1])]);
    expect((await first.recover(user.appUserId)).recovered.map((item) => item.key).sort()).toEqual(
      [key, ...keys].sort(),
    );
    const rows = JSON.stringify(
      await mongoose.connection.db!.collection(locationStore).find({}).toArray(),
    );
    for (const value of [key, id, user.appUserId, user.openidSubject, user.familyId])
      expect(rows).not.toContain(value);
    scope.lifecycleRevision++;
    await expect(first.recover(user.appUserId)).rejects.toMatchObject({ status: 403 });
    const next = await bind();
    expect((await next.recover(user.appUserId)).recovered).toEqual([]);
    await expect(next.protect('lookup', key)).rejects.toMatchObject({ status: 403 });
  });

  it('delivers only a matched private removal after renewing the employee proof', async () => {
    protect = true;
    const key = randomUUID();
    const binary = JSON.stringify({ name: 'demo.pdf', operation_id: key }) + '\nfile';
    const recover = JSON.stringify({ action: 'recover', viewer: user.appUserId });
    const remove = JSON.stringify({ action: 'remove', operation_id: key, confirmed: true });
    let revision = '';
    const invoke = (body: string, version = '2') =>
      fetch(origin + '/chat/upload', {
        method: 'POST',
        headers: {
          'Content-Type': body === binary ? 'application/octet-stream' : 'application/json',
          'X-LibreChat-Attachment-Protocol': version,
          'X-LibreChat-Attachment-Scope': revision,
        },
        body,
      });
    expect((await invoke(recover)).status).toBe(503);
    revision = (await (await invoke(recover, '1')).json()).revision;
    expect((await invoke(binary, '1')).status).toBe(200);
    removalPolicy = 'private, no-store';
    expect((await invoke(JSON.stringify({ action: 'lookup', operation_id: key }))).status).toBe(
      503,
    );
    expect((await invoke(remove, '1')).status).toBe(503);
    removalPolicy = 'no-store';
    expect((await invoke(remove)).status).toBe(503);
    removalPolicy = 'private, no-store';
    const result = await invoke(remove);
    expect(result.headers.get('Cache-Control')).toBe('private, no-store');
    expect(result.headers.get('X-LibreChat-Attachment-Protocol')).toBe('2');
    expect(await result.text()).toBe('{"removed":true}');
    expect(projectObject.toString()).toBe(remove);
    revoked = true;
    const failed = await invoke(remove);
    expect(failed.status).toBe(403);
    expect(await failed.text()).not.toContain('removed');
  });

  it('revalidates a protected upload, lookup and removal using fresh proofs and unchanged bytes', async () => {
    const key = randomUUID();
    const body = JSON.stringify({ name: 'demo.pdf', operation_id: key }) + '\noriginal';
    const lookup = JSON.stringify({ action: 'lookup', operation_id: key });
    const remove = JSON.stringify({ action: 'remove', operation_id: key, confirmed: true });
    let revision = '';
    const invoke = (payload: string, stamp = revision) =>
      fetch(origin + '/chat/upload', {
        method: 'POST',
        headers: {
          'Content-Type': payload.includes('demo.pdf')
            ? 'application/octet-stream'
            : 'application/json',
          'X-LibreChat-Attachment-Protocol': '1',
          'X-LibreChat-Attachment-Scope': stamp,
        },
        body: payload,
      });
    const recover = () => invoke(JSON.stringify({ action: 'recover', viewer: user.appUserId }));
    expect((await invoke(body)).status).toBe(503);
    protect = true;
    const first = await (await recover()).json();
    expect(first.recovered).toEqual([]);
    revision = first.revision;
    expect((await invoke(body, 'stale')).status).toBe(403);
    for (const payload of [body, lookup]) {
      const result = await invoke(payload);
      expect(await result.json()).toEqual({ file_id: fileIds[0] });
      expect(result.headers.get('cache-control')).toBe('no-store');
      expect(projectObject.toString()).toBe(payload);
    }
    expect((await invoke(lookup.replace(key, randomUUID()))).status).toBe(403);
    expect((await invoke(lookup.replace('{', '{"action":"remove",'))).status).toBe(400);
    expect((await invoke(remove.replace('true', 'false'))).status).toBe(400);
    expect(await (await invoke(remove)).json()).toEqual({
      code: 'CHAT_UPLOAD_UNCONFIRMED',
      generationProtocolVersion: 2,
    });
    expect(projectObject.toString()).toBe(remove);
    expect((await (await recover()).json()).recovered).toEqual([{ key, removing: true }]);
    expect((await invoke(body)).status).toBe(409);
    await charge.resetKey(user.appUserId);
    uploadFailure = [413, 'CHAT_STORAGE_LIMIT'];
    expect(await (await invoke(body.replace(key, randomUUID()))).json()).toEqual({
      code: 'CHAT_STORAGE_LIMIT',
      generationProtocolVersion: 2,
    });
    expect((await (await recover()).json()).recovered).toEqual([{ key, removing: true }]);
    expect(await (await invoke(lookup)).json()).toEqual({
      code: 'CHAT_UPLOAD_UNCONFIRMED',
      generationProtocolVersion: 2,
    });
    revoked = true;
    const result = await invoke(body.replace(key, randomUUID()));
    expect(result.status).toBe(403);
    expect(await result.text()).not.toMatch(/CHAT_STORAGE_LIMIT|not-disclosed/);
    expect(await mongoose.models.File.countDocuments({})).toBe(0);
  });

  it('binds exact original bytes and pathname, keeps opaque retries stable and never creates a file record', async () => {
    const header = { name: '扫描页.PDF', operation_id: randomUUID() };
    const bytes = Buffer.from([0x25, 0x0a, 0, 0xfd, 0x00, 0xff]);
    for (let i = 0; i < 2; i++) {
      const response = await upload(header, bytes, '/chat/upload');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ file_id: fileIds[0] });
      expect(projectObject).toEqual(
        Buffer.concat([Buffer.from(JSON.stringify(header) + '\n'), bytes]),
      );
    }
    expect(await mongoose.models.File.countDocuments({})).toBe(0);
    for (const bad of [
      { ...header, owner: 'foreign' },
      { ...header, name: '../leak.pdf' },
      { ...header, name: 'a.csv' },
      action,
    ]) {
      expect((await upload(bad, bytes, '/chat/upload')).status).toBe(400);
    }
    expect((await upload(header, Buffer.alloc(0), '/chat/upload')).status).toBe(400);
    expect((await upload(header, bytes, '/chat/upload?name=anything')).status).toBe(400);
    denied = true;
    const forbidden = await upload(header, bytes, '/chat/upload');
    expect(forbidden.status).toBe(403);
    expect(await forbidden.text()).not.toMatch(/not-disclosed|扫描/);
    denied = false;
    revoked = true;
    const revokedResult = await upload(header, bytes, '/chat/upload');
    expect(revokedResult.status).toBe(403);
    expect(await revokedResult.text()).not.toContain(fileIds[0]);
  });

  it('binds a confirmed deletion to the exact head, file and owner session', async () => {
    const command = { ...downloadRef, revision: 'r1', operation_id: 'delete1', confirmed: true };
    for (const input of [
      { ...command, confirmed: false },
      { ...command, confirmed: 1 },
      { ...command, revision: '' },
      { ...command, owner: 'other' },
    ]) {
      expect((await project('delete', input)).status).toBe(400);
    }
    const result = await project('delete', command);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ ok: true });
    expect(JSON.parse(projectObject!.toString())).toEqual(command);
    denied = true;
    expect((await project('delete', command)).status).toBe(403);
  });

  it('binds the complete raw upload to the active session without projecting any file or chat', async () => {
    expect((await project('list', {})).status).toBe(200);
    expect(await (await project('create', { name: '费用', operation_id: 'save' })).json()).toEqual({
      id: action.project,
      name: '费用',
    });
    expect(await (await upload()).json()).toEqual({ id: 'receipt', version: 'v1' });
    expect(projectObject).toEqual(Buffer.concat([Buffer.from(JSON.stringify(action) + '\n'), csv]));
    expect((await project('view', { project: action.project })).status).toBe(200);
    const result = await project('download', {
      project: action.project,
      entry: 'receipt',
      version: 'v1',
    });
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toContain('no-store');
    expect(result.headers.has('x-mt-employee-receipt')).toBe(false);
    expect(result.headers.has('x-mt-project-proof')).toBe(false);
    expect(Buffer.from(await result.arrayBuffer())).toEqual(csv);
    expect(delivered).toEqual([
      {
        ...downloadRef,
        proof: projectProof,
        sha256: createHash('sha256').update(csv).digest('hex'),
      },
    ]);
    expect(calls).toHaveLength(0);
  });

  it('rejects stale scope, unsupported fields and bytes over the published limit before add', async () => {
    expect((await project('list', { temporary: false })).status).toBe(400);
    expect((await project('view', { project: 'other' })).status).toBe(503);
    expect((await project('download', { project: 'p', entry: 'receipt' })).status).toBe(400);
    expect((await upload({ ...action, project: 'unlisted' })).status).toBe(403);
    expect((await upload({ ...action, name: '../expense.csv' })).status).toBe(400);
    expect((await upload({ ...action, owner: 'other' })).status).toBe(400);
    projectLimit = 3;
    expect((await upload()).status).toBe(413);
    projectLimit = 0;
    expect((await upload(action, Buffer.alloc(0))).status).toBe(403);
    expect(projectObject).toHaveLength(0);
    denied = true;
    const deniedResult = await project('list', {});
    expect(deniedResult.status).toBe(403);
    expect(await deniedResult.text()).not.toContain('not-disclosed');
  });

  it('rejects browser delivery requests and never accepts a caller-supplied proof', async () => {
    expect((await project('deliver', downloadRef)).status).toBe(400);
    expect((await project('download', { ...downloadRef, proof: 'caller' })).status).toBe(400);
    expect(delivered).toHaveLength(0);
  });

  it.each([undefined, 'two values', 'x'.repeat(2049)])(
    'fails closed for invalid private proof %#',
    async (value) => {
      projectProof = value;
      const result = await project('download', downloadRef);
      expect(result.status).toBe(503);
      expect(await result.text()).not.toContain('expense');
      expect(delivered).toHaveLength(0);
    },
  );

  it.each(['denied', 'revoked', 'incomplete', 'ambiguous'] as const)(
    'does not release buffered bytes on %s final authorization',
    async (mode) => {
      deliveryState = mode;
      const result = await project('download', downloadRef);
      expect(delivered).toHaveLength(1);
      expect(result.status).toBe(['denied', 'revoked'].includes(mode) ? 403 : 503);
      expect(result.headers.has('content-disposition')).toBe(false);
      expect(result.headers.has('x-mt-project-proof')).toBe(false);
      expect(await result.text()).not.toMatch(/private-proof|expense/);
    },
  );

  it('withholds the downloaded object on a family revocation at the final delivery boundary', async () => {
    revoked = true;
    const result = await project('download', {
      project: action.project,
      entry: 'receipt',
      version: 'v1',
    });
    expect(result.status).toBe(403);
    expect(await result.text()).not.toContain('expense');
  });

  const mtProject = {
    id: 'private-project',
    files: [{ id: 'private-entry', version: 'private-version' }],
  };
  it('blocks late binding on ordinary chats and rejects a missing marker before making any projection', async () => {
    expect((await post(path, { ...send, mtProject })).status).toBe(503);
    const conversationId = view.conversation_id;
    expect(await mongoose.models.Message.countDocuments({ conversationId })).toBe(0);
    expect((await post(path, send)).status).toBe(200);
    await (await get(stream())).text();
    expect(
      (
        await post(path, {
          ...send,
          conversationId,
          parentMessageId: view.assistant.message_id,
          mtProject,
        })
      ).status,
    ).toBe(409);
  });

  it('preserves MT size refusals and blocks browser-controlled scope', async () => {
    oversize = true;
    expect((await post(path, { ...send, mtProject })).status).toBe(413);
    expect(
      (await project('view', { conversation: view.conversation_id, project: 'invoice' })).status,
    ).toBe(400);
    expect((await project('view', { conversation: view.conversation_id })).status).toBe(200);
  });

  it.each(
    ['history', 'resume', 'status', 'created', 'final', 'replaced', 'unverified'].flatMap(
      (action) => [
        { action, scope: 'project' },
        { action, scope: 'knowledge' },
        ...(['replaced', 'unverified'].includes(action)
          ? []
          : [
              { action, scope: 'LC MCP USE' },
              { action, scope: 'LC account' },
            ]),
      ],
    ),
  )('re-checks $scope authority after Mongo before $action delivery', async ({ action, scope }) => {
    if (scope !== 'project') view.knowledge_chat = true;
    else view.project_chat = true;
    expect(
      (await post(path, scope !== 'project' ? knowledge : { ...send, mtProject })).status,
    ).toBe(200);
    denyStatus = action === 'history' ? 1 : 2;
    if (action === 'final') denyStatus = 3;
    if (scope === 'LC MCP USE') {
      revokeKnowledgeAt = denyStatus;
      denyStatus = 0;
    }
    if (scope === 'LC account') {
      revokeAccountAt = denyStatus;
      denyStatus = 0;
    }
    if (action === 'unverified') {
      denyStatus = 0;
      wire = [view, final('Forged [E01]')];
    }
    if (action === 'replaced') {
      denyStatus = 0;
      replaceStatus = 2;
    }
    let result: Response;
    if (action === 'history') result = await fetch(origin + '/messages/' + view.conversation_id);
    else if (action === 'status') result = await get('/status/' + view.conversation_id);
    else result = await get(stream() + (action === 'resume' ? '&resume=true' : ''));
    if (scope === 'LC MCP USE' && (action === 'history' || action === 'status')) {
      expect(knowledgeAllowed).toBe(false);
      expect(result.status).toBe(200);
      expect(await result.text()).not.toMatch(/Reviewed|mtKnowledgeAnswer/);
      return;
    }
    if (action === 'final' || action === 'unverified') {
      // A prior authorized created packet may already be in flight. The
      // failure closes the stream without delivering any assistant bytes.
      const reader = result.body!.getReader();
      let text = '';
      await expect(
        (async () => {
          while (true) {
            const row = await reader.read();
            if (row.done) return;
            text += new TextDecoder().decode(row.value);
          }
        })(),
      ).rejects.toThrow();
      expect(text).not.toMatch(/Reviewed|final|Forged|E01/);
      const rows = await mongoose.models.Message.collection
        .find({ conversationId: view.conversation_id })
        .toArray();
      expect(JSON.stringify(rows)).not.toMatch(/First|Reviewed|Forged|E01/);
      return;
    }
    expect(result.status).toBe(action === 'replaced' ? 503 : 403);
    expect(await result.text()).not.toMatch(/First|Reviewed/);
  });
  it('rejects a missing, unsolicited, mixed or unreviewed knowledge snapshot before creating the first anchor', async () => {
    expect((await post(path, knowledge)).status).toBe(503);
    view.knowledge_chat = true;
    expect((await post(path, send)).status).toBe(503);
    view.project_chat = true;
    expect((await post(path, knowledge)).status).toBe(503);
    delete view.project_chat;
    view.assistant.text = 'Unreviewed';
    const result = await post(path, knowledge);
    expect(result.status).toBe(503);
    expect(await result.text()).not.toMatch(/First|Unreviewed/);
    const filter = { conversationId: view.conversation_id };
    expect(await mongoose.models.Conversation.exists(filter)).toBeNull();
    expect(await mongoose.models.Message.exists(filter)).toBeNull();
    expect(calls.some((c) => c.op === 'projected')).toBe(false);
  });

  it('blocks opting an existing text chat into knowledge before the start request', async () => {
    expect((await post(path, send)).status).toBe(200);
    await (await get(stream())).text();
    const follow = {
      ...knowledge,
      conversationId: view.conversation_id,
      parentMessageId: view.assistant.message_id,
      clientRequestId: 'follow',
    };
    expect((await post(path, follow)).status).toBe(409);
    expect(calls.filter((c) => c.op === 'start')).toHaveLength(1);
  });

  it.each([true, false])(
    'keeps the authenticated source list private through delivery (auto=%s)',
    async (autoMcp) => {
      const source = 'approved-books';
      const input = { ...send, ephemeralAgent: autoMcp ? { autoMcp } : { mcp: [source] } };
      view.knowledge_chat = true;
      view.source_servers = [source];
      const start = await post(path, input);
      expect(start.status).toBe(200);
      expect(await start.text()).not.toContain(source);
      checks.length = 0;
      const answer = await (await get(stream())).text();
      expect(answer).toContain('Reviewed');
      expect(answer).not.toMatch(/source_servers|approved-books/);
      expect(checks).toContainEqual({ servers: [source] });
      const entries = await mongoose.models.Message.collection
        .find({ conversationId: view.conversation_id })
        .toArray();
      expect(JSON.stringify(entries)).not.toMatch(/source_servers|approved-books/);
    },
  );

  it('rejects a mismatched first source list before creating the projection', async () => {
    view.knowledge_chat = true;
    view.source_servers = ['another'];
    expect((await post(path, { ...send, ephemeralAgent: { mcp: ['chosen'] } })).status).toBe(503);
    expect(
      await mongoose.models.Conversation.exists({ conversationId: view.conversation_id }),
    ).toBeNull();
  });

  it('denies an unavailable knowledge scope before dispatch, including a same-key retry', async () => {
    view.knowledge_chat = true;
    knowledgeAllowed = false;
    expect((await post(path, knowledge)).status).toBe(403);
    expect(calls).toHaveLength(0);
    knowledgeAllowed = true;
    expect((await post(path, knowledge)).status).toBe(200);
    const count = calls.length;
    knowledgeAllowed = false;
    expect((await post(path, knowledge)).status).toBe(403);
    expect(calls).toHaveLength(count);
  });

  it('refreshes a running knowledge chat without a search grant and stops only its exact generation', async () => {
    view.knowledge_chat = true;
    expect((await post(path, knowledge)).status).toBe(200);
    knowledgeAllowed = false;
    const conversationId = view.conversation_id;
    const count = calls.length;
    accountAllowed = false;
    expect((await fetch(origin + '/messages/' + conversationId)).status).toBe(403);
    expect(calls).toHaveLength(count);
    accountAllowed = true;
    checks.length = 0;
    const history = await fetch(origin + '/messages/' + conversationId);
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual([
      expect.objectContaining({ text: 'First', isCreatedByUser: true }),
    ]);
    const status = await get('/status/' + conversationId);
    expect(status.status).toBe(200);
    const control = await status.json();
    expect(control).toMatchObject({
      active: true,
      streamId: conversationId,
      createdAt: view.generation_created_at,
      aggregatedContent: [],
      resumeState: { aggregatedContent: [], runSteps: [] },
    });
    expect(JSON.stringify(control)).not.toMatch(/Reviewed|mtKnowledgeAnswer/);
    expect(checks).toEqual(['conversation', 'conversation', 'conversation', 'conversation']);
    expect((await get(stream())).status).toBe(403);
    expect((await get(stream() + '&resume=true')).status).toBe(403);
    expect(calls.some((c) => c.op === 'events')).toBe(false);
    expect((await post(path, knowledge)).status).toBe(403);
    expect(calls.filter((c) => c.op === 'start')).toHaveLength(1);
    const abort = (generationCreatedAt: number) =>
      post('/abort', { conversationId, generationCreatedAt });
    expect((await abort(control.createdAt - 1)).status).toBe(409);
    expect(calls.some((c) => c.op === 'abort')).toBe(false);
    const stopped = await abort(control.createdAt);
    expect(stopped.status).toBe(200);
    expect(calls[calls.length - 1]).toEqual({
      op: 'abort',
      payload: {
        conversation_id: conversationId,
        generation_id: view.generation_id,
        generation_created_at: control.createdAt,
      },
    });
    expect(checks[checks.length - 1]).toBe('conversation');
    const removed = await fetch(origin + '/convos', {
      method: 'DELETE',
      body: JSON.stringify({ arg: { conversationId } }),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(await removed.json()).toEqual({ arg: { conversationId } });
    expect(calls[calls.length - 1]?.op).toBe('delete');
  });

  it.each([
    { failure: 'owner', expected: 404 },
    { failure: 'LC account', expected: 403 },
    { failure: 'MT', expected: 403 },
    { failure: 'partial answer', expected: 503 },
  ])(
    'keeps running controls closed on mismatched $failure after loss of search permission',
    async ({ failure, expected }) => {
      view.knowledge_chat = true;
      expect((await post(path, knowledge)).status).toBe(200);
      knowledgeAllowed = false;
      const conversationId = view.conversation_id;
      if (failure === 'owner') {
        const result = await mongoose.models.Conversation.collection.updateOne(
          { conversationId },
          { $set: { user: randomUUID() } },
        );
        expect(result.modifiedCount).toBe(1);
      } else if (failure === 'LC account') accountAllowed = false;
      else if (failure === 'MT') denied = true;
      else view.assistant.text = 'Unreviewed [E01]';
      for (const result of [
        await fetch(origin + '/messages/' + conversationId),
        await get('/status/' + conversationId),
        await post('/abort', { conversationId, generationCreatedAt: view.generation_created_at }),
      ]) {
        expect(result.status).toBe(expected);
        expect(await result.text()).not.toMatch(/First|Reviewed|Unreviewed|E01|private/);
      }
      expect(calls.some((c) => c.op === 'abort' || c.op === 'events')).toBe(false);
    },
  );

  it('retains the preceding published reply during a revoked follow-up and rejects an extra current reply', async () => {
    view.knowledge_chat = true;
    expect((await post(path, knowledge)).status).toBe(200);
    expect(await (await get(stream())).text()).toContain('Reviewed');
    const previous = view;
    const conversationId = previous.conversation_id;
    const parentMessageId = previous.assistant.message_id;
    next('Follow up', parentMessageId);
    view.knowledge_chat = true;
    const follow = {
      ...knowledge,
      conversationId,
      parentMessageId,
      clientRequestId: 'follow',
      text: view.user.text,
    };
    expect((await post(path, follow)).status).toBe(200);
    const messages = [
      { ...previous.user, role: 'user' },
      {
        ...previous.assistant,
        role: 'assistant',
        status: 'completed',
        parent_message_id: previous.user.message_id,
        model_id: previous.model,
      },
      { ...view.user, role: 'user' },
    ];
    historyOverride = { snapshot: view, anchor_pending: false, messages };
    knowledgeAllowed = false;
    const history = await fetch(origin + '/messages/' + conversationId);
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual([
      expect.objectContaining({ text: 'First' }),
      expect.objectContaining({ text: 'Reviewed', mtKnowledgeAnswer: true }),
      expect.objectContaining({ text: 'Follow up' }),
    ]);
    messages.push({
      ...view.assistant,
      role: 'assistant',
      text: 'Unreviewed [E01]',
      status: 'completed',
      parent_message_id: view.user.message_id,
      model_id: view.model,
    });
    const invalid = await fetch(origin + '/messages/' + conversationId);
    expect(invalid.status).toBe(503);
    expect(await invalid.text()).not.toMatch(/First|Reviewed|Unreviewed|E01/);
    expect((await get(stream() + '&resume=true')).status).toBe(403);
    expect(calls.filter((c) => c.op === 'events')).toHaveLength(1);
  });

  it.each(['failed', 'interrupted'] as const)(
    'restores only the empty %s placeholder after knowledge is withdrawn',
    async (outcome) => {
      view.knowledge_chat = true;
      expect((await post(path, knowledge)).status).toBe(200);
      state = 'settled';
      view = { ...view, status: outcome, public_seq: 1 };
      knowledgeAllowed = false;
      const url = origin + '/messages/' + view.conversation_id;
      const history = await fetch(url);
      expect(history.status).toBe(200);
      const rows = await history.json();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        text: '',
        content: [],
        error: outcome === 'failed',
        unfinished: true,
      });
      expect(rows[1]).not.toHaveProperty('mtKnowledgeAnswer');
      expect((await get(stream() + '&resume=true')).status).toBe(403);
      expect(calls.some((c) => c.op === 'events')).toBe(false);
      view.assistant.text = 'Unreviewed [E01]';
      const invalid = await fetch(url);
      expect(invalid.status).toBe(503);
      expect(await invalid.text()).not.toMatch(/First|Unreviewed|E01/);
    },
  );

  it('retains published text without a new knowledge grant, never SSE or a new search', async () => {
    view.knowledge_chat = true;
    expect((await post(path, knowledge)).status).toBe(200);
    expect(await (await get(stream())).text()).toContain('Reviewed');
    const conversationId = view.conversation_id;
    const events = calls.filter((c) => c.op === 'events').length;
    knowledgeAllowed = false;
    checks.length = 0;
    const response = await fetch(origin + '/messages/' + conversationId);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Reviewed');
    expect((await get('/status/' + conversationId)).status).toBe(200);
    expect(checks).toEqual(['conversation', 'conversation', 'conversation']);
    expect((await get(stream() + '&resume=true')).status).toBe(403);
    expect(calls.filter((c) => c.op === 'events')).toHaveLength(events);
    expect((await post(path, knowledge)).status).toBe(403);
    expect(calls.filter((c) => c.op === 'start')).toHaveLength(1);
    revokeAccountAt = calls.filter((c) => c.op === 'status').length + 1;
    const revokedHistory = await fetch(origin + '/messages/' + conversationId);
    expect(revokedHistory.status).toBe(403);
    expect(await revokedHistory.text()).not.toMatch(/First|Reviewed/);
    expect((await get('/status/' + conversationId)).status).toBe(403);
  });

  it('allows a protected text follow-up then requires a new grant to search again', async () => {
    view.knowledge_chat = true;
    expect((await post(path, knowledge)).status).toBe(200);
    expect(await (await get(stream())).text()).toContain('Reviewed');
    const conversationId = view.conversation_id;
    const parentMessageId = view.assistant.message_id;
    next('Discuss', parentMessageId);
    view.knowledge_chat = true;
    view.knowledge_text_only = true;
    knowledgeAllowed = false;
    checks.length = 0;
    const follow = {
      ...send,
      text: 'Discuss',
      conversationId,
      parentMessageId,
      clientRequestId: 'off-1',
    };
    expect((await post(path, { ...follow, mtAttachmentIds: fileIds })).status).toBe(409);
    expect((await post(path, { ...follow, mtProject })).status).toBe(409);
    accountAllowed = false;
    expect((await post(path, follow)).status).toBe(403);
    accountAllowed = true;
    expect((await post(path, follow)).status).toBe(200);
    const starts = calls.filter((c) => c.op === 'start');
    expect(starts[starts.length - 1].payload).toEqual(command(follow));
    expect((await get('/status/' + conversationId)).status).toBe(200);
    const answer = await (await get(stream())).text();
    expect(answer).toContain('Reviewed');
    expect(answer).not.toContain('mtKnowledgeAnswer');
    expect(new Set(checks)).toEqual(new Set(['conversation']));
    const nextParent = view.assistant.message_id;
    next('Search', nextParent);
    view.knowledge_chat = true;
    const again = {
      ...knowledge,
      text: 'Search',
      conversationId,
      parentMessageId: nextParent,
      clientRequestId: 'on-2',
    };
    expect((await post(path, again)).status).toBe(403);
    expect(calls.filter((c) => c.op === 'start')).toHaveLength(2);
    knowledgeAllowed = true;
    expect((await post(path, again)).status).toBe(200);
    expect(await (await get(stream())).text()).toContain('mtKnowledgeAnswer');
    const messages = await mongoose.models.Message.collection.find({ conversationId }).toArray();
    expect(messages.map((m) => m.text)).toEqual(Array(6).fill('[Knowledge chat]'));
  });

  it('rejects a text-only first turn and a text-only switch between status and stream', async () => {
    view.knowledge_text_only = true;
    expect((await post(path, send)).status).toBe(503);
    view.knowledge_chat = true;
    expect((await post(path, knowledge)).status).toBe(503);
    delete view.knowledge_text_only;
    expect((await post(path, knowledge)).status).toBe(200);
    expect(await (await get(stream())).text()).toContain('Reviewed');
    const parentMessageId = view.assistant.message_id;
    next('Follow', parentMessageId);
    view.knowledge_chat = true;
    view.knowledge_text_only = true;
    expect(
      (
        await post(path, {
          ...send,
          conversationId: view.conversation_id,
          text: 'Follow',
          parentMessageId,
          clientRequestId: 'off-1',
        })
      ).status,
    ).toBe(200);
    wire = [{ ...view, knowledge_text_only: undefined }, final('Unverified')];
    const replay = await get(stream() + '&resume=true');
    expect(replay.status).toBe(503);
    expect(await replay.text()).not.toMatch(/Unverified|Follow/);
  });

  it('never applies the knowledge check to a plain turn', async () => {
    knowledgeAllowed = false;
    expect((await post(path, send)).status).toBe(200);
    expect((await get('/status/' + view.conversation_id)).status).toBe(200);
    expect((await get(stream())).status).toBe(200);
    expect((await fetch(origin + '/messages/' + view.conversation_id)).status).toBe(200);
  });

  it('marks only the checked assistant, never changes citation bytes, and never stores the marker', async () => {
    reviewedText = '答复 [来源 E01 · 合成规定](/api/v1/knowledge/citations/all/snap-all/1)';
    view.knowledge_chat = true;
    view.user.text = reviewedText;
    wire = [view, final(reviewedText)];
    const first = await post(path, { ...knowledge, text: reviewedText });
    expect(first.status).toBe(200);
    expect(await first.text()).not.toContain('mtKnowledgeAnswer');
    const events = (await (await get(stream())).text())
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice('data: '.length)));
    expect(events).toHaveLength(2);
    expect(events[0].message).not.toHaveProperty('mtKnowledgeAnswer');
    expect(events[1].requestMessage).not.toHaveProperty('mtKnowledgeAnswer');
    expect(events[1].responseMessage).toMatchObject({
      mtKnowledgeAnswer: true,
      text: reviewedText,
      content: [{ type: 'text', text: reviewedText }],
    });
    const restored = await fetch(origin + '/messages/' + view.conversation_id);
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual([events[1].requestMessage, events[1].responseMessage]);
    const rows = await mongoose.models.Message.collection
      .find({ conversationId: view.conversation_id })
      .toArray();
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toMatch(/mtKnowledgeAnswer|来源|citations/);
  });

  it('holds unreviewed deltas and keeps both knowledge turns out of the LC database', async () => {
    view.knowledge_chat = true;
    const first = await post(path, knowledge);
    expect(first.status).toBe(200);
    expect(await first.text()).not.toMatch(/First|Reviewed|mt_knowledge/);
    wire = [
      view,
      { type: 'delta', generation_id: view.generation_id, public_seq: 1, text: 'Unreviewed [E01]' },
      { ...final('Reviewed'), public_seq: 2 },
    ];
    const output = await (await get(stream())).text();
    expect(output).toContain('Reviewed');
    expect(output).toContain('"mtKnowledgeChat":true');
    expect(output).not.toMatch(/Unreviewed|E01/);
    const filter = { conversationId: view.conversation_id };
    const restored = await fetch(origin + '/messages/' + view.conversation_id);
    expect(restored.status).toBe(200);
    expect(await restored.text()).toContain('Reviewed');
    expect((await post(path, knowledge)).status).toBe(200);
    const starts = calls.filter((c) => c.op === 'start');
    expect(starts.map((c) => c.payload)).toEqual([command(knowledge), command(knowledge)]);
    expect(calls.filter((c) => c.op === 'projected')).toHaveLength(1);
    const parent = view.assistant.message_id;
    next('Follow up', parent);
    view.knowledge_chat = true;
    const follow = {
      ...knowledge,
      ...filter,
      parentMessageId: parent,
      clientRequestId: 'turn-next',
      text: view.user.text,
    };
    expect(
      (
        await post(path, {
          ...follow,
          ephemeralAgent: { autoMcp: false },
          mtAttachmentIds: fileIds,
        })
      ).status,
    ).toBe(409);
    expect(calls.filter((c) => c.op === 'start')).toHaveLength(2);
    expect((await post(path, follow)).status).toBe(200);
    expect(await (await get(stream())).text()).toContain('Reviewed');
    const messages = await mongoose.models.Message.collection.find(filter).toArray();
    const conversation = await mongoose.models.Conversation.collection.findOne(filter);
    expect(conversation).toMatchObject({ title: 'Knowledge chat', mtKnowledgeChat: true });
    expect(messages.map((m) => m.text)).toEqual(Array(4).fill('[Knowledge chat]'));
    expect(JSON.stringify([messages, conversation])).not.toMatch(
      /First|Follow up|Unreviewed|Reviewed|E01/,
    );
  });

  it('never downgrades protected history or a resuming stream to plain content', async () => {
    view.knowledge_chat = true;
    expect((await post(path, knowledge)).status).toBe(200);
    wire = [{ ...view, knowledge_chat: undefined }, final('Unreviewed')];
    const streamResult = await get(stream() + '&resume=true');
    expect(streamResult.status).toBe(503);
    expect(await streamResult.text()).not.toMatch(/First|Unreviewed/);
    delete view.knowledge_chat;
    for (const result of [
      await fetch(origin + '/messages/' + view.conversation_id),
      await get('/status/' + view.conversation_id),
    ]) {
      expect(result.status).toBe(503);
      expect(await result.text()).not.toMatch(/First|Reviewed/);
    }
    const messages = await mongoose.models.Message.collection
      .find({ conversationId: view.conversation_id })
      .toArray();
    expect(messages.map((m) => m.text)).toEqual(['[Knowledge chat]']);
  });

  it.each([false, true])(
    'keeps all project content outside Mongo and supports explicit follow-up selection=%s',
    async (select) => {
      view.project_chat = true;
      const first = await post(path, { ...send, mtProject });
      expect(first.status).toBe(200);
      const firstReceipt = await first.text();
      const output = await (await get(stream())).text();
      expect(output).toContain('Reviewed');
      const restored = await fetch(origin + '/messages/' + view.conversation_id);
      expect(restored.status).toBe(200);
      expect(await restored.text()).toMatch(/Reviewed/);
      expect(output).toContain('"mtProjectChat":true');
      const parent = view.assistant.message_id;
      next('Follow up', parent);
      view.project_chat = true;
      const second = await post(path, {
        ...send,
        ...(select && { mtProject }),
        conversationId: view.conversation_id,
        parentMessageId: parent,
        clientRequestId: 'turn-next',
        text: view.user.text,
      });
      expect(second.status).toBe(200);
      const secondReceipt = await second.text();
      const followUp = await (await get(stream())).text();
      const filter = { conversationId: view.conversation_id };
      const messages = await mongoose.models.Message.collection.find(filter).toArray();
      expect(messages).toHaveLength(4);
      const conversation = await mongoose.models.Conversation.collection.findOne(filter);
      expect(conversation).not.toBeNull();
      expect(calls[0].payload).toMatchObject({ project: mtProject });
      expect(calls[0].payload).not.toHaveProperty('mtProject');
      expect(conversation).toMatchObject({ title: 'Project chat', mtProjectChat: true });
      expect(messages.map((m) => m.text)).toEqual(Array(4).fill('[Project chat]'));
      expect(JSON.stringify([messages, conversation])).not.toMatch(/First|Follow up|Reviewed/);
      expect(calls.filter((c) => c.op === 'start' && 'project' in c.payload)).toHaveLength(
        select ? 2 : 1,
      );
      const publicData = JSON.stringify([
        firstReceipt,
        output,
        secondReceipt,
        followUp,
        messages,
        conversation,
        calls.filter((c) => c.op !== 'start'),
      ]);
      expect(publicData).not.toMatch(/private-project|private-entry|private-version|"mtProject"/);
    },
  );

  it.each([false, true])(
    'projects only placeholders for the attachment chain with prior text=%s',
    async (prior) => {
      const filter = { conversationId: view.conversation_id };
      const prefix: object[] = [];
      if (prior) {
        expect((await post(path, send)).status).toBe(200);
        await (await get(stream())).text();
        prefix.push(
          { ...view.user, role: 'user' },
          {
            ...view.assistant,
            text: 'Reviewed',
            role: 'assistant',
            model_id: send.model,
            parent_message_id: view.user.message_id,
            status: 'completed',
          },
        );
        next('Private upload question', view.assistant.message_id);
      } else view.user.text = '请分析所附文件。';
      view.attachment_chat = true;
      const start = await post(path, {
        ...send,
        text: prior ? view.user.text : '',
        clientRequestId: 'attachment-turn',
        mtAttachmentIds: fileIds,
        ...(prior && {
          conversationId: view.conversation_id,
          parentMessageId: view.user.parent_message_id,
        }),
      });
      expect(start.status).toBe(200);
      const output = await (await get(stream())).text();
      expect(output).toContain('"mtAttachmentChat":true');
      expect(output).toContain('Reviewed');
      const messages = await mongoose.models.Message.collection.find(filter).toArray();
      const conversation = await mongoose.models.Conversation.collection.findOne(filter);
      expect(conversation).toMatchObject({ mtAttachmentChat: true, title: 'Attachment chat' });
      expect(messages.map((m) => m.text)).toEqual([
        ...(prior ? ['First', 'Reviewed'] : []),
        '[Attachment chat]',
        '[Attachment chat]',
      ]);
      const serialized = JSON.stringify([messages, conversation, output, await start.text()]);
      for (const id of fileIds) expect(serialized).not.toContain(id);
      expect(JSON.stringify([messages, conversation])).not.toMatch(/Private upload|请分析/);
      historyOverride = {
        snapshot: view,
        anchor_pending: false,
        messages: [
          ...prefix,
          { ...view.user, role: 'user' },
          {
            ...view.assistant,
            role: 'assistant',
            model_id: send.model,
            parent_message_id: view.user.message_id,
            status: 'completed',
          },
        ],
      };
      const read = await fetch(origin + '/messages/' + view.conversation_id);
      expect(read.status).toBe(200);
      expect(await read.text()).toContain(view.user.text);
      const parent = view.assistant.message_id;
      next('confidential follow-up', parent);
      view.attachment_chat = true;
      expect(
        (
          await post(path, {
            ...send,
            text: view.user.text,
            clientRequestId: 'follow-up',
            conversationId: view.conversation_id,
            parentMessageId: parent,
          })
        ).status,
      ).toBe(200);
      await (await get(stream())).text();
      const after = await mongoose.models.Message.collection.find(filter).toArray();
      expect(after).toHaveLength(prefix.length + 4);
      expect(JSON.stringify(after)).not.toContain('confidential');
    },
  );

  it.each(['history', 'resume', 'status', 'delivery'])(
    'denies revoked attachment %s before returning text',
    async (which) => {
      view.attachment_chat = true;
      expect((await post(path, { ...send, mtAttachmentIds: fileIds })).status).toBe(200);
      denyStatus = which === 'history' ? 1 : 2;
      const response =
        which === 'history'
          ? await fetch(origin + '/messages/' + view.conversation_id)
          : await get(
              which === 'status'
                ? '/status/' + view.conversation_id
                : stream() + (which === 'resume' ? '&resume=true' : ''),
            );
      expect(response.status).toBe(403);
      expect(await response.text()).not.toMatch(/First|Reviewed/);
    },
  );

  it('projects an immutable first turn, deduplicates a reconnect, and submits only the approved parent', async () => {
    const result = await post(path, {
      ...send,
      history: ['private'],
      binding: 'forged',
      user: 'forged',
    });
    expect(await result.json()).toMatchObject({
      status: 'started',
      bindNewConversationAbort: true,
      streamId: view.conversation_id,
      generationCreatedAt: view.generation_created_at,
      generationProtocolVersion: 2,
    });
    expect(calls[0].payload).toEqual({
      client_request_id: 'turn-1',
      is_temporary: false,
      turn: { operation: 'send', text: 'First' },
      targets: [{ kind: 'model', model: send.model, mcp: { mode: 'off' } }],
    });
    const data = await (await get(stream())).text();
    expect(data).toContain('"created":true');
    expect(data).toContain('"final":true');
    expect(data).toContain('Reviewed');
    expect(data).not.toContain('generation_id');
    expect(await (await get(stream() + '&resume=true')).text()).toContain('"sync":true');
    const parent = view.assistant.message_id;
    next('Follow up', parent);
    const second = await post(path, {
      ...send,
      conversationId: view.conversation_id,
      parentMessageId: parent,
      clientRequestId: 'turn-2',
      text: view.user.text,
    });
    expect(second.status).toBe(200);
    expect(await second.json()).not.toHaveProperty('bindNewConversationAbort');
    expect(calls[calls.length - 1]?.payload).toMatchObject({
      turn: { parent: { message_id: parent, revision: 1 } },
    });
    expect(await (await get(stream())).text()).toContain('"final":true');
    expect(
      await mongoose.models.Message.countDocuments({ conversationId: view.conversation_id }),
    ).toBe(4);
  });

  it('reconciles only a verified predecessor conflict using MT’s error envelope', async () => {
    expect((await post(path, send)).status).toBe(200);
    await (await get(stream())).text();
    const parent = view.assistant.message_id;
    next('Concurrent turn', parent);
    const stale = {
      ...send,
      conversationId: view.conversation_id,
      parentMessageId: parent,
      clientRequestId: 'stale',
      expectedPredecessorCreatedAt: view.generation_created_at - 1,
    };
    conflict = 'GENERATION_PREDECESSOR_MISMATCH';
    const answer = await post(path, stale);
    expect(answer.status).toBe(409);
    expect(await answer.json()).toEqual({
      code: conflict,
      status: 'predecessor_mismatch',
      predecessorVerified: true,
      generationProtocolVersion: 2,
      generationCreatedAt: view.generation_created_at,
      conversationId: view.conversation_id,
      streamId: view.conversation_id,
      active: true,
    });
    conflict = 'private raw exception';
    const failure = await post(path, stale);
    expect(failure.status).toBe(409);
    expect(await failure.json()).toEqual({
      code: 'CHAT_REQUEST_FAILED',
      generationProtocolVersion: 2,
    });
  });

  it('fences stale stream and abort, authorizes a current abort, and rejects unclaimed receipts', async () => {
    expect((await post(path, send)).status).toBe(200);
    // A missing projection must remain missing when only stale controls run.
    expect(
      (await mongoose.models.Message.deleteOne({ messageId: view.user.message_id })).deletedCount,
    ).toBe(1);
    const streamId = view.conversation_id;
    expect(
      (
        await post('/abort', {
          conversationId: 'new',
          generationCreatedAt: view.generation_created_at,
        })
      ).status,
    ).toBe(400);
    expect((await get('/stream/' + streamId + '?generationCreatedAt=1')).status).toBe(409);
    expect((await post('/abort', { streamId, generationCreatedAt: 1 })).status).toBe(409);
    expect(calls.some((call) => ['events', 'abort'].includes(call.op))).toBe(false);
    expect(
      await mongoose.models.Message.countDocuments({ conversationId: view.conversation_id }),
    ).toBe(0);
    expect(
      (
        await post('/abort', {
          streamId,
          conversationId: 'new',
          generationCreatedAt: view.generation_created_at,
        })
      ).status,
    ).toBe(200);
    expect(calls[calls.length - 1]?.payload).toEqual({
      conversation_id: streamId,
      generation_id: view.generation_id,
      generation_created_at: view.generation_created_at,
    });
    claim = false;
    expect((await get('/active')).status).toBe(403);
  });

  it('does not deliver from a family retired after the events claim', async () => {
    expect((await post(path, send)).status).toBe(200);
    expect(
      (await mongoose.models.Message.deleteOne({ messageId: view.user.message_id })).deletedCount,
    ).toBe(1);
    revoked = true;
    expect((await get(stream())).status).toBe(403);
    expect(
      await mongoose.models.Message.countDocuments({ conversationId: view.conversation_id }),
    ).toBe(0);
  });

  it('materializes a settled status once and never recreates an erased conversation', async () => {
    expect((await post(path, send)).status).toBe(200);
    view = {
      ...view,
      public_seq: 1,
      status: 'completed',
      assistant: { ...view.assistant, text: 'Reviewed' },
    };
    state = 'settled';
    const url = '/status/' + view.conversation_id;
    expect(await (await get(url)).json()).toEqual({ active: false, generationProtocolVersion: 2 });
    expect((await get(url)).status).toBe(200);
    const late = await post('/abort', {
      streamId: view.conversation_id,
      generationCreatedAt: view.generation_created_at,
    });
    expect(await late.json()).toMatchObject({
      success: false,
      settled: true,
      streamId: view.conversation_id,
    });
    expect(calls.some((call) => call.op === 'abort')).toBe(false);
    expect(
      await mongoose.models.Message.countDocuments({ conversationId: view.conversation_id }),
    ).toBe(2);
    await mongoose.models.Conversation.deleteOne({ conversationId: view.conversation_id });
    expect((await get(url)).status).toBe(404);
    expect(
      await mongoose.models.Conversation.exists({ conversationId: view.conversation_id }),
    ).toBeNull();
  });

  it.each(['resumed', 'settled'] as const)(
    'recovers an unacknowledged %s first turn only via same-key start',
    async (replay) => {
      const owner = { conversationId: view.conversation_id };
      const original = jest
        .spyOn(db, 'saveConvo')
        .mockRejectedValueOnce(new Error('lost first response'));
      try {
        expect((await post(path, send)).status).toBe(503);
      } finally {
        original.mockRestore();
      }
      expect(pending).toBe(true);
      expect(await mongoose.models.Conversation.exists(owner)).toBeNull();
      state = replay;
      if (replay === 'settled')
        view = {
          ...view,
          status: 'completed',
          public_seq: 1,
          assistant: { ...view.assistant, text: 'Reviewed' },
        };
      expect((await get('/status/' + view.conversation_id)).status).toBe(404);
      expect((await fetch(origin + '/messages/' + view.conversation_id)).status).toBe(404);
      expect((await post(path, send)).status).toBe(200);
      expect(pending).toBe(false);
      expect(calls.filter((c) => c.op === 'projected')).toEqual([
        {
          op: 'projected',
          payload: {
            conversation_id: view.conversation_id,
            generation_id: view.generation_id,
            generation_created_at: view.generation_created_at,
          },
        },
      ]);
      expect((await post(path, send)).status).toBe(200);
      expect(calls.filter((c) => c.op === 'projected')).toHaveLength(1);
      expect(await mongoose.models.Message.countDocuments(owner)).toBe(
        replay === 'settled' ? 2 : 1,
      );
      await mongoose.models.Conversation.deleteOne(owner);
      expect((await post(path, send)).status).toBe(404);
      expect(await mongoose.models.Conversation.exists(owner)).toBeNull();
    },
  );

  it('rejects a different first turn or model before any projection writes', async () => {
    for (const snapshot of [
      { ...view, model: 'different' },
      { ...view, generation_id: randomUUID() },
      { ...view, generation_created_at: view.generation_created_at + 1 },
      { ...view, conversation_id: randomUUID() },
      { ...view, assistant: { message_id: randomUUID(), text: '' } },
      { ...view, user: { ...view.user, text: 'changed' } },
      { ...view, user: { ...view.user, parent_message_id: randomUUID() } },
    ]) {
      historyOverride = {
        snapshot,
        anchor_pending: true,
        messages: [{ ...snapshot.user, role: 'user' }],
      };
      expect((await post(path, send)).status).toBe(503);
    }
    expect(
      await mongoose.models.Conversation.exists({ conversationId: view.conversation_id }),
    ).toBeNull();
    expect(calls.some((c) => c.op === 'projected')).toBe(false);
  });

  it('keeps ambiguous ACKs and removes an allocation only for a proven deletion', async () => {
    const owner = { conversationId: view.conversation_id };
    ackFailure = [504, 'private'];
    expect((await post(path, send)).status).toBe(504);
    expect(await mongoose.models.Conversation.exists(owner)).not.toBeNull();
    state = 'resumed';
    ackFailure = [410, 'private'];
    expect((await post(path, send)).status).toBe(410);
    expect(await mongoose.models.Message.countDocuments(owner)).toBe(1);
    ackFailure = [410, 'CHAT_DELETED'];
    expect((await post(path, send)).status).toBe(410);
    expect(await mongoose.models.Conversation.exists(owner)).toBeNull();
    expect(await mongoose.models.Message.countDocuments(owner)).toBe(0);
  });

  it('does not materialize a newer generation during a settled retry or a previous response with the same epoch', async () => {
    expect((await post(path, send)).status).toBe(200);
    await (await get(stream())).text();
    const parent = view.assistant.message_id;
    next('Follow up', parent);
    const stale = {
      ...send,
      conversationId: view.conversation_id,
      parentMessageId: parent,
      clientRequestId: 'retry-2',
      text: view.user.text,
    };
    state = 'settled';
    startOverride = ref();
    for (const offset of [1, 0]) {
      const previous = view.generation_created_at;
      view = {
        ...view,
        generation_id: randomUUID(),
        generation_created_at: previous + offset,
        status: 'completed',
        public_seq: 1,
        user: { ...view.user, message_id: randomUUID() },
        assistant: { message_id: randomUUID(), text: 'Do not project' },
      };
      expect((await post(path, stale)).status).toBe(409);
      expect(
        await mongoose.models.Message.countDocuments({ conversationId: view.conversation_id }),
      ).toBe(2);
      view = { ...view, generation_created_at: previous };
    }
  });

  it('reports a concurrently settled stop without replacing the reviewed answer', async () => {
    expect((await post(path, send)).status).toBe(200);
    settleOnAbort = true;
    const result = await post('/abort', {
      conversationId: view.conversation_id,
      generationCreatedAt: view.generation_created_at,
    });
    expect(await result.json()).toMatchObject({
      settled: true,
      success: false,
      streamId: view.conversation_id,
    });
    expect(
      await mongoose.models.Message.findOne({ messageId: view.assistant.message_id }),
    ).toMatchObject({ text: 'Reviewed', unfinished: false });
  });

  it.each(['failed', 'interrupted'] as const)(
    'pins the empty %s parent to its authorized current generation',
    async (outcome) => {
      expect((await post(path, send)).status).toBe(200);
      state = 'settled';
      view = { ...view, status: outcome, public_seq: 1 };
      const url = origin + '/messages/' + view.conversation_id;
      const history = await fetch(url);
      const rows = await history.json();
      expect(rows).toHaveLength(2);
      expect(rows[1]).toMatchObject({
        messageId: view.assistant.message_id,
        parentMessageId: view.user.message_id,
        text: '',
        error: outcome === 'failed',
        unfinished: true,
        finish_reason: outcome === 'failed' ? 'error' : 'abort',
      });
      const follow = {
        ...send,
        conversationId: view.conversation_id,
        parentMessageId: view.assistant.message_id,
        clientRequestId: 'after-stop',
        text: 'Try a different task',
      };
      const epoch = view.generation_created_at;
      const previous = view;
      expect(
        (await post(path, { ...follow, expectedPredecessorCreatedAt: epoch - 1 })).status,
      ).toBe(409);
      const blocked = [
        { ...view, status: outcome === 'interrupted' ? 'failed' : 'interrupted' },
        { ...view, user: { ...view.user, message_id: randomUUID() } },
        { ...view, assistant: { ...view.assistant, message_id: randomUUID() } },
        { ...view, model: 'other' },
      ];
      for (const snapshot of blocked) {
        historyOverride = {
          snapshot,
          anchor_pending: false,
          messages: [{ ...snapshot.user, role: 'user' }],
        };
        expect((await post(path, follow)).status).toBe(409);
      }
      const question = { role: 'user', ...previous.user };
      const placeholder = {
        ...previous.assistant,
        role: 'assistant',
        status: outcome,
        model_id: view.model,
        parent_message_id: view.user.message_id,
      };
      for (const messages of [
        [question],
        [question, { ...placeholder, text: 'unapproved' }],
        [question, { ...placeholder, status: 'completed' }],
      ]) {
        historyOverride = { messages, snapshot: previous, anchor_pending: false };
        expect((await fetch(url)).status).toBe(503);
        expect((await post(path, follow)).status).toBe(503);
      }
      historyOverride = undefined;
      const filter = { messageId: view.assistant.message_id };
      await mongoose.models.Message.collection.updateOne(filter, {
        $set: { content: [{ type: 'text', text: 'unapproved' }] },
      });
      expect((await post(path, follow)).status).toBe(409);
      await mongoose.models.Message.collection.updateOne(filter, { $set: { content: [] } });
      expect(calls.filter((call) => call.op === 'start')).toHaveLength(1);
      next(follow.text, follow.parentMessageId);
      startOverride = ref();
      const following = view;
      view = previous;
      expect((await post(path, follow)).status).toBe(200);
      expect(calls[calls.length - 1]).toMatchObject({
        op: 'start',
        payload: {
          expected_predecessor_created_at: epoch,
          turn: {
            operation: 'send',
            text: follow.text,
            parent: { message_id: follow.parentMessageId, revision: 1 },
          },
        },
      });
      view = following;
      historyOverride = {
        messages: [question, placeholder, { ...following.user, role: 'user' }],
        snapshot: following,
        anchor_pending: false,
      };
      expect(await (await fetch(url)).json()).toHaveLength(3);
      expect((await post(path, { ...follow, clientRequestId: 'branch' })).status).toBe(409);
      expect(calls.filter((call) => call.op === 'start')).toHaveLength(2);

      // Only the original clock in MT history can recover a lost acknowledgement.
      const marker = { ...placeholder, placeholder_created_at: epoch };
      historyOverride = {
        messages: [question, marker, marker, { ...following.user, role: 'user' }],
        snapshot: following,
        anchor_pending: false,
      };
      expect((await post(path, follow)).status).toBe(503);
      historyOverride = {
        messages: [question, marker, { ...following.user, role: 'user' }],
        snapshot: following,
        anchor_pending: false,
      };
      const read = await (await fetch(url)).json();
      expect(read[1]).not.toHaveProperty('placeholder_created_at');
      const stored = await mongoose.models.Message.collection.findOne(filter);
      expect(stored).not.toHaveProperty('placeholder_created_at');
      expect(
        (await post(path, { ...follow, expectedPredecessorCreatedAt: epoch + 1 })).status,
      ).toBe(409);
      expect(calls.filter((call) => call.op === 'start')).toHaveLength(2);
      startOverride = { ...ref(), state: 'resumed' };
      expect((await post(path, follow)).status).toBe(200);
      expect((await post(path, { ...follow, expectedPredecessorCreatedAt: epoch })).status).toBe(
        200,
      );
      const starts = calls.filter((call) => call.op === 'start');
      expect(starts).toHaveLength(4);
      expect(starts[2].payload).toEqual(starts[1].payload);
      expect(starts[3].payload).toEqual(starts[1].payload);
      conflict = 'GENERATION_PREDECESSOR_MISMATCH';
      expect((await post(path, { ...follow, clientRequestId: 'branch' })).status).toBe(409);
      const retry = calls.filter((call) => call.op === 'start');
      expect(retry).toHaveLength(5);
      expect(retry[4].payload).toMatchObject({
        expected_predecessor_created_at: epoch,
        client_request_id: 'branch',
      });
    },
  );

  it('projects only known activity and text events once in sequence', async () => {
    expect((await post(path, send)).status).toBe(200);
    const generation_id = view.generation_id;
    const activity = { type: 'activity', generation_id, label: 'reviewing', public_seq: 1 };
    const delta = { type: 'delta', generation_id, text: 'Public fragment', public_seq: 2 };
    wire = [view, activity, activity, delta, delta, { ...final('Reviewed'), public_seq: 3 }];
    const output = await (await get(stream())).text();
    expect(output.match(/Public fragment/g)).toHaveLength(1);
    expect(output.match(/Reviewing/g)).toHaveLength(1);
    expect(output.match(/"final":true/g)).toHaveLength(1);
    expect(
      await mongoose.models.Message.findOne({ messageId: view.assistant.message_id }),
    ).toMatchObject({ text: 'Reviewed' });
  });

  it('rejects unknown frames, cross-generation views and unsupported controls without leaking raw errors', async () => {
    expect((await post(path, send)).status).toBe(200);
    for (const extra of [
      { reasoning: 'private' },
      { generation_id: randomUUID() },
      { model: 'other' },
      { user: { ...view.user, message_id: randomUUID() } },
      { user: { ...view.user, text: 'private' } },
      { type: 'unknown' },
    ]) {
      wire = [{ ...view, ...extra }];
      const response = await get(stream());
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('private');
    }
    expect((await post('/resume', {})).status).toBe(409);
    expect((await post('/steer', {})).status).toBe(409);
    expect((await post('/agents', send)).status).toBe(409);
  });

  it('uses MT history for all reads and exports, repairs a missed terminal, and omits other Mongo fields', async () => {
    expect((await post(path, send)).status).toBe(200);
    view = {
      ...view,
      status: 'completed',
      public_seq: 1,
      assistant: { ...view.assistant, text: 'Reviewed' },
    };
    const list = origin + '/messages/' + view.conversation_id;
    const read = await fetch(list);
    expect(read.status).toBe(200);
    const rows = await read.json();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({
      text: 'Reviewed',
      messageId: view.assistant.message_id,
      parentMessageId: view.user.message_id,
    });
    const filter = { messageId: view.assistant.message_id };
    await mongoose.models.Message.collection.updateOne(filter, {
      $set: { content: [{ type: 'text', text: 'private' }], files: [{ filepath: 'private' }] },
    });
    expect(await (await fetch(list)).json()).toEqual(rows);
    expect(await (await fetch(list + '/' + view.assistant.message_id)).json()).toEqual([rows[1]]);
    expect(
      await (await fetch(origin + '/messages?conversationId=' + view.conversation_id)).json(),
    ).toEqual({ messages: rows, nextCursor: null });
    expect(calls.filter((call) => call.op === 'history')).toHaveLength(5);
    denied = true;
    const deniedRead = await fetch(list);
    expect(deniedRead.status).toBe(403);
    expect(await deniedRead.text()).not.toMatch(/Reviewed|private/);
    denied = false;
    denyStatus = replaceStatus = 0;
    oversize = false;
    await mongoose.models.Message.collection.updateOne(filter, { $set: { text: 'private' } });
    expect((await fetch(list)).status).toBe(503);
    expect((await mongoose.models.Message.findOne(filter)).text).toBe('private');
  });

  it('requires matching node identity and ownership, including when a message id is occupied', async () => {
    expect((await post(path, send)).status).toBe(200);
    const list = origin + '/messages/' + view.conversation_id;
    for (const messages of [
      [],
      [{ ...view.user, role: 'user', text: 'private' }],
      [{ ...view.user, role: 'user', tool: 'private' }],
    ]) {
      historyOverride = { snapshot: view, messages, anchor_pending: false };
      expect((await fetch(list)).status).toBe(503);
    }
    historyOverride = undefined;
    expect(
      (await mongoose.models.Message.deleteOne({ messageId: view.user.message_id })).deletedCount,
    ).toBe(1);
    await mongoose.models.Message.collection.insertOne({
      messageId: view.user.message_id,
      conversationId: view.conversation_id,
      user: 'other',
      text: 'private',
    });
    expect((await fetch(list)).status).toBe(503);
    expect(await mongoose.models.Message.countDocuments({ messageId: view.user.message_id })).toBe(
      1,
    );
  });

  it('fences propagation, bulk deletion and direct mutations and accepts only owner tombstones', async () => {
    expect((await post(path, send)).status).toBe(200);
    const conversationId = view.conversation_id;
    const erase = (suffix: string, arg: object) =>
      fetch(origin + '/convos' + suffix, {
        method: 'DELETE',
        body: JSON.stringify({ arg }),
        headers: { 'Content-Type': 'application/json' },
      });
    for (const path of ['/messages?search=query', '/convos?search=q']) {
      expect((await fetch(origin + path)).status).toBe(409);
    }
    for (const path of [
      '/messages/' + conversationId,
      '/convos/fork',
      '/convos/duplicate',
      '/convos/import',
    ]) {
      expect((await fetch(origin + path, { method: 'POST' })).status).toBe(409);
    }
    expect((await erase('', {})).status).toBe(409);
    expect((await erase('/all', { conversationId })).status).toBe(409);
    expect((await erase('', { conversationId: randomUUID() })).status).toBe(404);
    expect(calls.some((c) => c.op === 'delete')).toBe(false);
    denied = true;
    expect((await erase('', { conversationId })).status).toBe(403);
    denied = false;
    denyStatus = replaceStatus = 0;
    oversize = false;
    expect(
      await (await erase('', { conversationId, endpoint: 'other', thread_id: 'private' })).json(),
    ).toEqual({ arg: { conversationId } });
    expect(calls[calls.length - 1]).toEqual({
      op: 'delete',
      payload: { conversation_id: conversationId },
    });
  });
});
