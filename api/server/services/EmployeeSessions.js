const { createEmployeeSessions, enterpriseAccess, checkNativeSources } = require('@librechat/api');
const db = require('~/models');
const { findOpenIDFamily, getFiles } = db;
const { readEmployeeAttachment } = require('./Files/employeeAttachments');
const { getAppConfig } = require('~/server/services/Config');
const family = require('./OpenIDFamily');

module.exports = createEmployeeSessions({
  socketPath: process.env.MT_PUBLISHER_SOCKET,
  family,
  getConfig: async () => (await getAppConfig({ baseOnly: true })).config.openIdSessionBinding,
  find: findOpenIDFamily,
  sources: (binding, servers) =>
    checkNativeSources(
      { db, getAppConfig, access: enterpriseAccess, env: process.env },
      binding,
      servers,
    ),
  files: {
    getFiles,
    read: async ({ user }, ...args) => {
      // The private publisher request has no Express config middleware.
      const { paths } = await getAppConfig({ baseOnly: true });
      return readEmployeeAttachment({ user, config: { paths } }, ...args);
    },
  },
});
