import type { Request, Response } from 'express';
import { enterpriseAccess } from './access';
import { employeeAppHandler } from './employeeApp';

function response() {
  return {
    set: jest.fn(),
    json: jest.fn(),
    sendStatus: jest.fn(),
    status: jest.fn().mockReturnThis(),
  } as unknown as Response;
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
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new globalThis.Response('private', { status: 403 }));
    const res = response();
    await employeeAppHandler('employees')(
      { params: {}, query: {}, method: 'GET' } as unknown as Request,
      res,
    );
    expect(res.status).toHaveBeenCalledWith(403);
    expect(JSON.stringify((res.json as jest.Mock).mock.calls)).not.toContain('private');
  });
});
