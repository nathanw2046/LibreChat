import type { Response } from 'express';
import {
  getAuthenticationFailure,
  respondAuthenticationFailure,
  createTrustedAdmissionCheck,
} from './failure';
import { EnterpriseAccessError } from '~/enterprise/access';
import { OpenIDFamilyError } from './openid/familyErrors';
import { OpenIDReauthRequiredError } from '~/utils/oidc';

describe('trusted authentication failure boundary', () => {
  it('ends a revoked local session without starting a token refresh', () => {
    const result = getAuthenticationFailure(new OpenIDFamilyError('OPENID_FAMILY_REVOKED'));
    expect(result?.status).toBe(401);
    expect(result?.body.error).toMatchObject({
      origin: 'openid_session',
      recovery: 'reauthenticate',
    });
    expect(
      getAuthenticationFailure({
        name: 'OpenIDFamilyError',
        code: 'OPENID_FAMILY_REVOKED',
        statusCode: 401,
      }),
    ).toBeNull();
  });

  it('distinguishes a dependency outage from an unrecoverable rotation outcome', () => {
    const unavailable = getAuthenticationFailure(
      new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE'),
    );
    const uncertain = getAuthenticationFailure(
      new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN'),
    );
    expect(unavailable?.status).toBe(503);
    expect(unavailable?.body.error.recovery).toBe('manual_retry');
    expect(uncertain?.status).toBe(503);
    expect(uncertain?.body.error.recovery).toBe('reauthenticate');
  });
  it('keeps reauthentication status while discarding sensitive diagnostics', () => {
    const result = getAuthenticationFailure(new OpenIDReauthRequiredError('secret-token-value'));
    expect(result?.status).toBe(401);
    expect(result?.body.error.recovery).toBe('refresh');
    expect(result?.body.error.operation_state).toBe('unknown');
    expect(JSON.stringify(result)).not.toContain('secret-token-value');
  });

  it.each([401, 403, 503])('preserves MT status %i without exposing upstream details', (status) => {
    const result = getAuthenticationFailure(new EnterpriseAccessError(status));
    expect(result?.status).toBe(status);
    expect(result?.body.error.origin).toBe('mt_admission');
    let recovery = 'manual_retry';
    if (status === 401) recovery = 'refresh';
    if (status === 403) recovery = 'none';
    expect(result?.body.error.recovery).toBe(recovery);
  });

  it.each([
    { status: 401, message: 'OpenID token expired' },
    { statusCode: 401, name: 'OpenIDReauthRequiredError' },
    { response: { status: 401 }, body: { code: 'AUTH_ACCESS_TOKEN_REQUIRED' } },
    new Error('invalid_grant'),
    { statusCode: 403, code: 'MCP_AUTHENTICATION_REJECTED' },
  ])('does not turn lookalikes or remote errors into CD recovery', (error) => {
    expect(getAuthenticationFailure(error)).toBeNull();
  });

  it('retains configured capacity semantics and sanitizes ordinary failures', () => {
    class Capacity extends Error {}
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    respondAuthenticationFailure(new Capacity('private payload'), res as unknown as Response, {
      status: 500,
      body: { message: 'Catalog unavailable' },
      capacityError: Capacity,
    });
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ message: 'Catalog unavailable' });
  });
});

describe('private admission producer adapter', () => {
  class AdmissionError extends Error {
    constructor(readonly status: number) {
      super('private-admission-diagnostic');
    }
  }
  const isAdmissionError = (error: unknown): error is AdmissionError =>
    error instanceof AdmissionError;

  it('passes a successful trusted identity check unchanged', async () => {
    const assertIdentity = jest.fn(async () => undefined);
    const check = createTrustedAdmissionCheck({ assertIdentity, isAdmissionError });
    await expect(check('subject', 'issuer')).resolves.toBeUndefined();
    expect(assertIdentity).toHaveBeenCalledWith('subject', 'issuer');
  });

  it.each([401, 403, 503, 500])(
    'maps only private error status %i into a sanitized domain error',
    async (status) => {
      const check = createTrustedAdmissionCheck({
        assertIdentity: jest.fn().mockRejectedValue(new AdmissionError(status)),
        isAdmissionError,
      });
      let failure: unknown;
      try {
        await check('subject', 'issuer');
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(EnterpriseAccessError);
      expect(getAuthenticationFailure(failure)?.status).toBe(status === 500 ? 503 : status);
      expect(JSON.stringify(getAuthenticationFailure(failure))).not.toContain(
        'private-admission-diagnostic',
      );
    },
  );

  it('does not upgrade an arbitrary external status/message object into MT authentication', async () => {
    const external = {
      status: 403,
      message: 'private-admission-diagnostic',
      name: 'AdmissionError',
    };
    const check = createTrustedAdmissionCheck({
      assertIdentity: jest.fn().mockRejectedValue(external),
      isAdmissionError,
    });
    await expect(check('subject', 'issuer')).rejects.toBe(external);
    expect(getAuthenticationFailure(external)).toBeNull();
  });
});
