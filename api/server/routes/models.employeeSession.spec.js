const handler = jest.fn(() => jest.fn());
const harnessRoutes = [
  ['get', '', 'get'],
  ['get', '/events', 'events'],
  ['post', '/steer', 'steer'],
  ['post', '/cancel', 'cancel'],
  ['get', '/artifacts/:fileId', 'artifact'],
];
const harnessHandlers = new Map(harnessRoutes.map(([, , action]) => [action, jest.fn()]));
const harnessRunHandler = jest.fn((action) => harnessHandlers.get(action));
const load = jest.fn(() => ({ open: jest.fn(), serve: jest.fn() }));
const original = process.env.MT_PUBLISHER_SOCKET;

function expectHarnessRoutes(router) {
  const { requireJwtAuth } = require('~/server/middleware/');
  expect(harnessRunHandler).toHaveBeenCalledTimes(harnessRoutes.length);
  for (const [method, suffix, action] of harnessRoutes) {
    expect(harnessRunHandler).toHaveBeenCalledWith(action);
    const path = '/lc-apps/harness/runs/:runId' + suffix;
    const matches = router.stack.filter((layer) => layer.route?.path === path);
    expect(matches).toHaveLength(1);
    const { route } = matches[0];
    expect(route.methods).toEqual({ [method]: true });
    expect(route.stack.map((layer) => layer.handle)).toEqual([
      requireJwtAuth,
      harnessHandlers.get(action),
    ]);
  }
}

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
  jest.doMock('@librechat/api', () => ({ employeeAppHandler: handler, harnessRunHandler }));
  jest.doMock('~/server/services/EmployeeSessions', load);
});

afterEach(() => {
  if (original === undefined) delete process.env.MT_PUBLISHER_SOCKET;
  else process.env.MT_PUBLISHER_SOCKET = original;
});

it('loads the model routes without OpenID or publisher services when the socket is absent', () => {
  delete process.env.MT_PUBLISHER_SOCKET;
  expectHarnessRoutes(require('./models'));
  expect(load).not.toHaveBeenCalled();
  expect(handler).toHaveBeenCalledWith('messages', undefined);
  expect(handler).toHaveBeenCalledWith('approvals', undefined);
});

it('injects a single server-owned session service only into send and approval POST handlers', () => {
  process.env.MT_PUBLISHER_SOCKET = '/run/fixture.sock';
  expectHarnessRoutes(require('./models'));
  expect(load).toHaveBeenCalledTimes(1);
  const sessions = load.mock.results[0].value;
  expect(handler.mock.calls.filter(([, service]) => service)).toEqual([
    ['messages', sessions],
    ['approvals', sessions],
  ]);
  expect(handler).toHaveBeenCalledWith('messages');
});
