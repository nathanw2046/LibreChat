import { parse } from 'cookie';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  OpenIDFamilyBearer,
  OpenIDFamilyIdentity,
  OpenIDFamilyRecord,
  OpenIDFamilyStorage,
} from '@librechat/data-schemas';
import type {
  AuthIdentityContext,
  OIDCTokens,
  OpenIDRequest,
  OpenIDTokenSet,
  OpenIDUser,
  RefreshFlightRecord,
  SessionOpenIDTokens,
} from './types';
import { getValidOpenIDReuseCredential } from './reuseCredential';
import { OpenIDFamilyError } from './familyErrors';

export interface OpenIDFamilyConfig {
  enabled?: boolean;
  applicationId?: string;
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  maxRefreshHistory?: number;
}
export interface OpenIDFamilyBinding extends AuthIdentityContext {
  familyId: string;
  lifecycleRevision: number;
  credentialGeneration: number;
}
interface IdentityReceipt {
  applicationId: string;
  familyId: string;
  lifecycleRevision: number;
  generation: number;
  appUserId: string;
  openidSubject: string;
  openidIssuer: string;
  tenantId: string;
  accessHash: string;
  refreshHash: string;
  identityRetired?: boolean;
}
interface Snapshot {
  accessToken: string;
  idToken?: string;
  refreshToken: string;
  refreshTokenHistory: string[];
  accessTokenExpiresAt?: number;
  lastRefreshedAt: number;
}
interface Input {
  req: OpenIDRequest;
  user?: OpenIDUser;
  retirementReason?: 'local_logout' | 'invalid_grant' | 'new_login';
}
export interface OpenIDFamilyHydration {
  binding: OpenIDFamilyBinding;
  tokens: OIDCTokens;
  user?: OpenIDUser;
}
export interface OpenIDFamilyRetirement {
  binding: OpenIDFamilyBinding;
  refreshTokens: string[];
  publicationKeys: string[];
  tokens: OIDCTokens;
}
interface Deps {
  db: OpenIDFamilyStorage;
  encrypt: (value: string) => Promise<string>;
  decrypt: (value: string) => Promise<string>;
  getConfig: () => OpenIDFamilyConfig | Promise<OpenIDFamilyConfig>;
  getJwtRefreshSecret: () => string | undefined;
  getSessionLifetimeMs: () => number;
  /** Only a trusted local token-endpoint adapter may prove consumption did not begin. */
  isGrantDefinitelyNotConsumed?: (error: unknown) => boolean;
  isInvalidGrantError?: (error: unknown) => boolean;
  normalizeIssuer?: (issuer: string) => string;
  getPublicationKeys?: (identity: OpenIDFamilyIdentity, refreshTokens: string[]) => string[];
  validateTokenIdentity?: (
    tokens: OpenIDTokenSet,
    identity: OpenIDFamilyIdentity,
  ) => boolean | Promise<boolean>;
  setNativeGrantPhase?: (data: {
    key: string;
    ownerId: string;
    phase: 'acquired' | 'grant_started';
    expiresAt: Date;
  }) => Promise<unknown>;
}
export interface OpenIDFamilyService {
  isEnabled(): Promise<boolean>;
  hydrateRequest(
    input: Input & {
      bearer?: string;
      requireBearer?: boolean;
      deadline?: number;
      signal?: AbortSignal;
    },
  ): Promise<OpenIDFamilyHydration | null>;
  establishFreshLogin(
    input: Input & {
      user: OpenIDUser;
      tokens: OpenIDTokenSet;
      identityContext?: AuthIdentityContext;
    },
  ): Promise<OpenIDFamilyHydration | null>;
  assertRequestCurrent(input: Input): Promise<OpenIDFamilyBinding | null>;
  retireRequest(input: Input): Promise<OpenIDFamilyRetirement | null>;
  retireForReauth(input: Input): Promise<OpenIDFamilyRetirement | null>;
  markRetirementCleaned(input: Input): Promise<boolean>;
  recoverRejectedGrant(
    input: Input & {
      user: OpenIDUser;
      readPublication: (key: string) => Promise<(RefreshFlightRecord & { key?: string }) | null>;
    },
  ): Promise<OpenIDFamilyHydration | null>;
  retireRejectedGrant(input: Input): Promise<boolean>;
  retireForIdentityFailure(
    input: Input & { user: OpenIDUser; tokens: OpenIDTokenSet },
  ): Promise<boolean>;
  registerCredentialResult(input: {
    req: OpenIDRequest;
    tokens: OpenIDTokenSet;
    familyId?: string;
    lifecycleRevision?: number;
    credentialGeneration?: number;
  }): void;
  resolveRefreshTokenReferences(
    input: Input & {
      browserRefreshToken?: string;
      previousSessionRefreshToken?: string;
    },
  ): Promise<{ browserRefreshToken?: string; previousSessionRefreshToken?: string }>;
  recoverCommittedResult(
    input: Input & {
      user: OpenIDUser;
      tokens: OpenIDTokenSet;
      assertPublication: () => Promise<unknown>;
    },
  ): Promise<OpenIDFamilyHydration | null>;
  runRefresh(
    input: Input & {
      user: OpenIDUser;
      refreshToken: string;
      operation: () => Promise<OpenIDTokenSet>;
      assertLeaseOwned?: () => Promise<unknown>;
      setNativeGrantPhase?: Deps['setNativeGrantPhase'];
    },
  ): Promise<OpenIDTokenSet>;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const timestamp = (value: Date) => new Date(value).getTime();
const jwtExp = (token?: string): number | undefined => {
  if (!token) return undefined;
  try {
    const value = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as {
      exp?: number;
    };
    return typeof value.exp === 'number' && Number.isFinite(value.exp) ? value.exp : undefined;
  } catch {
    return undefined;
  }
};
const binding = (row: OpenIDFamilyRecord): OpenIDFamilyBinding => ({
  familyId: row.familyId,
  lifecycleRevision: row.lifecycleRevision,
  credentialGeneration: row.currentCredentialGeneration,
  appUserId: row.appUserId,
  openidSubject: row.openidSubject,
  openidIssuer: row.openidIssuer,
  tenantId: row.tenantId || undefined,
});
const toTokens = (tokens: Snapshot): OIDCTokens => ({
  access_token: tokens.accessToken,
  id_token: tokens.idToken,
  refresh_token: tokens.refreshToken,
  expires_at: tokens.accessTokenExpiresAt,
});

/** Optional application-session boundary over the native refresh coordinator and Mongo store. */
export function createOpenIDFamilyService(deps: Deps): OpenIDFamilyService {
  const { db, encrypt, decrypt, getJwtRefreshSecret, getSessionLifetimeMs } = deps;
  const freshBindings = new WeakMap<
    OpenIDRequest,
    { familyId: string; lifecycleRevision: number; userId: string }
  >();
  const retirementReceipts = new WeakMap<
    OpenIDRequest,
    { applicationId: string; familyId: string; recordVersion: number }
  >();
  const installedReceipts = new WeakMap<OpenIDRequest, IdentityReceipt>();
  const resultReceipts = new WeakMap<
    OpenIDTokenSet,
    { req: OpenIDRequest; receipt: IdentityReceipt }
  >();
  const rejectedGrants = new WeakMap<
    OpenIDRequest,
    {
      applicationId: string;
      familyId: string;
      sourceRefreshToken: string;
      generation: number;
      attemptId: string;
      ownerId: string;
    }
  >();
  async function config() {
    let value: OpenIDFamilyConfig;
    try {
      value = await deps.getConfig();
    } catch {
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
    if (!value.enabled) return null;
    if (!value.applicationId?.trim()) throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    return { ...value, applicationId: value.applicationId.trim() };
  }
  const io = async <T>(operation: Promise<T>): Promise<T> => {
    try {
      return await operation;
    } catch (error) {
      if (error instanceof OpenIDFamilyError) throw error;
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
  };
  const identity = (user: OpenIDUser, context?: AuthIdentityContext): OpenIDFamilyIdentity => {
    const appUserId = context?.appUserId ?? user.id ?? user._id?.toString();
    const subject = context?.openidSubject ?? user.openidId;
    const issuer = context?.openidIssuer ?? user.openidIssuer;
    if (!appUserId || !subject || !issuer)
      throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
    return {
      appUserId,
      openidSubject: subject,
      openidIssuer: deps.normalizeIssuer?.(issuer) ?? issuer.replace(/\/$/, ''),
      tenantId: context?.tenantId ?? user.tenantId ?? '',
    };
  };
  function matches(row: OpenIDFamilyRecord, user?: OpenIDUser) {
    if (!user) return;
    const expected = identity(user);
    if (
      Object.entries(expected).some(
        ([key, value]) => row[key as keyof OpenIDFamilyIdentity] !== value,
      )
    )
      throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
  }
  function proof(req: OpenIDRequest) {
    const cookies = parse(req.headers?.cookie ?? '');
    const fresh = freshBindings.get(req);
    if (fresh) return { ...fresh, cookies };
    const marker = getValidOpenIDReuseCredential(
      cookies,
      getJwtRefreshSecret(),
      cookies.refreshToken,
    );
    const session = req.session?.openidTokens;
    if (cookies.openid_user_id && !marker)
      throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    if (marker?.familyId && session?.familyId && marker.familyId !== session.familyId)
      throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
    const familyId = marker?.familyId ?? session?.familyId;
    const lifecycleRevision = marker?.lifecycleRevision ?? session?.lifecycleRevision;
    const userId = marker?.userId ?? session?.appUserId;
    if (!familyId || !Number.isInteger(lifecycleRevision) || !userId)
      throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    return { familyId, lifecycleRevision, userId, cookies };
  }
  async function bound(input: Input, applicationId: string, allowRetired = false) {
    const supplied = proof(input.req);
    const row = await io(db.findOpenIDFamily({ applicationId, familyId: supplied.familyId }));
    if (!row || row.appUserId !== supplied.userId)
      throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    matches(row, input.user);
    if (!allowRetired && row.status !== 'live')
      throw new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
    // A retired record advances lifecycle once; its old, authenticated proof may retry cleanup.
    const acceptedRevision =
      row.status === 'retired' && allowRetired ? row.lifecycleRevision - 1 : row.lifecycleRevision;
    if (supplied.lifecycleRevision !== acceptedRevision)
      throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
    if (!allowRetired && timestamp(row.absoluteExpiresAt) <= Date.now())
      throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    return { row, supplied };
  }
  async function snapshot(row: OpenIDFamilyRecord): Promise<Snapshot> {
    let value: Snapshot;
    try {
      value = JSON.parse(await decrypt(row.encryptedActiveCredential)) as Snapshot;
    } catch {
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    }
    if (!value.accessToken || !value.refreshToken || typeof value.lastRefreshedAt !== 'number')
      throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
    return value;
  }
  async function assertTokenIdentity(
    tokens: OpenIDTokenSet,
    expected: OpenIDFamilyIdentity,
    verifiedLogin = false,
  ): Promise<void> {
    const normalize = (value: string) => deps.normalizeIssuer?.(value) ?? value.replace(/\/$/, '');
    const inspect = (claims: { sub?: unknown; iss?: unknown } | undefined) => {
      if (
        !claims ||
        claims.sub !== expected.openidSubject ||
        typeof claims.iss !== 'string' ||
        normalize(claims.iss) !== normalize(expected.openidIssuer)
      )
        throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
    };
    const payload = (value?: string): { sub?: unknown; iss?: unknown } | undefined => {
      if (!value || value.split('.').length !== 3) return undefined;
      try {
        return JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString()) as {
          sub?: unknown;
          iss?: unknown;
        };
      } catch {
        throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
      }
    };
    let proved = false;
    if (tokens.claims) {
      const claims = tokens.claims();
      if (claims) {
        inspect(claims);
        proved = true;
      }
    }
    const access = payload(tokens.access_token);
    if (access) {
      // Consistency check for a response from the trusted token endpoint, not a replacement for
      // SDK/MT signature, audience, purpose and expiry verification.
      inspect(access);
      proved = true;
    }
    const identityToken = payload(tokens.id_token);
    if (identityToken) {
      inspect(identityToken);
      if (verifiedLogin) proved = true;
    }
    if (!proved && deps.validateTokenIdentity)
      proved = await deps.validateTokenIdentity(tokens, expected);
    if (!proved) throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
  }
  function makeSnapshot(tokens: OpenIDTokenSet, previous?: Snapshot): Snapshot {
    const accessToken = tokens.access_token;
    const refreshToken = tokens.refresh_token ?? previous?.refreshToken;
    if (!accessToken || !refreshToken) throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    const now = Date.now();
    const duration = Number(tokens.expires_in);
    const known = [
      tokens.expires_at,
      jwtExp(accessToken),
      Number.isFinite(duration) && duration > 0 ? Math.floor(now / 1000) + duration : undefined,
    ].filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    return {
      accessToken,
      refreshToken,
      refreshTokenHistory: [
        ...new Set([
          ...(previous?.refreshTokenHistory ?? []),
          ...(previous ? [previous.refreshToken] : []),
          refreshToken,
        ]),
      ],
      idToken: tokens.id_token ?? previous?.idToken,
      accessTokenExpiresAt: known.length ? Math.min(...known) : undefined,
      lastRefreshedAt: now,
    };
  }
  function bearers(tokens: Snapshot, previous: OpenIDFamilyBearer[], expiresAt: Date) {
    const values = previous.filter((item) => timestamp(item.expiresAt) > Date.now());
    for (const [token, expires] of [
      [tokens.idToken, jwtExp(tokens.idToken)],
      [tokens.accessToken, tokens.accessTokenExpiresAt],
    ] as const) {
      if (!token || expires == null) continue;
      values.push({
        hash: hash(token),
        expiresAt: new Date(Math.min(expires * 1000, timestamp(expiresAt))),
      });
    }
    return [...new Map(values.map((value) => [value.hash, value])).values()];
  }
  function install(req: OpenIDRequest, row: OpenIDFamilyRecord, tokens: Snapshot) {
    if (!req.session) throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
    const previous = req.session.openidTokens;
    const sameGeneration =
      previous?.familyId === row.familyId &&
      previous.credentialGeneration === row.currentCredentialGeneration;
    req.session.openidTokens = {
      accessToken: tokens.accessToken,
      idToken: tokens.idToken,
      refreshToken: tokens.refreshToken,
      accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      lastRefreshedAt: tokens.lastRefreshedAt,
      browserRefreshToken:
        previous?.familyId === row.familyId &&
        previous.browserRefreshToken &&
        tokens.refreshTokenHistory.includes(previous.browserRefreshToken) &&
        row.refreshTokenHashes.includes(
          hash(
            row.applicationId + '\x1f' + row.openidIssuer + '\x1f' + previous.browserRefreshToken,
          ),
        )
          ? previous.browserRefreshToken
          : undefined,
      expiresAt: timestamp(row.absoluteExpiresAt),
      appUserId: row.appUserId,
      openidSubject: row.openidSubject,
      openidIssuer: row.openidIssuer,
      tenantId: row.tenantId || undefined,
      familyId: row.familyId,
      lifecycleRevision: row.lifecycleRevision,
      credentialGeneration: row.currentCredentialGeneration,
      ...(sameGeneration
        ? {
            publicationFlightKey: previous?.publicationFlightKey,
            publicationFlightOwnerId: previous?.publicationFlightOwnerId,
            publicationFlightCreatedAt: previous?.publicationFlightCreatedAt,
          }
        : {}),
    } satisfies SessionOpenIDTokens;
    // Receipt comes only from a successfully read/activated durable family snapshot.
    installedReceipts.set(req, {
      applicationId: row.applicationId,
      familyId: row.familyId,
      lifecycleRevision: row.lifecycleRevision,
      generation: row.currentCredentialGeneration,
      appUserId: row.appUserId,
      openidSubject: row.openidSubject,
      openidIssuer: row.openidIssuer,
      tenantId: row.tenantId,
      accessHash: hash(tokens.accessToken),
      refreshHash: hash(tokens.refreshToken),
    });
  }
  function hydration(
    input: Input,
    row: OpenIDFamilyRecord,
    tokens: Snapshot,
  ): OpenIDFamilyHydration {
    install(input.req, row, tokens);
    const currentTokens = toTokens(tokens);
    service.registerCredentialResult({
      req: input.req,
      tokens: currentTokens,
      familyId: row.familyId,
      lifecycleRevision: row.lifecycleRevision,
      credentialGeneration: row.currentCredentialGeneration,
    });
    return {
      binding: binding(row),
      tokens: currentTokens,
      user: input.user ? { ...input.user, federatedTokens: currentTokens } : undefined,
    };
  }
  async function current(input: Input, applicationId: string) {
    const state = await bound(input, applicationId);
    return state.row;
  }

  const service: OpenIDFamilyService = {
    async isEnabled() {
      return (await config()) != null;
    },
    async establishFreshLogin(input) {
      const settings = await config();
      if (!settings) return null;
      const existing = freshBindings.get(input.req);
      if (existing) {
        const already = await current(input, settings.applicationId);
        return hydration(input, already, await snapshot(already));
      }
      const previousRequest: OpenIDRequest = {
        headers: { ...input.req.headers },
        session: input.req.session?.openidTokens
          ? { openidTokens: { ...input.req.session.openidTokens } }
          : undefined,
      };
      let retirePrevious = false;
      try {
        proof(previousRequest);
        retirePrevious = true;
      } catch (error) {
        if (error instanceof OpenIDFamilyError && error.code === 'OPENID_FAMILY_IDENTITY_MISMATCH')
          throw error;
      }
      const lifetime = getSessionLifetimeMs();
      if (!(lifetime > 0 && Number.isFinite(lifetime)))
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      const who = identity(input.user, input.identityContext);
      await assertTokenIdentity(input.tokens, who, true);
      const tokens = makeSnapshot(input.tokens);
      const familyId = randomUUID();
      const createdAt = new Date();
      const absoluteExpiresAt = new Date(createdAt.getTime() + lifetime);
      const grant = hash(
        settings.applicationId + '\x1f' + who.openidIssuer + '\x1f' + tokens.refreshToken,
      );
      const row: OpenIDFamilyRecord = {
        ...who,
        applicationId: settings.applicationId,
        familyId,
        credentialGrantRef: grant,
        refreshTokenHashes: [grant],
        status: 'live',
        lifecycleRevision: 1,
        recordVersion: 1,
        currentCredentialGeneration: 1,
        encryptedActiveCredential: await io(encrypt(JSON.stringify(tokens))),
        acceptedBearers: bearers(tokens, [], absoluteExpiresAt),
        absoluteExpiresAt,
        createdAt,
        updatedAt: createdAt,
      };
      let stored;
      try {
        stored = await db.createOpenIDFamily(row);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 11000)
          throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      }
      if (retirePrevious) {
        try {
          await service.retireRequest({ req: previousRequest, retirementReason: 'new_login' });
        } catch (error) {
          // A fresh, IdP-verified login must not be blocked by stale browser cookies whose
          // previous family record no longer exists in storage.
          if (
            !(
              error instanceof OpenIDFamilyError &&
              error.code === 'OPENID_FAMILY_REAUTH_REQUIRED'
            )
          )
            throw error;
        }
      }
      freshBindings.set(input.req, {
        familyId: stored.familyId,
        lifecycleRevision: stored.lifecycleRevision,
        userId: stored.appUserId,
      });
      return hydration(input, stored, tokens);
    },
    async hydrateRequest(input) {
      const settings = await config();
      if (!settings) return null;
      const deadline = input.deadline ?? Date.now() + (settings.waitTimeoutMs ?? 10000);
      let row = await current(input, settings.applicationId);
      for (;;) {
        input.signal?.throwIfAborted();
        const attempt = row.outstandingRefreshAttempt;
        if (!attempt) break;
        if (attempt.phase === 'result_persisted' && attempt.encryptedCandidate) {
          const candidate = JSON.parse(await io(decrypt(attempt.encryptedCandidate))) as Snapshot;
          const recovered = await io(
            db.activateOpenIDFamilyCredential({
              applicationId: settings.applicationId,
              familyId: row.familyId,
              ownerId: attempt.ownerId,
              expectedVersion: row.recordVersion,
              refreshTokenHash: hash(
                settings.applicationId +
                  '\x1f' +
                  row.openidIssuer +
                  '\x1f' +
                  candidate.refreshToken,
              ),
              acceptedBearers: bearers(candidate, row.acceptedBearers, row.absoluteExpiresAt),
            }),
          );
          row = recovered ?? (await current(input, settings.applicationId));
          continue;
        }
        if (attempt.phase === 'awaiting_recovery')
          throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
        if (
          attempt.phase === 'acquired' &&
          (!attempt.acquiredAt ||
            timestamp(attempt.acquiredAt) + (settings.waitTimeoutMs ?? 10000) <= Date.now())
        ) {
          await io(
            db.releaseOpenIDFamilyRefresh({
              applicationId: settings.applicationId,
              familyId: row.familyId,
              ownerId: attempt.ownerId,
            }),
          );
          row = await current(input, settings.applicationId);
          continue;
        }
        if (attempt.phase === 'uncertain')
          throw new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
        if (Date.now() >= deadline) {
          if (attempt.phase === 'grant_started') {
            await io(
              db.freezeOpenIDFamilyRefresh({
                applicationId: settings.applicationId,
                familyId: row.familyId,
                ownerId: attempt.ownerId,
              }),
            );
            throw new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
          }
          throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
        }
        await delay(settings.pollIntervalMs ?? 100, undefined, { signal: input.signal });
        row = await current(input, settings.applicationId);
      }
      if (input.requireBearer) {
        const raw =
          input.bearer ?? input.req.headers?.authorization?.match(/^Bearer\s+([^\s]+)$/i)?.[1];
        if (
          !raw ||
          !row.acceptedBearers.some(
            (entry) => entry.hash === hash(raw) && timestamp(entry.expiresAt) > Date.now(),
          )
        )
          throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
      }
      return hydration(input, row, await snapshot(row));
    },
    async assertRequestCurrent(input) {
      const settings = await config();
      if (!settings) return null;
      const row = await current(input, settings.applicationId);
      if (row.outstandingRefreshAttempt?.phase === 'awaiting_recovery')
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      if (row.outstandingRefreshAttempt)
        throw new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
      return binding(row);
    },
    async recoverCommittedResult(input) {
      const settings = await config();
      if (!settings) return null;
      const row = await current(input, settings.applicationId);
      const attempt = row.outstandingRefreshAttempt;
      if (attempt?.phase !== 'awaiting_recovery') return null;
      const publication = await input.assertPublication();
      if (
        !publication ||
        typeof publication !== 'object' ||
        !('status' in publication) ||
        publication.status !== 'completed' ||
        !('encryptedResult' in publication) ||
        typeof publication.encryptedResult !== 'string'
      )
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      const active = await snapshot(row);
      const allowedKeys = deps.getPublicationKeys?.(row, [active.refreshToken]) ?? [];
      if (
        !('key' in publication) ||
        typeof publication.key !== 'string' ||
        !allowedKeys.includes(publication.key)
      )
        throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
      const published = JSON.parse(await io(decrypt(publication.encryptedResult))) as {
        tokenset?: OpenIDTokenSet;
      } & OpenIDTokenSet;
      const proved = published.tokenset ?? published;
      if (
        !proved.access_token ||
        (input.tokens.access_token && proved.access_token !== input.tokens.access_token) ||
        !proved.refresh_token ||
        (input.tokens.refresh_token && proved.refresh_token !== input.tokens.refresh_token)
      )
        throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
      const predecessor =
        (published as { predecessorAccessToken?: string; __predecessorAccessToken?: string })
          .predecessorAccessToken ??
        (published as { __predecessorAccessToken?: string }).__predecessorAccessToken;
      const candidate = makeSnapshot({ ...proved, expires_in: undefined }, active);
      if (
        predecessor !== active.accessToken ||
        candidate.accessToken === active.accessToken ||
        (candidate.accessTokenExpiresAt ?? 0) <= Date.now() / 1000 + 30
      )
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      await assertTokenIdentity(proved, row, true);
      const stored = await io(
        db.storeOpenIDFamilyCandidate({
          applicationId: settings.applicationId,
          familyId: row.familyId,
          ownerId: attempt.ownerId,
          encryptedCandidate: await io(encrypt(JSON.stringify(candidate))),
        }),
      );
      if (!stored) throw new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
      const activated = await io(
        db.activateOpenIDFamilyCredential({
          applicationId: settings.applicationId,
          familyId: row.familyId,
          ownerId: attempt.ownerId,
          expectedVersion: stored.recordVersion,
          refreshTokenHash: hash(
            settings.applicationId + '\x1f' + row.openidIssuer + '\x1f' + candidate.refreshToken,
          ),
          acceptedBearers: bearers(candidate, stored.acceptedBearers, stored.absoluteExpiresAt),
        }),
      );
      if (!activated) throw new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
      return hydration(input, activated, candidate);
    },
    async resolveRefreshTokenReferences(input) {
      const settings = await config();
      if (!settings)
        return {
          browserRefreshToken: input.browserRefreshToken,
          previousSessionRefreshToken: input.previousSessionRefreshToken,
        };
      const row = await current(input, settings.applicationId);
      const active = await snapshot(row);
      const owned = (token?: string) =>
        token &&
        active.refreshTokenHistory.includes(token) &&
        row.refreshTokenHashes.includes(
          hash(settings.applicationId + '\x1f' + row.openidIssuer + '\x1f' + token),
        )
          ? token
          : undefined;
      const rejected = rejectedGrants.get(input.req);
      const source =
        rejected?.familyId === row.familyId ? owned(rejected.sourceRefreshToken) : undefined;
      return {
        browserRefreshToken: owned(input.browserRefreshToken),
        previousSessionRefreshToken: owned(input.previousSessionRefreshToken) ?? source,
      };
    },
    async recoverRejectedGrant(input) {
      const settings = await config();
      if (!settings) return null;
      const rejected = rejectedGrants.get(input.req);
      if (!rejected || rejected.applicationId !== settings.applicationId)
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      const row = await current(input, settings.applicationId);
      if (row.familyId !== rejected.familyId)
        throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
      const active = await snapshot(row);
      if (row.currentCredentialGeneration > rejected.generation && !row.outstandingRefreshAttempt) {
        if (
          (active.accessTokenExpiresAt ?? jwtExp(active.accessToken) ?? 0) <=
          Date.now() / 1000 + 30
        )
          throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
        return hydration(input, row, active);
      }
      const attempt = row.outstandingRefreshAttempt;
      if (
        row.currentCredentialGeneration !== rejected.generation ||
        attempt?.phase !== 'awaiting_recovery' ||
        attempt.ownerId !== rejected.ownerId ||
        attempt.id !== rejected.attemptId
      )
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      // Only this pending generation's current RT may advance it. Historical family ownership
      // alone is insufficient: an old completed row could otherwise replay an older credential.
      const keys = deps.getPublicationKeys?.(row, [active.refreshToken]) ?? [];
      for (const key of keys) {
        const publication = await io(input.readPublication(key));
        if (
          !publication ||
          publication.status !== 'completed' ||
          publication.revocationRequestedAt ||
          !publication.ownerId ||
          !publication.encryptedResult ||
          publication.key !== key
        )
          continue;
        const value = JSON.parse(await io(decrypt(publication.encryptedResult))) as {
          tokenset?: OpenIDTokenSet;
          predecessorAccessToken?: string;
          __predecessorAccessToken?: string;
        } & OpenIDTokenSet;
        const tokens = value.tokenset ?? value;
        const predecessor = value.predecessorAccessToken ?? value.__predecessorAccessToken;
        if (
          !tokens.access_token ||
          !tokens.refresh_token ||
          predecessor !== active.accessToken ||
          tokens.access_token === active.accessToken ||
          (makeSnapshot({ ...tokens, expires_in: undefined }, active).accessTokenExpiresAt ?? 0) <=
            Date.now() / 1000 + 30
        )
          continue; // Belongs to this key, but cannot advance this rejected generation.
        const recovered = await service.recoverCommittedResult({
          req: input.req,
          user: input.user,
          tokens: {},
          assertPublication: async () => publication,
        });
        if (recovered) return recovered;
      }
      return null;
    },
    async retireRejectedGrant(input) {
      const settings = await config();
      if (!settings) return false;
      const rejected = rejectedGrants.get(input.req);
      if (!rejected || rejected.applicationId !== settings.applicationId) return false;
      const { row } = await bound(input, settings.applicationId, true);
      if (
        row.familyId !== rejected.familyId ||
        row.currentCredentialGeneration !== rejected.generation
      )
        return false;
      if (row.status === 'retired') return row.retiredReason === 'invalid_grant';
      const attempt = row.outstandingRefreshAttempt;
      if (
        attempt?.phase !== 'awaiting_recovery' ||
        attempt.ownerId !== rejected.ownerId ||
        attempt.id !== rejected.attemptId
      )
        return false;
      const retired = await io(
        db.retireOpenIDFamily({
          applicationId: settings.applicationId,
          familyId: row.familyId,
          expectedVersion: row.recordVersion,
          reason: 'invalid_grant',
        }),
      );
      if (!retired) return false; // Never loop over a concurrently recovered generation.
      retirementReceipts.set(input.req, {
        applicationId: settings.applicationId,
        familyId: row.familyId,
        recordVersion: retired.recordVersion,
      });
      return true;
    },
    registerCredentialResult(input) {
      const receipt = installedReceipts.get(input.req);
      if (
        !receipt ||
        input.familyId !== receipt.familyId ||
        input.lifecycleRevision !== receipt.lifecycleRevision ||
        input.credentialGeneration !== receipt.generation ||
        !input.tokens.access_token ||
        !input.tokens.refresh_token ||
        hash(input.tokens.access_token) !== receipt.accessHash ||
        hash(input.tokens.refresh_token) !== receipt.refreshHash
      )
        return;
      // Identity belongs to this exact internal result object, not its serialized fields.
      resultReceipts.set(input.tokens, { req: input.req, receipt });
    },
    async retireForIdentityFailure(input) {
      const settings = await config();
      if (!settings) return false;
      const acknowledged = resultReceipts.get(input.tokens);
      if (!acknowledged || acknowledged.req !== input.req) return false;
      const receipt = acknowledged.receipt;
      if (
        receipt.applicationId !== settings.applicationId ||
        !input.tokens.access_token ||
        !input.tokens.refresh_token ||
        hash(input.tokens.access_token) !== receipt.accessHash ||
        hash(input.tokens.refresh_token) !== receipt.refreshHash
      )
        return false;
      let row: OpenIDFamilyRecord;
      try {
        row = (await bound(input, settings.applicationId, true)).row;
      } catch (error) {
        if (error instanceof OpenIDFamilyError && error.statusCode === 401) return false;
        throw error;
      }
      if (
        row.familyId !== receipt.familyId ||
        row.appUserId !== receipt.appUserId ||
        row.openidSubject !== receipt.openidSubject ||
        row.openidIssuer !== receipt.openidIssuer ||
        row.tenantId !== receipt.tenantId ||
        row.currentCredentialGeneration !== receipt.generation
      )
        return false;
      if (row.status === 'retired')
        return (
          receipt.identityRetired === true &&
          row.lifecycleRevision === receipt.lifecycleRevision + 1 &&
          row.retiredReason === 'identity_rejected'
        );
      if (row.lifecycleRevision !== receipt.lifecycleRevision) return false;
      const active = await snapshot(row);
      if (
        hash(active.accessToken) !== receipt.accessHash ||
        hash(active.refreshToken) !== receipt.refreshHash
      )
        return false;
      const retired = await io(
        db.retireOpenIDFamily({
          applicationId: settings.applicationId,
          familyId: row.familyId,
          expectedVersion: row.recordVersion,
          reason: 'identity_rejected',
        }),
      );
      if (!retired) return false; // One CAS only: a different winner is never re-read and retired.
      receipt.identityRetired = true;
      retirementReceipts.set(input.req, {
        applicationId: settings.applicationId,
        familyId: row.familyId,
        recordVersion: retired.recordVersion,
      });
      return true;
    },
    async retireForReauth(input) {
      if (!(await config())) return null;
      if (!rejectedGrants.has(input.req) || !(await service.retireRejectedGrant(input)))
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      return service.retireRequest({ ...input, retirementReason: 'invalid_grant' });
    },
    async markRetirementCleaned(input) {
      const settings = await config();
      if (!settings) return true;
      const receipt = retirementReceipts.get(input.req);
      if (!receipt || receipt.applicationId !== settings.applicationId)
        throw new OpenIDFamilyError('OPENID_FAMILY_IDENTITY_MISMATCH');
      const cleaned = await io(
        db.completeOpenIDFamilyCleanup({
          applicationId: receipt.applicationId,
          familyId: receipt.familyId,
          expectedVersion: receipt.recordVersion,
        }),
      );
      // A late candidate changes recordVersion, so the old cleanup cannot erase its pending work.
      if (cleaned) return true;
      const observed = await io(
        db.findOpenIDFamily({ applicationId: receipt.applicationId, familyId: receipt.familyId }),
      );
      return observed?.status === 'retired' && observed.cleanupPending === false;
    },
    async retireRequest(input) {
      const settings = await config();
      if (!settings) return null;
      const state = await bound(input, settings.applicationId, true);
      const supplied = state.supplied;
      let row = state.row;
      const deadline = Date.now() + (settings.waitTimeoutMs ?? 10000);
      while (row.status === 'live') {
        if (Date.now() >= deadline) throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
        const retired = await io(
          db.retireOpenIDFamily({
            applicationId: settings.applicationId,
            familyId: row.familyId,
            expectedVersion: row.recordVersion,
            reason: input.retirementReason ?? 'local_logout',
          }),
        );
        if (retired) {
          row = retired;
          break;
        }
        const next = await io(
          db.findOpenIDFamily({ applicationId: settings.applicationId, familyId: row.familyId }),
        );
        if (!next) throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
        row = next;
      }
      const active = await snapshot(row);
      const refreshTokens = new Set([...active.refreshTokenHistory, active.refreshToken]);
      if (supplied.cookies.refreshToken) {
        const fingerprint = hash(
          settings.applicationId +
            '\x1f' +
            row.openidIssuer +
            '\x1f' +
            supplied.cookies.refreshToken,
        );
        if (row.refreshTokenHashes.includes(fingerprint))
          refreshTokens.add(supplied.cookies.refreshToken);
      }
      if (row.outstandingRefreshAttempt?.encryptedCandidate) {
        const late = JSON.parse(
          await io(decrypt(row.outstandingRefreshAttempt.encryptedCandidate)),
        ) as Snapshot;
        for (const token of late.refreshTokenHistory ?? []) refreshTokens.add(token);
        if (late.refreshToken) refreshTokens.add(late.refreshToken);
      }
      retirementReceipts.set(input.req, {
        applicationId: settings.applicationId,
        familyId: row.familyId,
        recordVersion: row.recordVersion,
      });
      return {
        binding: binding(row),
        tokens: toTokens(active),
        refreshTokens: [...refreshTokens],
        // Native revocation derives keys from this family's complete trusted refresh-token history.
        // A bare session publication key has no independent family proof and cannot target cleanup.
        publicationKeys: [],
      };
    },
    async runRefresh(input) {
      const settings = await config();
      if (!settings) return input.operation();
      const row = await current(input, settings.applicationId);
      const pending = row.outstandingRefreshAttempt;
      if (pending?.phase === 'awaiting_recovery')
        throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      if (pending?.phase === 'uncertain')
        throw new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
      if (pending) throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      const previous = await snapshot(row);
      if (previous.refreshToken !== input.refreshToken) return toTokens(previous);
      if (previous.refreshTokenHistory.length >= (settings.maxRefreshHistory ?? 256)) {
        await io(
          db.retireOpenIDFamily({
            applicationId: settings.applicationId,
            familyId: row.familyId,
            expectedVersion: row.recordVersion,
            reason: 'refresh_history_limit',
          }),
        );
        throw new OpenIDFamilyError('OPENID_FAMILY_REAUTH_REQUIRED');
      }
      const key = { applicationId: settings.applicationId, familyId: row.familyId };
      const ownerId = randomUUID();
      const owned = await io(
        db.beginOpenIDFamilyRefresh({
          ...key,
          expectedVersion: row.recordVersion,
          attempt: { id: randomUUID(), ownerId, phase: 'acquired', acquiredAt: new Date() },
        }),
      );
      if (!owned) throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
      const setNativeGrantPhase = input.setNativeGrantPhase ?? deps.setNativeGrantPhase;
      let nativeLease: { key: string; ownerId: string } | undefined;
      try {
        const held = await input.assertLeaseOwned?.();
        if (
          held &&
          typeof held === 'object' &&
          'key' in held &&
          'ownerId' in held &&
          typeof held.key === 'string' &&
          typeof held.ownerId === 'string'
        ) {
          nativeLease = { key: held.key, ownerId: held.ownerId };
          if (setNativeGrantPhase) {
            const marked = await io(
              setNativeGrantPhase({
                ...nativeLease,
                phase: 'grant_started',
                expiresAt: row.absoluteExpiresAt,
              }),
            );
            if (!marked) throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
          }
        }
      } catch (error) {
        await io(db.releaseOpenIDFamilyRefresh({ ...key, ownerId }));
        throw error;
      }
      const started = await io(db.markOpenIDFamilyGrantStarted({ ...key, ownerId }));
      if (!started) throw new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
      let received: OpenIDTokenSet;
      try {
        received = await input.operation();
      } catch (error) {
        if (deps.isGrantDefinitelyNotConsumed?.(error)) {
          if (nativeLease && setNativeGrantPhase)
            await io(
              setNativeGrantPhase({
                ...nativeLease,
                phase: 'acquired',
                expiresAt: row.absoluteExpiresAt,
              }),
            );
          await io(db.releaseOpenIDFamilyUnconsumedGrant({ ...key, ownerId }));
          throw error;
        }
        if (deps.isInvalidGrantError?.(error)) {
          const awaiting = await io(db.awaitOpenIDFamilyRecovery({ ...key, ownerId }));
          if (!awaiting?.outstandingRefreshAttempt)
            throw new OpenIDFamilyError('OPENID_FAMILY_UNAVAILABLE');
          rejectedGrants.set(input.req, {
            applicationId: settings.applicationId,
            familyId: row.familyId,
            sourceRefreshToken: previous.refreshToken,
            generation: row.currentCredentialGeneration,
            attemptId: awaiting.outstandingRefreshAttempt.id,
            ownerId,
          });
          throw error; // Preserve the actual SDK type for native committed-result/bridge recovery.
        }
        await io(db.freezeOpenIDFamilyRefresh({ ...key, ownerId }));
        throw new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
      }
      try {
        await assertTokenIdentity(received, row);
        const next = makeSnapshot(received, previous);
        const candidate = await io(
          db.storeOpenIDFamilyCandidate({
            ...key,
            ownerId,
            encryptedCandidate: await io(encrypt(JSON.stringify(next))),
          }),
        );
        if (!candidate) throw new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
        await input.assertLeaseOwned?.();
        const activated = await io(
          db.activateOpenIDFamilyCredential({
            ...key,
            ownerId,
            expectedVersion: candidate.recordVersion,
            refreshTokenHash: hash(
              settings.applicationId + '\x1f' + row.openidIssuer + '\x1f' + next.refreshToken,
            ),
            acceptedBearers: bearers(next, candidate.acceptedBearers, candidate.absoluteExpiresAt),
          }),
        );
        if (!activated) throw new OpenIDFamilyError('OPENID_FAMILY_REVOKED');
        install(input.req, activated, next);
        service.registerCredentialResult({
          req: input.req,
          tokens: received,
          familyId: activated.familyId,
          lifecycleRevision: activated.lifecycleRevision,
          credentialGeneration: activated.currentCredentialGeneration,
        });
        return received;
      } catch (error) {
        await io(db.freezeOpenIDFamilyRefresh({ ...key, ownerId }));
        if (error instanceof OpenIDFamilyError) throw error;
        throw new OpenIDFamilyError('AUTH_REFRESH_OUTCOME_UNKNOWN');
      }
    },
  };
  return service;
}
