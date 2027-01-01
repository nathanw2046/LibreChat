import type { AppConfig } from '@librechat/data-schemas';
import type { Request } from 'express';
import {
  checkNativeSources,
  createChatKnowledge,
  nativeChatSources,
  webChatCapabilities,
} from './knowledge';
import { mockCommercialAdmission } from '../commercial.helper';
import { createEnterpriseAccess } from '../access';

const entry = {
  type: 'streamable-http',
  startup: false,
  url: 'https://mt.example/api/v1/integrations/librechat/mcp-gateway',
};
const config = {
  mcpConfig: { records: entry },
  mcpSettings: { allowedDomains: ['mt.example', 'mt-license.example.test'] },
} as unknown as AppConfig;
const env = { MT_WEB_CHAT_HARNESS: '1', MT_WEB_CHAT_SOURCES: '1', MT_PUBLISHER_SOCKET: '/fixture' };
const original = process.env;
beforeEach(() => {
  process.env = {
    ...original,
    MT_ADMISSION_URL: 'https://mt.example/api/v1/internal/lc-access',
    MT_ADMISSION_TOKEN: 'test-only',
  };
  mockCommercialAdmission();
});
afterEach(() => {
  process.env = original;
});

function host() {
  const request = jest.fn(async () => Response.json({ resource_ids: ['one'] }));
  const access = createEnterpriseAccess(request);
  access.loadConfig({
    enterpriseAccess: {
      url: 'https://mt.example/capabilities',
      mcpGateway: { records: 'one' },
      mcpServers: { records: 'one' },
      autoMcp: { cards: { records: { readOnly: true, tools: { query: 'hash' } } } } as never,
    },
    mcpServers: { records: entry },
  });
  return { access, request };
}
it('uses strict effective placeholders offline without creating an execution grant', async () => {
  const { access, request } = host();
  for (const [c, expected] of [
    [config, ['records']],
    [{ ...config, mcpConfig: {} }, []],
    [{ ...config, mcpConfig: { records: { ...entry, url: 'https://other.example' } } }, []],
    [{ ...config, mcpSettings: { allowedDomains: ['other.example'] } }, []],
  ] as const) {
    expect(await nativeChatSources(c as AppConfig, env, access, ['records', 'unlisted'])).toEqual(
      expected,
    );
  }
  expect(request).not.toHaveBeenCalled();
  expect(await access.allows('mcp', 'records', 'user')).toBe(false);
});

it('advertises the reviewed catalog separately from the knowledge connector', () => {
  const catalog = {
    config: { enterpriseAccess: { autoMcp: { cards: {} } } },
  } as unknown as AppConfig;
  expect(webChatCapabilities(catalog, env)).toEqual({ mtWebChatSources: true });
  expect(webChatCapabilities(catalog, { ...env, MT_PUBLISHER_SOCKET: '' })).toEqual({});
  expect(webChatCapabilities(catalog, { ...env, MT_WEB_CHAT_SOURCES: '0' })).toEqual({});
});

it('reads the live OpenID principal and role on each private check', async () => {
  const { access } = host();
  const identity = {
    appUserId: 'user',
    tenantId: 'team',
    openidSubject: 'sub',
    openidIssuer: 'issuer',
  };
  const findUser = jest.fn(async () => ({ role: 'reader', idOnTheSource: 'native' }));
  const role = { name: 'reader', permissions: { MCP_SERVERS: { USE: true } } };
  const findRolesByNames = jest.fn(async () => [role]);
  const getAppConfig = jest.fn(async () => config);
  const read = () =>
    checkNativeSources(
      {
        db: { findUser, findRolesByNames } as never,
        getAppConfig,
        access,
        env,
      },
      identity,
      ['records'],
    );
  expect(await read()).toEqual(['records']);
  expect(findUser).toHaveBeenCalledWith(
    {
      _id: 'user',
      tenantId: 'team',
      provider: 'openid',
      openidId: 'sub',
      openidIssuer: 'issuer',
    },
    expect.any(String),
  );
  expect(getAppConfig).toHaveBeenCalledWith({
    userId: 'user',
    tenantId: 'team',
    role: 'reader',
    idOnTheSource: 'native',
    failClosed: true,
    bypassOverrideCache: true,
    skipRuntimeAugmentation: true,
  });
  role.permissions.MCP_SERVERS.USE = false;
  expect(await read()).toEqual([]);
  findRolesByNames.mockResolvedValueOnce([]);
  expect(await read()).toBeNull();
  expect(getAppConfig).toHaveBeenCalledTimes(1);
});

it('revalidates the business grant and local role without requiring knowledge', async () => {
  const { access, request } = host();
  const roles = jest.fn(async () => [
    { name: 'USER', permissions: { MCP_SERVERS: { USE: true } } },
  ]);
  const db = { findUser: jest.fn(async () => ({ _id: 'user' })), findRolesByNames: roles };
  const check = createChatKnowledge({
    db: db as never,
    env,
    access,
    getAppConfig: async (options) => {
      expect(options).toMatchObject({ failClosed: true, bypassOverrideCache: true });
      return config;
    },
  });
  const user = {
    id: 'user',
    role: 'USER',
    provider: 'openid',
    openidId: 'subject',
    openidIssuer: 'issuer',
    openidTokens: { access_token: 'token' },
  };
  const req = { user } as unknown as Request;
  const authorize = () => check(req, undefined, { servers: ['records'] });
  expect(await authorize()).toBe(false);
  await new Promise<void>((resolve, reject) =>
    access.run(user as never, () => {
      (async () => {
        expect(await authorize()).toBe(true);
        expect(await check(req)).toBe(false);
        request.mockResolvedValueOnce(Response.json({ resource_ids: [] }));
        expect(await authorize()).toBe(false);
        roles.mockResolvedValueOnce([]);
        expect(await authorize()).toBe(false);
      })().then(resolve, reject);
    }),
  );
});
