const { once } = require('node:events');
const { createServer } = require('node:http');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const { json } = require('node:stream/consumers');

/** Each mock replica owns its own loopback endpoint and synthetic service credential. */
async function startCommercialFixture() {
  const token = randomUUID();
  const path = '/api/v1/internal/lc-access';
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== path) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(403).end();
      return;
    }
    const body = await json(req).catch(() => null);
    if (!isDeepStrictEqual(body, { subject: 'librechat', commercial: true })) {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ commercial: true, allowed: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  server.unref();
  return {
    MT_ADMISSION_URL: `http://127.0.0.1:${server.address().port}${path}`,
    MT_ADMISSION_TOKEN: token,
  };
}

module.exports = { startCommercialFixture };
