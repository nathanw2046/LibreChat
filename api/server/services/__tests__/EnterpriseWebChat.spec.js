describe('enterprise chat host switch', () => {
  const original = process.env;
  const mockCreateWebChat = jest.fn(() => ({}));
  const mockProtocol = jest.fn();
  const mockAPI = jest.fn(() => ({ createWebChat: mockCreateWebChat }));
  const mockModels = jest.fn(() => ({}));
  const mockSession = jest.fn(() => ({}));
  const mockController = jest.fn(() => ({ getRequestedGenerationProtocol: mockProtocol }));
  beforeEach(() => {
    process.env = { ...original };
    delete process.env.MT_WEB_CHAT_HARNESS;
    delete process.env.MT_PUBLISHER_SOCKET;
    jest.doMock('@librechat/api', mockAPI);
    jest.doMock('~/models', mockModels);
    jest.doMock('../EmployeeSessions', mockSession);
    jest.doMock('~/server/controllers/agents/protocol', mockController);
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
