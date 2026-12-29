// Temporary isolated-site routing until the enterprise cutover.
module.exports = undefined;
if (process.env.MT_WEB_CHAT_HARNESS === '1') {
  const { createWebChat } = require('@librechat/api');
  const { getRequestedGenerationProtocol } = require('~/server/controllers/agents/protocol');
  module.exports = createWebChat({
    db: require('~/models'),
    sessions: process.env.MT_PUBLISHER_SOCKET ? require('./EmployeeSessions') : undefined,
    protocol: getRequestedGenerationProtocol,
    send: globalThis.fetch,
  });
}
