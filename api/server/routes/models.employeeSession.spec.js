const handler = jest.fn(() => jest.fn());
const load = jest.fn(() => ({ open: jest.fn(), serve: jest.fn() }));
const original = process.env.MT_PUBLISHER_SOCKET;

beforeEach(() => {
  jest.resetModules();
  jest.doMock('~/server/controllers/ModelController', () => ({
    modelController: jest.fn(),
    modelAccessController: jest.fn(),
  }));
  jest.doMock('~/server/middleware/', () => ({
    configMiddleware: jest.fn(),
    requireJwtAuth: jest.fn(),
  }));
  jest.doMock('~/server/services/Files/employeeAttachments', () => ({
    resolveEmployeeAttachments: jest.fn(),
  }));
  jest.doMock('@librechat/api', () => ({ employeeAppHandler: handler }));
  jest.doMock('~/server/services/EmployeeSessions', load);
});

afterEach(() => {
  if (original === undefined) delete process.env.MT_PUBLISHER_SOCKET;
  else process.env.MT_PUBLISHER_SOCKET = original;
});

it('loads the model routes without OpenID or publisher services when the socket is absent', () => {
  delete process.env.MT_PUBLISHER_SOCKET;
  require('./models');
  expect(load).not.toHaveBeenCalled();
  expect(handler).toHaveBeenCalledWith('messages', undefined);
  expect(handler).toHaveBeenCalledWith('approvals', undefined);
});

it('injects a single server-owned session service only into send and approval POST handlers', () => {
  process.env.MT_PUBLISHER_SOCKET = '/run/fixture.sock';
  require('./models');
  expect(load).toHaveBeenCalledTimes(1);
  const sessions = load.mock.results[0].value;
  expect(handler.mock.calls.filter(([, service]) => service)).toEqual([
    ['messages', sessions],
    ['approvals', sessions],
  ]);
  expect(handler).toHaveBeenCalledWith('messages');
});
