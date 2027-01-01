const { webChatCapabilities } = require('@librechat/api');

module.exports = (config) => webChatCapabilities(config, process.env);
