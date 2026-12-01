import type { Response } from 'express';
import type { OpenIDRequest, OpenIDUser } from './types';
import { createOpenIDRefreshIdentityFailureResponder } from './identityFailure';
import { OpenIDFamilyError } from './familyErrors';

const user = {
  id: 'fixture-user',
  openidId: 'fixture-sub',
  openidIssuer: 'https://fixture.invalid',
} as OpenIDUser;
const req = { headers: {}, session: {} } as OpenIDRequest;
const tokens = { access_token: 'fixture-access', refresh_token: 'fixture-refresh' };

function setup() {
  const res = {
    status: jest.fn().mockReturnThis(),
    redirect: jest.fn(),
    clearCookie: jest.fn(),
  } as unknown as Response;
  const family = {
    isEnabled: jest.fn(async () => true),
    retireForIdentityFailure: jest.fn(async () => true),
  };
  const respondFailure = jest.fn(
    async (_error: unknown, _req: OpenIDRequest, _res: Response) => res,
  );
  return {
    res,
    family,
    respondFailure,
    respond: createOpenIDRefreshIdentityFailureResponder({ family, respondFailure }),
  };
}
describe('confirmed refresh identity response', () => {
  it('returns the typed401 only after its fenced family retirement was confirmed', async () => {
    const { res, family, respondFailure, respond } = setup();
    await respond({ req, res, user, tokens, code: 'OPENID_FAMILY_IDENTITY_MISMATCH' });
    expect(family.retireForIdentityFailure).toHaveBeenCalledWith({ req, user, tokens });
    expect(res.redirect).not.toHaveBeenCalled();
    expect(respondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'OPENID_FAMILY_IDENTITY_MISMATCH',
        statusCode: 401,
      }),
      req,
      res,
    );
  });
  it('keeps missing/stale proof as503 without a redirect', async () => {
    const { res, family, respondFailure, respond } = setup();
    family.retireForIdentityFailure.mockResolvedValue(false);
    await respond({ req, res, user, tokens, code: 'OPENID_FAMILY_REAUTH_REQUIRED' });
    expect(respondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'OPENID_FAMILY_UNAVAILABLE',
        statusCode: 503,
      }),
      req,
      res,
    );
    expect(res.redirect).not.toHaveBeenCalled();
  });
  it('keeps an uncertain retirement write as503 and hides provider details', async () => {
    const { res, family, respondFailure, respond } = setup();
    family.retireForIdentityFailure.mockRejectedValue(new Error('private-database-details'));
    await respond({ req, res, user, tokens, code: 'OPENID_FAMILY_REAUTH_REQUIRED' });
    const error = respondFailure.mock.calls[0][0] as unknown as OpenIDFamilyError;
    expect(error).toBeInstanceOf(OpenIDFamilyError);
    expect(error.code).toBe('OPENID_FAMILY_UNAVAILABLE');
    expect(error.message).not.toContain('private-database-details');
  });
  it('preserves the explicitly disabled legacy redirect contract without touching a family', async () => {
    const { res, family, respondFailure, respond } = setup();
    family.isEnabled.mockResolvedValue(false);
    await respond({ req, res, user, tokens, code: 'OPENID_FAMILY_REAUTH_REQUIRED' });
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.redirect).toHaveBeenCalledWith('/login');
    expect(family.retireForIdentityFailure).not.toHaveBeenCalled();
    expect(respondFailure).not.toHaveBeenCalled();
  });
});
