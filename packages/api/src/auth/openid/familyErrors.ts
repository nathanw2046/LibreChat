export type OpenIDFamilyErrorCode =
  | 'OPENID_FAMILY_REAUTH_REQUIRED'
  | 'OPENID_FAMILY_GRANT_INVALID'
  | 'OPENID_FAMILY_REVOKED'
  | 'OPENID_FAMILY_UNAVAILABLE'
  | 'OPENID_FAMILY_IDENTITY_MISMATCH'
  | 'AUTH_REFRESH_OUTCOME_UNKNOWN';

/** Trusted internal classification, never inferred from an upstream error's text. */
export class OpenIDFamilyError extends Error {
  readonly origin = 'openid_session';
  readonly statusCode: 401 | 503;
  readonly retryable: boolean;

  constructor(readonly code: OpenIDFamilyErrorCode) {
    super(code);
    this.name = 'OpenIDFamilyError';
    this.statusCode =
      code === 'OPENID_FAMILY_UNAVAILABLE' || code === 'AUTH_REFRESH_OUTCOME_UNKNOWN' ? 503 : 401;
    this.retryable = code === 'OPENID_FAMILY_UNAVAILABLE';
  }
}
