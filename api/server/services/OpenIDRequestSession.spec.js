jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  tenantStorage: { run: jest.fn((_scope, next) => next()) },
  runAsSystem: jest.fn((next) => next()),
}));
jest.mock('./OpenIDFamily', () => ({
  isEnabled: jest.fn(),
  hydrateRequest: jest.fn(),
  retireRequest: jest.fn(),
}));
jest.mock('~/server/middleware/requireSameOrigin', () => jest.fn((_req, _res, next) => next()));

const { getOpenIDLogoutContext } = require('@librechat/api');
const { tenantStorage } = require('@librechat/data-schemas');
const family = require('./OpenIDFamily');
const requireSameOrigin = require('~/server/middleware/requireSameOrigin');
const createOpenIDRequestSession = require('./OpenIDRequestSession');

describe('OpenIDRequestSession native middleware injection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    family.isEnabled.mockResolvedValue(true);
  });

  it('delegates disabled binding to the exact injected native middleware', async () => {
    family.isEnabled.mockResolvedValue(false);
    const nativeAuth = jest.fn((_req, _res, next) => next());
    const adapter = createOpenIDRequestSession(nativeAuth);
    const req = { headers: {} };
    const res = {};
    const next = jest.fn();

    await adapter.authenticateLogout(req, res, next);

    expect(nativeAuth).toHaveBeenCalledWith(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(family.retireRequest).not.toHaveBeenCalled();
    expect(requireSameOrigin).not.toHaveBeenCalled();
  });

  it('authenticates an enabled local-user logout through the injected middleware', async () => {
    const user = { id: 'local-user', provider: 'local' };
    const nativeAuth = jest.fn((req, _res, next) => {
      req.user = user;
      return next();
    });
    const adapter = createOpenIDRequestSession(nativeAuth);
    const req = { headers: {} };
    const res = {};
    const next = jest.fn();

    await adapter.authenticateLogout(req, res, next);

    expect(nativeAuth).toHaveBeenCalledWith(req, res, expect.any(Function));
    expect(req.user).toBe(user);
    expect(next).toHaveBeenCalledWith();
    expect(family.retireRequest).not.toHaveBeenCalled();
  });

  it('does not retire or continue when the complete native middleware rejects', async () => {
    const error = new Error('native authentication rejected');
    const nativeAuth = jest.fn((_req, _res, next) => next(error));
    const adapter = createOpenIDRequestSession(nativeAuth);
    const next = jest.fn();

    await adapter.authenticateLogout({ headers: {} }, {}, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledWith(error);
    expect(family.retireRequest).not.toHaveBeenCalled();
    expect(requireSameOrigin).not.toHaveBeenCalled();
  });

  it('shares family binding and the trusted logout receipt across factory instances', async () => {
    const user = { id: 'openid-user', provider: 'openid', openidId: 'subject' };
    const binding = {
      applicationId: 'test-application',
      familyId: 'test-family',
      appUserId: user.id,
      openidSubject: user.openidId,
      openidIssuer: 'https://issuer.example',
      tenantId: 'verified-tenant',
      lifecycleRevision: 1,
      credentialGeneration: 1,
    };
    const nativeAuth = jest.fn((req, _res, next) => {
      req.user = user;
      return next();
    });
    const { hydrate } = createOpenIDRequestSession(nativeAuth);
    const { authenticateLogout } = createOpenIDRequestSession(nativeAuth);
    family.hydrateRequest.mockResolvedValue({ user });
    family.retireRequest.mockResolvedValue({
      binding,
      tokens: { refresh_token: 'fixture-refresh', id_token: 'fixture-id' },
      refreshTokens: ['fixture-refresh'],
      publicationKeys: ['fixture-publication'],
    });
    const req = { headers: { authorization: 'Bearer fixture-access' }, user };
    const onHydrated = jest.fn();
    const next = jest.fn();

    await hydrate(req, {}, next, onHydrated);
    await authenticateLogout(req, {}, next);

    expect(onHydrated).toHaveBeenCalledTimes(1);
    expect(family.hydrateRequest).toHaveBeenCalledWith({
      req,
      user,
      bearer: 'fixture-access',
      requireBearer: true,
    });
    expect(nativeAuth).toHaveBeenCalledTimes(1);
    expect(requireSameOrigin).toHaveBeenCalledTimes(1);
    expect(family.retireRequest).toHaveBeenCalledWith({ req, user });
    expect(tenantStorage.run).toHaveBeenCalledWith(
      { tenantId: 'verified-tenant', userId: user.id },
      next,
    );
    expect(getOpenIDLogoutContext(req)).toMatchObject({
      isOpenIdUser: true,
      refreshToken: 'fixture-refresh',
      identityContext: {
        appUserId: user.id,
        openidSubject: user.openidId,
        openidIssuer: binding.openidIssuer,
        tenantId: binding.tenantId,
      },
    });
    expect(next).toHaveBeenCalledTimes(1);
  });
});
