import { Socket } from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { EmployeeSessions } from '../employeeSession';
import { createEmployeeSessions } from '../employeeSession';
import { createMessageDecision } from './messageDecision';

type Host = NonNullable<Parameters<typeof createMessageDecision>[0]>;
type Submission = Parameters<Host['submitMessage']>[0];

const path = '/api/v1/integrations/librechat/chat/delete';
const app = { token: 'fixture' };
beforeEach(() => {
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network'));
});
afterEach(() => {
  jest.restoreAllMocks();
});

// Exercise the real single-use publisher without opening a socket or a database.
async function claim(sessions: EmployeeSessions, receipt: string, requestHash: string) {
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.url = '/employee-session';
  req.headers['content-type'] = 'application/json';
  req.push(Buffer.from(JSON.stringify({ op: 'claim', receipt, requestHash })));
  req.push(null);
  const res = new ServerResponse(req);
  const end = jest.spyOn(res, 'end').mockReturnValue(res);
  await sessions.serve(req, res);
  const data = end.mock.calls[0][0];
  if (typeof data !== 'string') throw new Error('missing reply');
  return JSON.parse(data);
}

function setup() {
  const login = {
    appUserId: 'member',
    familyId: 'login',
    tenantId: 'tenant',
    openidIssuer: 'https://issuer.invalid',
    openidSubject: 'member-subject',
    lifecycleRevision: 1,
    credentialGeneration: 1,
  };
  const getConfig = async () => ({ enabled: true, applicationId: 'app' });
  const family = { assertRequestCurrent: jest.fn(async () => ({ ...login })) };
  const find = jest.fn(async () => ({
    ...login,
    applicationId: 'app',
    status: 'live' as const,
    absoluteExpiresAt: new Date(Date.now() + 300000),
  }));
  const sessions = createEmployeeSessions({ family, getConfig, find, socketPath: 'unused' });
  if (!sessions) throw new Error('missing sessions');
  const owner = {
    site: 'example',
    applicationId: 'app',
    tenantId: login.tenantId,
    appUserId: login.appUserId,
    familyId: login.familyId,
    openidIssuer: login.openidIssuer,
    openidSubject: login.openidSubject,
    lifecycleRevision: login.lifecycleRevision,
  };
  const req = { user: { id: owner.appUserId }, body: { confirmed: true } };
  const position = {
    operation_id: randomUUID(),
    conversation_id: randomUUID(),
    generation_id: randomUUID(),
    generation_created_at: 12,
    message_id: randomUUID(),
    revision: 1,
  };
  const head = { current_generation_id: randomUUID(), current_generation_created_at: 16 };
  const original = { ...position, ...head };
  const command = { action: 'delete_message', confirmed: true, ...position };
  const body = JSON.stringify(command, null, 1);
  const record = { ...head, owner, body };
  const readConfirmation = jest.fn<
    ReturnType<Host['readConfirmation']>,
    Parameters<Host['readConfirmation']>
  >(async () => record);
  const publisher = sessions;
  async function receive(request: Submission, expectedToken = app.token) {
    const requestHash = createHash('sha256')
      .update(['v1', 'POST', path, expectedToken, body].join('\n'))
      .digest('hex');
    const receipt = request.headers['X-MT-Employee-Receipt'];
    const result = await claim(publisher, receipt, requestHash);
    expect(result).toMatchObject({
      ok: true,
      online: true,
      binding: { ...loginBinding(), requestHash },
    });
    expect(await claim(publisher, receipt, requestHash)).toEqual({ ok: false });
    return { removed: true };
  }
  function loginBinding() {
    const { site: _site, ...binding } = owner;
    return binding;
  }
  const submitMessage = jest.fn<Promise<unknown>, [Submission]>(receive);
  const employeeAppContext = jest.fn<ReturnType<Host['employeeAppContext']>, []>(() => app);
  const host = {
    site: owner.site,
    sessions,
    family,
    getConfig,
    employeeAppContext,
    readConfirmation,
    submitMessage,
  };
  const decide = createMessageDecision(host);
  if (!decide) throw new Error('not installed');
  const controller = new AbortController();
  const run = () => decide(req, original, controller.signal);
  return {
    host,
    owner,
    req,
    login,
    controller,
    body,
    record,
    original,
    command,
    find,
    receive,
    submitMessage,
    readConfirmation,
    run,
    open: jest.spyOn(sessions, 'open'),
  };
}

it('requires explicit wiring and a separate decision, never a browser assertion', async () => {
  const f = setup();
  expect(createMessageDecision()).toBeUndefined();
  expect(createMessageDecision({ ...f.host, site: '' })).toBeUndefined();
  f.readConfirmation.mockResolvedValue(null);
  await expect(f.run()).rejects.toMatchObject({ status: 503 });
  expect(f.readConfirmation).toHaveBeenCalledWith(f.owner, f.original.operation_id);
  expect(f.open).not.toHaveBeenCalled();
  expect(f.submitMessage).not.toHaveBeenCalled();
});

it('requires an injected context reader at installation', () => {
  const f = setup();
  Reflect.deleteProperty(f.host, 'employeeAppContext');
  expect(createMessageDecision(f.host)).toBeUndefined();
});

it.each([null, { token: '' }])(
  'refuses a missing injected context or token %#',
  async (context) => {
    const f = setup();
    f.host.employeeAppContext.mockReturnValueOnce(context);
    await expect(f.run()).rejects.toMatchObject({ status: 403, code: 'CHAT_ACCESS_DENIED' });
    expect(f.host.employeeAppContext).toHaveBeenCalledTimes(1);
    expect(f.open).not.toHaveBeenCalled();
    expect(f.submitMessage).not.toHaveBeenCalled();
  },
);

it('withholds injected context errors', async () => {
  const f = setup();
  f.host.employeeAppContext.mockImplementationOnce(() => {
    throw new Error('private details');
  });
  await expect(f.run()).rejects.toMatchObject({ status: 503, message: 'CHAT_UNAVAILABLE' });
  expect(f.host.employeeAppContext).toHaveBeenCalledTimes(1);
  expect(f.open).not.toHaveBeenCalled();
  expect(f.submitMessage).not.toHaveBeenCalled();
});

it('delivers only a verified private result and preserves the exact branch bytes', async () => {
  const f = setup();
  await expect(f.run()).resolves.toEqual({ removed: true });
  expect(f.submitMessage).toHaveBeenCalledTimes(1);
  const sent = f.submitMessage.mock.calls[0][0];
  expect(sent).toMatchObject({
    method: 'POST',
    path,
    body: f.body,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + app.token },
  });
  expect(f.open).toHaveBeenCalledWith(f.req, path, app.token, f.body, sent.signal);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(await (await f.open.mock.results[0].value).mayDeliver()).toBe(false);
});

it.each([
  'site',
  'appUserId',
  'tenantId',
  'familyId',
  'applicationId',
  'openidSubject',
  'openidIssuer',
  'lifecycleRevision',
] as const)('rejects a mismatched %s', async (field) => {
  const f = setup();
  Object.assign(f.owner, { [field]: field === 'lifecycleRevision' ? 2 : 'other' });
  await expect(f.run()).rejects.toMatchObject({ status: 403 });
  expect(f.open).not.toHaveBeenCalled();
  expect(f.submitMessage).not.toHaveBeenCalled();
});

it.each([
  'operation_id',
  'conversation_id',
  'generation_id',
  'generation_created_at',
  'message_id',
  'revision',
  'current_generation_id',
  'current_generation_created_at',
] as const)('does not substitute %s', async (field) => {
  const f = setup();
  Object.assign(f.original, { [field]: typeof f.original[field] === 'string' ? randomUUID() : 8 });
  await expect(f.run()).rejects.toMatchObject({ status: 403 });
  expect(f.open).not.toHaveBeenCalled();
  expect(f.submitMessage).not.toHaveBeenCalled();
});

it.each([
  { action: 'remove' },
  { action: 'delete' },
  { action: 'lookup' },
  { confirmed: false },
  { confirmed: 'true' },
  { diagnostic: 'extra' },
  { revision: 0 },
  { revision: 2147483648 },
  { generation_created_at: -1 },
  { message_id: '00000000-0000-0000-0000-000000000000' },
])('rejects an unrelated or malformed stored command %#', async (change) => {
  const f = setup();
  f.record.body = JSON.stringify({ ...f.command, ...change });
  await expect(f.run()).rejects.toThrow();
  expect(f.submitMessage).not.toHaveBeenCalled();
});

it('rejects repeated fields even if JSON.parse would return matching data', async () => {
  const f = setup();
  f.record.body = f.body.replace('{', '{"confirmed":false,');
  await expect(f.run()).rejects.toThrow();
  expect(f.open).not.toHaveBeenCalled();
});

it('rejects loss of the independent record after opening the connection', async () => {
  const f = setup();
  f.readConfirmation.mockResolvedValueOnce(f.record).mockResolvedValue(null);
  await expect(f.run()).rejects.toMatchObject({ status: 503 });
  expect(f.submitMessage).not.toHaveBeenCalled();
});

it('requires a live claimed receipt even for a positive reply', async () => {
  const f = setup();
  f.submitMessage.mockResolvedValue({ removed: true });
  await expect(f.run()).rejects.toMatchObject({ status: 403 });
});

it.each([true, { ok: true }, { removed: 1 }, { removed: 'true' }, { removed: true, extra: 1 }])(
  'rejects ambiguous success %#',
  async (value) => {
    const f = setup();
    f.submitMessage.mockImplementation(async (request) => {
      await f.receive(request);
      return value;
    });
    await expect(f.run()).rejects.toMatchObject({ status: 503 });
  },
);

it.each(['abort', 'logout', 'changed head', 'changed body', 'changed family'])(
  'withholds a late receipt on %s',
  async (event) => {
    const f = setup();
    f.submitMessage.mockImplementation(async (request) => {
      const result = await f.receive(request);
      if (event === 'abort') f.controller.abort();
      if (event === 'logout') f.find.mockRejectedValue(new Error('private details'));
      if (event === 'changed head') f.record.current_generation_id = randomUUID();
      if (event === 'changed body') f.record.body = JSON.stringify(f.command);
      if (event === 'changed family') f.login.familyId = 'other';
      return result;
    });
    await expect(f.run()).rejects.toThrow(/^CHAT_(ACCESS_DENIED|UNAVAILABLE)$/);
    expect(f.submitMessage).toHaveBeenCalledTimes(1);
  },
);

it('rechecks injected context on explicit same-key retry after losing a result', async () => {
  const f = setup();
  expect(f.host.employeeAppContext).not.toHaveBeenCalled();
  f.submitMessage.mockImplementationOnce(async (request) => {
    await f.receive(request);
    throw new Error('private details');
  });
  await expect(f.run()).rejects.toThrow(/^CHAT_UNAVAILABLE$/);
  expect(f.submitMessage).toHaveBeenCalledTimes(1);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  const next = 'next-fixture';
  f.host.employeeAppContext.mockReturnValueOnce({ token: next });
  f.submitMessage.mockImplementationOnce((request) => f.receive(request, next));
  await expect(f.run()).resolves.toEqual({ removed: true });
  expect(f.host.employeeAppContext).toHaveBeenCalledTimes(2);
  expect(f.open.mock.calls.map(([, , token]) => token)).toEqual([app.token, next]);
  const [sent, retry] = f.submitMessage.mock.calls.map(([r]) => r);
  expect(sent.headers.Authorization).toBe('Bearer ' + app.token);
  expect(retry.headers.Authorization).toBe('Bearer ' + next);
  expect(sent.body).toBe(retry.body);
  expect(sent.headers['X-MT-Employee-Receipt']).not.toBe(retry.headers['X-MT-Employee-Receipt']);
});

it.each(['1.0', '1e0', '1.00000000000000001'])(
  'keeps the integer revision wire type for %s',
  async (literal) => {
    const f = setup();
    f.record.body = f.body.replace('"revision": 1', '"revision": ' + literal);
    await expect(f.run()).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled();
    expect(f.submitMessage).not.toHaveBeenCalled();
  },
);

it('does not trust a bare boolean returned by a confirmation provider', async () => {
  const f = setup();
  f.readConfirmation.mockResolvedValue(JSON.parse('true'));
  await expect(f.run()).rejects.toThrow();
  expect(f.open).not.toHaveBeenCalled();
});

it('rejects a substituted requester before looking up a confirmation', async () => {
  const f = setup();
  f.req.user.id = 'elsewhere';
  await expect(f.run()).rejects.toMatchObject({ status: 403 });
  expect(f.readConfirmation).not.toHaveBeenCalled();
  expect(f.submitMessage).not.toHaveBeenCalled();
});
