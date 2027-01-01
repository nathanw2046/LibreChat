const express = require('express');
const request = require('supertest');

const mockHasGenerationClaim = jest.fn();
const mockIpLimiter = jest.fn((_req, res) => res.status(429).json({ limited: 'ip' }));
const mockUserLimiter = jest.fn((_req, res) => res.status(429).json({ limited: 'user' }));
const mockRetryLimiter = jest.fn((_req, _res, next) => next());
const mockRetryProbeLimiter = jest.fn((_req, _res, next) => next());
const mockExemptAgentTrigger = jest.fn(() => false);
const mockExemptSchedule = jest.fn(() => false);
const mockIngress = jest.fn((req, _res, next) => {
  if (req.config?.filters?.messages?.pii?.action === 'redact') {
    req.body.text = '[EMAIL_1]';
  }
  next();
});
const mockCheckBan = jest.fn((_req, _res, next) => next());
const mockConfigMiddleware = jest.fn((req, _res, next) => {
  if (req.headers['x-test-private'] === 'yes') {
    req.config = { filters: { messages: { pii: { action: 'redact' } } } };
  }
  next();
});

jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: {
    debug: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
  },
}));

jest.mock('@librechat/api', () => ({
  webChatIngress: jest.requireActual('@librechat/api').webChatIngress,
  isEnabled: jest.fn(() => true),
  createBackgroundChildAbortGuard: jest.fn(() => (_req, _res, next) => next()),
  detectGenerationRetry: async (req, _res, next) => {
    req._isConfirmedGenerationRetry = await mockHasGenerationClaim(
      req.user?.id,
      req.body?.clientRequestId,
    );
    next();
  },
  isConfirmedGenerationRetry: (req) => req._isConfirmedGenerationRetry === true,
  generationRetryProbeLimiter: (...args) => mockRetryProbeLimiter(...args),
  generationRetryLimiter: (...args) => mockRetryLimiter(...args),
  isAgentTriggerRequest: jest.fn(() => false),
  captureScheduleFireContext: jest.fn(),
  exemptAgentTriggerFromIpLimiter: (...args) => mockExemptAgentTrigger(...args),
  exemptFromUserLimiter: (...args) => mockExemptSchedule(...args),
  createMessageFilterPii: jest.fn(() => (_req, _res, next) => next()),
  createPrivateTextIngress: jest.fn(
    () =>
      (...args) =>
        mockIngress(...args),
  ),
  isPreDenialTextSubmission: (req) => req.method === 'POST' && typeof req.body?.text === 'string',
  isPrivateTextChatSubmission: (req) =>
    req.method === 'POST' &&
    req.originalUrl === '/agents/chat' &&
    typeof req.body?.text === 'string',
}));

jest.mock('~/server/middleware', () => {
  const middleware = {
    uaParser: (_req, _res, next) => next(),
    checkBan: (...args) => mockCheckBan(...args),
    requireJwtAuth: (req, _res, next) => {
      req.user = { id: 'user-1' };
      next();
    },
    requireTermsAcceptance: (_req, _res, next) => next(),
    moderateText: (_req, _res, next) => next(),
    messageIpLimiter: (...args) => mockIpLimiter(...args),
    configMiddleware: (...args) => mockConfigMiddleware(...args),
    messageUserLimiter: (...args) => mockUserLimiter(...args),
  };
  const strictRequests = new WeakSet();
  return {
    ...middleware,
    strictConfigMiddleware: (req, res, next) => {
      if (strictRequests.has(req)) return next();
      strictRequests.add(req);
      return middleware.configMiddleware(req, res, next);
    },
  };
});

jest.mock('~/server/routes/agents/chat', () => {
  const router = require('express').Router();
  router.post('/', (_req, res) => res.status(201).json({ admitted: true }));
  return router;
});
jest.mock('~/server/routes/agents/v1', () => ({
  v1: require('express').Router(),
}));
jest.mock('~/server/routes/agents/openai', () => require('express').Router());
jest.mock('~/server/routes/agents/responses', () => require('express').Router());
jest.mock('~/server/routes/agents/skills', () => require('express').Router());
jest.mock('~/server/routes/agents/conversations', () => require('express').Router());
jest.mock('~/server/routes/agents/management', () => {
  const router = require('express').Router();
  router.use((_req, res) => res.status(200).json({ surface: 'management' }));
  return router;
});
jest.mock('~/server/controllers/agents/steer', () => {
  const controller = (_req, _res, next) => next();
  controller.SteerDeliveryController = (_req, _res, next) => next();
  controller.SteerCancelController = (_req, _res, next) => next();
  controller.SteerArmController = (_req, _res, next) => next();
  return controller;
});
jest.mock('~/server/controllers/agents/queuedTurns', () => ({
  AgentQueuedTurnEnqueueController: (_req, res) => res.status(202).json({ queued: true }),
  AgentQueuedTurnEnqueueV2Controller: (_req, res) => res.status(202).json({ queued: true }),
  AgentQueuedTurnListController: (_req, res) => res.status(200).json({ queuedTurns: [] }),
  AgentQueuedTurnCancelController: (_req, res) => res.status(200).json({ cancelled: true }),
}));
jest.mock('~/models', () => ({ searchConversation: jest.fn() }));
const { searchConversation } = require('~/models');
jest.mock('~/server/services/Schedules', () => ({}));
jest.mock('~/server/services/Responses', () => ({
  reviewBackgroundResponse: (_req, _res, next) => next(),
  submitBackgroundResponseReview: (_req, _res, next) => next(),
  cancelOwnerBackgroundResponse: (_req, _res, next) => next(),
}));

const agentsRouter = require('../index');
const app = express();
app.use(express.json());
app.use('/agents', agentsRouter);

describe('Agent Management route precedence', () => {
  it('reaches management before the catch-all execution router', async () => {
    const response = await request(app).get('/agents/v1/agents');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ surface: 'management' });
  });
});

describe('start-generation idempotency before message limiters', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockExemptAgentTrigger.mockReturnValue(false);
    mockExemptSchedule.mockReturnValue(false);
  });

  describe('manual knowledge selection before admission', () => {
    const harness = express();
    const path = '/agents/chat/MT%20Models';
    const knowledge = { autoMcp: false, mcp: ['mt_knowledge'] };

    beforeAll(() => {
      jest.isolateModules(() => {
        const pass = (_req, _res, next) => next();
        jest.doMock('~/server/services/EnterpriseWebChat', () => ({
          unavailable: pass,
          upload: pass,
          projects: pass,
          active: pass,
          status: pass,
          stream: pass,
          abort: pass,
          controls: pass,
        }));
        jest.doMock('~/server/middleware/limiters/uploadLimiters', () => ({
          createFileLimiters: () => ({ fileUploadIpLimiter: pass, fileUploadUserLimiter: pass }),
        }));
        harness.use(express.json());
        harness.use('/agents', require('../index'));
      });
    });

    it('protects stored knowledge chat even when a follow-up omits its selection', async () => {
      searchConversation.mockResolvedValueOnce({ mtKnowledgeChat: true });
      const response = await request(harness)
        .post(path)
        .send({ conversationId: '887718d5-d9a5-450a-b750-a603013331c9', text: 'private' });
      expect(response.status).toBe(429);
      expect(mockCheckBan.mock.calls[0][0]._mtProjectChat).toBe(true);
      expect(mockIpLimiter.mock.calls[0][0]._mtProjectChat).toBe(true);
    });

    it('refuses client-assigned knowledge scope or rollback of a protected conversation', async () => {
      for (const host of [harness, app]) {
        for (const marker of [
          'knowledge_chat',
          'knowledge_text_only',
          'mtKnowledgeChat',
          'mtKnowledgeAnswer',
        ]) {
          const response = await request(host)
            .post(path)
            .send({ [marker]: true });
          expect(response.status).toBe(400);
        }
      }
      searchConversation.mockResolvedValueOnce({ mtKnowledgeChat: true });
      const response = await request(app).post(path).send({
        conversationId: '887718d5-d9a5-450a-b750-a603013331c9',
        ephemeralAgent: knowledge,
      });
      expect(response.status).toBe(400);
      expect(mockIngress).not.toHaveBeenCalled();
      expect(mockCheckBan).not.toHaveBeenCalled();
    });

    it.each([
      ['first selection', harness, knowledge, true],
      ['malformed selection', harness, { mcp: 'mt_knowledge' }, true],
      ['mixed selection', harness, { mcp: ['other', 'mt_knowledge'] }, true],
      ['different server', harness, { mcp: ['other'] }, false],
      ['empty selection', harness, { mcp: [] }, false],
      ['native chat', app, knowledge, false],
    ])(
      'sets the denial scope before ban and limit checks for %s',
      async (_, host, selection, scope) => {
        mockHasGenerationClaim.mockResolvedValue(false);
        const seen = [];
        const capture = (req, _res, next) => {
          seen.push(req._mtProjectChat);
          next();
        };
        mockCheckBan.mockImplementationOnce(capture);
        mockIpLimiter.mockImplementationOnce(capture);
        const response = await request(host)
          .post(path)
          .send({ text: 'question', ephemeralAgent: selection, _mtProjectChat: !scope });
        expect(response.status).toBe(429);
        expect(seen).toEqual([scope, scope]);
        expect(mockUserLimiter).toHaveBeenCalledTimes(1);
        expect(mockUserLimiter.mock.calls[0][0]._mtProjectChat).toBe(scope);
      },
    );
  });

  it('refuses uploads, cached references and attachment follow-ups before native execution on rollback', async () => {
    const id = '887718d5-d9a5-450a-b750-a603013331c9';
    expect(
      (
        await request(app)
          .post('/agents/chat/upload')
          .type('application/octet-stream')
          .send(Buffer.from('raw'))
      ).status,
    ).toBe(403);
    const post = (payload) => request(app).post('/agents/chat/MT%20Models').send(payload);
    expect((await post({ mtAttachmentIds: [id] })).status).toBe(400);
    expect((await post({ attachment_chat: true })).status).toBe(400);
    expect((await post({ mtAttachmentChat: true })).status).toBe(400);
    searchConversation.mockResolvedValueOnce({ mtAttachmentChat: true });
    expect((await post({ conversationId: id, text: 'private' })).status).toBe(400);
    expect(mockIngress).not.toHaveBeenCalled();
    expect(mockHasGenerationClaim).not.toHaveBeenCalled();
  });
  it('refuses a cached project selection before legacy chat handling or logging', async () => {
    const response = await request(app)
      .post('/agents/chat/MT%20Models')
      .send({ text: 'review', mtProject: { id: 'private-project', files: [] } });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ code: 'UNSUPPORTED_CHAT_REQUEST' });
    expect(mockIngress).not.toHaveBeenCalled();
    expect(mockHasGenerationClaim).not.toHaveBeenCalled();
  });

  it.each(['conversationId', 'overrideConvoId'])(
    'refuses a stored project chat via %s without a new file selection',
    async (field) => {
      const id = '887718d5-d9a5-450a-b750-a603013331c9';
      searchConversation.mockResolvedValueOnce({ mtProjectChat: true });
      const response = await request(app)
        .post('/agents/chat/MT%20Models')
        .send({ [field]: id, text: 'private' });
      expect(searchConversation).toHaveBeenCalledWith(
        id,
        'mtProjectChat mtAttachmentChat mtKnowledgeChat',
      );
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ code: 'UNSUPPORTED_CHAT_REQUEST' });
      expect(mockCheckBan).not.toHaveBeenCalled();
      expect(mockUserLimiter).not.toHaveBeenCalled();
    },
  );
  it('checks the exact target of a native indexed override on rollback', async () => {
    const id = '887718d5-d9a5-450a-b750-a603013331c9';
    searchConversation.mockResolvedValueOnce({ mtProjectChat: true });
    const response = await request(app)
      .post('/agents/chat/MT%20Models')
      .send({ overrideConvoId: id + '__0', text: 'private' });
    expect(searchConversation).toHaveBeenCalledWith(
      id,
      'mtProjectChat mtAttachmentChat mtKnowledgeChat',
    );
    expect(response.status).toBe(400);
    expect(mockCheckBan).not.toHaveBeenCalled();
  });

  it('fails closed when the stored project binding cannot be checked', async () => {
    searchConversation.mockRejectedValueOnce(new Error('private'));
    const response = await request(app)
      .post('/agents/chat/MT%20Models')
      .send({ conversationId: '887718d5-d9a5-450a-b750-a603013331c9', text: 'private' });
    expect(response.status).toBe(503);
    expect(response.body).toEqual({ code: 'CHAT_UNAVAILABLE' });
    expect(mockCheckBan).not.toHaveBeenCalled();
  });

  it('filters before a ban denial, IP limit, and user limit without charging config twice', async () => {
    mockHasGenerationClaim.mockResolvedValue(false);
    const payload = { text: 'alice@example.com', clientRequestId: 'request-privacy' };
    mockCheckBan.mockImplementationOnce((req, res) => {
      expect(req.body.text).toBe('[EMAIL_1]');
      res.status(403).json({ banned: true });
    });
    const banned = await request(app)
      .post('/agents/chat')
      .set('X-Test-Private', 'yes')
      .send(payload);
    expect(banned.status).toBe(403);
    expect(mockIpLimiter).not.toHaveBeenCalled();

    mockIpLimiter.mockImplementationOnce((req, res) => {
      expect(req.body.text).toBe('[EMAIL_1]');
      res.status(429).json({ limited: 'ip' });
    });
    const ipLimited = await request(app)
      .post('/agents/chat')
      .set('X-Test-Private', 'yes')
      .send(payload);
    expect(ipLimited.status).toBe(429);
    expect(mockUserLimiter).not.toHaveBeenCalled();

    mockIpLimiter.mockImplementationOnce((_req, _res, next) => next());
    mockUserLimiter.mockImplementationOnce((req, res) => {
      expect(req.body.text).toBe('[EMAIL_1]');
      res.status(429).json({ limited: 'user' });
    });
    const userLimited = await request(app)
      .post('/agents/chat')
      .set('X-Test-Private', 'yes')
      .send(payload);
    expect(userLimited.status).toBe(429);
    expect(mockIngress).toHaveBeenCalledTimes(3);
    expect(mockConfigMiddleware).toHaveBeenCalledTimes(3);
  });

  it.each(['/agents/chat/queued-turns', '/agents/chat/queued-turns/v2', '/agents/chat/steer'])(
    'loads policy once ahead of a banned text submission to %s without transforming it',
    async (path) => {
      mockCheckBan.mockImplementationOnce((req, res) => {
        expect(req.config?.filters?.messages?.pii?.action).toBe('redact');
        expect(req.body.text).toBe('alice@example.com');
        res.status(403).json({ banned: true });
      });
      const response = await request(app)
        .post(path)
        .set('X-Test-Private', 'yes')
        .send({ text: 'alice@example.com' });
      expect(response.status).toBe(403);
      expect(mockConfigMiddleware).toHaveBeenCalledTimes(1);
      expect(mockIngress).not.toHaveBeenCalled();
    },
  );

  it('does not reload pre-denial config on an admitted queued submission', async () => {
    mockIpLimiter.mockImplementationOnce((_req, _res, next) => next());
    mockUserLimiter.mockImplementationOnce((_req, _res, next) => next());
    const response = await request(app)
      .post('/agents/chat/queued-turns')
      .set('X-Test-Private', 'yes')
      .send({ text: 'clean queued turn' });
    expect(response.status).toBe(202);
    expect(mockConfigMiddleware).toHaveBeenCalledTimes(1);
  });

  it('keeps a confirmed retry behind the shared IP limiter', async () => {
    mockHasGenerationClaim.mockResolvedValue(true);
    mockIpLimiter.mockImplementationOnce((_req, _res, next) => next());

    const response = await request(app).post('/agents/chat').send({ clientRequestId: 'request-1' });

    expect(response.status).toBe(201);
    expect(mockRetryProbeLimiter).toHaveBeenCalledTimes(1);
    expect(mockRetryLimiter).toHaveBeenCalledTimes(1);
    expect(mockIpLimiter).toHaveBeenCalledTimes(1);
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });

  it('keeps a new submission behind the configured message limiters', async () => {
    mockHasGenerationClaim.mockResolvedValue(false);

    const response = await request(app).post('/agents/chat').send({ clientRequestId: 'request-2' });

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ limited: 'ip' });
    expect(mockRetryProbeLimiter).toHaveBeenCalledTimes(1);
    expect(mockRetryLimiter).toHaveBeenCalledTimes(1);
    expect(mockIpLimiter).toHaveBeenCalledTimes(1);
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });

  it('defers an excessive confirmed retry before the chat pipeline', async () => {
    mockHasGenerationClaim.mockResolvedValue(true);
    mockRetryLimiter.mockImplementationOnce((_req, res) =>
      res.status(503).json({ code: 'SERVER_NOT_READY' }),
    );

    const response = await request(app).post('/agents/chat').send({ clientRequestId: 'request-3' });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('SERVER_NOT_READY');
    expect(mockIpLimiter).not.toHaveBeenCalled();
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });

  it('bounds candidate probes before durable storage inspection', async () => {
    mockRetryProbeLimiter.mockImplementationOnce((_req, res) =>
      res.status(503).json({ code: 'SERVER_NOT_READY' }),
    );

    const response = await request(app).post('/agents/chat').send({ clientRequestId: 'request-5' });

    expect(response.status).toBe(503);
    expect(mockHasGenerationClaim).not.toHaveBeenCalled();
    expect(mockRetryLimiter).not.toHaveBeenCalled();
    expect(mockIpLimiter).not.toHaveBeenCalled();
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });

  it('keeps an agent-trigger delivery outside the human retry bucket', async () => {
    mockHasGenerationClaim.mockResolvedValue(true);
    mockExemptAgentTrigger.mockReturnValue(true);

    const response = await request(app).post('/agents/chat').send({ clientRequestId: 'request-4' });

    expect(response.status).toBe(201);
    expect(mockRetryProbeLimiter).not.toHaveBeenCalled();
    expect(mockRetryLimiter).not.toHaveBeenCalled();
    expect(mockIpLimiter).not.toHaveBeenCalled();
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });

  it('keeps a scheduled delivery outside the user retry bucket', async () => {
    mockHasGenerationClaim.mockResolvedValue(true);
    mockExemptSchedule.mockReturnValue(true);

    const response = await request(app).post('/agents/chat').send({ clientRequestId: 'request-4' });

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ limited: 'ip' });
    expect(mockRetryProbeLimiter).not.toHaveBeenCalled();
    expect(mockRetryLimiter).not.toHaveBeenCalled();
    expect(mockIpLimiter).toHaveBeenCalledTimes(1);
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });

  it('keeps read-only queued-turn polling outside message admission limiters', async () => {
    const responses = await Promise.all(
      Array.from({ length: 3 }, () =>
        request(app).get('/agents/chat/queued-turns').query({ conversationId: 'conversation-1' }),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200, 200]);
    expect(responses[0].body).toEqual({ queuedTurns: [] });
    expect(mockIpLimiter).not.toHaveBeenCalled();
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });

  it.each([
    ['enqueue', () => request(app).post('/agents/chat/queued-turns').send({ text: 'next' })],
    [
      'v2 enqueue',
      () =>
        request(app)
          .post('/agents/chat/queued-turns/v2')
          .send({ text: 'next', codeApprovalMode: 'ask' }),
    ],
    ['cancel', () => request(app).delete('/agents/chat/queued-turns/queued-turn-1')],
  ])('keeps queued-turn %s mutations behind message admission limiters', async (_label, send) => {
    const response = await send();

    expect(response.status).toBe(429);
    expect(response.body).toEqual({ limited: 'ip' });
    expect(mockIpLimiter).toHaveBeenCalledTimes(1);
    expect(mockUserLimiter).not.toHaveBeenCalled();
  });
});
