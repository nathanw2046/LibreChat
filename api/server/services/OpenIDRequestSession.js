const {
  createOpenIDFamilyRequestAdapter,
  createOpenIDFamilyTenantRunner,
} = require('@librechat/api');
const family = require('./OpenIDFamily');
const { tenantStorage, runAsSystem } = require('@librechat/data-schemas');
const requireSameOrigin = require('~/server/middleware/requireSameOrigin');

module.exports = (nativeAuth) =>
  createOpenIDFamilyRequestAdapter({
    family,
    requireSameOrigin,
    runInIdentityContext: createOpenIDFamilyTenantRunner({ tenantStorage, runAsSystem }),
    nativeAuth,
  });
