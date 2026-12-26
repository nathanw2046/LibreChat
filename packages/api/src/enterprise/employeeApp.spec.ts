import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import { employeeAppHandler } from './employeeApp';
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
        body: { text: 'hello', request_id: id, viewer_id: 'other' },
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
    const att1 = { id: employee, name: 'photo1.jpg', kind: 'image', content: 'data:image/jpeg;base64,AA==' };
    const att2 = { id: thread, name: 'photo2.webp', kind: 'image', content: 'data:image/webp;base64,BB==' };
    const resOk = response();
    resOk.locals = { employeeAttachments: { attachment: att1, attachments: [att1, att2] } };
    await employeeAppHandler('messages')(
      { params: { id: employee }, method: 'POST', body: { text: '对比两张现场图', request_id: employee } } as unknown as Request,
      resOk,
    );
    const [, sentOpts] = jest.mocked(globalThis.fetch).mock.calls[0];
    expect(JSON.parse(String(sentOpts?.body))).toEqual({
      text: '对比两张现场图',
      request_id: employee,
      attachment: att1,
      attachments: [att1, att2],
    });

    jest.mocked(globalThis.fetch).mockResolvedValueOnce(new globalThis.Response('private', { status: 422 }));
    const res422 = response();
    res422.locals = { employeeAttachments: { attachments: [att1, att2] } };
    await employeeAppHandler('messages')(
      { params: { id: employee }, method: 'POST', body: { text: '对比', request_id: employee } } as unknown as Request,
      res422,
    );
    expect(res422.status).toHaveBeenCalledWith(422);
    expect(res422.json).toHaveBeenCalledWith({
      error: expect.stringContaining('附件或请求不受此模型支持'),
    });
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
