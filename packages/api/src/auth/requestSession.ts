import { parse } from 'cookie';
import type { OpenIDFamilyIdentity } from '@librechat/data-schemas';
import type { NextFunction, Response } from 'express';
import type {
  OpenIDFamilyBinding,
  OpenIDFamilyRetirement,
  OpenIDFamilyService,
} from './openid/family';
import type { AuthIdentityContext, OpenIDRequest, OpenIDUser } from './openid/types';

const retiredFamily: unique symbol = Symbol('verifiedOpenIDFamilyLogout');
type BoundRequest = OpenIDRequest & { [retiredFamily]?: OpenIDFamilyRetirement };
type Middleware = (req: BoundRequest, res: Response, next: NextFunction) => unknown;

function isOpenIDUser(user?: OpenIDUser): boolean {
  return user?.provider === 'openid' || Boolean(user?.openidId);
}

/** Browser identity is already verified by Passport; this additionally binds its application session. */
export function createOpenIDFamilyRequestAdapter(deps: {
  family: OpenIDFamilyService;
  nativeAuth: Middleware;
  requireSameOrigin: Middleware;
  runInIdentityContext?: (binding: OpenIDFamilyBinding, next: () => unknown) => unknown;
}): {
  hydrate: (
    req: BoundRequest,
    res: Response,
    next: NextFunction,
    onSuccess?: () => unknown,
  ) => unknown;
  authenticateLogout: Middleware;
} {
  const hydrate = async (
    req: BoundRequest,
    _res: Response,
    next: NextFunction,
    onSuccess: () => unknown = next,
  ) => {
    if (!isOpenIDUser(req.user)) return onSuccess();
    try {
      const result = await deps.family.hydrateRequest({
        req,
        user: req.user,
        bearer: req.headers?.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1],
        requireBearer: true,
      });
      if (result?.user) req.user = result.user;
      return onSuccess();
    } catch (error) {
      return next(error);
    }
  };
  const retire: Middleware = async (req, _res, next) => {
    try {
      const result = await deps.family.retireRequest({ req, user: req.user });
      if (!result) return next(new Error('OpenID family binding was disabled during logout'));
      req[retiredFamily] = result;
      const b = result.binding;
      req.user = {
        id: b.appUserId,
        _id: b.appUserId,
        provider: 'openid',
        openidId: b.openidSubject,
        openidIssuer: b.openidIssuer,
        tenantId: b.tenantId,
      };
      return deps.runInIdentityContext ? deps.runInIdentityContext(b, next) : next();
    } catch (error) {
      return next(error);
    }
  };
  const authenticateLogout: Middleware = async (req, res, next) => {
    try {
      if (!(await deps.family.isEnabled())) return deps.nativeAuth(req, res, next);
      const cookies = parse(req.headers?.cookie ?? '');
      const hasOpenIDEvidence = Boolean(
        cookies.openid_user_id ||
          cookies.token_provider === 'openid' ||
          req.session?.openidTokens?.familyId,
      );
      // Cookie fields choose a verifier, never an identity; retireRequest verifies the proof itself.
      if (hasOpenIDEvidence) {
        return deps.requireSameOrigin(req, res, (error?: unknown) =>
          error ? next(error) : retire(req, res, next),
        );
      }
      // Local/API users retain native authentication. An OpenID principal cannot use this as fallback.
      return deps.nativeAuth(req, res, (error?: unknown) => {
        if (error) return next(error);
        return isOpenIDUser(req.user)
          ? deps.requireSameOrigin(req, res, (originError?: unknown) =>
              originError ? next(originError) : retire(req, res, next),
            )
          : next();
      });
    } catch (error) {
      return next(error);
    }
  };
  return { hydrate, authenticateLogout };
}

/** Only a verified retirement may select cleanup tokens; posted cookies cannot target another family. */
export function getOpenIDLogoutContext(req: BoundRequest): {
  parsedCookies: Record<string, string | undefined>;
  isOpenIdUser: boolean;
  refreshToken?: string;
  idToken?: string;
  logoutTokens: (string | undefined)[];
  identityContext: AuthIdentityContext;
} {
  const parsedCookies = parse(req.headers?.cookie ?? '');
  const isOpenIdUser = isOpenIDUser(req.user);
  const bound = req[retiredFamily];
  if (bound) {
    return {
      parsedCookies,
      isOpenIdUser: true,
      refreshToken: bound.tokens.refresh_token,
      idToken: bound.tokens.id_token,
      logoutTokens: [...bound.refreshTokens],
      identityContext: {
        appUserId: bound.binding.appUserId,
        openidSubject: bound.binding.openidSubject,
        openidIssuer: bound.binding.openidIssuer,
        tenantId: bound.binding.tenantId,
      },
    };
  }
  const session = req.session as OpenIDRequest['session'] & { openidLogoutIdToken?: string };
  const sessionRefreshToken = isOpenIdUser ? session?.openidTokens?.refreshToken : undefined;
  const refreshToken = parsedCookies.refreshToken || sessionRefreshToken;
  const idToken =
    (isOpenIdUser ? session?.openidTokens?.idToken || session?.openidLogoutIdToken : undefined) ||
    parsedCookies.openid_id_token;
  return {
    parsedCookies,
    isOpenIdUser,
    identityContext: {
      appUserId: req.user?.id ?? req.user?._id?.toString?.(),
      openidSubject: session?.openidTokens?.openidSubject ?? req.user?.openidId,
      openidIssuer: session?.openidTokens?.openidIssuer ?? req.user?.openidIssuer,
      tenantId: session?.openidTokens?.tenantId ?? req.user?.tenantId,
    },
    refreshToken,
    idToken,
    logoutTokens: isOpenIdUser
      ? [
          ...new Set(
            [parsedCookies.refreshToken, sessionRefreshToken].filter((v): v is string =>
              Boolean(v),
            ),
          ),
        ]
      : [refreshToken],
  };
}

export function getOpenIDLogoutPublicationKeys(req: BoundRequest): string[] {
  const keys = req[retiredFamily]?.publicationKeys;
  return (
    keys ?? [req.session?.openidTokens?.publicationFlightKey].filter((v): v is string => Boolean(v))
  );
}

export function createOpenIDLogoutBridgeCleanup(deps: {
  deleteAllRefreshTokenBridges: (input: { userId?: string; tenantId?: string }) => Promise<unknown>;
  deleteRefreshTokenBridges: (input: {
    refreshTokens: string[];
    userId: string;
    tenantId?: string;
  }) => Promise<unknown>;
}) {
  return (
    req: BoundRequest,
    identity: { userId?: string; tenantId?: string },
  ): Promise<unknown> => {
    const bound = req[retiredFamily];
    if (!bound) return deps.deleteAllRefreshTokenBridges(identity);
    return deps.deleteRefreshTokenBridges({
      refreshTokens: bound.refreshTokens,
      userId: bound.binding.appUserId!,
      tenantId: bound.binding.tenantId,
    });
  };
}

/** Persisted diagnostics are not part of the public logout response. */
export function sanitizeLogoutResult(result: { status: number; message?: string }): {
  status: number;
  message: string;
} {
  return {
    status: result.status,
    message: result.status === 200 ? 'Logout successful' : 'Unable to complete logout.',
  };
}

/** Preserve lifecycle fields only as one complete, trusted native publication binding. */
export function getOpenIDFamilyFields(input: {
  familyId?: string;
  lifecycleRevision?: number;
  credentialGeneration?: number;
}): { familyId?: string; lifecycleRevision?: number; credentialGeneration?: number } {
  if (
    input.familyId == null &&
    input.lifecycleRevision == null &&
    input.credentialGeneration == null
  ) {
    return {};
  }
  if (
    !input.familyId ||
    !Number.isInteger(input.lifecycleRevision) ||
    input.lifecycleRevision! < 1 ||
    !Number.isInteger(input.credentialGeneration) ||
    input.credentialGeneration! < 1
  ) {
    throw new Error('Incomplete OpenID application publication binding');
  }
  return {
    familyId: input.familyId,
    lifecycleRevision: input.lifecycleRevision,
    credentialGeneration: input.credentialGeneration,
  };
}

/** Tenant scope is taken from the verified application family, never posted identity fields. */
export function createOpenIDFamilyTenantRunner(deps: {
  tenantStorage: {
    run: (scope: { tenantId: string; userId?: string }, next: () => unknown) => unknown;
  };
  runAsSystem: (next: () => unknown) => unknown;
}): (binding: OpenIDFamilyBinding, next: () => unknown) => unknown {
  return (binding: OpenIDFamilyBinding, next: () => unknown) =>
    binding.tenantId
      ? deps.tenantStorage.run({ tenantId: binding.tenantId, userId: binding.appUserId }, next)
      : deps.runAsSystem(next);
}

/** A durable local retirement is complete even if late credential cleanup still needs a retry. */
export function createOpenIDLogoutFinalizer(deps: {
  family: Pick<OpenIDFamilyService, 'markRetirementCleaned'>;
}): (
  req: BoundRequest,
  result: { status: number; message?: string },
) => Promise<{
  status: number;
  message: string;
  cleanup_pending?: boolean;
}> {
  return async (req, result) => {
    const safe = sanitizeLogoutResult(result);
    if (!req[retiredFamily] || result.status !== 200) return safe;
    let confirmed = false;
    try {
      confirmed = await deps.family.markRetirementCleaned({ req, user: req.user });
    } catch {
      /* The persisted cleanupPending record remains available for retry. */
    }
    return confirmed
      ? safe
      : {
          status: 200,
          message: 'Signed out of this application. Some sign-out cleanup is still pending.',
          cleanup_pending: true,
        };
  };
}

/** Native publication ownership is derived only from this family's verified identity and RT history. */
export function createOpenIDFamilyPublicationKeys(deps: {
  createNativeKey: (input: {
    refreshToken: string;
    identityContext: AuthIdentityContext;
  }) => string | null | undefined;
  createBridgeKey: (input: {
    oldRefreshToken: string;
    userId: string;
    openidIssuer: string;
    tenantId?: string;
  }) => string | null | undefined;
}): (identity: OpenIDFamilyIdentity, refreshTokens: string[]) => string[] {
  return (identity, refreshTokens) => [
    ...new Set(
      refreshTokens
        .flatMap((refreshToken) => [
          deps.createNativeKey({
            refreshToken,
            identityContext: {
              appUserId: identity.appUserId,
              openidSubject: identity.openidSubject,
              openidIssuer: identity.openidIssuer,
              tenantId: identity.tenantId || undefined,
            },
          }),
          deps.createBridgeKey({
            oldRefreshToken: refreshToken,
            userId: identity.appUserId,
            openidIssuer: identity.openidIssuer,
            tenantId: identity.tenantId || undefined,
          }),
        ])
        .filter((key): key is string => typeof key === 'string' && key.length > 0),
    ),
  ];
}
