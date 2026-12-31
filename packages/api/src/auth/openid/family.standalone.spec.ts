import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods, tenantStorage } from '@librechat/data-schemas';
import type { OpenIDFamilyStorage } from '@librechat/data-schemas';
import type { OpenIDRequest, OpenIDTokenSet } from './types';
import { createOpenIDFamilyService } from './family';
import { OpenIDFamilyError } from './familyErrors';

const secret = 'only-a-test-marker-signing-secret';
const key = crypto.randomBytes(32);
const encrypt = async (plain: string) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
};
const decrypt = async (encrypted: string) => {
  const value = Buffer.from(encrypted, 'base64');
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, value.subarray(0, 12));
  cipher.setAuthTag(value.subarray(12, 28));
  return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString('utf8');
};
const user = {
  id: 'fixture-app-user',
  openidId: 'fixture-subject',
  openidIssuer: 'https://fixture-cd.invalid',
  provider: 'openid',
};
const token = (kind: string) =>
  jwt.sign(
    { sub: user.openidId, iss: user.openidIssuer, nonce: crypto.randomUUID(), kind },
    'fixture-cd-signing-key',
    { expiresIn: 3600 },
  );
const tokens = (): OpenIDTokenSet => ({
  access_token: token('access'),
  id_token: token('id'),
  refresh_token: crypto.randomUUID(),
  expires_in: 3600,
});
const grantReference = (value: OpenIDTokenSet) =>
  crypto
    .createHash('sha256')
    .update(['fixture-lc', user.openidIssuer, value.refresh_token].join('\x1f'))
    .digest('hex');
const req = (): OpenIDRequest => ({ headers: {}, session: {} });
const marker = (request: OpenIDRequest, refreshToken?: string) => {
  const session = request.session?.openidTokens;
  const source = refreshToken ?? session?.refreshToken;
  if (!session || !source) throw new Error('fixture session not initialized');
  const value = jwt.sign(
    {
      id: user.id,
      familyId: session.familyId,
      lifecycleRevision: session.lifecycleRevision,
      refreshTokenHash: crypto.createHash('sha256').update(source).digest('base64url'),
    },
    secret,
    { expiresIn: 3600 },
  );
  return 'openid_user_id=' + value + '; refreshToken=' + source;
};

describe('application family with real standalone Mongo CAS', () => {
  let server: MongoMemoryServer | undefined;
  let db: OpenIDFamilyStorage;
  let methods: ReturnType<typeof createMethods>;
  beforeAll(async () => {
    const configured = process.env.OPENID_FAMILY_TEST_MONGO_URI;
    server = configured ? undefined : await MongoMemoryServer.create();
    const uri = configured ?? server?.getUri();
    if (!uri) throw new Error('isolated Mongo URI required');
    await mongoose.connect(uri, {
      dbName: 'auth_family_test_' + process.pid + '_' + crypto.randomUUID().replace(/-/g, ''),
      autoIndex: false,
    });
    createModels(mongoose);
    methods = createMethods(mongoose);
    db = methods;
  }, 30000);
  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    await server?.stop();
  });
  beforeEach(async () => {
    await mongoose.models.OpenIDFamily.deleteMany({});
  });

  const service = (extra: Partial<Parameters<typeof createOpenIDFamilyService>[0]> = {}) =>
    createOpenIDFamilyService({
      db,
      encrypt,
      decrypt,
      getConfig: () => ({
        enabled: true,
        applicationId: 'fixture-lc',
        waitTimeoutMs: 100,
        pollIntervalMs: 5,
      }),
      getJwtRefreshSecret: () => secret,
      getSessionLifetimeMs: () => 3600000,
      getPublicationKeys: (identity, refreshTokens) =>
        refreshTokens.map((value) =>
          crypto
            .createHash('sha256')
            .update(identity.appUserId + ':' + identity.openidIssuer + ':' + value)
            .digest('hex'),
        ),
      ...extra,
    });
  async function login() {
    const family = service();
    const request = req();
    const issued = tokens();
    const created = await family.establishFreshLogin({ req: request, user, tokens: issued });
    if (!created) throw new Error('fixture feature disabled');
    return { family, request, issued, created };
  }

  it('keeps upstream behavior when disabled and creates no family', async () => {
    const family = service({ getConfig: () => ({ enabled: false }) });
    const operation = jest.fn(async () => tokens());
    expect(await family.hydrateRequest({ req: req(), user })).toBeNull();
    await family.runRefresh({ req: req(), user, refreshToken: 'fixture', operation });
    expect(operation).toHaveBeenCalledTimes(1);
    expect(await mongoose.models.OpenIDFamily.countDocuments({})).toBe(0);
  });

  it('stores encrypted live credentials and forbids rebinding the same grant', async () => {
    const { family, issued, created } = await login();
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.encryptedActiveCredential).toBeDefined();
    expect(JSON.stringify(row)).not.toContain(issued.refresh_token);
    await expect(
      family.establishFreshLogin({ req: req(), user, tokens: issued }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_REAUTH_REQUIRED' });
  });

  it('accepts an unexpired old bearer only with its own live family proof after rotation', async () => {
    const { family, request, issued } = await login();
    const second = req();
    second.headers = { cookie: marker(request) };
    const next = tokens();
    await family.runRefresh({
      req: request,
      user,
      refreshToken: issued.refresh_token as string,
      operation: async () => next,
    });
    const hydrated = await family.hydrateRequest({
      req: second,
      user,
      bearer: issued.id_token,
      requireBearer: true,
    });
    expect(hydrated?.tokens.access_token).toBe(next.access_token);
    expect(hydrated?.binding.lifecycleRevision).toBe(1);
    expect(hydrated?.binding.credentialGeneration).toBe(2);
  });

  it('permits one grant while concurrent callers wait/read the committed generation', async () => {
    const { family, request, issued } = await login();
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const operation = jest.fn(async () => {
      entered();
      await released;
      return tokens();
    });
    const first = family.runRefresh({
      req: request,
      user,
      refreshToken: issued.refresh_token as string,
      operation,
    });
    await started;
    const second = req();
    second.headers = { cookie: marker(request, issued.refresh_token) };
    await expect(
      family.runRefresh({
        req: second,
        user,
        refreshToken: issued.refresh_token as string,
        operation,
      }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_UNAVAILABLE' });
    release();
    const completed = await first;
    expect((await family.hydrateRequest({ req: second, user }))?.tokens.access_token).toBe(
      completed.access_token,
    );
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('never activates a response belonging to a different subject', async () => {
    const { family, request, issued, created } = await login();
    const wrong = tokens();
    wrong.access_token = jwt.sign(
      { sub: 'foreign-fixture-subject', iss: user.openidIssuer },
      'fixture-cd-signing-key',
      { expiresIn: 3600 },
    );
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => wrong,
      }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_IDENTITY_MISMATCH' });
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.currentCredentialGeneration).toBe(1);
    expect(row?.outstandingRefreshAttempt?.phase).toBe('uncertain');
  });

  it('freezes a possibly consumed grant even after native flight rows are removed', async () => {
    const { family, request, issued, created } = await login();
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw new Error('fixture lost response after remote consumption');
        },
      }),
    ).rejects.toMatchObject({ code: 'AUTH_REFRESH_OUTCOME_UNKNOWN' });
    await mongoose.models.OpenIDRefreshFlight.deleteMany({});
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.outstandingRefreshAttempt?.phase).toBe('uncertain');
    await expect(family.hydrateRequest({ req: request, user })).rejects.toMatchObject({
      code: 'AUTH_REFRESH_OUTCOME_UNKNOWN',
    });
    const forbidden = jest.fn(async () => tokens());
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: 'even-older-fixture-rt',
        operation: forbidden,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_REFRESH_OUTCOME_UNKNOWN' });
    expect(forbidden).not.toHaveBeenCalled();
  });

  it('recovers a durable encrypted candidate after activation acknowledgement failure', async () => {
    const { family, request, issued, created } = await login();
    const next = tokens();
    const failure = jest
      .spyOn(db, 'activateOpenIDFamilyCredential')
      .mockRejectedValueOnce(new Error('fixture ambiguous activation acknowledgement'));
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => next,
      }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_UNAVAILABLE' });
    failure.mockRestore();
    const pending = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(pending).toMatchObject({
      currentCredentialGeneration: 1,
      outstandingRefreshAttempt: { phase: 'result_persisted' },
    });
    expect(pending?.refreshTokenHashes).toHaveLength(2);
    expect(pending?.refreshTokenHashes).toEqual(
      expect.arrayContaining([grantReference(issued), grantReference(next)]),
    );
    expect((await family.hydrateRequest({ req: request, user }))?.tokens.refresh_token).toBe(
      next.refresh_token,
    );
  });

  it('reclaims only a stale acquired attempt and fences its owner before any grant', async () => {
    const { family, request, created } = await login();
    const key = {
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
      appUserId: user.id,
      tenantId: '',
    };
    const row = await db.findOpenIDFamily(key);
    await db.beginOpenIDFamilyRefresh({
      ...key,
      expectedVersion: row!.recordVersion,
      attempt: {
        id: 'fixture-abandoned',
        ownerId: 'fixture-old-owner',
        phase: 'acquired',
        acquiredAt: new Date(Date.now() - 1000),
      },
    });
    expect((await family.hydrateRequest({ req: request, user }))?.binding.familyId).toBe(
      key.familyId,
    );
    expect(
      await db.markOpenIDFamilyGrantStarted({ ...key, ownerId: 'fixture-old-owner' }),
    ).toBeNull();
  });

  it('recovers only a matching durable completed publication from awaiting_recovery', async () => {
    const { request, issued } = await login();
    const invalid = new Error('fixture SDK invalid_grant');
    const family = service({ isInvalidGrantError: (error) => error === invalid });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    await expect(family.hydrateRequest({ req: request, user })).rejects.toMatchObject({
      code: 'OPENID_FAMILY_UNAVAILABLE',
      statusCode: 503,
    });
    const next = tokens();
    const key = crypto
      .createHash('sha256')
      .update(user.id + ':' + user.openidIssuer + ':' + issued.refresh_token)
      .digest('hex');
    const ownerId = crypto.randomUUID();
    await methods.acquireOpenIDRefreshFlight({
      key,
      ownerId,
      lockExpiresAt: new Date(Date.now() + 30000),
      expiresAt: new Date(Date.now() + 60000),
    });
    await methods.completeOpenIDRefreshFlight({
      key,
      ownerId,
      encryptedResult: await encrypt(
        JSON.stringify({ tokenset: next, predecessorAccessToken: issued.access_token }),
      ),
      expiresAt: new Date(Date.now() + 60000),
    });
    const recovered = await family.recoverCommittedResult({
      req: request,
      user,
      tokens: next,
      assertPublication: () => methods.findOpenIDRefreshFlight({ key }),
    });
    expect(recovered?.tokens.refresh_token).toBe(next.refresh_token);
    expect((await family.hydrateRequest({ req: request, user }))?.tokens.access_token).toBe(
      next.access_token,
    );
  });

  it('does not reclaim a native grant_started flight even when its lease expired', async () => {
    const key = crypto.randomUUID();
    const ownerId = crypto.randomUUID();
    await methods.acquireOpenIDRefreshFlight({
      key,
      ownerId,
      lockExpiresAt: new Date(Date.now() - 100),
      expiresAt: new Date(Date.now() + 60000),
    });
    await methods.setOpenIDRefreshFlightGrantPhase({
      key,
      ownerId,
      phase: 'grant_started',
      expiresAt: new Date(Date.now() + 60000),
    });
    const other = await methods.acquireOpenIDRefreshFlight({
      key,
      ownerId: 'another-fixture-owner',
      lockExpiresAt: new Date(Date.now() + 30000),
      expiresAt: new Date(Date.now() + 60000),
    });
    expect(other.acquired).toBe(false);
  });

  it('retires without a live CD bearer and cannot reactivate from a late grant', async () => {
    const { family, request, issued, created } = await login();
    let entered: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = tokens();
    const refresh = family.runRefresh({
      req: request,
      user,
      refreshToken: issued.refresh_token as string,
      operation: async () => {
        entered();
        await released;
        return next;
      },
    });
    await started;
    const logout = req();
    logout.headers = {
      cookie: marker(request, issued.refresh_token),
      authorization: 'Bearer fixture-expired-cd-token',
    };
    const retired = await family.retireRequest({ req: logout });
    expect(retired?.binding.appUserId).toBe(user.id);
    expect(await family.markRetirementCleaned({ req: logout })).toBe(false);
    release();
    await expect(refresh).rejects.toMatchObject({ code: 'OPENID_FAMILY_REVOKED' });
    expect(await family.markRetirementCleaned({ req: logout })).toBe(false);
    const retry = await family.retireRequest({ req: logout });
    expect(retry?.refreshTokens).toEqual(
      expect.arrayContaining([issued.refresh_token, next.refresh_token]),
    );
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.status,
    ).toBe('retired');
    expect(await family.markRetirementCleaned({ req: logout })).toBe(true);
    const cleaned = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(cleaned).toMatchObject({ status: 'retired', currentCredentialGeneration: 1 });
    expect(cleaned?.refreshTokenHashes).toHaveLength(2);
    expect(cleaned?.refreshTokenHashes).toEqual(
      expect.arrayContaining([grantReference(issued), grantReference(next)]),
    );
    await expect(family.hydrateRequest({ req: request, user })).rejects.toBeInstanceOf(
      OpenIDFamilyError,
    );
  });

  it('only clears cleanupPending for the exact completed retirement version', async () => {
    const { family, request, created } = await login();
    await family.retireRequest({ req: request });
    expect(await family.markRetirementCleaned({ req: request })).toBe(true);
    expect(await family.markRetirementCleaned({ req: request })).toBe(true);
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.cleanupPending,
    ).toBe(false);
    await expect(family.markRetirementCleaned({ req: req() })).rejects.toMatchObject({
      code: 'OPENID_FAMILY_IDENTITY_MISMATCH',
    });
  });

  it('cannot seed a browser family from a bare bearer or a signed user-only marker', async () => {
    const family = service();
    const request = req();
    request.headers = {
      authorization: 'Bearer ' + token('id'),
      cookie: 'openid_user_id=' + jwt.sign({ id: user.id }, secret, { expiresIn: 60 }),
    };
    await expect(
      family.hydrateRequest({ req: request, user, requireBearer: true }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_REAUTH_REQUIRED' });
    expect(await mongoose.models.OpenIDFamily.countDocuments({})).toBe(0);
  });

  it('rejects cross-tenant identity and mixed-family proof', async () => {
    const { family, request } = await login();
    await expect(
      family.hydrateRequest({ req: request, user: { ...user, tenantId: 'foreign-tenant' } }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_IDENTITY_MISMATCH' });
    const other = req();
    await family.establishFreshLogin({ req: other, user, tokens: tokens() });
    const mixed = req();
    mixed.session = { openidTokens: other.session?.openidTokens };
    mixed.headers = { cookie: marker(request) };
    await expect(family.hydrateRequest({ req: mixed, user })).rejects.toMatchObject({
      code: 'OPENID_FAMILY_IDENTITY_MISMATCH',
    });
  });

  it('keeps tenant and account boundaries through restoration, rotation and logout', async () => {
    const family = service();
    const owner = { ...user, tenantId: 'team-a' };
    const context = { tenantId: owner.tenantId, userId: owner.id };
    const browser = req();
    const issued = tokens();
    const login = await tenantStorage.run(context, () =>
      family.establishFreshLogin({ req: browser, user: owner, tokens: issued }),
    );
    if (!login) throw new Error('fixture feature disabled');
    const lookup = {
      applicationId: 'fixture-lc',
      familyId: login.binding.familyId,
      appUserId: owner.id,
    };
    const key = { ...lookup, tenantId: owner.tenantId };
    const restore = () => ({ ...req(), headers: { cookie: marker(browser) } });

    await tenantStorage.run({ ...context, tenantId: 'team-b' }, async () => {
      expect(await db.findOpenIDFamily(lookup)).toBeNull();
      await expect(family.retireRequest({ req: restore() })).rejects.toMatchObject({
        code: 'OPENID_FAMILY_REAUTH_REQUIRED',
      });
      await expect(
        db.beginOpenIDFamilyRefresh({
          ...key,
          expectedVersion: 1,
          attempt: { id: 'attempt', ownerId: 'worker', phase: 'acquired' },
        }),
      ).rejects.toMatchObject({ name: 'TenantIsolationError' });
      await expect(
        family.establishFreshLogin({ req: req(), user: owner, tokens: tokens() }),
      ).rejects.toMatchObject({ code: 'OPENID_FAMILY_UNAVAILABLE' });
    });
    await tenantStorage.run({ ...context, userId: 'other-member' }, async () => {
      await expect(
        family.hydrateRequest({ req: restore(), user: { ...owner, id: 'other-member' } }),
      ).rejects.toMatchObject({ code: 'OPENID_FAMILY_IDENTITY_MISMATCH' });
      const other = { ...key, appUserId: 'other-member' };
      expect(await db.findOpenIDFamily(other)).toBeNull();
      expect(
        await db.retireOpenIDFamily({ ...other, expectedVersion: 1, reason: 'local_logout' }),
      ).toBeNull();
      await expect(db.findOpenIDFamily(key)).rejects.toMatchObject({
        name: 'TenantIsolationError',
      });
    });

    await tenantStorage.run(context, async () => {
      await expect(
        // @ts-expect-error A JavaScript caller must supply the tenant on every mutation.
        db.retireOpenIDFamily({ ...lookup, expectedVersion: 1, reason: 'local_logout' }),
      ).rejects.toMatchObject({ name: 'TenantIsolationError' });
      expect(await db.findOpenIDFamily(key)).toMatchObject({ status: 'live', recordVersion: 1 });
      const restored = restore();
      const active = await family.hydrateRequest({ req: restored, user: owner });
      expect(active?.binding).toMatchObject({ tenantId: owner.tenantId, appUserId: owner.id });
      await family.runRefresh({
        req: restored,
        user: owner,
        refreshToken: issued.refresh_token!,
        operation: async () => tokens(),
      });
      expect(await db.findOpenIDFamily(key)).toMatchObject({ currentCredentialGeneration: 2 });
      const logout = restore();
      await family.retireRequest({ req: logout });
      expect(await family.markRetirementCleaned({ req: logout })).toBe(true);
      await expect(family.hydrateRequest({ req: restore(), user: owner })).rejects.toMatchObject({
        code: 'OPENID_FAMILY_REVOKED',
      });
    });
  });

  it('reopens cleanup only for the matching late candidate and never reactivates it', async () => {
    const { created } = await login();
    const key = {
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
      appUserId: user.id,
      tenantId: '',
    };
    const owner = { ...key, ownerId: 'worker' };
    await db.beginOpenIDFamilyRefresh({
      ...key,
      expectedVersion: 1,
      attempt: { id: 'attempt', ownerId: owner.ownerId, phase: 'acquired' },
    });
    await db.markOpenIDFamilyGrantStarted(owner);
    await db.awaitOpenIDFamilyRecovery(owner);
    await db.retireOpenIDFamily({ ...key, expectedVersion: 4, reason: 'local_logout' });
    expect(await db.completeOpenIDFamilyCleanup({ ...key, expectedVersion: 5 })).toMatchObject({
      cleanupPending: false,
      recordVersion: 6,
    });
    const candidate = {
      ...owner,
      encryptedCandidate: '$literal-fixture',
      refreshTokenHash: 'fixture-candidate-reference',
    };
    expect(await db.storeOpenIDFamilyCandidate({ ...candidate, ownerId: 'other' })).toBeNull();
    expect(await db.storeOpenIDFamilyCandidate(candidate)).toMatchObject({
      status: 'retired',
      cleanupPending: true,
      recordVersion: 7,
      refreshTokenHashes: expect.arrayContaining([candidate.refreshTokenHash]),
      currentCredentialGeneration: 1,
      outstandingRefreshAttempt: {
        phase: 'result_persisted',
        encryptedCandidate: candidate.encryptedCandidate,
      },
    });
    expect(await db.storeOpenIDFamilyCandidate(candidate)).toBeNull();
    expect(await db.completeOpenIDFamilyCleanup({ ...key, expectedVersion: 5 })).toBeNull();
    expect(
      await db.activateOpenIDFamilyCredential({
        ...owner,
        expectedVersion: 7,
        refreshTokenHash: 'unused',
        acceptedBearers: [],
      }),
    ).toBeNull();
    expect(await db.completeOpenIDFamilyCleanup({ ...key, expectedVersion: 7 })).toMatchObject({
      status: 'retired',
      cleanupPending: false,
      recordVersion: 8,
    });
  });

  it('allows verified new login to supersede old request cookies without reusing its family', async () => {
    const { family, request, created } = await login();
    const callback = req();
    callback.headers = { cookie: marker(request) };
    callback.session = {
      openidTokens: {
        ...request.session!.openidTokens!,
        browserRefreshToken: request.session!.openidTokens!.refreshToken,
      },
    };
    const established = await family.establishFreshLogin({ req: callback, user, tokens: tokens() });
    expect(established?.binding.familyId).not.toBe(created.binding.familyId);
    expect(callback.session?.openidTokens?.browserRefreshToken).toBeUndefined();
    expect((await family.assertRequestCurrent({ req: callback, user }))?.familyId).toBe(
      established?.binding.familyId,
    );
    await expect(family.hydrateRequest({ req: request, user })).rejects.toMatchObject({
      code: 'OPENID_FAMILY_REVOKED',
    });
  });

  it('allows verified new login to proceed when stale request cookies reference a missing family', async () => {
    const { family, request, created } = await login();
    await mongoose.models.OpenIDFamily.deleteOne({ familyId: created.binding.familyId });
    const callback = req();
    callback.headers = { cookie: marker(request) };
    const established = await family.establishFreshLogin({ req: callback, user, tokens: tokens() });
    expect(established?.binding.familyId).toBeTruthy();
    expect(established?.binding.familyId).not.toBe(created.binding.familyId);
    expect((await family.assertRequestCurrent({ req: callback, user }))?.familyId).toBe(
      established?.binding.familyId,
    );
  });

  it('accepts only the explicitly configured issuer continuity and rejects a foreign issuer', async () => {
    const canonical = user.openidIssuer;
    const currentIssuer = 'https://fixture-current-cd.invalid';
    const family = service({
      normalizeIssuer: (value) => (value === currentIssuer ? canonical : value),
    });
    const request = req();
    const issued = tokens();
    await family.establishFreshLogin({ req: request, user, tokens: issued });
    const next = tokens();
    next.access_token = jwt.sign(
      { sub: user.openidId, iss: currentIssuer },
      'fixture-cd-signing-key',
      { expiresIn: 3600 },
    );
    next.id_token = jwt.sign({ sub: user.openidId, iss: currentIssuer }, 'fixture-cd-signing-key', {
      expiresIn: 3600,
    });
    await family.runRefresh({
      req: request,
      user,
      refreshToken: issued.refresh_token as string,
      operation: async () => next,
    });
    const foreign = tokens();
    foreign.access_token = jwt.sign(
      { sub: user.openidId, iss: 'https://foreign-cd.invalid' },
      'fixture-cd-signing-key',
      { expiresIn: 3600 },
    );
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: next.refresh_token as string,
        operation: async () => foreign,
      }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_IDENTITY_MISMATCH' });
  });

  it('freezes post-grant SDK claim failures as unknown without repeating the grant', async () => {
    const { family, request, issued } = await login();
    const next = tokens();
    next.claims = () => {
      throw new Error('fixture claims parsing failure');
    };
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => next,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_REFRESH_OUTCOME_UNKNOWN' });
    const repeated = jest.fn(async () => tokens());
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: repeated,
      }),
    ).rejects.toMatchObject({ code: 'AUTH_REFRESH_OUTCOME_UNKNOWN' });
    expect(repeated).not.toHaveBeenCalled();
  });

  it('refuses a same-subject publication belonging to another family grant', async () => {
    const { request, issued } = await login();
    const invalid = new Error('fixture SDK invalid grant');
    const family = service({ isInvalidGrantError: (error) => error === invalid });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    const other = req();
    const next = tokens();
    await family.establishFreshLogin({ req: other, user, tokens: next });
    const key = crypto
      .createHash('sha256')
      .update(user.id + ':' + user.openidIssuer + ':' + next.refresh_token)
      .digest('hex');
    const ownerId = crypto.randomUUID();
    await methods.acquireOpenIDRefreshFlight({
      key,
      ownerId,
      lockExpiresAt: new Date(Date.now() + 30000),
      expiresAt: new Date(Date.now() + 60000),
    });
    await methods.completeOpenIDRefreshFlight({
      key,
      ownerId,
      encryptedResult: await encrypt(
        JSON.stringify({ tokenset: next, predecessorAccessToken: issued.access_token }),
      ),
      expiresAt: new Date(Date.now() + 60000),
    });
    await expect(
      family.recoverCommittedResult({
        req: request,
        user,
        tokens: next,
        assertPublication: () => methods.findOpenIDRefreshFlight({ key }),
      }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_IDENTITY_MISMATCH' });
  });

  it('clears legacy and foreign browser RT mirrors and retains only proven same-family history', async () => {
    const { family, request, issued } = await login();
    const own = req();
    own.headers = { cookie: marker(request) };
    own.session = {
      openidTokens: {
        ...request.session!.openidTokens!,
        browserRefreshToken: issued.refresh_token,
      },
    };
    await family.hydrateRequest({ req: own, user });
    expect(own.session?.openidTokens?.browserRefreshToken).toBe(issued.refresh_token);
    const legacy = req();
    legacy.headers = { cookie: marker(request) };
    legacy.session = {
      openidTokens: {
        ...request.session!.openidTokens!,
        familyId: undefined,
        browserRefreshToken: 'foreign-fixture-rt',
      },
    };
    await family.hydrateRequest({ req: legacy, user });
    expect(legacy.session?.openidTokens?.browserRefreshToken).toBeUndefined();
    const mixed = req();
    mixed.headers = { cookie: marker(request) };
    mixed.session = {
      openidTokens: {
        ...request.session!.openidTokens!,
        browserRefreshToken: 'foreign-fixture-rt',
      },
    };
    await family.hydrateRequest({ req: mixed, user });
    expect(mixed.session?.openidTokens?.browserRefreshToken).toBeUndefined();
  });

  it('ignores an old completed credential and retires only the still-rejected generation', async () => {
    const { request, issued, created } = await login();
    const invalid = new Error('fixture SDK invalid grant');
    const family = service({ isInvalidGrantError: (error) => error === invalid });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    const readPublication = async (key: string) => ({
      key,
      ownerId: 'fixture-prior-owner',
      status: 'completed' as const,
      encryptedResult: await encrypt(
        JSON.stringify({ tokenset: issued, predecessorAccessToken: issued.access_token }),
      ),
    });
    expect(await family.recoverRejectedGrant({ req: request, user, readPublication })).toBeNull();
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.currentCredentialGeneration).toBe(1);
    expect(await family.retireRejectedGrant({ req: request, user })).toBe(true);
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.status,
    ).toBe('retired');
  });

  it('reads an advancing completed credential once and fences a stale terminal retirement', async () => {
    const { request, issued, created } = await login();
    const invalid = new Error('fixture SDK invalid grant');
    const family = service({ isInvalidGrantError: (error) => error === invalid });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    const next = tokens();
    const readPublication = jest.fn(async (key: string) => ({
      key,
      ownerId: 'fixture-committed-owner',
      status: 'completed' as const,
      encryptedResult: await encrypt(
        JSON.stringify({ tokenset: next, predecessorAccessToken: issued.access_token }),
      ),
    }));
    const recovered = await family.recoverRejectedGrant({ req: request, user, readPublication });
    expect(recovered?.binding.credentialGeneration).toBe(2);
    expect(recovered?.tokens.access_token === next.access_token).toBe(true);
    expect(readPublication).toHaveBeenCalledTimes(1);
    expect(await family.retireRejectedGrant({ req: request, user })).toBe(false);
    await expect(family.retireForReauth({ req: request, user })).rejects.toMatchObject({
      code: 'OPENID_FAMILY_UNAVAILABLE',
    });
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.status).toBe('live');
    expect(row?.currentCredentialGeneration).toBe(2);
  });

  it('rejects a cached opaque credential that has only relative expires_in', async () => {
    const { request, issued, created } = await login();
    const invalid = new Error('fixture SDK invalid grant');
    const family = service({ isInvalidGrantError: (error) => error === invalid });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    const next = {
      ...tokens(),
      access_token: 'opaque-fixture-next',
      expires_in: 3600,
      expires_at: undefined,
    };
    expect(
      await family.recoverRejectedGrant({
        req: request,
        user,
        readPublication: async (key) => ({
          key,
          ownerId: 'fixture-old-publication-owner',
          status: 'completed',
          encryptedResult: await encrypt(
            JSON.stringify({ tokenset: next, predecessorAccessToken: issued.access_token }),
          ),
        }),
      }),
    ).toBeNull();
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.currentCredentialGeneration).toBe(1);
    expect(row?.outstandingRefreshAttempt?.phase).toBe('awaiting_recovery');
  });

  it('never joins another family cookie to a rejected source or its cleanup references', async () => {
    const { request, issued, created } = await login();
    const foreign = tokens();
    const otherRequest = req();
    const invalid = new Error('fixture SDK invalid grant');
    const family = service({ isInvalidGrantError: (error) => error === invalid });
    const other = await family.establishFreshLogin({ req: otherRequest, user, tokens: foreign });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    // No signed marker: the trusted Express family session remains A, but the raw RT is from B.
    request.headers = { cookie: 'refreshToken=' + foreign.refresh_token };
    const references = await family.resolveRefreshTokenReferences({
      req: request,
      user,
      browserRefreshToken: foreign.refresh_token,
      previousSessionRefreshToken: foreign.refresh_token,
    });
    expect(references.browserRefreshToken).toBeUndefined();
    expect(references.previousSessionRefreshToken === issued.refresh_token).toBe(true);
    expect(await family.retireRejectedGrant({ req: request, user })).toBe(true);
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.status,
    ).toBe('retired');
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: other!.binding.familyId,
        })
      )?.status,
    ).toBe('live');
  });

  it('keeps a rejected grant frozen when its committed-result lookup is unavailable', async () => {
    const { request, issued, created } = await login();
    const invalid = new Error('fixture SDK invalid grant');
    const family = service({ isInvalidGrantError: (error) => error === invalid });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw invalid;
        },
      }),
    ).rejects.toBe(invalid);
    await expect(
      family.recoverRejectedGrant({
        req: request,
        user,
        readPublication: async () => {
          throw new Error('fixture Mongo read unavailable');
        },
      }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_UNAVAILABLE' });
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.status).toBe('live');
    expect(row?.outstandingRefreshAttempt?.phase).toBe('awaiting_recovery');
  });

  async function acknowledgedGrant() {
    const { family, request, issued, created } = await login();
    const next = tokens();
    await family.runRefresh({
      req: request,
      user,
      refreshToken: issued.refresh_token as string,
      operation: async () => next,
    });
    return { family, request, next, created };
  }

  it('terminates only the privately acknowledged identity generation and is locally idempotent', async () => {
    const { family, request, next, created } = await acknowledgedGrant();
    expect(Object.getOwnPropertyNames(next)).not.toContain('identityRetired');
    expect(await family.retireForIdentityFailure({ req: request, user, tokens: next })).toBe(true);
    expect(await family.retireForIdentityFailure({ req: request, user, tokens: next })).toBe(true);
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.status).toBe('retired');
    expect(row?.retiredReason).toBe('identity_rejected');
    expect(row?.currentCredentialGeneration).toBe(2);
    expect(row?.lifecycleRevision).toBe(2);
  });

  it('does not accept copied req, serialized result or forged public receipt fields', async () => {
    const { family, request, next, created } = await acknowledgedGrant();
    const copied = Object.assign(req(), {
      headers: { cookie: marker(request) },
      session: request.session,
      body: { identityReceipt: { generation: 2 } },
      [Symbol.for('identityReceipt')]: { generation: 2 },
    });
    expect(await family.retireForIdentityFailure({ req: copied, user, tokens: next })).toBe(false);
    expect(
      await family.retireForIdentityFailure({
        req: request,
        user,
        tokens: JSON.parse(JSON.stringify(next)),
      }),
    ).toBe(false);
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.status,
    ).toBe('live');
  });

  it('rejects replaced token fields or an identity/tenant different from its private receipt', async () => {
    const { family, request, next, created } = await acknowledgedGrant();
    const original = next.access_token;
    next.access_token = token('foreign-fixture-access');
    expect(await family.retireForIdentityFailure({ req: request, user, tokens: next })).toBe(false);
    next.access_token = original;
    expect(
      await family.retireForIdentityFailure({
        req: request,
        user: { ...user, tenantId: 'foreign' },
        tokens: next,
      }),
    ).toBe(false);
    expect(
      await family.retireForIdentityFailure({
        req: request,
        user: { ...user, id: 'foreign-user' },
        tokens: next,
      }),
    ).toBe(false);
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.status,
    ).toBe('live');
  });

  it('does not retire generation3 with generation2 result after req reuse, even for identical token strings', async () => {
    const { family, request, next, created } = await acknowledgedGrant();
    await family.runRefresh({
      req: request,
      user,
      refreshToken: next.refresh_token as string,
      operation: async () => ({ ...next }),
    });
    expect(await family.retireForIdentityFailure({ req: request, user, tokens: next })).toBe(false);
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.status).toBe('live');
    expect(row?.currentCredentialGeneration).toBe(3);
  });

  it('does not turn another retirement into an owned terminal identity acknowledgement', async () => {
    const { family, request, next, created } = await acknowledgedGrant();
    await family.retireRequest({ req: request, user });
    expect(await family.retireForIdentityFailure({ req: request, user, tokens: next })).toBe(false);
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.retiredReason,
    ).toBe('local_logout');
  });

  it('uses one terminal identity CAS and preserves the winner on a conflict', async () => {
    const { family, request, next, created } = await acknowledgedGrant();
    const conflict = jest.spyOn(db, 'retireOpenIDFamily').mockResolvedValueOnce(null);
    try {
      expect(await family.retireForIdentityFailure({ req: request, user, tokens: next })).toBe(
        false,
      );
      expect(conflict).toHaveBeenCalledTimes(1);
    } finally {
      conflict.mockRestore();
    }
    expect(
      (
        await db.findOpenIDFamily({
          appUserId: user.id,
          applicationId: 'fixture-lc',
          familyId: created.binding.familyId,
        })
      )?.status,
    ).toBe('live');
  });

  it('preserves a committed identity generation when its retirement storage is unavailable', async () => {
    const { family, request, next, created } = await acknowledgedGrant();
    const failure = jest
      .spyOn(db, 'retireOpenIDFamily')
      .mockRejectedValueOnce(new Error('fixture storage unavailable'));
    try {
      await expect(
        family.retireForIdentityFailure({ req: request, user, tokens: next }),
      ).rejects.toMatchObject({ code: 'OPENID_FAMILY_UNAVAILABLE', statusCode: 503 });
      expect(failure).toHaveBeenCalledTimes(1);
    } finally {
      failure.mockRestore();
    }
    const row = await db.findOpenIDFamily({
      appUserId: user.id,
      applicationId: 'fixture-lc',
      familyId: created.binding.familyId,
    });
    expect(row?.status).toBe('live');
    expect(row?.currentCredentialGeneration).toBe(2);
    expect(row?.outstandingRefreshAttempt).toBeUndefined();
  });

  it('freezes a true invalid_grant for native recovery then retires only at the terminal boundary', async () => {
    const { request, issued } = await login();
    const rejected = new Error('fixture invalid grant');
    const family = service({ isInvalidGrantError: (error) => error === rejected });
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: async () => {
          throw rejected;
        },
      }),
    ).rejects.toBe(rejected);
    const repeated = jest.fn(async () => tokens());
    await expect(
      family.runRefresh({
        req: request,
        user,
        refreshToken: issued.refresh_token as string,
        operation: repeated,
      }),
    ).rejects.toMatchObject({ code: 'OPENID_FAMILY_UNAVAILABLE', statusCode: 503 });
    expect(repeated).not.toHaveBeenCalled();
    await family.retireForReauth({ req: request });
    await expect(family.hydrateRequest({ req: request, user })).rejects.toMatchObject({
      code: 'OPENID_FAMILY_REVOKED',
    });
    const newRequest = req();
    const newTokens = tokens();
    const unavailable = new Error('fixture refusal before credential consumption');
    const other = service({ isGrantDefinitelyNotConsumed: (error) => error === unavailable });
    await other.establishFreshLogin({ req: newRequest, user, tokens: newTokens });
    await expect(
      other.runRefresh({
        req: newRequest,
        user,
        refreshToken: newTokens.refresh_token as string,
        operation: async () => {
          throw unavailable;
        },
      }),
    ).rejects.toBe(unavailable);
    expect((await other.hydrateRequest({ req: newRequest, user }))?.tokens.refresh_token).toBe(
      newTokens.refresh_token,
    );
  });
});
