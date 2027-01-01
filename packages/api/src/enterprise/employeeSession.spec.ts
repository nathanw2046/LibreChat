import mongoose from 'mongoose';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels, getTenantId, getUserId } from '@librechat/data-schemas';
import type { OpenIDFamilyStorage } from '@librechat/data-schemas';
import type { Request, Response } from 'express';
import type { Server } from 'node:http';
import type { EmployeeSessions } from './employeeSession';
import type { EmployeeFileStore } from './employeeFiles';
import { startPublisherSocket } from '~/api/server/services/MetacticPublisher';
import { createOpenIDFamilyService } from '../auth/openid/family';
import { createEmployeeSessions } from './employeeSession';
import { employeeFileVersion } from './employeeFiles';
import { employeeAppHandler } from './employeeApp';
import { enterpriseAccess } from './access';

const identity = {
  familyId: 'family',
  lifecycleRevision: 1,
  applicationId: 'lc',
  appUserId: 'member',
  openidSubject: 'human',
  openidIssuer: 'https://cd.invalid',
  tenantId: 'team',
};
const key = {
  appUserId: identity.appUserId,
  tenantId: identity.tenantId,
  applicationId: identity.applicationId,
  familyId: identity.familyId,
};
const token = 'fixture-access';
const id = '10000000-0000-4000-8000-000000000000';
const hash = (pathname: string, body: string) =>
  createHash('sha256').update(['v1', 'POST', pathname, token, body].join('\n')).digest('hex');
const nonce = () => randomBytes(32).toString('base64url');
const rejected = { status: 200, data: { ok: false } };
const unavailable = { status: 503, data: { ok: false } };

function context(principal = identity) {
  const req = Object.assign(new EventEmitter(), {
    method: 'POST',
    headers: { 'x-mt-employee-receipt': 'browser-forgery' },
    params: { id, ticketId: 'approval-fixture' },
    session: { openidTokens: { ...principal } },
    user: {
      id: principal.appUserId,
      openidId: principal.openidSubject,
      openidIssuer: principal.openidIssuer,
      tenantId: principal.tenantId,
      provider: 'openid',
    },
    body: {},
  }) as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    set: jest.fn(),
    json: jest.fn(),
    sendStatus: jest.fn(),
    status: jest.fn().mockReturnThis(),
  }) as unknown as Response;
  return { req, res };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

describe('employee session proofs over the private publisher socket', () => {
  let directory: string, socketPath: string, mongo: MongoMemoryServer, publisher: Server;
  let db: OpenIDFamilyStorage;
  let family: ReturnType<typeof createOpenIDFamilyService>;
  let sessions: EmployeeSessions;
  let lifetime: Date;
  const config = { enabled: true, applicationId: 'lc' };
  const find = jest.fn<ReturnType<OpenIDFamilyStorage['findOpenIDFamily']>, [typeof key]>();
  const getConfig = async () => config;

  function service(
    files?: EmployeeFileStore,
    sources?: NonNullable<Parameters<typeof createEmployeeSessions>[0]['sources']>,
  ) {
    family = createOpenIDFamilyService({
      db,
      getConfig,
      getJwtRefreshSecret: () => 'fixture-only',
      getSessionLifetimeMs: () => 300_000,
      encrypt: async () => {
        throw new Error('no credential exchange');
      },
      decrypt: async () =>
        JSON.stringify({
          accessToken: token,
          refreshToken: 'fixture-refresh',
          refreshTokenHistory: [],
          lastRefreshedAt: Date.now(),
        }),
    });
    const next = createEmployeeSessions({ socketPath, getConfig, family, find, files, sources });
    if (!next) throw new Error('missing publisher socket');
    return next;
  }

  beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), { autoIndex: false });
    createModels(mongoose);
    db = createMethods(mongoose);
    directory = await mkdtemp(join(tmpdir(), 'lc-employee-'));
    socketPath = join(directory, 'publisher.sock');
    if (process.getuid?.() === 0) jest.spyOn(process, 'getuid').mockReturnValue(1000);
    const reload = async () => ({ cleared: true, loaded: { ok: true }, broadcast: 'local' });
    publisher = await startPublisherSocket(socketPath, reload, {
      employeeSession: (...args: Parameters<EmployeeSessions['serve']>) => sessions.serve(...args),
      configPath: join(directory, 'nonexistent.yaml'),
      toolEnvPath: join(directory, 'nonexistent.json'),
    });
  }, 30000);
  afterAll(async () => {
    if (publisher) await new Promise<void>((resolve) => publisher.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
    await mongoose.disconnect();
    await mongo?.stop();
  });
  function seed(principal: typeof identity) {
    return db.createOpenIDFamily({
      ...principal,
      credentialGrantRef: 'grant',
      refreshTokenHashes: ['hash'],
      status: 'live',
      recordVersion: 1,
      currentCredentialGeneration: 1,
      encryptedActiveCredential: 'private-record',
      acceptedBearers: [],
      absoluteExpiresAt: lifetime,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  beforeEach(async () => {
    config.enabled = true;
    config.applicationId = identity.applicationId;
    find.mockReset().mockImplementation(db.findOpenIDFamily);
    sessions = service();
    await mongoose.models.OpenIDFamily.deleteMany({});
    lifetime = new Date(Date.now() + 120000);
    await seed(identity);
    jest
      .spyOn(enterpriseAccess, 'employeeAppContext')
      .mockReturnValue({ origin: 'https://mt.invalid', token });
  });

  function post(input: unknown, path = '/employee-session', method = 'POST') {
    return new Promise<{ status: number | undefined; data: { ok: boolean; binding?: object } }>(
      (resolve, reject) => {
        const req = request(
          { socketPath, path, method, headers: { 'Content-Type': 'application/json' } },
          (res) => {
            let raw = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => {
              raw += chunk;
            });
            res.on('end', () => {
              try {
                resolve({ status: res.statusCode, data: JSON.parse(raw) });
              } catch (error) {
                reject(error);
              }
            });
          },
        );
        req.on('error', reject);
        req.end(typeof input === 'string' ? input : JSON.stringify(input));
      },
    );
  }

  it.each(['messages', 'approvals'] as const)(
    'claims one %s request and loses write authority on transport close',
    async (operation) => {
      const { req, res } = context();
      req.body =
        operation === 'messages'
          ? { text: '考核', request_id: id, binding: identity, employee_session_protocol: 2 }
          : { decision: 'approve', note: '确认' };
      const entered = gate(),
        finish = gate();
      const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        entered.release();
        await finish.wait;
        return new globalThis.Response('{}');
      });
      const turn = employeeAppHandler(operation, sessions)(req, res);
      try {
        await entered.wait;
        const [url, options] = fetch.mock.calls[0];
        const receipt = new Headers(options?.headers).get('X-MT-Employee-Receipt');
        expect(receipt).toMatch(/^[\w-]{43}$/);
        const body = String(options?.body);
        expect(JSON.parse(body)).toEqual({
          ...(operation === 'messages'
            ? { text: '考核', request_id: id }
            : { decision: 'approve', note: '确认' }),
          employee_session_protocol: 1,
        });
        const requestHash = hash(new URL(String(url)).pathname, body);
        const claim = { op: 'claim', receipt, requestHash };
        const results = await Promise.all([post(claim), post(claim)]);
        expect(results.filter((r) => !r.data.ok)).toEqual([rejected]);
        const response = results.find((r) => r.data.ok);
        expect(response).toEqual({
          status: 200,
          data: {
            ok: true,
            online: true,
            binding: {
              ...identity,
              connectionId: expect.stringMatching(/^[\w-]{43}$/),
              requestHash,
              expiresAtMs: lifetime.getTime(),
            },
          },
        });
        expect(JSON.stringify(response)).not.toContain(receipt);
        const check = { op: 'check', binding: response?.data.binding };
        expect(await post(check)).toEqual({ status: 200, data: { ok: true, online: true } });
        expect(
          await post({ ...check, binding: { ...check.binding, requestHash: 'a'.repeat(64) } }),
        ).toEqual(rejected);
        await mongoose.models.OpenIDFamily.updateOne(key, {
          $inc: { currentCredentialGeneration: 1, recordVersion: 1 },
        });
        expect(await post(check)).toEqual({ status: 200, data: { ok: true, online: true } });
        if (operation === 'messages') res.emit('close');
        else req.emit('aborted');
        expect(options?.signal?.aborted).toBe(true);
        expect(await post(check)).toEqual({ status: 200, data: { ok: true, online: false } });
        sessions = service();
        expect(await post(check)).toEqual({ status: 200, data: { ok: true, online: false } });
        for (const prop of Object.keys(identity)) {
          const value = prop === 'lifecycleRevision' ? 2 : 'different';
          expect(await post({ ...check, binding: { ...check.binding, [prop]: value } })).toEqual(
            rejected,
          );
        }
        find.mockRejectedValueOnce(new Error('private-record'));
        expect(await post(check)).toEqual(unavailable);
        await family.retireRequest({ req, user: req.user });
        expect(await db.findOpenIDFamily(key)).toMatchObject({
          lifecycleRevision: 2,
          status: 'retired',
          retiredReason: 'local_logout',
        });
        expect(await post(check)).toEqual(rejected);
      } finally {
        finish.release();
        await turn;
      }
      expect(res.json).not.toHaveBeenCalled();
      expect(res.listenerCount('close')).toBe(0);
      expect(req.listenerCount('aborted')).toBe(0);
    },
  );

  it.each(['messages', 'approvals'] as const)(
    'requires a successful claim for %s delivery without masking upstream failures',
    async (operation) => {
      const fetch = jest.spyOn(globalThis, 'fetch');
      for (const status of [200, 403, 409, 504]) {
        const { req, res } = context();
        req.body = operation === 'messages' ? { text: 'check' } : { decision: 'approve' };
        fetch.mockResolvedValueOnce(new globalThis.Response('{"private":"answer"}', { status }));
        await employeeAppHandler(operation, sessions)(req, res);
        if (status === 200) {
          expect(res.sendStatus).toHaveBeenCalledWith(503);
          expect(res.json).not.toHaveBeenCalled();
        } else {
          expect(res.status).toHaveBeenCalledWith(status);
          expect(res.json).toHaveBeenCalledWith({ error: expect.any(String) });
        }
        expect(res.listenerCount('close')).toBe(0);
        expect(req.listenerCount('aborted')).toBe(0);
      }
    },
  );

  it('withholds a claimed success if its original family retired before delivery', async () => {
    const { req, res } = context();
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const receipt = new Headers(options?.headers).get('X-MT-Employee-Receipt');
      const requestHash = hash(new URL(String(url)).pathname, String(options?.body));
      expect((await post({ op: 'claim', receipt, requestHash })).data.ok).toBe(true);
      await family.retireRequest({ req, user: req.user });
      return new globalThis.Response('{"private":"answer"}');
    });
    await employeeAppHandler('messages', sessions)(req, res);
    expect(res.sendStatus).toHaveBeenCalledWith(503);
    expect(res.json).not.toHaveBeenCalled();
  });

  async function pending() {
    const abort = new AbortController();
    const proof = await sessions.open(context().req, '/turn', token, '{}', abort.signal);
    return {
      abort,
      claim: { op: 'claim', receipt: proof.receipt, requestHash: hash('/turn', '{}') },
    };
  }

  it('intersects native sources with the request on every bound family check', async () => {
    const binding = { ...identity, expiresAtMs: lifetime.getTime() };
    const request = { op: 'checkChatSources', binding, servers: ['a', 'b'] };
    expect(await post(request)).toEqual(rejected);
    let native = ['a', 'other'];
    sessions = service(undefined, async (user) => {
      expect(user.appUserId).toBe(identity.appUserId);
      expect(getTenantId()).toBe(identity.tenantId);
      expect(getUserId()).toBe(identity.appUserId);
      return native;
    });
    expect((await post(request)).data).toEqual({ ok: true, online: false, servers: ['a'] });
    native = [];
    expect((await post(request)).data).toEqual({ ok: true, online: false, servers: [] });
    expect(await post({ ...request, servers: ['a', 'a'] })).toEqual(rejected);
    expect(await post({ ...request, binding: { ...binding, appUserId: 'other' } })).toEqual(
      rejected,
    );
  });

  it('keeps a delegated read offline even with a live connection, across restart and renewal', async () => {
    const { claim, abort } = await pending();
    const { data } = await post(claim);
    const check = { op: 'check', binding: data.binding };
    const binding = { ...identity, expiresAtMs: lifetime.getTime() };
    const read = { op: 'checkRead', binding };
    const offline = { status: 200, data: { ok: true, online: false } };
    expect(await post(check)).toEqual({ status: 200, data: { ok: true, online: true } });
    expect(await post(read)).toEqual(offline);
    find.mockClear();
    for (const extra of [
      data.binding,
      { requestHash: claim.requestHash },
      { connectionId: nonce() },
    ]) {
      expect(await post({ ...read, binding: { ...binding, ...extra } })).toEqual(rejected);
    }
    for (const field of Object.keys(binding)) {
      expect(await post({ ...read, binding: { ...binding, [field]: undefined } })).toEqual(
        rejected,
      );
    }
    expect(await post({ ...read, receipt: claim.receipt })).toEqual(rejected);
    expect(await post({ op: 'check', binding })).toEqual(rejected);
    expect(find).not.toHaveBeenCalled();
    expect(await post(check)).toEqual({ status: 200, data: { ok: true, online: true } });
    abort.abort();
    sessions = service();
    await mongoose.models.OpenIDFamily.updateOne(key, {
      $inc: { currentCredentialGeneration: 1, recordVersion: 1 },
    });
    expect(await post(read)).toEqual(offline);
    for (const prop of Object.keys(identity)) {
      const value = prop === 'lifecycleRevision' ? 2 : 'different';
      expect(await post({ ...read, binding: { ...binding, [prop]: value } })).toEqual(rejected);
    }
    await family.retireRequest({ req: context().req });
    expect(await post(read)).toEqual(rejected);
  });

  it('checks only current owner metadata and reloads bytes under the same live family and file version', async () => {
    const path = '/employee-files';
    const row = {
      file_id: id,
      filename: '原件.pdf',
      type: 'application/pdf',
      bytes: 3,
      _id: 'entry',
      updatedAt: new Date(),
      filepath: '/private/storage',
      source: 'local',
    };
    const version = employeeFileVersion(row).version!;
    const refs = [{ id, version, binary: true }];
    const binding = { ...identity, expiresAtMs: lifetime.getTime() };
    const check = { op: 'checkFiles', binding, files: refs };
    const restore = { ...check, op: 'restoreFiles' };
    const attachment = {
      id,
      version,
      name: row.filename,
      kind: 'text' as const,
      content: 'employee-only',
      raw_base64: 'YWJj',
      mime_type: row.type,
    };
    const getFiles = jest.fn().mockResolvedValue([row]);
    const read = jest.fn().mockResolvedValue({ attachment });
    sessions = service({ getFiles, read });
    expect(await post(check)).toEqual(rejected);
    expect(await post({ ...check, binding: { ...binding, connectionId: nonce() } }, path)).toEqual(
      rejected,
    );
    expect(await post({ ...check, files: [...refs, ...refs] }, path)).toEqual(rejected);
    expect(await post({ ...check, files: [{ ...refs[0], filepath: row.filepath }] }, path)).toEqual(
      rejected,
    );
    expect(getFiles).not.toHaveBeenCalled();
    expect(await post(check, path)).toEqual({ status: 200, data: { ok: true } });
    expect(read).not.toHaveBeenCalled();
    const [filter, , projection, limit, primary] = getFiles.mock.calls[0];
    expect(filter).toMatchObject({
      user: 'member',
      tenantId: 'team',
      context: 'message_attachment',
      file_id: { $in: [id] },
      $and: [
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: expect.any(Date) } }] },
        { $or: [{ expiredAt: null }, { expiredAt: { $gt: expect.any(Date) } }] },
      ],
    });
    expect(projection.text).toBeUndefined();
    expect(projection).toMatchObject({ expiredAt: 1, expiresAt: 1 });
    expect([limit, primary]).toEqual([2, true]);
    for (const field of ['expiresAt', 'expiredAt']) {
      const deadline = Date.now() + 10000;
      getFiles.mockImplementationOnce(async () => {
        jest.spyOn(Date, 'now').mockReturnValue(deadline);
        return [{ ...row, [field]: new Date(deadline) }];
      });
      try {
        expect(await post(check, path)).toEqual(rejected);
      } finally {
        jest.mocked(Date.now).mockRestore();
      }
    }
    expect(await post(restore, path)).toEqual({
      status: 200,
      data: { ok: true, attachments: [attachment] },
    });
    expect(read).toHaveBeenCalledWith(
      { user: { id: 'member', tenantId: 'team' } },
      id,
      12 * 1024 * 1024,
      row,
      true,
    );
    getFiles.mockResolvedValueOnce([{ ...row, updatedAt: new Date(row.updatedAt.getTime() + 1) }]);
    expect(await post(restore, path)).toEqual(rejected);
    expect(read).toHaveBeenCalledTimes(1);
    getFiles.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    expect(await post(restore, path)).toEqual(rejected);
    read.mockImplementationOnce(async () => {
      await family.retireRequest({ req: context().req });
      return { attachment };
    });
    expect(await post(restore, path)).toEqual(rejected);
    expect(await post(check, path)).toEqual(rejected);
  });

  it('checks Mongo owner, tenant, expiration and pinned version even with duplicate public file IDs', async () => {
    const owner = new mongoose.Types.ObjectId();
    const other = new mongoose.Types.ObjectId();
    const owned = {
      _id: new mongoose.Types.ObjectId(),
      user: owner,
      tenantId: 'team',
      context: 'message_attachment',
      file_id: id,
      updatedAt: new Date(),
      filename: 'owned.pdf',
      type: 'application/pdf',
      source: 'local',
      bytes: 32,
    };
    const foreign = { ...owned, _id: new mongoose.Types.ObjectId(), user: other };
    const tenant = { ...owned, _id: new mongoose.Types.ObjectId(), tenantId: 'other-team' };
    const collection = mongoose.models.File.collection;
    await collection.insertMany([owned, foreign, tenant]);
    const appUserId = owner.toHexString();
    await mongoose.models.OpenIDFamily.updateOne(key, { $set: { appUserId } });
    const binding = { ...identity, appUserId, expiresAtMs: lifetime.getTime() };
    const check = (row: typeof owned) =>
      post(
        { op: 'checkFiles', binding, files: [{ id, binary: true, ...employeeFileVersion(row) }] },
        '/employee-files',
      );
    const getFiles = jest.fn().mockImplementation(createMethods(mongoose).getFiles);
    const read = jest.fn();
    const primary = jest.spyOn(mongoose.Query.prototype, 'read');
    sessions = service({ getFiles, read });
    const allowed = { status: 200, data: { ok: true } };
    expect(await check(owned)).toEqual(allowed);
    expect(primary).toHaveBeenCalledWith('primary');
    expect(await check(foreign)).toEqual(rejected);
    expect(await check(tenant)).toEqual(rejected);
    for (const field of ['expiredAt', 'expiresAt']) {
      await collection.updateOne({ _id: owned._id }, { $set: { [field]: new Date(0) } });
      expect(await check(owned)).toEqual(rejected);
      await collection.updateOne({ _id: owned._id }, { $unset: { [field]: 1 } });
      expect(await check(owned)).toEqual(allowed);
    }
    await collection.updateOne(
      { _id: owned._id },
      { $set: { updatedAt: new Date(owned.updatedAt.getTime() + 1) } },
    );
    expect(await check(owned)).toEqual(rejected);
    await collection.deleteMany({ file_id: id });
    expect(await check(owned)).toEqual(rejected);
    expect(read).not.toHaveBeenCalled();
  });

  it('discards a metadata-only check if the family retires during the primary read', async () => {
    const row = {
      _id: 'record',
      file_id: id,
      updatedAt: new Date(),
      filename: 'note.md',
      type: 'text/markdown',
      bytes: 4,
    };
    const getFiles = async () => {
      await family.retireRequest({ req: context().req });
      return [row];
    };
    const read = jest.fn();
    sessions = service({ getFiles, read });
    const check = {
      op: 'checkFiles',
      binding: { ...identity, expiresAtMs: lifetime.getTime() },
      files: [{ id, binary: false, ...employeeFileVersion(row) }],
    };
    expect(await post(check, '/employee-files')).toEqual(rejected);
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects an expired or extended read delegation and fails closed during a refresh', async () => {
    const read = (expiresAtMs: number) =>
      post({ op: 'checkRead', binding: { ...identity, expiresAtMs } });
    expect(await read(Date.now())).toEqual(rejected);
    expect(await read(Date.now() + 300000)).toEqual(rejected);
    expect(find).not.toHaveBeenCalled();
    expect(await read(lifetime.getTime() + 1)).toEqual(rejected);
    find.mockRejectedValueOnce(new Error('private-record'));
    expect(await read(lifetime.getTime())).toEqual(unavailable);
    await db.beginOpenIDFamilyRefresh({
      ...key,
      expectedVersion: 1,
      attempt: { id: 'refresh', ownerId: 'owner', phase: 'uncertain', acquiredAt: new Date() },
    });
    expect(await read(lifetime.getTime())).toEqual(unavailable);
  });

  it('closes a finished turn without affecting another connection in the same family', async () => {
    const { req, res } = context();
    const second = await pending();
    const other = { op: 'check', binding: (await post(second.claim)).data.binding };
    let check: unknown;
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const receipt = new Headers(options?.headers).get('X-MT-Employee-Receipt');
      const requestHash = hash(new URL(String(url)).pathname, String(options?.body));
      const { data } = await post({ op: 'claim', receipt, requestHash });
      check = { op: 'check', binding: data.binding };
      return new globalThis.Response('{"message":"done"}');
    });
    await employeeAppHandler('messages', sessions)(req, res);
    expect(res.json).toHaveBeenCalledWith({ message: 'done' });
    expect(res.listenerCount('close')).toBe(0);
    expect(req.listenerCount('aborted')).toBe(0);
    expect(await post(check)).toEqual({ status: 200, data: { ok: true, online: false } });
    expect(await post(other)).toEqual({ status: 200, data: { ok: true, online: true } });
    find.mockImplementationOnce(async (query) => {
      second.abort.abort();
      return db.findOpenIDFamily(query);
    });
    expect(await post(other)).toEqual({ status: 200, data: { ok: true, online: false } });
  });

  it('bounds simultaneous family checks separately from configuration commands', async () => {
    const { claim, abort } = await pending();
    const check = { op: 'check', binding: (await post(claim)).data.binding };
    const entered = gate(),
      finish = gate();
    let count = 0;
    find.mockImplementation(async (query) => {
      if (++count === 32) entered.release();
      await finish.wait;
      return db.findOpenIDFamily(query);
    });
    const checks = Promise.all(Array.from({ length: 32 }, () => post(check)));
    try {
      await entered.wait;
      expect(await post(check)).toEqual(unavailable);
      expect(await post({}, '/reload')).toMatchObject({ status: 200, data: { ok: true } });
    } finally {
      finish.release();
      abort.abort();
    }
    for (const result of await checks) {
      expect(result).toEqual({ status: 200, data: { ok: true, online: false } });
    }
  });

  it('consumes a mismatched transcript and denies closing before or during the primary read', async () => {
    for (const requestHash of [hash('/other', '{}'), hash('/turn', '{ }'), '1'.repeat(64)]) {
      const { abort, claim } = await pending();
      expect(await post({ ...claim, requestHash })).toEqual(rejected);
      expect(await post(claim)).toEqual(rejected);
      abort.abort();
    }
    const first = await pending();
    first.abort.abort();
    expect(await post(first.claim)).toEqual(rejected);
    const second = await pending();
    find.mockImplementationOnce(async (query) => {
      second.abort.abort();
      return db.findOpenIDFamily(query);
    });
    expect(await post(second.claim)).toEqual(rejected);
  });

  it('rejects expired, retired and uncertain sessions and never emits a bearer or a raw error', async () => {
    const { claim, abort } = await pending();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
    expect(await post(claim)).toEqual(rejected);
    clock.mockRestore();
    abort.abort();
    const first = await pending();
    const second = await pending();
    await db.beginOpenIDFamilyRefresh({
      ...key,
      expectedVersion: 1,
      attempt: { id: 'refresh', ownerId: 'owner', phase: 'uncertain', acquiredAt: new Date() },
    });
    expect(await post(first.claim)).toEqual(unavailable);
    await db.retireOpenIDFamily({ ...key, expectedVersion: 2, reason: 'local_logout' });
    expect(await post(second.claim)).toEqual(rejected);
    first.abort.abort();
    second.abort.abort();
    const { req, res } = context();
    req.body = { text: 'never forwarded' };
    const fetch = jest.spyOn(globalThis, 'fetch');
    await employeeAppHandler('messages', sessions)(req, res);
    expect(fetch).not.toHaveBeenCalled();
    expect(res.sendStatus).toHaveBeenCalledWith(401);
    config.enabled = false;
    await employeeAppHandler('messages', sessions)(req, res);
    expect(res.sendStatus).toHaveBeenLastCalledWith(503);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('restricts the route and payload before reading any family or dispatching a publisher command', async () => {
    const claim = { op: 'claim', receipt: nonce(), requestHash: 'a'.repeat(64) };
    for (const path of ['/employee-session/', '/employee-session?claim', '/employee-session#']) {
      expect((await post(claim, path)).status).toBe(404);
    }
    expect((await post(claim, '/employee-session', 'GET')).status).toBe(404);
    for (const malformed of ['{', '[]', JSON.stringify({ padding: 'X'.repeat(8192) })]) {
      expect(await post(malformed)).toEqual({ status: 422, data: { ok: false } });
    }
    expect(await post({ ...claim, action: 'reload' })).toEqual(rejected);
    expect(
      await post({ op: 'check', binding: { ...identity, requestHash: 'a'.repeat(64) } }),
    ).toEqual(rejected);
    expect(
      await post({
        op: 'check',
        binding: {
          ...identity,
          openidSubject: 'subject\u0085test',
          requestHash: claim.requestHash,
          expiresAtMs: lifetime.getTime(),
          connectionId: nonce(),
        },
      }),
    ).toEqual(rejected);
    expect(find).not.toHaveBeenCalled();
  });

  it('never sends a claim reply exceeding the publisher UTF-8 byte limit', async () => {
    const openidIssuer = 'https://id.invalid/' + '甲'.repeat(2000);
    const openidSubject = '乙'.repeat(512);
    const tenantId = '丙'.repeat(512);
    // A tenant is immutable once the family is created.
    await mongoose.models.OpenIDFamily.deleteOne(key);
    const principal = { ...identity, openidIssuer, openidSubject, tenantId };
    await seed(principal);
    const { req } = context(principal);
    const abort = new AbortController();
    const proof = await sessions.open(req, '/turn', token, '{}', abort.signal);
    try {
      const claim = { op: 'claim', receipt: proof.receipt, requestHash: hash('/turn', '{}') };
      expect(await post(claim)).toEqual(rejected);
      expect(find).toHaveBeenCalledWith({ ...key, tenantId });
    } finally {
      abort.abort();
    }
  });
});
