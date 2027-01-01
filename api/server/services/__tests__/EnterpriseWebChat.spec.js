describe('enterprise chat host switch', () => {
  const original = process.env;
  const mockCreateWebChat = jest.fn(() => ({}));
  const mockProtocol = jest.fn();
  const mockFindUser = jest.fn();
  const mockRoles = jest.fn();
  const mockConfig = jest.fn();
  const mockAllows = jest.fn();
  const mockAPI = jest.fn(() => ({
    createWebChat: mockCreateWebChat,
    createChatKnowledge: jest.requireActual('@librechat/api').createChatKnowledge,
    enterpriseAccess: { authorizeChatKnowledge: mockAllows },
  }));
  const mockModels = jest.fn(() => ({ findUser: mockFindUser, findRolesByNames: mockRoles }));
  const mockSession = jest.fn(() => ({}));
  const mockController = jest.fn(() => ({ getRequestedGenerationProtocol: mockProtocol }));
  beforeEach(() => {
    process.env = { ...original };
    delete process.env.MT_WEB_CHAT_HARNESS;
    delete process.env.MT_WEB_CHAT_KNOWLEDGE;
    delete process.env.MT_PUBLISHER_SOCKET;
    jest.doMock('@librechat/api', mockAPI);
    jest.doMock('~/models', mockModels);
    jest.doMock('../Config/app', () => ({ getAppConfig: mockConfig }));
    jest.doMock('../EmployeeSessions', mockSession);
    jest.doMock('~/server/controllers/agents/protocol', mockController);
  });

  it('requires an explicit host opt-in, publisher, mapping and both live grants', async () => {
    process.env.MT_WEB_CHAT_HARNESS = '1';
    process.env.MT_PUBLISHER_SOCKET = '/test-only';
    const req = {
      user: {
        id: 'owner',
        role: 'USER',
        provider: 'openid',
        openidId: 'oidc',
        openidIssuer: 'issuer',
      },
      config: {
        config: {
          enterpriseAccess: { mcpServers: { mt_knowledge: 'resource' } },
          mcpServers: {
            mt_knowledge: {
              type: 'streamable-http',
              url: 'https://portal.example.test/api/v1/integrations/librechat/knowledge/mcp',
            },
          },
        },
      },
    };
    expect(require('../EnterpriseWebChat')).toBeDefined();
    const check = mockCreateWebChat.mock.calls[0][0].authorizeKnowledge;
    mockConfig.mockResolvedValue(req.config);
    expect(await check(req)).toBe(false);
    process.env.MT_WEB_CHAT_KNOWLEDGE = '1';
    mockConfig.mockResolvedValueOnce({});
    expect(await check(req)).toBe(false);
    req.config.config.mcpServers.mt_knowledge.chatMenu = false;
    expect(await check(req)).toBe(false);
    req.config.config.mcpServers.mt_knowledge.chatMenu = true;
    expect(mockAllows).not.toHaveBeenCalled();
    mockAllows.mockResolvedValue(false);
    expect(await check(req)).toBe(false);
    mockAllows.mockImplementation((_id, _resource, _url, confirm) => confirm());
    mockFindUser.mockResolvedValue({ _id: 'owner' });
    const role = (USE) => [{ name: 'USER', permissions: { MCP_SERVERS: { USE } } }];
    mockRoles.mockResolvedValue(role(true));
    expect(await check(req)).toBe(true);
    expect(mockAllows).toHaveBeenLastCalledWith(
      'owner',
      'resource',
      req.config.config.mcpServers.mt_knowledge.url,
      expect.any(Function),
    );
    expect(await check(req, async () => mockRoles.mockResolvedValue(role(false)))).toBe(false);
    mockRoles.mockResolvedValue(role(true));
    mockFindUser.mockResolvedValueOnce(null);
    expect(await check(req)).toBe(false);
    expect(await check(req)).toBe(true);
    expect(mockFindUser).toHaveBeenLastCalledWith(
      {
        _id: 'owner',
        role: 'USER',
        provider: 'openid',
        openidId: 'oidc',
        openidIssuer: 'issuer',
        tenantId: null,
      },
      '_id',
    );
    expect(mockConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ userId: 'owner', role: 'USER', failClosed: true }),
    );
    const loseAccount = async () => mockFindUser.mockResolvedValueOnce(null);
    expect(await check(req, loseAccount)).toBe(false);
    const loseConfig = async () => {
      req.config.config.mcpServers.mt_knowledge.chatMenu = false;
    };
    expect(await check(req, loseConfig)).toBe(false);
    req.config.config.mcpServers.mt_knowledge.chatMenu = true;
    const loseSession = async () => {
      throw new Error('session gone');
    };
    await expect(check(req, loseSession)).rejects.toThrow('session gone');
    mockAllows.mockClear();
    mockRoles.mockResolvedValue(role(false));
    process.env.MT_WEB_CHAT_KNOWLEDGE = '0';
    expect(await check(req, undefined, 'conversation')).toBe(true);
    expect(await check(req, loseAccount, 'conversation')).toBe(false);
    mockRoles.mockResolvedValueOnce([]);
    expect(await check(req, undefined, 'conversation')).toBe(false);
    await expect(check(req, loseSession, 'conversation')).rejects.toThrow('session gone');
    expect(mockAllows).not.toHaveBeenCalled();
    process.env.MT_WEB_CHAT_KNOWLEDGE = '1';
    mockRoles.mockResolvedValue(role(true));
    mockConfig.mockResolvedValueOnce({});
    expect(await check(req)).toBe(false);
    delete process.env.MT_PUBLISHER_SOCKET;
    expect(await check(req)).toBe(false);
    expect(await check(req, undefined, 'conversation')).toBe(false);
  });
  afterEach(() => {
    process.env = original;
    jest.resetModules();
  });

  it.each([undefined, '0', 'false'])('loads no chat host dependencies with switch %s', (value) => {
    if (value !== undefined) process.env.MT_WEB_CHAT_HARNESS = value;
    expect(require('../EnterpriseWebChat')).toBeUndefined();
    for (const init of [mockAPI, mockModels, mockSession, mockController, mockCreateWebChat]) {
      expect(init).not.toHaveBeenCalled();
    }
  });

  it('keeps the MT handler selected without a publisher, so missing proof fails closed', () => {
    process.env.MT_WEB_CHAT_HARNESS = '1';
    expect(require('../EnterpriseWebChat')).toBeDefined();
    expect(mockSession).not.toHaveBeenCalled();
    expect(mockCreateWebChat).toHaveBeenCalledWith(
      expect.objectContaining({
        sessions: undefined,
        protocol: mockProtocol,
        send: globalThis.fetch,
      }),
    );
  });

  it('obtains the only trusted session provider from the server', () => {
    process.env.MT_WEB_CHAT_HARNESS = '1';
    process.env.MT_PUBLISHER_SOCKET = '/test-only';
    expect(require('../EnterpriseWebChat')).toBeDefined();
    expect(mockSession).toHaveBeenCalledTimes(1);
    expect(mockCreateWebChat.mock.calls[0][0].sessions).toBe(mockSession.mock.results[0].value);
  });
});
