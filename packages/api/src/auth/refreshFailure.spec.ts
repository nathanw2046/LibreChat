import jwt from 'jsonwebtoken';
import {
  createOpenIDRefreshFailureResponder,
  createOpenIDProviderFailureHandler,
  isTrustedCDAdmissionDeniedError,
  classifyOpenIDRefreshFailure,
  hasFreshOpenIDAccessToken,
  isTrustedInvalidGrantError,
  respondOpenIDRefreshFailure,
  selectFreshOpenIDSessionBearer,
} from './refreshFailure';
import { EnterpriseAccessError } from '~/enterprise/access';
import { OpenIDFamilyError } from './openid/familyErrors';

class SDKResponseError extends Error {
  constructor(
    readonly error: string,
    readonly cause?: unknown,
  ) {
    super('opaque SDK message');
  }
}
const sdk = { ResponseBodyError: SDKResponseError };
const now = 2_000_000_000;
const token = (exp: number) => jwt.sign({ exp, sub: 'fixture-subject' }, 'fixture-signing-secret');

describe('trusted OpenID refresh failure classification', () => {
  it('uses the injected SDK constructor and exact error code, never error-looking text', () => {
    expect(isTrustedInvalidGrantError(new SDKResponseError('invalid_grant'), sdk)).toBe(true);
    for (const error of [
      new Error('invalid_grant'),
      Object.assign(new Error('arbitrary'), { error: 'invalid_grant', status: 400 }),
      { error: 'invalid_grant' },
      new SDKResponseError('temporarily_unavailable'),
    ]) {
      expect(isTrustedInvalidGrantError(error, sdk)).toBe(false);
      expect(classifyOpenIDRefreshFailure(error, sdk).status).toBe(503);
    }
  });

  it('separates producer-confirmed MT denial from a dead refresh grant', () => {
    const error = new SDKResponseError('invalid_grant', {
      metactic_error: { code: 'MT_ADMISSION_DENIED', origin: 'mt_admission' },
    });
    expect(isTrustedInvalidGrantError(error, sdk)).toBe(false);
    expect(classifyOpenIDRefreshFailure(error, sdk)).toMatchObject({
      kind: 'denied',
      status: 403,
      retireHint: false,
    });
  });

  it('preserves local enterprise dependency and permission decisions', () => {
    expect(classifyOpenIDRefreshFailure(new EnterpriseAccessError(503), sdk)).toMatchObject({
      status: 503,
      retireHint: false,
    });
    expect(classifyOpenIDRefreshFailure(new EnterpriseAccessError(403), sdk)).toMatchObject({
      status: 403,
      kind: 'denied',
      retireHint: false,
    });
  });

  it('keeps MT as the credential target on a trusted enterprise failure', () => {
    const res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      clearCookie: jest.fn(),
    };
    respondOpenIDRefreshFailure(new EnterpriseAccessError(503), res as never, sdk);
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ origin: 'mt_admission', credential_target: 'mt' }),
      }),
    );
  });

  it('honors durable family revocation and unknown-result errors without flattening them', () => {
    expect(
      classifyOpenIDRefreshFailure(new OpenIDFamilyError('OPENID_FAMILY_REVOKED'), sdk),
    ).toMatchObject({ status: 401, retireHint: true });
    expect(
      classifyOpenIDRefreshFailure(new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN'), sdk),
    ).toMatchObject({ status: 503, code: 'AUTH_REFRESH_OUTCOME_UNKNOWN', retireHint: false });
  });

  it.each(['OPENID_FAMILY_REVOKED', 'AUTH_REFRESH_OUTCOME_UNKNOWN'] as const)(
    'keeps %s scoped to the LC application session',
    (code) => {
      const res = {
        status: jest.fn().mockReturnThis(),
        send: jest.fn().mockReturnThis(),
        clearCookie: jest.fn(),
      };
      respondOpenIDRefreshFailure(new OpenIDFamilyError(code), res as never, sdk);
      expect(res.send).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({
            code,
            origin: 'openid_session',
            credential_target: 'lc',
            recovery: 'reauthenticate',
          }),
        }),
      );
      if (code === 'AUTH_REFRESH_OUTCOME_UNKNOWN') {
        expect(res.status).toHaveBeenCalledWith(503);
        expect(res.clearCookie).not.toHaveBeenCalled();
      }
    },
  );

  it('does not clear recovery hints or serialize upstream details for unknown failure', () => {
    const res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      clearCookie: jest.fn(),
    };
    respondOpenIDRefreshFailure(
      new Error('private-refresh-token-or-driver-password'),
      res as never,
      sdk,
    );
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(JSON.stringify(res.send.mock.calls)).not.toContain('private-refresh');
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ recovery: 'manual_retry', operation_state: 'unknown' }),
      }),
    );
  });

  it('retires the hint only for a trusted invalid grant', () => {
    const res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn().mockReturnThis(),
      clearCookie: jest.fn(),
    };
    respondOpenIDRefreshFailure(new SDKResponseError('invalid_grant'), res as never, sdk);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.clearCookie).toHaveBeenCalledWith('session_hint');
  });
});

describe('browser bearer reuse also requires fresh downstream access', () => {
  const options = { expiryBufferSeconds: 30, nowSeconds: now };
  const reuseOptions = {
    audiences: [],
    expiryBufferSeconds: 30,
    maxSessionAgeMs: 900_000,
    nowMs: now * 1000,
  };

  it('rejects expired JWT access even when opaque metadata and ID token are newer', () => {
    const tokens = {
      accessToken: token(now - 1),
      accessTokenExpiresAt: now + 3600,
      idToken: token(now + 3600),
      lastRefreshedAt: now * 1000,
    };
    expect(hasFreshOpenIDAccessToken(tokens, options)).toBe(false);
    expect(selectFreshOpenIDSessionBearer(tokens, reuseOptions)).toBeNull();
  });

  it('requires positive trusted expiry metadata for opaque access tokens', () => {
    expect(
      hasFreshOpenIDAccessToken(
        { accessToken: 'opaque', accessTokenExpiresAt: now + 3600 },
        options,
      ),
    ).toBe(true);
    for (const expiry of [undefined, NaN, Infinity, now, now + 30]) {
      expect(
        hasFreshOpenIDAccessToken({ accessToken: 'opaque', accessTokenExpiresAt: expiry }, options),
      ).toBe(false);
    }
  });

  it('retains a valid ID bearer only when the API access is independently fresh', () => {
    const idToken = token(now + 3600);
    const tokens = {
      accessToken: 'opaque',
      accessTokenExpiresAt: now + 3600,
      idToken,
      lastRefreshedAt: now * 1000,
    };
    expect(selectFreshOpenIDSessionBearer(tokens, reuseOptions)).toEqual({
      token: idToken,
      type: 'id_token',
    });
    expect(
      selectFreshOpenIDSessionBearer({ ...tokens, accessTokenExpiresAt: undefined }, reuseOptions),
    ).toBeNull();
  });

  it('does not reuse stale, future-dated or pre-upgrade refresh snapshots', () => {
    const tokens = { accessToken: token(now + 3600), idToken: token(now + 3600) };
    for (const lastRefreshedAt of [undefined, now * 1000 + 1, now * 1000 - 900_001]) {
      expect(
        selectFreshOpenIDSessionBearer({ ...tokens, lastRefreshedAt }, reuseOptions),
      ).toBeNull();
    }
  });
});

describe('terminal grant-failure retirement boundary', () => {
  const response = () => ({
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
    clearCookie: jest.fn(),
  });

  it('retires the bound family before emitting the terminal grant response', async () => {
    const req = { headers: {} } as never;
    const res = response();
    const family = {
      retireForReauth: jest.fn(async () => {
        expect(res.status).not.toHaveBeenCalled();
        return null;
      }),
    };
    await createOpenIDRefreshFailureResponder({ sdk, family })(
      new SDKResponseError('invalid_grant'),
      req,
      res as never,
    );
    expect(family.retireForReauth).toHaveBeenCalledWith({ req, user: undefined });
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.clearCookie).toHaveBeenCalledWith('session_hint');
  });

  it('does not retire a family for dependency errors, MT denial or an old owner losing a lease', async () => {
    const family = { retireForReauth: jest.fn().mockResolvedValue(null) };
    const respond = createOpenIDRefreshFailureResponder({ sdk, family });
    for (const error of [
      new Error('transport failure'),
      new EnterpriseAccessError(403),
      Object.assign(new Error('old worker'), { code: 'OPENID_REFRESH_OWNERSHIP_LOST' }),
    ]) {
      await respond(error, { headers: {} } as never, response() as never);
    }
    expect(family.retireForReauth).not.toHaveBeenCalled();
  });

  it('keeps the hint and returns LC-session503 if terminal retirement was not confirmed', async () => {
    const family = {
      retireForReauth: jest.fn().mockRejectedValue(new Error('private-database-content')),
    };
    const res = response();
    await createOpenIDRefreshFailureResponder({ sdk, family })(
      new SDKResponseError('invalid_grant'),
      { headers: {} } as never,
      res as never,
    );
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(res.send).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'OPENID_FAMILY_UNAVAILABLE',
          credential_target: 'lc',
        }),
      }),
    );
    expect(JSON.stringify(res.send.mock.calls)).not.toContain('private-database');
  });
});

describe('public provider terminal boundary', () => {
  const input = (error: unknown = new SDKResponseError('invalid_grant')) => ({
    familyBound: true,
    req: { headers: {} } as never,
    user: { id: 'fixture-user' } as never,
    identityContext: { appUserId: 'fixture-user' } as never,
    tokenPreference: 'access_token' as const,
    error,
    recoverCommitted: jest.fn().mockResolvedValue(null),
    retireRejected: jest.fn().mockResolvedValue(true),
  });
  const denial = (operation_state?: string) =>
    new SDKResponseError('invalid_grant', {
      metactic_error: { code: 'MT_ADMISSION_DENIED', origin: 'mt_admission', operation_state },
    });

  it('releases only a typed configured-CD admission denial explicitly observed before consumption', () => {
    expect(isTrustedCDAdmissionDeniedError(denial('not_started'), sdk)).toBe(true);
    for (const error of [
      denial(),
      denial('unknown'),
      denial('completed'),
      new Error('MT_ADMISSION_DENIED not_started'),
      {
        error: 'invalid_grant',
        cause: {
          metactic_error: {
            code: 'MT_ADMISSION_DENIED',
            origin: 'mt_admission',
            operation_state: 'not_started',
          },
        },
      },
      new SDKResponseError('temporarily_unavailable', {
        metactic_error: {
          code: 'MT_ADMISSION_DENIED',
          origin: 'mt_admission',
          operation_state: 'not_started',
        },
      }),
    ])
      expect(isTrustedCDAdmissionDeniedError(error, sdk)).toBe(false);
  });

  it('terminates a trusted invalid grant in explicit legacy mode without pretending to retire a family', async () => {
    const call = { ...input(), familyBound: false };
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
      code: 'OPENID_FAMILY_GRANT_INVALID',
      statusCode: 401,
    });
    expect(call.recoverCommitted).not.toHaveBeenCalled();
    expect(call.retireRejected).not.toHaveBeenCalled();
  });

  it('does not claim an unknown legacy outcome has durable family protection', async () => {
    const call = { ...input(new Error('response lost')), familyBound: false };
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
      code: 'OPENID_FAMILY_UNAVAILABLE',
      statusCode: 503,
    });
    expect(call.recoverCommitted).not.toHaveBeenCalled();
    expect(call.retireRejected).not.toHaveBeenCalled();
  });

  it('returns an existing committed result before considering retirement', async () => {
    const call = input();
    const tokens = { access_token: 'synthetic-committed-access', expires_at: now + 3600 };
    call.recoverCommitted.mockResolvedValue(tokens);
    const result = await createOpenIDProviderFailureHandler({ sdk })(call);
    expect(result).toBe(tokens);
    expect(call.recoverCommitted).toHaveBeenCalledTimes(1);
    expect(call.retireRejected).not.toHaveBeenCalled();
  });

  it('emits the local terminal401 only after no recovery and a confirmed attempt-scoped CAS', async () => {
    const call = input();
    const order: string[] = [];
    call.recoverCommitted.mockImplementation(async () => {
      order.push('recovery');
      return null;
    });
    call.retireRejected.mockImplementation(async () => {
      order.push('retired');
      return true;
    });
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
      code: 'OPENID_FAMILY_GRANT_INVALID',
      statusCode: 401,
      origin: 'openid_session',
    });
    expect(order).toEqual(['recovery', 'retired']);
  });

  it('does not terminate a family when a concurrent recovery wins the retirement CAS', async () => {
    const call = input();
    call.retireRejected.mockResolvedValue(false);
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
      code: 'OPENID_FAMILY_UNAVAILABLE',
      statusCode: 503,
    });
    expect(call.retireRejected).toHaveBeenCalledTimes(1);
  });

  it('preserves the recovery boundary when its store cannot be read', async () => {
    const call = input();
    call.recoverCommitted.mockRejectedValue(new Error('private-database-password'));
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
      code: 'OPENID_FAMILY_UNAVAILABLE',
      statusCode: 503,
    });
    expect(call.retireRejected).not.toHaveBeenCalled();
  });

  it('preserves a trusted concurrent revocation discovered by the terminal CAS', async () => {
    const call = input();
    const revoked = new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
    call.retireRejected.mockRejectedValue(revoked);
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toBe(revoked);
  });

  it('reports503 when attempt-scoped retirement cannot be confirmed', async () => {
    const call = input();
    call.retireRejected.mockRejectedValue(new Error('private-database-password'));
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
      code: 'OPENID_FAMILY_UNAVAILABLE',
      statusCode: 503,
    });
  });

  it('preserves exact producer-confirmed permission403 without recovery or retirement', async () => {
    const call = input(denial('not_started'));
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toBeInstanceOf(
      EnterpriseAccessError,
    );
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
      statusCode: 403,
    });
    expect(call.recoverCommitted).not.toHaveBeenCalled();
    expect(call.retireRejected).not.toHaveBeenCalled();
  });

  it('does not guess a terminal grant or replay safety from incomplete producer metadata or text', async () => {
    for (const error of [
      denial(),
      denial('unknown'),
      new Error('invalid_grant'),
      Object.assign(new Error('proxy503'), { status: 503, operation_state: 'not_started' }),
    ]) {
      const call = input(error);
      await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toMatchObject({
        code: 'OPENID_FAMILY_UNAVAILABLE',
        statusCode: 503,
      });
      expect(call.recoverCommitted).not.toHaveBeenCalled();
      expect(call.retireRejected).not.toHaveBeenCalled();
    }
  });

  it('retains an already classified unknown outcome without invoking recovery or retirement', async () => {
    const error = new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
    const call = input(error);
    await expect(createOpenIDProviderFailureHandler({ sdk })(call)).rejects.toBe(error);
    expect(call.recoverCommitted).not.toHaveBeenCalled();
    expect(call.retireRejected).not.toHaveBeenCalled();
  });
});
