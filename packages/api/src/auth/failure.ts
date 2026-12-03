import type { Response } from 'express';
import { EnterpriseAccessError } from '~/enterprise/access';
import { OpenIDFamilyError } from './openid/familyErrors';
import { OpenIDReauthRequiredError } from '~/utils/oidc';

export type AuthenticationFailure = {
  status: 401 | 403 | 503;
  body: {
    error: {
      code: string;
      origin: 'openid' | 'mt_admission' | 'openid_session';
      credential_target: 'cd' | 'mt' | 'lc';
      recovery: 'refresh' | 'none' | 'manual_retry' | 'reauthenticate';
      operation_state: 'unknown';
    };
  };
};

const enterpriseFailures = {
  401: { code: 'AUTH_ACCESS_TOKEN_REQUIRED', recovery: 'refresh' },
  403: { code: 'AUTH_ACCESS_DENIED', recovery: 'none' },
  503: { code: 'AUTH_DEPENDENCY_UNAVAILABLE', recovery: 'manual_retry' },
} as const;

/** Only locally constructed domain errors can request application-auth recovery. */
export function getAuthenticationFailure(error: unknown): AuthenticationFailure | null {
  if (error instanceof OpenIDFamilyError) {
    return {
      status: error.statusCode,
      body: {
        error: {
          code: error.code,
          origin: error.origin,
          credential_target: 'lc',
          recovery: error.retryable ? 'manual_retry' : 'reauthenticate',
          operation_state: 'unknown',
        },
      },
    };
  }
  if (error instanceof OpenIDReauthRequiredError) {
    return {
      status: 401,
      body: {
        error: {
          code: 'AUTH_ACCESS_TOKEN_REQUIRED',
          origin: 'openid',
          credential_target: 'cd',
          recovery: 'refresh',
          operation_state: 'unknown',
        },
      },
    };
  }
  if (!(error instanceof EnterpriseAccessError)) {
    return null;
  }
  const status = error.status === 401 || error.status === 403 ? error.status : 503;
  return {
    status,
    body: {
      error: {
        code: enterpriseFailures[status].code,
        origin: 'mt_admission',
        credential_target: 'mt',
        recovery: enterpriseFailures[status].recovery,
        operation_state: 'unknown',
      },
    },
  };
}

/** Keep the original error identity across catalog/allSettled boundaries. */
export function rethrowAuthenticationFailure(error: unknown): void {
  if (getAuthenticationFailure(error)) {
    throw error;
  }
}

type FailureFallback = {
  status: number;
  body: Record<string, string>;
  format?: 'send' | 'json';
  capacityError?: abstract new (...args: never[]) => Error;
  capacityBody?: Record<string, string>;
};

/** HTTP adapter for catalog reads; arbitrary upstream details never become a response. */
export function respondAuthenticationFailure(
  error: unknown,
  res: Response,
  fallback: FailureFallback,
): Response {
  if (res.destroyed || res.headersSent) {
    return res;
  }
  const failure = getAuthenticationFailure(error);
  const status =
    failure?.status ??
    (fallback.capacityError && error instanceof fallback.capacityError ? 503 : fallback.status);
  let body = failure?.body ?? fallback.body;
  if (
    !failure &&
    fallback.capacityError &&
    error instanceof fallback.capacityError &&
    fallback.capacityBody
  ) {
    body = fallback.capacityBody;
  }
  return fallback.format === 'send' ? res.status(status).send(body) : res.status(status).json(body);
}

/** The host supplies its private class predicate; external status/message lookalikes stay external. */
export function createTrustedAdmissionCheck<T extends Error & { status?: unknown }>(deps: {
  assertIdentity: (subject?: string, issuer?: string) => Promise<void>;
  isAdmissionError: (error: unknown) => error is T;
}) {
  return async (subject?: string, issuer?: string): Promise<void> => {
    try {
      await deps.assertIdentity(subject, issuer);
    } catch (error) {
      if (!deps.isAdmissionError(error)) throw error;
      const status = error.status === 401 || error.status === 403 ? error.status : 503;
      throw new EnterpriseAccessError(status);
    }
  };
}
