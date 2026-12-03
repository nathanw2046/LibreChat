import type { Response, NextFunction } from 'express';
import type { OpenIDFamilyService } from './openid/family';
import type { OpenIDRequest } from './openid/types';
import {
  createOpenIDFamilyRequestAdapter,
  getOpenIDLogoutContext,
  getOpenIDLogoutPublicationKeys,
  createOpenIDLogoutBridgeCleanup,
  sanitizeLogoutResult,
  createOpenIDLogoutFinalizer,
  createOpenIDFamilyPublicationKeys,
  createOpenIDFamilyTenantRunner,
  getOpenIDFamilyFields,
} from './requestSession';

const makeRequest = () =>
  ({
    headers: { cookie: 'token_provider=openid; refreshToken=foreign-cookie' },
    session: {},
  }) as OpenIDRequest;
const retirement = {
  binding: {
    familyId: 'family-a',
    lifecycleRevision: 2,
    credentialGeneration: 3,
    appUserId: 'alice',
    openidSubject: 'verified-alice',
    openidIssuer: 'https://cd.example',
    tenantId: 'tenant-a',
  },
  refreshTokens: ['family-a-old', 'family-a-current'],
  publicationKeys: ['family-a-flight'],
  tokens: {
    access_token: 'expired-access',
    refresh_token: 'family-a-current',
    id_token: 'verified-id',
  },
};
function setup(enabled = true) {
  const family = {
    isEnabled: jest.fn(async () => enabled),
    hydrateRequest: jest.fn(async () => null),
    retireRequest: jest.fn(async () => retirement),
  };
  const nativeAuth = jest.fn((_req: OpenIDRequest, _res: Response, next: NextFunction) => next());
  const requireSameOrigin = jest.fn((_req: OpenIDRequest, _res: Response, next: NextFunction) =>
    next(),
  );
  const adapter = createOpenIDFamilyRequestAdapter({
    family: family as unknown as OpenIDFamilyService,
    nativeAuth,
    requireSameOrigin,
  });
  return { family, nativeAuth, requireSameOrigin, adapter };
}
describe('OpenID application request and self-logout boundaries', () => {
  it('retires a proven OpenID application session without validating or refreshing its expired bearer', async () => {
    const { adapter, nativeAuth, family, requireSameOrigin } = setup();
    const req = makeRequest();
    const next = jest.fn();
    await adapter.authenticateLogout(req, {} as Response, next);
    expect(family.retireRequest).toHaveBeenCalledWith({ req, user: undefined });
    expect(nativeAuth).not.toHaveBeenCalled();
    expect(requireSameOrigin).toHaveBeenCalledTimes(1);
    expect(req.user?.openidId).toBe('verified-alice');
    expect(next).toHaveBeenCalledWith();
  });
  it('uses only the retired family tokens and publication keys, never an unrelated cookie', async () => {
    const { adapter } = setup();
    const req = makeRequest();
    req.session = {
      openidTokens: {
        openidSubject: 'unrelated-old-user',
        openidIssuer: 'https://foreign.example',
        tenantId: 'foreign-tenant',
      },
    } as OpenIDRequest['session'];
    await adapter.authenticateLogout(req, {} as Response, jest.fn());
    expect(getOpenIDLogoutContext(req)).toMatchObject({
      idToken: 'verified-id',
      logoutTokens: retirement.refreshTokens,
      identityContext: {
        appUserId: 'alice',
        openidSubject: 'verified-alice',
        openidIssuer: 'https://cd.example',
        tenantId: 'tenant-a',
      },
    });
    expect(getOpenIDLogoutContext(req).logoutTokens).not.toContain('foreign-cookie');
    expect(getOpenIDLogoutPublicationKeys(req)).toEqual(['family-a-flight']);
  });
  it('deletes only this family bridges, leaving other devices untouched', async () => {
    const { adapter } = setup();
    const req = makeRequest();
    await adapter.authenticateLogout(req, {} as Response, jest.fn());
    const scoped = jest.fn(async () => ({}));
    const all = jest.fn(async () => ({}));
    await createOpenIDLogoutBridgeCleanup({
      deleteRefreshTokenBridges: scoped,
      deleteAllRefreshTokenBridges: all,
    })(req, { userId: 'untrusted-other-user' });
    expect(all).not.toHaveBeenCalled();
    expect(scoped).toHaveBeenCalledWith({
      refreshTokens: retirement.refreshTokens,
      userId: 'alice',
      tenantId: 'tenant-a',
    });
  });
  it('does not reach retirement or native logout on an origin rejection', async () => {
    const { adapter, requireSameOrigin, family } = setup();
    const rejection = new Error('origin rejected');
    requireSameOrigin.mockImplementation((_req, _res, next) => next(rejection));
    const next = jest.fn();
    await adapter.authenticateLogout(makeRequest(), {} as Response, next);
    expect(family.retireRequest).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(rejection);
  });
  it('forwards retirement storage failure instead of pretending server logout succeeded', async () => {
    const { adapter, family, nativeAuth } = setup();
    const failure = new Error('fixture storage unavailable');
    family.retireRequest.mockRejectedValue(failure);
    const next = jest.fn();
    await adapter.authenticateLogout(makeRequest(), {} as Response, next);
    expect(next).toHaveBeenCalledWith(failure);
    expect(nativeAuth).not.toHaveBeenCalled();
  });
  it('preserves native authentication when binding is not enabled', async () => {
    const { adapter, nativeAuth, family } = setup(false);
    const next = jest.fn();
    await adapter.authenticateLogout(makeRequest(), {} as Response, next);
    expect(nativeAuth).toHaveBeenCalledTimes(1);
    expect(family.retireRequest).not.toHaveBeenCalled();
  });
  it('hydrates OpenID users into a request-local verified user before the continuation', async () => {
    const { adapter, family } = setup();
    const req = makeRequest();
    req.user = { id: 'alice', provider: 'openid', openidId: 'verified-alice' };
    const hydrated = { ...req.user, federatedTokens: { access_token: 'current' } };
    family.hydrateRequest.mockResolvedValue({ user: hydrated } as never);
    const success = jest.fn();
    await adapter.hydrate(req, {} as Response, jest.fn(), success);
    expect(req.user).toBe(hydrated);
    expect(success).toHaveBeenCalledTimes(1);
  });
  it('runs cleanup inside the verified tenant rather than ambient request identity', async () => {
    const run = jest.fn((_scope, next) => next());
    const runAsSystem = jest.fn((next) => next());
    const next = jest.fn();
    createOpenIDFamilyTenantRunner({ tenantStorage: { run }, runAsSystem })(
      retirement.binding,
      next,
    );
    expect(run).toHaveBeenCalledWith({ tenantId: 'tenant-a', userId: 'alice' }, next);
    expect(runAsSystem).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });
  it('rejects a partial publication binding instead of silently dropping the lifecycle fence', () => {
    expect(() => getOpenIDFamilyFields({ familyId: 'family-a' })).toThrow();
    expect(getOpenIDFamilyFields({})).toEqual({});
    expect(getOpenIDFamilyFields(retirement.binding)).toEqual({
      familyId: 'family-a',
      lifecycleRevision: 2,
      credentialGeneration: 3,
    });
  });
  it('confirms only a completed current-family cleanup and preserves an explicit pending result', async () => {
    const { adapter } = setup();
    const req = makeRequest();
    await adapter.authenticateLogout(req, {} as Response, jest.fn());
    const markRetirementCleaned = jest.fn(async () => false);
    const finish = createOpenIDLogoutFinalizer({ family: { markRetirementCleaned } });
    expect(await finish(req, { status: 200 })).toMatchObject({
      status: 200,
      cleanup_pending: true,
    });
    expect(markRetirementCleaned).toHaveBeenCalledWith({ req, user: req.user });
    markRetirementCleaned.mockResolvedValue(true);
    expect(await finish(req, { status: 200 })).toEqual({
      status: 200,
      message: 'Logout successful',
    });
    markRetirementCleaned.mockClear();
    await finish(req, { status: 503 });
    expect(markRetirementCleaned).not.toHaveBeenCalled();
  });
  it('keeps provider exceptions out of logout messages', () => {
    expect(sanitizeLogoutResult({ status: 500, message: 'fixture-secret' })).toEqual({
      status: 500,
      message: 'Unable to complete logout.',
    });
  });
});

describe('trusted native publication key ownership', () => {
  it('derives keys using the family principal and token history, rejecting empty key candidates', () => {
    const native = jest.fn(() => 'native-key');
    const bridge = jest.fn(() => null);
    const keys = createOpenIDFamilyPublicationKeys({
      createNativeKey: native,
      createBridgeKey: bridge,
    });
    expect(
      keys(
        {
          appUserId: 'alice',
          openidSubject: 'cd-alice',
          openidIssuer: 'https://cd.test',
          tenantId: 'tenant-a',
        },
        ['current-rt'],
      ),
    ).toEqual(['native-key']);
    expect(native).toHaveBeenCalledWith({
      refreshToken: 'current-rt',
      identityContext: {
        appUserId: 'alice',
        openidSubject: 'cd-alice',
        openidIssuer: 'https://cd.test',
        tenantId: 'tenant-a',
      },
    });
    expect(bridge).toHaveBeenCalledWith({
      oldRefreshToken: 'current-rt',
      userId: 'alice',
      openidIssuer: 'https://cd.test',
      tenantId: 'tenant-a',
    });
  });
});
