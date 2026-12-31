/**
 * Explicit Node24 integration command (not a Jest suite):
 * node --test packages/api/src/auth/openid/family.fault-injection.integration.mjs
 *
 * Uses only disposable, loopback HTTP issuers/resources and an explicitly supplied private Mongo.
 * The baseline is the unchanged enterprise.run call path, not a historical deployed LC container.
 */
import crypto from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { startFaultInjectionFixture } from './faultInjection.fixture.mjs';

process.env.NODE_ENV = 'test';
process.env.DOTENV_CONFIG_PATH = '/dev/null';
process.env.OPENID_REUSE_TOKENS = 'true';
process.env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex');
process.env.CREDS_KEY = randomBytes(32).toString('hex');
process.env.CREDS_IV = randomBytes(16).toString('hex');
process.env.REFRESH_TOKEN_EXPIRY = '3600000';
process.env.DOMAIN_SERVER = 'http://127.0.0.1';
process.env.DOMAIN_CLIENT = 'http://127.0.0.1';

const requireApi = createRequire(new URL('../../../../../api/package.json', import.meta.url));
const api = requireApi('@librechat/api');
const schemas = requireApi('@librechat/data-schemas');
const mongoose = requireApi('mongoose');
const jwt = requireApi('jsonwebtoken');
const cookies = requireApi('cookie');
const express = requireApi('express');
const session = requireApi('express-session');
const sdk = requireApi('openid-client');
const jose = requireApi('jose');
const logger = Object.fromEntries(
  ['info', 'warn', 'error', 'debug'].map((name) => [name, () => {}]),
);
const databaseName =
  'auth_expiry_integration_' + process.pid + '_' + randomBytes(10).toString('hex');
const audit = [];
let db;

before(async () => {
  const uri = process.env.OPENID_FAMILY_TEST_MONGO_URI;
  assert.ok(uri, 'An explicitly isolated OPENID_FAMILY_TEST_MONGO_URI is required');
  assert.match(databaseName, /^auth_expiry_integration_\d+_[a-f0-9]{20}$/);
  await mongoose.connect(uri, { dbName: databaseName, autoIndex: false });
  schemas.createModels(mongoose);
  db = schemas.createMethods(mongoose);
});
after(async () => {
  if (mongoose.connection.readyState) {
    assert.equal(mongoose.connection.name, databaseName);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  }
  // Only sanitized counters/outcomes are emitted. No token, cookie, secret or private key.
  console.log('AUTH_EXPIRY_INTEGRATION_EVIDENCE ' + JSON.stringify(audit));
});

function loadActualRequireJwtAuth({ user, fixture, jwks, family, native, enterprise }) {
  const passport = new (requireApi('passport').Passport)();
  for (const strategy of ['openidJwt', 'jwt']) {
    passport.use(strategy, {
      authenticate(req) {
        const bearer = req.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
        void jose
          .jwtVerify(bearer, jwks, {
            issuer: fixture.issuer,
            audience: fixture.clientId,
            algorithms: ['RS256'],
            clockTolerance: 0,
          })
          .then(
            () => this.success(user),
            (error) => this.error(error),
          );
      },
    });
  }
  const config = async () => ({
    config: { interface: { termsOfService: { modalAcceptance: false } } },
  });
  const filename = new URL(
    '../../../../../api/server/middleware/requireJwtAuth.js',
    import.meta.url,
  );
  const localRequire = createRequire(filename);
  const source = readFileSync(filename, 'utf8');
  const overrides = {
    passport,
    '@librechat/data-schemas': { ...schemas, logger },
    '@librechat/api': { ...api, enterpriseAccess: enterprise },
    '~/server/services/Config': { getAppConfig: config },
    '~/models': { getUserById: async () => user },
    '~/server/services/OpenIDSessionRefresh': native,
    '~/server/services/OpenIDRequestSession': (nativeAuth) =>
      api.createOpenIDFamilyRequestAdapter({
        family,
        nativeAuth,
        requireSameOrigin: (_req, _res, next) => next(),
      }),
  };
  const module = { exports: {} };
  // Execute the unchanged production CJS source. Only process/config/DB boundary dependencies
  // point to this private fixture; Passport performs real JOSE verification with the fixture JWKS.
  new Function('require', 'module', 'exports', source)(
    (id) => (Object.hasOwn(overrides, id) ? overrides[id] : localRequire(id)),
    module,
    module.exports,
  );
  return module.exports;
}

async function startHarness(mode = 'success', options = {}) {
  const fixture = await startFaultInjectionFixture({ mode });
  let cleanupServer;
  try {
    const initial = fixture.initialTokens;
    assert.ok(initial.access_token && initial.id_token && initial.refresh_token);
    const jwks = jose.createRemoteJWKSet(new URL(fixture.jwksUri));
    const userId = new mongoose.Types.ObjectId().toString();
    const initialClaims = (
      await jose.jwtVerify(initial.id_token, jwks, {
        issuer: fixture.issuer,
        audience: fixture.clientId,
      })
    ).payload;
    const user = Object.freeze({
      id: userId,
      _id: new mongoose.Types.ObjectId(userId),
      provider: 'openid',
      openidId: initialClaims.sub,
      openidIssuer: fixture.issuer,
      federatedTokens: Object.freeze({ ...initial }),
    });
    const identity = api.createAuthIdentityContext({ user });
    const flight = api.createOpenIDRefreshFlightService({
      db,
      logger,
      encrypt: schemas.encryptV2,
      decrypt: schemas.decryptV2,
    });
    const bridge = api.createRefreshTokenBridgeService({
      db,
      logger,
      encrypt: schemas.encryptV2,
      decrypt: schemas.decryptV2,
      math: api.math,
      defaultRefreshTokenExpiry: schemas.DEFAULT_REFRESH_TOKEN_EXPIRY,
      createIdentity: api.createRefreshTokenBridgeIdentity,
    });
    const family = api.createOpenIDFamilyService({
      db,
      encrypt: schemas.encryptV2,
      decrypt: schemas.decryptV2,
      getConfig: () => ({
        enabled: options.familyEnabled !== false,
        applicationId: 'fault-injection-lc',
        waitTimeoutMs: 400,
        pollIntervalMs: 5,
      }),
      getJwtRefreshSecret: () => process.env.JWT_REFRESH_SECRET,
      getSessionLifetimeMs: () => 3600000,
      getPublicationKeys: api.createOpenIDFamilyPublicationKeys({
        createNativeKey: flight.createOpenIDRefreshFlightKey,
        createBridgeKey: bridge.createRefreshTokenBridgeFlightKey,
      }),
      isInvalidGrantError: (error) => api.isTrustedInvalidGrantError(error, sdk),
      isGrantDefinitelyNotConsumed: (error) =>
        api.isTrustedCDAdmissionDeniedError?.(error, sdk) === true,
    });
    let observedProviderError;
    const terminalHandler = api.createOpenIDProviderFailureHandler?.({ sdk });
    const native = api.createOpenIDSessionRefreshService({
      handleProviderFailure: terminalHandler
        ? async (input) => {
            observedProviderError ??= input.error;
            return terminalHandler(input);
          }
        : undefined,
      findPublication: (key) => db.findOpenIDRefreshFlight({ key }),
      family,
      jwt,
      cookies,
      crypto,
      openIdClient: sdk,
      logger,
      defaultRefreshTokenExpiry: schemas.DEFAULT_REFRESH_TOKEN_EXPIRY,
      isEnabled: api.isEnabled,
      math: api.math,
      createAuthIdentityContext: api.createAuthIdentityContext,
      isOpenIDSessionIdentityMatch: api.isOpenIDSessionIdentityMatch,
      createOpenIDRefreshIdentityTuple: api.createOpenIDRefreshIdentityTuple,
      createRefreshTokenBridgeIdentity: api.createRefreshTokenBridgeIdentity,
      serializeAuthIdentityTuple: api.serializeAuthIdentityTuple,
      buildOpenIDRefreshParams: api.buildOpenIDRefreshParams,
      setRefreshTokenCookie: api.setRefreshTokenCookie,
      setOpenIDMarkerCookies: api.setOpenIDMarkerCookies,
      storeOpenIdSession: api.storeOpenIdSession,
      normalizeExpiresIn: api.normalizeExpiresIn,
      upsertSession: db.upsertSession,
      deleteSession: db.deleteSession,
      setNativeGrantPhase: db.setOpenIDRefreshFlightGrantPhase,
      getOpenIdConfig: () => fixture.config,
      OPENID_REFRESH_BRIDGE_GRACE_MS: bridge.OPENID_REFRESH_BRIDGE_GRACE_MS,
      storeRefreshTokenBridge: bridge.storeRefreshTokenBridge,
      deleteRefreshTokenBridges: bridge.deleteRefreshTokenBridges,
      createRefreshTokenBridgeFlightKey: bridge.createRefreshTokenBridgeFlightKey,
      acquireOpenIDRefreshFlight: flight.acquireOpenIDRefreshFlight,
      assertOpenIDRefreshFlightAvailable: flight.assertOpenIDRefreshFlightAvailable,
      assertOpenIDRefreshSessionGenerationAvailable:
        flight.assertOpenIDRefreshSessionGenerationAvailable,
      completeOpenIDRefreshFlight: flight.completeOpenIDRefreshFlight,
      createOpenIDRefreshFlightKey: flight.createOpenIDRefreshFlightKey,
      failOpenIDRefreshFlight: flight.failOpenIDRefreshFlight,
      waitForOpenIDRefreshFlight: flight.waitForOpenIDRefreshFlight,
      withOpenIDRefreshFlightLease: flight.withOpenIDRefreshFlightLease,
    });
    const enterprise = api.createEnterpriseAccess();
    enterprise.configure({
      url: fixture.resourceUrl,
      timeoutMs: 1500,
      mcpServers: { database_sql_sales: 'mcp:database_sql_sales' },
    });
    const responder = api.createOpenIDRefreshFailureResponder({ sdk, family });
    const app = express();
    const browserSessionStore = new session.MemoryStore();
    app.use(
      session({
        secret: randomBytes(32).toString('hex'),
        resave: false,
        saveUninitialized: false,
        store: browserSessionStore,
        cookie: { httpOnly: true, sameSite: 'lax', secure: false },
      }),
    );
    let familyId;
    let firstObservedError;

    app.post('/fixture/login', async (req, res, next) => {
      try {
        await jose.jwtVerify(initial.access_token, jwks, {
          issuer: fixture.issuer,
          audience: fixture.audience,
          algorithms: ['RS256'],
          clockTolerance: 0,
        });
        assert.equal(
          (await fixture.requestResource(initial.access_token)).status,
          200,
          'initial AT is signed, valid and accepted before family establishment',
        );
        assert.ok(jwt.decode(initial.access_token).exp > Math.floor(Date.now() / 1000));
        const created = await family.establishFreshLogin({
          req,
          user,
          tokens: initial,
          identityContext: identity,
        });
        if (created) familyId = created.binding.familyId;
        else {
          assert.equal(options.familyEnabled, false);
          req.session.openidTokens = {
            accessToken: initial.access_token,
            idToken: initial.id_token,
            refreshToken: initial.refresh_token,
            accessTokenExpiresAt: initial.expires_at,
            expiresAt: Date.now() + 3600000,
            lastRefreshedAt: Date.now(),
            ...identity,
          };
        }
        const expiration = new Date(Date.now() + 3600000);
        api.setRefreshTokenCookie(res, initial.refresh_token, expiration);
        api.setOpenIDMarkerCookies(res, {
          userId,
          expires: expiration,
          refreshExpiryMs: 3600000,
          refreshToken: initial.refresh_token,
          familyId,
          lifecycleRevision: created?.binding.lifecycleRevision,
        });
        await api.storeOpenIdSession(
          { userId, refreshToken: initial.refresh_token },
          {
            upsertSession: db.upsertSession,
            deleteSession: db.deleteSession,
          },
        );
        req.session.save((error) =>
          error ? next(error) : res.json({ family: familyId, generation: 1 }),
        );
      } catch (error) {
        next(error);
      }
    });
    app.use(async (req, res, next) => {
      try {
        const bearer = req.headers.authorization?.match(/^Bearer\s+([^\s]+)$/)?.[1];
        assert.ok(bearer, 'fixture browser bearer required');
        const claims = (
          await jose.jwtVerify(bearer, jwks, {
            issuer: fixture.issuer,
            audience: fixture.clientId,
          })
        ).payload;
        assert.equal(claims.sub, user.openidId);
        req.user = user;
        const hydrated = await family.hydrateRequest({ req, user, bearer, requireBearer: true });
        req.user = hydrated?.user ?? user;
        next();
      } catch (error) {
        next(error);
      }
    });
    const catalog = async (req, res, next) => {
      try {
        const allowed = await enterprise.allows('mcp', 'database_sql_sales', userId);
        const directory = await enterprise.filterServers(
          { database_sql_sales: { label: 'Fixture SQL' } },
          userId,
        );
        res.json({
          allowed,
          directory: Object.keys(directory),
          family: req.session.openidTokens.familyId,
          generation: req.session.openidTokens.credentialGeneration,
        });
      } catch (error) {
        next(error);
      }
    };
    app.get('/baseline/catalog', (req, res, next) => {
      // This is the unchanged legacy call path. It intentionally captures the authenticated
      // snapshot and never invokes the native request-bound provider.
      enterprise.run(user, () => void catalog(req, res, next), req.headers.authorization);
    });
    app.get('/current/catalog', (req, res, next) => {
      const provider = native.createOpenIDSessionTokenProvider({
        req,
        res,
        user: req.user,
        tokenPreference: 'access_token',
        identityContext: identity,
      });
      void enterprise
        .runRequest(
          req,
          (error) => {
            if (error) next(error);
            else void catalog(req, res, next);
          },
          provider,
        )
        .catch(next);
    });
    if (options.actualCjsBoundary) {
      const actualAuth = loadActualRequireJwtAuth({
        user,
        fixture,
        jwks,
        family,
        native,
        enterprise,
      });
      app.get('/actual/catalog', actualAuth, catalog);
    }
    app.use((error, req, res, next) => {
      void next; // Express error middleware arity.
      firstObservedError ??= error;
      if (options.actualCjsBoundary) {
        const previous = schemas.logger.silent;
        schemas.logger.silent = true;
        try {
          return api.ErrorController(error, req, res, next);
        } finally {
          schemas.logger.silent = previous;
        }
      }
      if (error instanceof api.EnterpriseAccessError)
        return api.respondAuthenticationFailure(error, res, {
          status: 500,
          body: { error: 'Fixture catalog unavailable' },
        });
      return void responder(error, req, res).catch(() =>
        res.status(500).json({ error: { code: 'FIXTURE_UNEXPECTED' } }),
      );
    });
    const server = app.listen(0, '127.0.0.1');
    cleanupServer = server;
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    const jar = new Map();
    const request = async (path, method = 'GET') => {
      const response = await fetch(origin + path, {
        method,
        headers: {
          cookie: [...jar.entries()].map(([name, value]) => name + '=' + value).join('; '),
          ...(path === '/fixture/login' ? {} : { Authorization: 'Bearer ' + initial.id_token }),
        },
        redirect: 'error',
      });
      for (const value of response.headers.getSetCookie()) {
        const [first] = value.split(';');
        const offset = first.indexOf('=');
        jar.set(first.slice(0, offset), first.slice(offset + 1));
      }
      const text = await response.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: response.status, body };
    };
    const started = await request('/fixture/login', 'POST');
    assert.equal(started.status, 200);
    const accessExpiresAt = jwt.decode(initial.access_token).exp;
    const delay = Math.max(0, accessExpiresAt * 1000 + 30 - Date.now());
    assert.ok(delay <= 3100, 'test-only natural expiry wait stays bounded');
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    return {
      fixture,
      family,
      flight,
      bridge,
      native,
      user,
      initial,
      request,
      familyId,
      originalError: () => firstObservedError,
      providerError: () => observedProviderError,
      state: () =>
        db.findOpenIDFamily({ applicationId: 'fault-injection-lc', familyId, appUserId: user.id }),
      close: async () => {
        server.closeAllConnections();
        await new Promise((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        browserSessionStore.clear(() => {});
        await fixture.close();
      },
    };
  } catch (error) {
    cleanupServer?.closeAllConnections();
    if (cleanupServer?.listening) await new Promise((resolve) => cleanupServer.close(resolve));
    await fixture.close();
    throw error;
  }
}

test('actual requireJwtAuth public provider reaches typed terminal auth failure instead of global generic500', async () => {
  const harness = await startHarness('invalid_grant', { actualCjsBoundary: true });
  try {
    const response = await harness.request('/actual/catalog');
    const row = await harness.state();
    audit.push({
      case: 'actual_requireJwtAuth_expired_refresh',
      status: response.status,
      errorType: harness.originalError()?.constructor.name,
      phase: row.outstandingRefreshAttempt?.phase,
      familyStatus: row.status,
      tokenRequests: harness.fixture.stats.tokenRequests,
    });
    assert.equal(response.status, 401);
    assert.equal(row.status, 'retired');
    assert.equal(harness.fixture.stats.tokenRequests, 1);
  } finally {
    await harness.close();
  }
});

test('expired Access with live signed browser ID: legacy snapshot fails, native request provider rotates once and restores MCP catalog', async () => {
  const harness = await startHarness();
  try {
    const now = Math.floor(Date.now() / 1000);
    assert.ok(jwt.decode(harness.initial.access_token).exp <= now);
    assert.ok(jwt.decode(harness.initial.id_token).exp > now + 60);
    assert.equal(
      (await harness.fixture.requestResource(harness.initial.id_token)).status,
      401,
      'ID token cannot authorize MT resources',
    );
    assert.equal(
      (
        await harness.fixture.requestResource(
          await harness.fixture.mintToken({ claims: { aud: 'wrong-audience' } }),
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await harness.fixture.requestResource(
          await harness.fixture.mintToken({ claims: { iss: 'https://wrong-issuer.invalid' } }),
        )
      ).status,
      401,
    );
    assert.equal(
      (
        await harness.fixture.requestResource(
          await harness.fixture.mintToken({ untrustedSigner: true }),
        )
      ).status,
      401,
      'same kid with an untrusted key is rejected',
    );
    const before = await harness.state();
    const legacy = await harness.request('/baseline/catalog');
    assert.equal(legacy.status, 401);
    assert.equal(harness.fixture.stats.tokenRequests, 0, 'legacy snapshot path does not refresh');
    const current = await harness.request('/current/catalog');
    assert.deepEqual(current, {
      status: 200,
      body: {
        allowed: true,
        directory: ['database_sql_sales'],
        family: harness.familyId,
        generation: 2,
      },
    });
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    const row = await harness.state();
    assert.equal(row.familyId, before.familyId);
    assert.equal(row.credentialGrantRef, before.credentialGrantRef);
    assert.equal(row.lifecycleRevision, 1);
    assert.equal(row.currentCredentialGeneration, 2);
    assert.equal(row.outstandingRefreshAttempt, undefined);
    assert.ok(
      harness.user.federatedTokens.access_token === harness.initial.access_token,
      'shared cached user snapshot remains unchanged',
    );
    const flights = await mongoose.models.OpenIDRefreshFlight.find({ status: 'completed' }).lean();
    assert.ok(flights.some((record) => record.key === flightKey(harness)));
    const nativeSession = await db.findSession({
      userId: harness.user.id,
      refreshToken: harness.initial.refresh_token,
    });
    assert.equal(
      nativeSession,
      null,
      'native session predecessor was retired after cookie rotation',
    );
    assert.equal((await harness.request('/current/catalog')).status, 200);
    assert.equal(
      harness.fixture.stats.tokenRequests,
      1,
      'next request reuses the committed generation',
    );
    audit.push({
      case: 'expired_access_live_id',
      legacyStatus: legacy.status,
      currentStatus: current.status,
      tokenRequests: harness.fixture.stats.tokenRequests,
      generation: row.currentCredentialGeneration,
      sameFamily: row.familyId === before.familyId,
      stats: { ...harness.fixture.stats },
    });
  } finally {
    await harness.close();
  }
});

function flightKey(harness) {
  return harness.flight.createOpenIDRefreshFlightKey({
    user: harness.user,
    refreshToken: harness.initial.refresh_token,
    identityContext: api.createAuthIdentityContext({ user: harness.user }),
  });
}

test('expired refresh grant produces the real SDK invalid_grant then terminal family retirement without a repeated grant', async () => {
  const harness = await startHarness('invalid_grant');
  try {
    const first = await harness.request('/current/catalog');
    assert.equal(first.status, 401);
    assert.ok(harness.providerError() instanceof sdk.ResponseBodyError);
    assert.equal(harness.providerError().error, 'invalid_grant');
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    const row = await harness.state();
    assert.equal(row.status, 'retired');
    assert.equal(row.retiredReason, 'invalid_grant');
    const second = await harness.request('/current/catalog');
    assert.equal(second.status, 401);
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    audit.push({
      case: 'expired_refresh',
      firstStatus: first.status,
      laterStatus: second.status,
      sdkType: 'ResponseBodyError',
      tokenRequests: harness.fixture.stats.tokenRequests,
      familyStatus: row.status,
    });
  } finally {
    await harness.close();
  }
});

test('four concurrent HTTP catalog reads from the naturally expired family admit one refresh grant', async () => {
  const harness = await startHarness();
  try {
    const replies = await Promise.all(
      Array.from({ length: 4 }, () => harness.request('/current/catalog')),
    );
    for (const reply of replies) {
      assert.equal(reply.status, 200);
      assert.equal(reply.body.allowed, true);
      assert.deepEqual(reply.body.directory, ['database_sql_sales']);
      assert.equal(reply.body.family, harness.familyId);
      assert.equal(reply.body.generation, 2);
    }
    const row = await harness.state();
    assert.equal(row.currentCredentialGeneration, 2);
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    assert.equal(harness.fixture.stats.consumed, 1);
    audit.push({
      case: 'concurrent_http_reads',
      readers: replies.length,
      allStatus200: true,
      generation: row.currentCredentialGeneration,
      tokenRequests: harness.fixture.stats.tokenRequests,
      consumed: harness.fixture.stats.consumed,
    });
  } finally {
    await harness.close();
  }
});

test('MT resource 503 permits manual retry without retiring the live family or sending another grant', async () => {
  const harness = await startHarness();
  try {
    assert.equal((await harness.request('/current/catalog')).status, 200);
    const before = await harness.state();
    harness.fixture.setResourceUnavailable(true);
    const unavailable = await harness.request('/current/catalog');
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error.origin, 'mt_admission');
    assert.equal(unavailable.body.error.recovery, 'manual_retry');
    assert.equal(unavailable.body.error.code, 'AUTH_DEPENDENCY_UNAVAILABLE');
    const during = await harness.state();
    assert.equal(during.status, 'live');
    assert.equal(during.familyId, before.familyId);
    assert.equal(during.currentCredentialGeneration, 2);
    assert.equal(during.outstandingRefreshAttempt, undefined);
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    harness.fixture.setResourceUnavailable(false);
    const recovered = await harness.request('/current/catalog');
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.family, before.familyId);
    assert.equal(recovered.body.generation, 2);
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    audit.push({
      case: 'mt_resource_503',
      unavailableStatus: unavailable.status,
      recovery: unavailable.body.error.recovery,
      recoveredStatus: recovered.status,
      sameFamily: recovered.body.family === before.familyId,
      generation: 2,
      tokenRequests: harness.fixture.stats.tokenRequests,
    });
  } finally {
    await harness.close();
  }
});

test('actual middleware maps trusted not-started MT grant denial to 403 without freezing or consuming the family', async () => {
  const harness = await startHarness('admission_denied', { actualCjsBoundary: true });
  try {
    const denied = await harness.request('/actual/catalog');
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.origin, 'mt_admission');
    assert.equal(denied.body.error.recovery, 'none');
    const before = await harness.state();
    assert.equal(before.status, 'live');
    assert.equal(before.currentCredentialGeneration, 1);
    assert.equal(before.outstandingRefreshAttempt, undefined);
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    assert.equal(harness.fixture.stats.consumed, 0);
    harness.fixture.setMode('success');
    const permitted = await harness.request('/actual/catalog');
    assert.equal(permitted.status, 200);
    assert.equal(permitted.body.family, before.familyId);
    assert.equal(permitted.body.generation, 2);
    assert.equal(harness.fixture.stats.tokenRequests, 2);
    assert.equal(harness.fixture.stats.consumed, 1);
    audit.push({
      case: 'actual_mt_not_started_denial',
      deniedStatus: denied.status,
      familyRemainedLive: before.status === 'live',
      deniedConsumed: 0,
      permittedStatus: permitted.status,
      generation: permitted.body.generation,
      tokenRequests: harness.fixture.stats.tokenRequests,
    });
  } finally {
    await harness.close();
  }
});

test('actual configured provider with family disabled returns typed401 without inventing persistent retirement', async () => {
  const harness = await startHarness('invalid_grant', {
    actualCjsBoundary: true,
    familyEnabled: false,
  });
  try {
    const response = await harness.request('/actual/catalog');
    assert.equal(response.status, 401);
    assert.equal(response.body.error.code, 'OPENID_FAMILY_GRANT_INVALID');
    assert.equal(response.body.error.recovery, 'reauthenticate');
    assert.equal(harness.fixture.stats.tokenRequests, 1);
    assert.equal(
      await mongoose.models.OpenIDFamily.countDocuments({ appUserId: harness.user.id }),
      0,
    );
    audit.push({
      case: 'actual_disabled_family_invalid_grant',
      status: response.status,
      persistentFamilyCreated: false,
      persistentRetirementClaimed: false,
      tokenRequests: 1,
    });
  } finally {
    await harness.close();
  }
});

for (const mode of ['http503', 'response_loss']) {
  test(
    mode + ' preserves UNKNOWN and never resends the grant, including after native flight deletion',
    async () => {
      const harness = await startHarness(mode);
      try {
        const first = await harness.request('/current/catalog');
        assert.equal(first.status, 503);
        assert.equal(first.body.error.code, 'AUTH_REFRESH_OUTCOME_UNKNOWN');
        const row = await harness.state();
        assert.equal(row.status, 'live');
        assert.equal(row.currentCredentialGeneration, 1);
        assert.equal(row.outstandingRefreshAttempt.phase, 'uncertain');
        assert.equal(harness.fixture.stats.tokenRequests, 1);
        if (mode === 'response_loss') assert.equal(harness.fixture.stats.consumed, 1);
        await mongoose.models.OpenIDRefreshFlight.deleteOne({ key: flightKey(harness) });
        for (let attempt = 0; attempt < 2; attempt++) {
          const repeated = await harness.request('/current/catalog');
          assert.equal(repeated.status, 503);
          assert.equal(repeated.body.error.code, 'AUTH_REFRESH_OUTCOME_UNKNOWN');
        }
        assert.equal(
          harness.fixture.stats.tokenRequests,
          1,
          'HTTP endpoint receives no second grant',
        );
        audit.push({
          case: mode,
          status: first.status,
          generation: row.currentCredentialGeneration,
          familyStatus: row.status,
          phase: row.outstandingRefreshAttempt.phase,
          tokenRequests: harness.fixture.stats.tokenRequests,
          stats: { ...harness.fixture.stats },
        });
      } finally {
        await harness.close();
      }
    },
  );
}
