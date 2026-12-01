const openIdClient = require('openid-client');
const {
  createOpenIDFamilyService,
  createOpenIDFamilyPublicationKeys,
  isTrustedInvalidGrantError,
  isTrustedCDAdmissionDeniedError,
  math,
} = require('@librechat/api');
const { encryptV2, decryptV2, DEFAULT_REFRESH_TOKEN_EXPIRY } = require('@librechat/data-schemas');
const db = require('~/models');
const { getAppConfig } = require('~/server/services/Config');
const { createOpenIDRefreshFlightKey } = require('./OpenIDRefreshFlight');
const { createRefreshTokenBridgeFlightKey } = require('./RefreshTokenBridge');

module.exports = createOpenIDFamilyService({
  db,
  getPublicationKeys: createOpenIDFamilyPublicationKeys({
    createNativeKey: createOpenIDRefreshFlightKey,
    createBridgeKey: createRefreshTokenBridgeFlightKey,
  }),
  encrypt: encryptV2,
  decrypt: decryptV2,
  getConfig: async () =>
    (await getAppConfig({ baseOnly: true })).config.openIdSessionBinding ?? { enabled: false },
  getJwtRefreshSecret: () => process.env.JWT_REFRESH_SECRET,
  getSessionLifetimeMs: () => math(process.env.REFRESH_TOKEN_EXPIRY, DEFAULT_REFRESH_TOKEN_EXPIRY),
  // The existing deployment explicitly preserves identity for this same CD installation.
  normalizeIssuer: (value) =>
    value === process.env.MT_OIDC_ISSUER ? process.env.MT_IDENTITY_ISSUER || value : value,
  isInvalidGrantError: (error) => isTrustedInvalidGrantError(error, openIdClient),
  isGrantDefinitelyNotConsumed: (error) => isTrustedCDAdmissionDeniedError(error, openIdClient),
});
