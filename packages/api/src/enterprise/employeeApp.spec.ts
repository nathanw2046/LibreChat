import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { employeeAppHandler, harnessRunHandler } from './employeeApp';
import { enterpriseAccess } from './access';

function response() {
  return Object.assign(new EventEmitter(), {
    set: jest.fn(),
    json: jest.fn(),
    sendStatus: jest.fn(),
    status: jest.fn().mockReturnThis(),
  }) as unknown as Response;
}
describe('employee application bridge', () => {
  afterEach(() => jest.restoreAllMocks());
  it('hides the application when enterprise integration is absent', async () => {
    jest.spyOn(enterpriseAccess, 'employeeAppContext').mockReturnValue(null);
    const res = response();
    await employeeAppHandler('me')({} as Request, res);
    expect(res.json).toHaveBeenCalledWith({ apps: [] });
  });
  it('forwards only the private turn and the authenticated token to the fixed MT endpoint', async () => {
    jest
      .spyOn(enterpriseAccess, 'employeeAppContext')
      .mockReturnValue({ origin: 'https://mt.example', token: 'test-visitor' });
    const call = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response('{}'));
    const id = '10000000-0000-0000-0000-000000000000';
    const res = response();
    await employeeAppHandler('messages')(
      {
        params: { id },
        body: { text: 'hello', request_id: id, viewer_id: 'other', employee_session_protocol: 1 },
        method: 'POST',
      } as unknown as Request,
      res,
    );
    expect(res.listenerCount('close')).toBe(0);
    expect(String(call.mock.calls[0][0])).toBe(
      'https://mt.example/api/v1/lc-apps/employees/' + id + '/messages',
    );
    const opts = call.mock.calls[0][1]!;
    expect(JSON.parse(String(opts.body))).toEqual({ text: 'hello', request_id: id });
    expect(opts.headers).toMatchObject({ Authorization: 'Bearer test-visitor' });
  });
  it('propagates denial without leaking an upstream response', async () => {
    jest
      .spyOn(enterpriseAccess, 'employeeAppContext')
      .mockReturnValue({ origin: 'https://mt.example', token: 'test-visitor' });
    const denied = new globalThis.Response('private', { status: 403 });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(denied);
    const res = response();
    await employeeAppHandler('employees')(
      { params: {}, query: {}, method: 'GET' } as unknown as Request,
      res,
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(denied.bodyUsed).toBe(true);
    expect(JSON.stringify((res.json as jest.Mock).mock.calls)).not.toContain('private');
  });
});

describe('employee workspace proxy', () => {
  const employee = '10000000-0000-4000-8000-000000000000';
  const thread = '20000000-0000-4000-8000-000000000000';
  beforeEach(() => {
    jest
      .spyOn(enterpriseAccess, 'employeeAppContext')
      .mockReturnValue({ origin: 'https://mt.example', token: 'visitor' });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response('{}'));
  });
  afterEach(() => jest.restoreAllMocks());
  it.each([
    ['manage', 'plans/' + thread + '/manage'],
    ['read', 'inbox/' + thread + '/read'],
  ] as const)('routes %s to its fixed workspace path', async (operation, path) => {
    await employeeAppHandler(operation)(
      { params: { id: thread }, method: 'POST', body: {} } as unknown as Request,
      response(),
    );
    expect(String(jest.mocked(globalThis.fetch).mock.calls[0][0])).toBe(
      'https://mt.example/api/v1/lc-apps/' + path,
    );
  });

  it.each([
    [413, '附件过大'],
    [422, '附件或请求不受此模型支持'],
    [429, '员工模型额度不足'],
  ] as const)('preserves the localized attachment error for %i', async (status, message) => {
    jest
      .mocked(globalThis.fetch)
      .mockResolvedValueOnce(new globalThis.Response('private', { status }));
    const res = response();
    res.locals = { employeeAttachments: { attachment: {} } };
    await employeeAppHandler('messages')(
      { params: { id: employee }, method: 'POST', body: {} } as unknown as Request,
      res,
    );
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith({ error: expect.stringContaining(message) });
  });

  it('forwards multi-attachment arrays and localizes 422 errors when attachments array is present', async () => {
    const att1 = {
      id: employee,
      name: 'photo1.jpg',
      kind: 'image',
      content: 'data:image/jpeg;base64,AA==',
    };
    const att2 = {
      id: thread,
      name: 'photo2.webp',
      kind: 'image',
      content: 'data:image/webp;base64,BB==',
    };
    const resOk = response();
    resOk.locals = { employeeAttachments: { attachment: att1, attachments: [att1, att2] } };
    await employeeAppHandler('messages')(
      {
        params: { id: employee },
        method: 'POST',
        body: { text: '对比两张现场图', request_id: employee },
      } as unknown as Request,
      resOk,
    );
    const [, sentOpts] = jest.mocked(globalThis.fetch).mock.calls[0];
    expect(JSON.parse(String(sentOpts?.body))).toEqual({
      text: '对比两张现场图',
      request_id: employee,
      attachments: [att1, att2],
    });

    jest
      .mocked(globalThis.fetch)
      .mockResolvedValueOnce(new globalThis.Response('private', { status: 422 }));
    const res422 = response();
    res422.locals = { employeeAttachments: { attachments: [att1, att2] } };
    await employeeAppHandler('messages')(
      {
        params: { id: employee },
        method: 'POST',
        body: { text: '对比', request_id: employee },
      } as unknown as Request,
      res422,
    );
    expect(res422.status).toHaveBeenCalledWith(422);
    expect(res422.json).toHaveBeenCalledWith({
      error: expect.stringContaining('附件或请求不受此模型支持'),
    });
  });

  it('forwards a live run id only on the current conversation page', async () => {
    const query = { conversation_id: thread, delivery_run_id: employee };
    const get = (params: object, res: Response) =>
      employeeAppHandler('messages')(
        { params: { id: employee }, method: 'GET', query: params } as unknown as Request,
        res,
      );
    await get(query, response());
    expect(new URL(String(jest.mocked(globalThis.fetch).mock.calls[0][0])).search).toBe(
      '?conversation_id=' + thread + '&delivery_run_id=' + employee,
    );
    for (const invalid of [
      { delivery_run_id: employee },
      { ...query, before: employee },
      { ...query, delivery_run_id: 'invalid' },
      { ...query, delivery_run_id: [employee, employee] },
    ]) {
      const res = response();
      await get(invalid, res);
      expect(res.sendStatus).toHaveBeenCalledWith(400);
    }
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('serializes a large original only once, retaining the resolved history and no client fields', async () => {
    const attachment = {
      id: employee,
      name: 'scan.pdf',
      kind: 'text',
      content: 'extracted',
      mime_type: 'application/pdf',
      raw_base64: Buffer.alloc(6 * 1024 * 1024, 7).toString('base64'),
    };
    const history = [{ id: thread, name: 'old.txt', kind: 'text', content: 'old' }];
    const res = response();
    res.locals = {
      employeeAttachments: {
        attachment,
        attachments: [{ ...attachment }],
        history_attachments: history,
        arbitrary: 'server-only',
      },
    };
    await employeeAppHandler('messages')(
      {
        params: { id: employee },
        method: 'POST',
        body: { text: 'read', attachment: 'forged', attachments: ['forged'] },
      } as unknown as Request,
      res,
    );
    const body = String(jest.mocked(globalThis.fetch).mock.calls[0][1]?.body);
    expect(Buffer.byteLength(body)).toBeLessThan(12 * 1024 * 1024);
    expect(JSON.parse(body)).toEqual({
      text: 'read',
      attachments: [attachment],
      history_attachments: history,
    });
  });

  it('fails closed when the resolved single attachment conflicts with the list', async () => {
    const res = response();
    res.locals = {
      employeeAttachments: { attachment: { id: employee }, attachments: [{ id: thread }] },
    };
    await employeeAppHandler('messages')(
      { params: { id: employee }, method: 'POST', body: {} } as unknown as Request,
      res,
    );
    expect(res.sendStatus).toHaveBeenCalledWith(503);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('forwards validated conversation and pagination cursors while dropping extraneous params', async () => {
    await employeeAppHandler('messages')(
      {
        params: { id: employee },
        query: { conversation_id: thread, before: employee, viewer_id: 'bad' },
        method: 'GET',
      } as unknown as Request,
      response(),
    );
    const [url] = jest.mocked(globalThis.fetch).mock.calls[0];
    expect(new URL(String(url)).search).toBe('?conversation_id=' + thread + '&before=' + employee);
  });
  it('passes the watch conversation on reads and writes and report references only on message sends', async () => {
    await employeeAppHandler('watch')(
      {
        params: { id: employee },
        method: 'GET',
        query: { conversation_id: thread, before: employee },
      } as unknown as Request,
      response(),
    );
    for (const operation of ['watch', 'messages', 'schedule-draft'] as const) {
      await employeeAppHandler(operation)(
        {
          params: { id: employee },
          method: 'POST',
          body: { conversation_id: thread, report_id: employee, active: true },
        } as unknown as Request,
        response(),
      );
    }
    const calls = jest.mocked(globalThis.fetch).mock.calls;
    expect(new URL(String(calls[0][0])).search).toBe('?conversation_id=' + thread);
    expect(calls.slice(1).map(([, options]) => JSON.parse(String(options?.body)))).toEqual([
      { conversation_id: thread, active: true },
      { conversation_id: thread, report_id: employee },
      { conversation_id: thread },
    ]);
  });
  it('cancels a private turn on disconnect and discards a late body', async () => {
    const res = response();
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const upstream = new globalThis.Response('{}');
    jest.spyOn(upstream, 'json').mockImplementation(async () => {
      res.emit('close');
      return { answer: 'late' };
    });
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(upstream);
    await employeeAppHandler('messages')(
      { params: { id: employee }, method: 'POST', body: {} } as unknown as Request,
      res,
    );
    expect(timeout).toHaveBeenCalledWith(195000);
    expect(jest.mocked(globalThis.fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.json).not.toHaveBeenCalled();
    expect(res.sendStatus).not.toHaveBeenCalled();
  });

  it('does not dispatch a turn if the downstream already closed', async () => {
    const res = response();
    res.destroyed = true;
    await employeeAppHandler('messages')(
      { params: { id: employee }, method: 'POST', body: {} } as unknown as Request,
      res,
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(res.listenerCount('close')).toBe(0);
  });

  it.each([
    [504, '本轮处理超时', ''],
    [422, '本轮查询达到上限', 'budget'],
    [422, '应用请求未完成', 'other'],
  ] as const)(
    'reports turn limits without forwarding the error body (%i)',
    async (status, text, reason) => {
      const upstream = new globalThis.Response('private', {
        status,
        headers: { 'X-MT-Turn-Limit': reason },
      });
      jest.mocked(globalThis.fetch).mockResolvedValueOnce(upstream);
      const res = response();
      await employeeAppHandler('messages')(
        { params: { id: employee }, method: 'POST', body: {} } as unknown as Request,
        res,
      );
      expect(res.status).toHaveBeenCalledWith(status);
      expect(res.json).toHaveBeenCalledWith({ error: expect.stringContaining(text) });
      expect(res.listenerCount('close')).toBe(0);
    },
  );

  it('rejects malformed cursors', async () => {
    const res = response();
    await employeeAppHandler('messages')(
      {
        params: { id: employee },
        query: { before: 'invalid' },
        method: 'GET',
      } as unknown as Request,
      res,
    );
    expect(res.sendStatus).toHaveBeenCalledWith(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });
  it('derives memory access from the authenticated scope and allowlists editable fields', async () => {
    await employeeAppHandler('memory')(
      {
        params: { id: employee },
        body: { content: '偏好', revision: 4, viewer_id: 'other', agreements: [] },
        method: 'POST',
      } as unknown as Request,
      response(),
    );
    const [url, opts] = jest.mocked(globalThis.fetch).mock.calls[0];
    expect(String(url)).toBe('https://mt.example/api/v1/lc-apps/employees/' + employee + '/memory');
    expect(JSON.parse(String(opts?.body))).toEqual({ content: '偏好', revision: 4 });
    expect(opts?.headers).toMatchObject({ Authorization: 'Bearer visitor' });
  });
});

describe('employee write-tool approval proxy (LC #34)', () => {
  const employee = '10000000-0000-4000-8000-000000000000';
  const thread = '20000000-0000-4000-8000-000000000000';
  const reqId = '30000000-0000-4000-8000-000000000000';
  const ticketId = '40000000-0000-4000-8000-000000000000';

  beforeEach(() => {
    jest
      .spyOn(enterpriseAccess, 'employeeAppContext')
      .mockReturnValue({ origin: 'https://mt.example', token: 'bound-user-token' });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response('{}'));
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(['approve', 'reject'] as const)(
    'proxies valid %s decision with bound Bearer token and allowlisted fields',
    async (decision) => {
      const res = response();
      await employeeAppHandler('approvals')(
        {
          params: { id: employee, ticketId },
          method: 'POST',
          query: { account_id: 'spoofed' },
          body: {
            decision,
            note: decision === 'approve' ? '确认提交' : '暂不执行',
            conversation_id: thread,
            request_id: reqId,
          },
        } as unknown as Request,
        res,
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      const [url, opts] = jest.mocked(globalThis.fetch).mock.calls[0];
      expect(String(url)).toBe(
        `https://mt.example/api/v1/lc-apps/employees/${employee}/approvals/${ticketId}`,
      );
      expect(opts?.method).toBe('POST');
      expect(opts?.headers).toMatchObject({
        Authorization: 'Bearer bound-user-token',
        'Content-Type': 'application/json',
      });
      expect(JSON.parse(String(opts?.body))).toEqual({
        decision,
        note: decision === 'approve' ? '确认提交' : '暂不执行',
        conversation_id: thread,
        request_id: reqId,
      });
      expect(res.listenerCount('close')).toBe(0);
    },
  );

  it.each(['../admin', '../../secrets', 'ticket?x=1', 'short', 'a'.repeat(65), 'bad space id', ''])(
    'rejects invalid ticketId %j without calling upstream',
    async (badTicket) => {
      const res = response();
      await employeeAppHandler('approvals')(
        {
          params: { id: employee, ticketId: badTicket },
          method: 'POST',
          body: { decision: 'approve' },
        } as unknown as Request,
        res,
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(globalThis.fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['invalid decision', { decision: 'maybe' }],
    ['missing decision', {}],
    ['spoofed user_id', { decision: 'approve', user_id: 'admin' }],
    ['spoofed account_id', { decision: 'approve', account_id: 'other' }],
    ['spoofed owner_id', { decision: 'reject', owner_id: 'other' }],
    ['spoofed protocol', { decision: 'approve', employee_session_protocol: 1 }],
    ['unknown field', { decision: 'approve', extra: true }],
    ['note too long', { decision: 'approve', note: 'x'.repeat(501) }],
    ['invalid note type', { decision: 'approve', note: 123 }],
    ['invalid conversation_id', { decision: 'approve', conversation_id: 'not-a-uuid' }],
    ['invalid request_id', { decision: 'approve', request_id: 'not-a-uuid' }],
  ] as const)('rejects %s payload without calling upstream', async (_label, body) => {
    const res = response();
    await employeeAppHandler('approvals')(
      {
        params: { id: employee, ticketId },
        method: 'POST',
        body,
      } as unknown as Request,
      res,
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('rejects non-POST methods for approvals', async () => {
    const res = response();
    await employeeAppHandler('approvals')(
      {
        params: { id: employee, ticketId },
        method: 'GET',
      } as unknown as Request,
      res,
    );
    expect(res.sendStatus).toHaveBeenCalledWith(405);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it.each([
    [403, '无权处理此写操作审批'],
    [409, '该审批单已被处理或状态已变化'],
    [410, '该审批单已过期'],
  ] as const)('localizes approval error %i without leaking upstream body', async (status, text) => {
    const upstream = new globalThis.Response('internal secret', { status });
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(upstream);
    const res = response();
    await employeeAppHandler('approvals')(
      {
        params: { id: employee, ticketId },
        method: 'POST',
        body: { decision: 'approve' },
      } as unknown as Request,
      res,
    );
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith({ error: expect.stringContaining(text) });
    expect(JSON.stringify((res.json as jest.Mock).mock.calls)).not.toContain('internal secret');
  });

  it('cancels approval resume on disconnect and uses turn timeout', async () => {
    const res = response();
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const upstream = new globalThis.Response('{}');
    jest.spyOn(upstream, 'json').mockImplementation(async () => {
      res.emit('close');
      return { answer: 'late' };
    });
    jest.mocked(globalThis.fetch).mockResolvedValueOnce(upstream);
    await employeeAppHandler('approvals')(
      {
        params: { id: employee, ticketId },
        method: 'POST',
        body: { decision: 'approve' },
      } as unknown as Request,
      res,
    );
    expect(timeout).toHaveBeenCalledWith(195000);
    expect(jest.mocked(globalThis.fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(res.listenerCount('close')).toBe(0);
    expect(res.json).not.toHaveBeenCalled();
  });
});

describe('harness run proxy (LC-035)', () => {
  const runId = '50000000-0000-4000-8000-000000000000';
  const employee = '10000000-0000-4000-8000-000000000000';

  function streamResponse() {
    return Object.assign(new EventEmitter(), {
      set: jest.fn(),
      setHeader: jest.fn(),
      flushHeaders: jest.fn(),
      write: jest.fn(),
      end: jest.fn(),
      json: jest.fn(),
      sendStatus: jest.fn(),
      status: jest.fn().mockReturnThis(),
    }) as unknown as Response;
  }

  beforeEach(() => {
    jest
      .spyOn(enterpriseAccess, 'employeeAppContext')
      .mockReturnValue({ origin: 'https://mt.example', token: 'harness-user-token' });
  });

  afterEach(() => jest.restoreAllMocks());

  it('passes async_run boolean through employee messages proxy', async () => {
    const call = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new globalThis.Response('{}'));
    const res = response();
    await employeeAppHandler('messages')(
      {
        params: { id: employee },
        method: 'POST',
        body: { text: 'analyze', request_id: employee, async_run: true },
      } as unknown as Request,
      res,
    );
    const opts = call.mock.calls[0][1]!;
    expect(JSON.parse(String(opts.body))).toEqual({
      text: 'analyze',
      request_id: employee,
      async_run: true,
    });
  });

  it('proxies GET /harness/runs/:runId with Bearer token', async () => {
    const call = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response(JSON.stringify({ id: runId, status: 'running' })));
    const res = response();
    await harnessRunHandler('get')({ params: { runId }, method: 'GET' } as unknown as Request, res);
    expect(String(call.mock.calls[0][0])).toBe(`https://mt.example/api/v1/harness/runs/${runId}`);
    expect(call.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: 'Bearer harness-user-token',
    });
    expect(res.json).toHaveBeenCalledWith({ id: runId, status: 'running' });
  });

  it('proxies steer with allowlisted instruction and rejects malformed payloads', async () => {
    const call = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response(JSON.stringify({ id: 1, status: 'queued' })));
    const res = response();
    await harnessRunHandler('steer')(
      {
        params: { runId },
        method: 'POST',
        body: { instruction: '顺便按部门拆一下', spoof: 'ignored' },
      } as unknown as Request,
      res,
    );
    expect(String(call.mock.calls[0][0])).toBe(
      `https://mt.example/api/v1/harness/runs/${runId}/steer`,
    );
    expect(JSON.parse(String(call.mock.calls[0][1]?.body))).toEqual({
      instruction: '顺便按部门拆一下',
    });

    const badRes = response();
    await harnessRunHandler('steer')(
      { params: { runId }, method: 'POST', body: { instruction: '   ' } } as unknown as Request,
      badRes,
    );
    expect(badRes.status).toHaveBeenCalledWith(422);
  });

  it('proxies cancel to POST /harness/runs/:runId/cancel', async () => {
    const call = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response(JSON.stringify({ id: runId, changed: true })));
    const res = response();
    await harnessRunHandler('cancel')(
      { params: { runId }, method: 'POST', body: {} } as unknown as Request,
      res,
    );
    expect(String(call.mock.calls[0][0])).toBe(
      `https://mt.example/api/v1/harness/runs/${runId}/cancel`,
    );
    expect(res.json).toHaveBeenCalledWith({ id: runId, changed: true });
  });

  it('streams SSE events with after_seq and Last-Event-ID and aborts only the stream on close', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('id: 2\ndata: {"seq":2,"event_type":"todo_updated"}\n\n'),
        );
        controller.close();
      },
    });
    const call = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new globalThis.Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    );
    const res = streamResponse();
    await harnessRunHandler('events')(
      {
        params: { runId },
        query: { after_seq: '1' },
        headers: { 'last-event-id': '1' },
        method: 'GET',
      } as unknown as Request,
      res,
    );
    expect(String(call.mock.calls[0][0])).toBe(
      `https://mt.example/api/v1/harness/runs/${runId}/events?after_seq=1`,
    );
    expect(call.mock.calls[0][1]?.headers).toMatchObject({
      Authorization: 'Bearer harness-user-token',
      'Last-Event-ID': '1',
    });
    expect(res.set).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
    expect(res.write).toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
    // Ensure /cancel was never called.
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('rejects path-traversal artifact fileId without calling upstream', async () => {
    const call = jest.spyOn(globalThis, 'fetch');
    const res = streamResponse();
    await harnessRunHandler('artifact')(
      {
        params: { runId, fileId: '../etc/passwd' },
        query: {},
        method: 'GET',
      } as unknown as Request,
      res,
    );
    expect(res.sendStatus).toHaveBeenCalledWith(400);
    expect(call).not.toHaveBeenCalled();
  });
});
