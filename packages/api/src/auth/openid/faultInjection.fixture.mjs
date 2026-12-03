/** Test-only OIDC/resource server. Keys and tokens exist only in this process. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

// Resolve the reviewed runtime dependencies, not Jest substitutes.
const runtimeRequire = createRequire(new URL('../../../../../api/package.json', import.meta.url));
const sdk = await import(pathToFileURL(runtimeRequire.resolve('openid-client')).href);
const jose = await import(pathToFileURL(runtimeRequire.resolve('jose')).href);
const modes = new Set(['success', 'invalid_grant', 'http503', 'response_loss', 'admission_denied']);

/** @param {{mode?: 'success'|'invalid_grant'|'http503'|'response_loss'|'admission_denied', initialAccessTtlSeconds?: number}} [options] */
export async function startFaultInjectionFixture(options = {}) {
  let mode = options.mode ?? 'success';
  let resourceUnavailable = false;
  assert.ok(modes.has(mode), 'Unknown fixture mode');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const kid = `fixture-${randomUUID()}`;
  const jwks = { keys: [{ ...(await jose.exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' }] };
  const resourceKeys = jose.createLocalJWKSet(jwks);
  const clientId = 'metactic-librechat-fixture';
  const clientSecret = 'test-only-client-secret';
  // Current MT deployment shares the LC audience. Token purpose must still differ.
  const audience = clientId;
  const subject = 'fixture-subject';
  const now = Math.floor(Date.now() / 1000);
  const initialAccessTtlSeconds = options.initialAccessTtlSeconds ?? 2;
  assert.ok(
    Number.isInteger(initialAccessTtlSeconds) &&
      initialAccessTtlSeconds >= 1 &&
      initialAccessTtlSeconds <= 60,
  );
  const accessExpiresAt = now + initialAccessTtlSeconds;
  const RT = `fixture-refresh-${randomUUID()}`;
  const liveRefreshTokens = new Map([
    [RT, mode === 'invalid_grant' ? Date.now() - 1 : Date.now() + 3600000],
  ]);
  const stats = {
    discoveryRequests: 0,
    jwksRequests: 0,
    tokenRequests: 0,
    consumed: 0,
    expiredRefreshRejections: 0,
    admissionDenied: 0,
    tokensIssued: 0,
    resourceRequests: 0,
    resourceAccepted: 0,
    resourceRejected: 0,
    resourceUnavailable: 0,
  };
  let issuer;
  let metadata;

  /** Mint only synthetic fixture tokens; never accepts an external signing key. */
  async function mintToken({
    tokenType = 'access-token',
    claims = {},
    untrustedSigner = false,
  } = {}) {
    return new jose.SignJWT({
      iss: issuer,
      aud: tokenType === 'id-token' ? clientId : audience,
      sub: subject,
      iat: Math.floor(Date.now() / 1000) - 600,
      exp: Math.floor(Date.now() / 1000) + 3600,
      tokenType,
      email: 'fixture@example.invalid',
      email_verified: true,
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid })
      .sign(untrustedSigner ? otherKey : privateKey);
  }

  function sendJSON(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  async function readForm(req) {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 8192) throw new Error('Fixture request too large');
      chunks.push(chunk);
    }
    return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
  }

  async function handle(req, res) {
    const path = new URL(req.url, issuer).pathname;
    if (req.method === 'GET' && path === '/.well-known/openid-configuration') {
      stats.discoveryRequests++;
      return sendJSON(res, 200, metadata);
    }
    if (req.method === 'GET' && path === '/.well-known/jwks.json') {
      stats.jwksRequests++;
      return sendJSON(res, 200, jwks);
    }
    if (req.method === 'POST' && path === '/token') {
      stats.tokenRequests++;
      const form = await readForm(req);
      if (form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) {
        return sendJSON(res, 400, { error: 'invalid_client' });
      }
      if (form.get('grant_type') !== 'refresh_token') {
        return sendJSON(res, 400, { error: 'unsupported_grant_type' });
      }
      if (mode === 'http503') {
        return sendJSON(res, 503, {
          error: 'temporarily_unavailable',
          metactic_error: {
            code: 'CD_TOKEN_STORE_UNAVAILABLE',
            origin: 'cd_token_store',
            operation_state: 'not_started',
          },
        });
      }
      const refreshToken = form.get('refresh_token');
      const refreshExpiresAt = liveRefreshTokens.get(refreshToken);
      if (refreshExpiresAt != null && refreshExpiresAt <= Date.now())
        stats.expiredRefreshRejections++;
      if (refreshExpiresAt == null || refreshExpiresAt <= Date.now()) {
        return sendJSON(res, 400, {
          error: 'invalid_grant',
          error_description: 'Fixture grant is expired, revoked or already consumed',
        });
      }
      if (mode === 'admission_denied') {
        stats.admissionDenied++;
        return sendJSON(res, 400, {
          error: 'invalid_grant',
          metactic_error: {
            code: 'MT_ADMISSION_DENIED',
            origin: 'mt_admission',
            operation_state: 'not_started',
          },
        });
      }
      liveRefreshTokens.delete(refreshToken);
      stats.consumed++;
      const nextRefreshToken = `fixture-refresh-${randomUUID()}`;
      liveRefreshTokens.set(nextRefreshToken, Date.now() + 3600000);
      const tokens = {
        access_token: await mintToken(),
        id_token: await mintToken({ tokenType: 'id-token' }),
        refresh_token: nextRefreshToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'openid profile email',
      };
      stats.tokensIssued++;
      if (mode === 'response_loss') {
        // Consumption and issuance happened, but no response reaches the SDK.
        req.socket.destroy();
        return;
      }
      return sendJSON(res, 200, tokens);
    }
    if (req.method === 'GET' && path === '/resource') {
      stats.resourceRequests++;
      try {
        const authorization = req.headers.authorization;
        if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
          throw new Error('Missing bearer');
        }
        const { payload } = await jose.jwtVerify(authorization.slice(7), resourceKeys, {
          issuer,
          audience,
          algorithms: ['RS256'],
          clockTolerance: 0,
          requiredClaims: ['iss', 'sub', 'aud', 'exp', 'tokenType'],
        });
        if (
          payload.tokenType !== 'access-token' ||
          typeof payload.sub !== 'string' ||
          !payload.sub
        ) {
          throw new Error('Wrong token purpose or subject');
        }
        if (resourceUnavailable) {
          stats.resourceUnavailable++;
          return sendJSON(res, 503, { detail: 'Fixture resource dependency is unavailable' });
        }
        stats.resourceAccepted++;
        return sendJSON(res, 200, { resource_ids: ['mcp:database_sql_sales'] });
      } catch {
        stats.resourceRejected++;
        return sendJSON(res, 401, { detail: 'Invalid or expired user access token' });
      }
    }
    return sendJSON(res, 404, { detail: 'Fixture route not found' });
  }

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) sendJSON(res, 500, { detail: 'Fixture failed' });
      else res.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  issuer = `http://127.0.0.1:${server.address().port}`;
  metadata = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    response_types_supported: ['code'],
    subject_types_supported: ['public'],
    id_token_signing_alg_values_supported: ['RS256'],
    token_endpoint_auth_methods_supported: ['client_secret_post'],
    grant_types_supported: ['refresh_token'],
  };
  const close = async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  };
  try {
    const config = await sdk.discovery(new URL(issuer), clientId, clientSecret, undefined, {
      execute: [sdk.allowInsecureRequests, sdk.enableNonRepudiationChecks],
    });
    const browserKeys = jose.createRemoteJWKSet(new URL(metadata.jwks_uri));
    async function verifyBrowserToken(token) {
      const { payload } = await jose.jwtVerify(token, browserKeys, {
        issuer,
        audience: clientId,
        algorithms: ['RS256'],
        clockTolerance: 0,
        requiredClaims: ['iss', 'sub', 'aud', 'exp'],
      });
      return payload;
    }
    // Login starts with a genuinely live Access Token; the test waits for expiry.
    const expiredAccess = await mintToken({ claims: { exp: accessExpiresAt } });
    const liveID = await mintToken({ tokenType: 'id-token', claims: { exp: now + 1200 } });
    return {
      issuer,
      clientId,
      audience,
      subject,
      jwksUri: metadata.jwks_uri,
      resourceUrl: `${issuer}/resource`,
      sdk,
      config,
      stats,
      initialTokens: {
        access_token: expiredAccess,
        id_token: liveID,
        refresh_token: RT,
        expires_at: accessExpiresAt,
      },
      accessExpiresAt,
      expiredAccess,
      liveID,
      RT,
      mintToken,
      verifyBrowserToken,
      setMode(nextMode) {
        assert.ok(modes.has(nextMode), 'Unknown fixture mode');
        mode = nextMode;
        if (mode === 'invalid_grant') {
          for (const refreshToken of liveRefreshTokens.keys())
            liveRefreshTokens.set(refreshToken, Date.now() - 1);
        }
      },
      setResourceUnavailable(value) {
        assert.equal(typeof value, 'boolean');
        resourceUnavailable = value;
      },
      async requestResource(token) {
        const response = await fetch(`${issuer}/resource`, {
          headers: { Authorization: `Bearer ${token}` },
          redirect: 'error',
        });
        return { status: response.status, body: await response.json() };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
