const express = require('express');
const request = require('supertest');
const { MemoryStore } = require('express-rate-limit');
const { applyLoadedConfig } = require('@librechat/api');
const logViolation = require('~/cache/logViolation');
const { createFileLimiters } = require('./uploadLimiters');

jest.mock('~/cache/logViolation', () => jest.fn());

const original = { ...process.env };

function publish(userMax) {
  const fileUploads = userMax === undefined ? undefined : { userMax, userWindowInMinutes: 1 };
  applyLoadedConfig({ config: { rateLimits: { fileUploads } } });
}

function portal(ipMax, userMax) {
  process.env.FILE_UPLOAD_IP_MAX = String(ipMax);
  process.env.FILE_UPLOAD_USER_MAX = String(userMax);
  process.env.FILE_UPLOAD_USER_WINDOW = '15';
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: req.get('x-reader') };
    next();
  });
  for (const path of ['/files', '/skills']) {
    const { fileUploadIpLimiter, fileUploadUserLimiter } = createFileLimiters();
    app.post(path, fileUploadIpLimiter, fileUploadUserLimiter, (req, res) => {
      res.json({ native: req.rateLimit.used, minute: req.chatUploadMinute?.used });
    });
  }
  return (id, path = '/files') => request(app).post(path).set('x-reader', id);
}

afterEach(() => {
  publish();
  jest.restoreAllMocks();
  jest.clearAllMocks();
  process.env = { ...original };
});

function uploads(options) {
  const app = express();
  const gates = createFileLimiters(options);
  app.use((req, _res, next) => {
    req.user = { id: req.get('x-reader') };
    next();
  });
  app.post(
    ['/chat/upload', '/projects/add'],
    gates.fileUploadIpLimiter,
    gates.fileUploadUserLimiter,
    (_req, res) => res.sendStatus(200),
  );
  app.use((_error, _req, res, _next) => res.status(500).json({ managed: true }));
  return (id, path = '/chat/upload') => request(app).post(path).set('x-reader', id);
}

const onUnavailable = (_req, res) => res.status(503).json({ blocked: true });

it.each([
  ['/chat/upload', 1],
  ['/chat/upload', 2],
  ['/chat/upload', 3],
  ['/projects/add', 1],
  ['/projects/add', 2],
  ['/projects/add', 3],
])('stops %s at counter %i with the portal failure response', async (path, step) => {
  publish(15);
  const send = uploads({ onUnavailable });
  const increment = jest.spyOn(MemoryStore.prototype, 'increment');
  for (let index = 1; index < step; index++) {
    increment.mockResolvedValueOnce({ totalHits: 1, resetTime: new Date(Date.now() + 60000) });
  }
  increment.mockRejectedValueOnce(new Error('counter unavailable'));
  await send('unavailable', path).expect(503, { blocked: true });
  expect(increment).toHaveBeenCalledTimes(step);
  expect(logViolation).not.toHaveBeenCalled();
});

it.each(['ip', 'user', 'minute'])('fails closed if %s violation recording fails', async (gate) => {
  process.env.FILE_UPLOAD_IP_MAX = gate === 'ip' ? '1' : '5';
  process.env.FILE_UPLOAD_USER_MAX = gate === 'user' ? '1' : '5';
  publish(gate === 'minute' ? 1 : 5);
  const send = uploads({ onUnavailable });
  const id = 'failure-' + gate;
  await send(id).expect(200);
  logViolation.mockRejectedValueOnce(new Error('write failed'));
  await send(id).expect(503, { blocked: true });
  expect(logViolation).toHaveBeenCalledTimes(1);
});

it('keeps non-portal errors with the existing route handler', async () => {
  publish(0);
  await uploads()('upstream').expect(500, { managed: true });
  expect(logViolation).not.toHaveBeenCalled();
});

it('charges once across upload routers and retains the same window on hot changes', async () => {
  const send = portal(100, 50);
  await send('first').expect(200, { native: 1 });
  publish(2);
  await send('first').expect(200, { native: 2, minute: 1 });
  publish(1);
  const denied = await send('first', '/skills').expect(429);
  expect(denied.headers['x-ratelimit-limit']).toBe('1');
  expect(logViolation.mock.calls[0][3]).toMatchObject({
    max: 1,
    windowInMinutes: 1,
    limiter: 'user',
  });
  await send('second').expect(200, { native: 1, minute: 1 });
  publish(5);
  await send('first').expect(200, { native: 3, minute: 3 });
  publish(2);
  await send('first').expect(429);
  publish();
  await send('first').expect(200, { native: 5 });
  publish(5);
  await send('first').expect(200, { native: 6, minute: 5 });
  await send('first').expect(429);
});

it('keeps the stricter original IP and user gates even when publication relaxes the limit', async () => {
  publish(1);
  const send = portal(4, 2);
  await send('third').expect(200);
  await send('third').expect(429);
  publish(60);
  await send('third').expect(429);
  await send('fourth').expect(200);
  await send('fifth').expect(429);
  expect(logViolation.mock.calls.map((call) => call[3].limiter)).toEqual(['user', 'user', 'ip']);
  expect(logViolation.mock.calls[1][3]).toMatchObject({ max: 2, windowInMinutes: 15 });
});

it('keeps the portal response and records a single violation at the first exhausted gate', async () => {
  process.env.FILE_UPLOAD_IP_MAX = '4';
  process.env.FILE_UPLOAD_USER_MAX = '2';
  process.env.FILE_UPLOAD_USER_WINDOW = '15';
  const send = uploads({
    onLimit: (_req, res) => res.status(429).json({ limited: true }),
    onUnavailable,
  });
  publish(1);
  await send('portal').expect(200);
  await send('portal', '/projects/add').expect(429, { limited: true });
  publish(20);
  await send('portal').expect(429, { limited: true });
  publish(0);
  await send('invalid').expect(503, { blocked: true });
  await send('other').expect(429, { limited: true });
  expect(logViolation.mock.calls.map((call) => call[3])).toMatchObject([
    { limiter: 'user', max: 1, windowInMinutes: 1 },
    { limiter: 'user', max: 2, windowInMinutes: 15 },
    { limiter: 'ip', max: 4 },
  ]);
});
