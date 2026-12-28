const { createEmployeeSessions } = require('@librechat/api');
const { findOpenIDFamily, getFiles } = require('~/models');
const { readEmployeeAttachment } = require('./Files/employeeAttachments');
const { getAppConfig } = require('~/server/services/Config');
const family = require('./OpenIDFamily');

module.exports = createEmployeeSessions({
  socketPath: process.env.MT_PUBLISHER_SOCKET,
  family,
  getConfig: async () => (await getAppConfig({ baseOnly: true })).config.openIdSessionBinding,
  find: findOpenIDFamily,
  files: {
    getFiles,
    read: async ({ user }, ...args) => {
      // The private publisher request has no Express config middleware.
      const { paths } = await getAppConfig({ baseOnly: true });
      return readEmployeeAttachment({ user, config: { paths } }, ...args);
    },
  },
});
