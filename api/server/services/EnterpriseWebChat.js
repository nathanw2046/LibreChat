// Temporary isolated-site routing until the enterprise cutover.
module.exports = undefined;
if (process.env.MT_WEB_CHAT_HARNESS === '1') {
  const { createWebChat, createChatKnowledge, enterpriseAccess } = require('@librechat/api');
  const db = require('~/models');
  const { getRequestedGenerationProtocol } = require('~/server/controllers/agents/protocol');
  module.exports = createWebChat({
    db,
    sources: process.env.MT_WEB_CHAT_SOURCES === '1',
    authorizeKnowledge: createChatKnowledge({
      db,
      access: enterpriseAccess,
      env: process.env,
      getAppConfig: (options) => require('./Config/app').getAppConfig(options),
    }),
    sessions: process.env.MT_PUBLISHER_SOCKET ? require('./EmployeeSessions') : undefined,
    protocol: getRequestedGenerationProtocol,
    send: globalThis.fetch,
  });
}
