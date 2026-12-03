import jwt from 'jsonwebtoken';
import { logger } from '@librechat/data-schemas';
import type { Response } from 'express';
import type {
  AuthIdentityContext,
  OIDCTokens,
  OpenIDRequest,
  OpenIDResponse,
  OpenIDUser,
  TokenPreference,
} from './openid/types';
import { isOpenIDRefreshOwnershipError, isOpenIDSessionMissingError } from './openid/errors';
import { EnterpriseAccessError } from '~/enterprise/access';
import { selectReusableOpenIDBearer } from '~/utils/oidc';
import { OpenIDFamilyError } from './openid/familyErrors';
import { clearSessionHintCookie } from '~/oauth/csrf';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getAuthenticationFailure } from './failure';

type ErrorConstructor = abstract new (...args: never[]) => Error;
export type OpenIDSDKErrorTypes = {
  ResponseBodyError?: ErrorConstructor;
  ClientError?: ErrorConstructor;
};

type OAuthBodyError = Error & { error?: unknown; cause?: unknown };
type ProducerProblem = { code?: unknown; origin?: unknown; operation_state?: unknown };

export type OpenIDRefreshFailureClassification = {
  kind: 'invalid_grant' | 'reauth' | 'denied' | 'unavailable';
  status: 401 | 403 | 503;
  code: string;
  origin: 'openid' | 'openid_session' | 'mt_admission';
  retireHint: boolean;
};
export type OpenIDRefreshFailureResponder = (
  error: unknown,
  req: OpenIDRequest,
  res: Response,
) => Promise<Response>;

/** Call only for errors from the configured CD/OIDC SDK operation, not remote MCP errors. */
export function isTrustedInvalidGrantError(error: unknown, sdk: OpenIDSDKErrorTypes): boolean {
  if (!sdk.ResponseBodyError || !(error instanceof sdk.ResponseBodyError)) {
    return false;
  }
  const responseError = error as OAuthBodyError;
  if (responseError.error !== 'invalid_grant') {
    return false;
  }
  const cause = responseError.cause as { metactic_error?: ProducerProblem } | undefined;
  // A current MT admission denial is a permission decision, not a dead user grant.
  return !(
    cause?.metactic_error?.code === 'MT_ADMISSION_DENIED' &&
    cause.metactic_error.origin === 'mt_admission'
  );
}

/** Only the configured CD's SDK error plus the producer's exact pre-consumption denial can release a grant. */
export function isTrustedCDAdmissionDeniedError(error: unknown, sdk: OpenIDSDKErrorTypes): boolean {
  if (!sdk.ResponseBodyError || !(error instanceof sdk.ResponseBodyError)) return false;
  const responseError = error as OAuthBodyError;
  const problem = (responseError.cause as { metactic_error?: ProducerProblem } | undefined)
    ?.metactic_error;
  return (
    responseError.error === 'invalid_grant' &&
    problem?.code === 'MT_ADMISSION_DENIED' &&
    problem.origin === 'mt_admission' &&
    problem.operation_state === 'not_started'
  );
}

export function classifyOpenIDRefreshFailure(
  error: unknown,
  sdk: OpenIDSDKErrorTypes,
): OpenIDRefreshFailureClassification {
  if (isTrustedInvalidGrantError(error, sdk)) {
    return {
      kind: 'invalid_grant' as const,
      status: 403 as const,
      code: 'AUTH_GRANT_INVALID',
      origin: 'openid',
      retireHint: true,
    };
  }
  if (error instanceof OpenIDFamilyError) {
    return {
      kind: error.statusCode === 401 ? ('reauth' as const) : ('unavailable' as const),
      status: error.statusCode,
      code: error.code,
      origin: 'openid_session',
      retireHint: error.statusCode === 401,
    };
  }
  if (isOpenIDRefreshOwnershipError(error) || isOpenIDSessionMissingError(error)) {
    return {
      kind: 'reauth' as const,
      status: 403 as const,
      code: 'AUTH_SESSION_INVALID',
      origin: 'openid_session',
      retireHint: true,
    };
  }
  const local = getAuthenticationFailure(error);
  if (local) {
    let kind: OpenIDRefreshFailureClassification['kind'] = 'unavailable';
    if (local.status === 401) {
      kind = 'reauth';
    } else if (local.status === 403) {
      kind = 'denied';
    }
    return {
      kind,
      status: local.status,
      code: local.body.error.code,
      origin: local.body.error.origin,
      retireHint: local.status === 401,
    };
  }
  if (sdk.ResponseBodyError && error instanceof sdk.ResponseBodyError) {
    const cause = (error as OAuthBodyError).cause as
      | { metactic_error?: ProducerProblem }
      | undefined;
    if (
      cause?.metactic_error?.code === 'MT_ADMISSION_DENIED' &&
      cause.metactic_error.origin === 'mt_admission'
    ) {
      return {
        kind: 'denied' as const,
        status: 403 as const,
        code: 'AUTH_ACCESS_DENIED',
        origin: 'mt_admission',
        retireHint: false,
      };
    }
  }
  // Includes fixed-SDK ClientError(Response503), malformed responses, transport
  // failures and storage errors. No status/text heuristic can prove no grant ran.
  return {
    kind: 'unavailable' as const,
    status: 503 as const,
    code: 'AUTH_REFRESH_UNAVAILABLE',
    origin: 'openid',
    retireHint: false,
  };
}

/** A successful browser bearer reuse must also leave the downstream access token usable. */
export function hasFreshOpenIDAccessToken(
  tokens: { accessToken?: string; accessTokenExpiresAt?: number } | undefined,
  options: { expiryBufferSeconds: number; nowSeconds?: number },
): boolean {
  if (!tokens?.accessToken) {
    return false;
  }
  let expiresAt: number | undefined;
  try {
    const decoded = jwt.decode(tokens.accessToken);
    if (decoded && typeof decoded === 'object' && typeof decoded.exp === 'number') {
      expiresAt = decoded.exp;
    }
  } catch {
    // Opaque tokens use the expiry metadata persisted by the native provider.
  }
  expiresAt ??= tokens.accessTokenExpiresAt;
  return (
    typeof expiresAt === 'number' &&
    Number.isFinite(expiresAt) &&
    expiresAt > (options.nowSeconds ?? Math.floor(Date.now() / 1000)) + options.expiryBufferSeconds
  );
}

/** Reuse a browser bearer only when its associated API credential is also fresh. */
export function selectFreshOpenIDSessionBearer(
  tokens:
    | {
        accessToken?: string;
        accessTokenExpiresAt?: number;
        idToken?: string;
        lastRefreshedAt?: number;
      }
    | undefined,
  options: {
    audiences: readonly string[];
    expiryBufferSeconds: number;
    maxSessionAgeMs: number;
    nowMs?: number;
  },
): ReturnType<typeof selectReusableOpenIDBearer> {
  const nowMs = options.nowMs ?? Date.now();
  const lastRefreshedAt = Number(tokens?.lastRefreshedAt);
  const elapsed = nowMs - lastRefreshedAt;
  if (
    !Number.isFinite(lastRefreshedAt) ||
    elapsed < 0 ||
    elapsed > options.maxSessionAgeMs ||
    !hasFreshOpenIDAccessToken(tokens, {
      expiryBufferSeconds: options.expiryBufferSeconds,
      nowSeconds: Math.floor(nowMs / 1000),
    })
  ) {
    return null;
  }
  return selectReusableOpenIDBearer(tokens, {
    audiences: options.audiences,
    expiryBufferSeconds: options.expiryBufferSeconds,
    nowSeconds: Math.floor(nowMs / 1000),
  });
}

/** Sanitized refresh endpoint adapter; transient/unknown failure preserves recovery state. */
export function respondOpenIDRefreshFailure(
  error: unknown,
  res: Response,
  sdk: OpenIDSDKErrorTypes,
): Response {
  const failure = classifyOpenIDRefreshFailure(error, sdk);
  if (failure.retireHint) {
    clearSessionHintCookie(res);
  }
  if (failure.kind === 'invalid_grant' || failure.code === 'AUTH_SESSION_INVALID') {
    return res.status(failure.status).send('Invalid OpenID refresh token');
  }
  const credentialTargets = { mt_admission: 'mt', openid_session: 'lc', openid: 'cd' } as const;
  let recovery = 'manual_retry';
  let message = 'Authentication service is temporarily unavailable.';
  if (failure.kind === 'reauth' || failure.code === 'AUTH_REFRESH_OUTCOME_UNKNOWN') {
    recovery = 'reauthenticate';
  } else if (failure.kind === 'denied') {
    recovery = 'none';
  }
  if (failure.kind === 'denied') {
    message = 'Current account is not authorized.';
  } else if (failure.kind === 'reauth') {
    message = 'Sign-in is required.';
  }
  return res.status(failure.status).send({
    error: {
      code: failure.code,
      origin: failure.origin,
      credential_target: credentialTargets[failure.origin],
      recovery,
      operation_state: 'unknown',
      message,
    },
  });
}

/** Called only at the controller's final boundary, after native bridge recovery. */
export function createOpenIDRefreshFailureResponder(deps: {
  sdk: OpenIDSDKErrorTypes;
  family: {
    retireForReauth: (input: { req: OpenIDRequest; user?: OpenIDUser }) => Promise<unknown>;
  };
}): OpenIDRefreshFailureResponder {
  return async (error: unknown, req: OpenIDRequest, res: Response): Promise<Response> => {
    if (classifyOpenIDRefreshFailure(error, deps.sdk).kind === 'invalid_grant') {
      try {
        await deps.family.retireForReauth({ req, user: req.user });
      } catch (retirementError) {
        logger.warn(
          '[refreshController] Family retirement was not confirmed',
          getSafeErrorMetadata(retirementError),
        );
        return respondOpenIDRefreshFailure(
          new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE'),
          res,
          deps.sdk,
        );
      }
    }
    return respondOpenIDRefreshFailure(error, res, deps.sdk);
  };
}

export type OpenIDProviderFailureInput = {
  /** Explicit project mode; false does not imply a durable family was retired. */
  familyBound: boolean;
  req: OpenIDRequest;
  res?: OpenIDResponse;
  user: OpenIDUser;
  error: unknown;
  identityContext: AuthIdentityContext;
  tokenPreference: TokenPreference;
  /** Native read-only recovery, constrained to the verified family and publication keys. */
  recoverCommitted: () => Promise<OIDCTokens | null>;
  /** CAS retirement of only this rejected attempt/generation; false means it was superseded. */
  retireRejected: () => Promise<boolean>;
};
export type OpenIDProviderFailureHandler = (
  input: OpenIDProviderFailureInput,
) => Promise<OIDCTokens | null>;

/** Final boundary for the public configured-CD provider, after low-level native recovery. */
export function createOpenIDProviderFailureHandler(deps: {
  sdk: OpenIDSDKErrorTypes;
}): OpenIDProviderFailureHandler {
  return async (input: OpenIDProviderFailureInput): Promise<OIDCTokens | null> => {
    if (isTrustedCDAdmissionDeniedError(input.error, deps.sdk)) {
      throw new EnterpriseAccessError(403);
    }
    if (!isTrustedInvalidGrantError(input.error, deps.sdk)) {
      if (getAuthenticationFailure(input.error)) throw input.error;
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
    if (!input.familyBound) throw new OpenIDFamilyError('OPENID_FAMILY_GRANT_INVALID');
    let recovered: OIDCTokens | null;
    try {
      recovered = await input.recoverCommitted();
    } catch (recoveryError) {
      logger.warn(
        '[OpenIDProvider] Committed recovery was not confirmed',
        getSafeErrorMetadata(recoveryError),
      );
      if (getAuthenticationFailure(recoveryError)) throw recoveryError;
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
    if (recovered) return recovered;
    let retired: boolean;
    try {
      retired = await input.retireRejected();
    } catch (retirementError) {
      logger.warn(
        '[OpenIDProvider] Rejected-grant retirement was not confirmed',
        getSafeErrorMetadata(retirementError),
      );
      if (getAuthenticationFailure(retirementError)) throw retirementError;
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
    if (!retired) throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    throw new OpenIDFamilyError('OPENID_FAMILY_GRANT_INVALID');
  };
}
