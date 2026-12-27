import { z } from 'zod';
import mongoose from 'mongoose';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { configSchema, FileSources } from 'librechat-data-provider';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { IUser } from '@librechat/data-schemas';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  createEnterpriseGatewayWriteApprovalHook,
  EnterpriseAccessError,
  isGatewayCardProbe,
} from './gateway';
import { createMCPStructuredTool, formatMCPServerTools } from '~/mcp/tools';
import { MCPServersRegistry } from '~/mcp/registry/MCPServersRegistry';
import { assertAutomaticDefinitions, schemaHash } from './automatic';
import { createEnterpriseAccess, enterpriseAccess } from './access';
import { resolveMCPReinitializeConfig } from '~/mcp/reinitialize';
import { createMCPPolicyResolver } from '~/mcp/registry/policy';
import { mockCommercialAdmission } from './commercial.helper';
import { MCPConnection } from '~/mcp/connection';
import { MCPManager } from '~/mcp/MCPManager';

const internal = 'https://mt-license.example.test';
const origin = 'https://mt.example';
const url = origin + '/api/v1/integrations/librechat/mcp-gateway';
const targetUrl = internal + '/api/v1/integrations/librechat/mcp-gateway';
const endpoint = { type: 'streamable-http' as const, startup: false, url };
const config: ParsedServerConfig = { ...endpoint, source: 'yaml' };
const user = { id: 'alex', provider: 'openid', role: 'USER' } as IUser;
const identity = { serverName: 'sales', serverToolName: 'sales_query', url };
const raw = { type: 'object' as const, properties: {} };
const name = 'query_mcp_sales';
const entry: {
  name: string;
  description: string;
  inputSchema: typeof raw;
  _meta: {
    'metactic/resource_id': string;
    'metactic/server': string;
    'metactic/tool': string;
    'metactic/revision': number;
    'metactic/policy'?: string;
  };
} = {
  name: 'opaque_version_7',
  description: 'Sales',
  inputSchema: raw,
  _meta: {
    'metactic/resource_id': 'rid-1',
    'metactic/server': 'sales',
    'metactic/tool': 'sales_query',
    'metactic/revision': 7,
  },
};
const settings = configSchema.parse({
  version: '1.3.0',
  mcpServers: { sales: endpoint },
  enterpriseAccess: {
    url: origin + '/capabilities',
    mcpServers: { sales: 'rid-1' },
    mcpGateway: { sales: 'rid-1' },
    autoMcp: {
      maxCalls: 1,
      cards: {
        sales: {
          revision: 'legacy',
          description: 'Sales',
          readOnly: true,
          tools: { [name]: schemaHash(raw) },
        },
      },
    },
  },
});

function setup() {
  mockCommercialAdmission();
  const state = {
    token: 'first',
    denied: false,
    revoke: false,
    http: 0,
    error: false,
    content: '42',
    tools: [entry],
    visible: true,
    sse: false,
  };
  const calls = jest.fn();
  const rpc: { method: string; headers: Headers }[] = [];
  const request = jest.fn(async (target: string, options: RequestInit) => {
    if (target !== targetUrl && new Headers(options.headers).has('X-MT-MCP-Client'))
      throw new Error('unexpected service credential');
    if (target.endsWith('/capabilities'))
      return Response.json({ resource_ids: state.denied ? [] : ['rid-1'] });
    if (target.endsWith('/chat/completions'))
      return Response.json({ choices: [{ message: { content: '{"servers":["sales"]}' } }] });
    if (target !== targetUrl || options.redirect !== 'error') throw new Error('unexpected target');
    const req = new Request(target, options);
    const body = await req.clone().json();
    rpc.push({ method: body.method, headers: req.headers });
    if (state.http && body.method === 'tools/call')
      return new Response('SECRET', { status: state.http });
    const server = new Server({ name: 'fixture', version: '1' }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: state.tools }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      calls(params.name, params.arguments);
      if (state.revoke) state.denied = true;
      return {
        content: [{ type: 'text', text: state.error ? 'query_failed' : state.content }],
        isError: state.error,
      };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: !state.sse,
    });
    await server.connect(transport);
    return transport.handleRequest(req);
  });
  const access = createEnterpriseAccess(request);
  access.loadConfig(settings);
  jest.replaceProperty(enterpriseAccess, 'gateway', access.gateway);
  jest.spyOn(enterpriseAccess, 'allows').mockImplementation(access.allows);
  jest.spyOn(enterpriseAccess, 'filterServers').mockImplementation(access.filterServers);
  jest.spyOn(enterpriseAccess, 'assertTool').mockImplementation(access.assertTool);
  jest.spyOn(enterpriseAccess, 'assertResult').mockImplementation(access.assertResult);
  jest.spyOn(enterpriseAccess, 'executionSignal').mockImplementation(access.executionSignal);
  const run = (work: () => Promise<void>) =>
    new Promise<void>((resolve, reject) => {
      void access.runRequest(
        { user, headers: { authorization: 'Bearer spoof' } } as Parameters<
          typeof access.runRequest
        >[0],
        (error?: unknown) =>
          error
            ? reject(error)
            : access.gateway
                .authorize({ sales: config }, user.id, [origin, internal])
                .then(work)
                .then(resolve, reject),
        async () => ({ access_token: state.token, expires_at: 9999999999 }),
      );
    });
  class Manager extends MCPManager {
    protected async getPrincipalServerConfig() {
      return state.visible ? config : undefined;
    }
  }
  const manager = new Manager();
  const tool = createMCPStructuredTool(
    async (_, invocation) =>
      manager.callTool({
        user,
        serverName: 'sales',
        serverConfig: config,
        toolName: 'sales_query',
        toolArguments: {},
        provider: 'openai',
        options: { signal: invocation?.signal },
        flowManager: {} as Parameters<MCPManager['callTool']>[0]['flowManager'],
      }),
    { name, description: 'Sales', schema: z.object({}), responseFormat: 'content_and_artifact' },
    identity,
  );
  const invoke = () => tool.invoke({ type: 'tool_call', name, id: 'id', args: {} });
  const list = () => access.gateway.list('sales', config, user.id);
  return { state, calls, rpc, access, run, invoke, list };
}

describe('MT logical MCP gateway', () => {
  it('supports existing generated server IDs only with an unambiguous suffix', () => {
    const { access } = setup();
    const key = 'mt_mcp_a1234567';
    const markers = { [key]: 'rid-1' };
    const migrated = {
      ...settings,
      mcpServers: { [key]: endpoint },
      enterpriseAccess: {
        ...settings.enterpriseAccess!,
        mcpServers: markers,
        mcpGateway: markers,
      },
    };
    expect(() => access.loadConfig(migrated)).not.toThrow();
    expect(access.gateway.protects('a1234567')).toBe(true);
    expect(() =>
      access.loadConfig({
        ...migrated,
        mcpServers: { a1234567: endpoint },
        enterpriseAccess: {
          ...migrated.enterpriseAccess,
          mcpServers: { a1234567: 'rid-2' },
          mcpGateway: { a1234567: 'rid-2' },
        },
      }),
    ).toThrow(EnterpriseAccessError);
    expect(() =>
      access.loadConfig({
        ...migrated,
        mcpServers: { ...migrated.mcpServers, a1234567: endpoint },
      }),
    ).toThrow(EnterpriseAccessError);
  });

  it('does no gateway work without an explicit mapping and selection', async () => {
    const request = jest.fn(async () => Response.json({ resource_ids: ['rid-1'] }));
    const access = createEnterpriseAccess(request);
    access.loadConfig({
      ...settings,
      enterpriseAccess: { ...settings.enterpriseAccess!, mcpGateway: undefined },
    });
    expect(access.gateway.enabled).toBe(false);
    expect(access.gateway.protects('sales')).toBe(false);
    expect(access.gateway.servers(settings.mcpServers)).toEqual({});
    const enabled = setup();
    await enabled.run(async () => {
      expect(await enabled.access.allows('mcp', 'sales', user.id)).toBe(true);
      expect(enabled.rpc).toHaveLength(0);
      expect(enabled.calls).not.toHaveBeenCalled();
    });
  });

  it('keeps aliases private and binds a single call to the current request credential', async () => {
    const { state, calls, rpc, run, list, invoke } = setup();
    await run(async () => {
      const [tools, loaded] = await Promise.all([
        list(),
        resolveMCPReinitializeConfig({ recoverServerConfig: jest.fn() }, 'sales', config, user.id),
      ]);
      expect(Object.keys(formatMCPServerTools('sales', tools))).toEqual([name]);
      expect(loaded.result?.availableTools?.[name].serverToolName).toBe('sales_query');
      expect(JSON.stringify(loaded)).not.toContain(entry.name);
      state.token = 'rotated';
      expect(await invoke()).toMatchObject({ content: '42' });
    });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(calls).toHaveBeenCalledWith(entry.name, {});
    expect(rpc.filter((x) => x.method === 'tools/list')).toHaveLength(1);
    expect(rpc.every((x) => x.headers.get('X-MT-MCP-Resource') === 'rid-1')).toBe(true);
    expect(
      rpc.every((x) => x.headers.get('X-MT-MCP-Client') === 'test-license-service-token'),
    ).toBe(true);
    expect(rpc.find((x) => x.method === 'tools/call')?.headers.get('authorization')).toBe(
      'Bearer rotated',
    );
    expect(rpc.some((x) => x.headers.has('X-MT-MCP-Automatic'))).toBe(false);
    await run(async () => {
      await expect(invoke()).rejects.toThrow(EnterpriseAccessError);
    });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['', 'service'],
    ['invalid', 'service'],
    ['https://elsewhere.example/api/v1/internal/lc-access', 'service'],
    [internal + ':8080/api/v1/internal/lc-access', 'service'],
    ['http://mt-license.example.test/api/v1/internal/lc-access', 'service'],
    ['https://user:pass@mt-license.example.test/api/v1/internal/lc-access', 'service'],
    [internal + '/api/v1/internal/lc-access?extra', 'service'],
    [internal + '/other', 'service'],
    [internal + '/api/v1/internal/lc-access', ''],
    [internal + '/api/v1/internal/lc-access', ' '],
  ])(
    'requires a trusted origin and service credential before discovery (case %#)',
    async (admission, token) => {
      const { run, list, rpc } = setup();
      process.env.MT_ADMISSION_URL = admission;
      process.env.MT_ADMISSION_TOKEN = token;
      await run(async () => {
        await expect(list()).rejects.toThrow(EnterpriseAccessError);
      });
      expect(rpc).toHaveLength(0);
    },
  );

  it('retains reviewed keys, automatic header and call budget with SSE results', async () => {
    const { state, access, run, invoke, list, rpc, calls } = setup();
    state.sse = true;
    await run(async () => {
      const plan = await access.automatic('sales', async () => ['sales']);
      const tools = formatMCPServerTools('sales', await list());
      assertAutomaticDefinitions(plan, [tools[name].function]);
      expect(await invoke()).toMatchObject({ content: '42' });
      await expect(invoke()).rejects.toThrow();
    });
    expect(calls).toHaveBeenCalledTimes(1);
    expect(rpc.every((x) => x.headers.get('X-MT-MCP-Automatic') === '1')).toBe(true);
  });

  it('rejects a service destination changed after policy checks, even with a valid catalog', async () => {
    const { run, access, list, rpc } = setup();
    await run(async () => {
      await list();
      const count = rpc.length;
      process.env.MT_ADMISSION_URL = origin + '/api/v1/internal/lc-access';
      await expect(
        access.gateway.run(name, identity, () =>
          access.gateway.call('sales', config, user.id, identity.serverToolName),
        ),
      ).rejects.toThrow(EnterpriseAccessError);
      expect(rpc).toHaveLength(count);
    });
  });

  it('blocks a changed native ACL before dispatch and discards a result revoked in flight', async () => {
    const { state, calls, run, list, invoke } = setup();
    await run(async () => {
      await list();
      state.visible = false;
      await expect(invoke()).rejects.toThrow(EnterpriseAccessError);
      expect(calls).not.toHaveBeenCalled();
      state.visible = true;
      state.revoke = true;
      await expect(invoke()).rejects.toThrow(EnterpriseAccessError);
    });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it('rejects ungranted, mixed, unbound and duplicate catalog entries', async () => {
    const { access, run, state, list, rpc } = setup();
    await expect(list()).rejects.toThrow(EnterpriseAccessError);
    await run(async () => {
      state.denied = true;
      await expect(list()).rejects.toThrow(EnterpriseAccessError);
      await expect(access.gateway.list('sales', config, 'other')).rejects.toThrow(
        EnterpriseAccessError,
      );
    });
    expect(rpc).toEqual([]);
    state.denied = false;
    for (const tools of [
      [entry, entry],
      [{ ...entry, _meta: { ...entry._meta, 'metactic/resource_id': 'another' } }],
      [
        entry,
        {
          ...entry,
          name: 'new',
          _meta: { ...entry._meta, 'metactic/tool': 'new', 'metactic/revision': 8 },
        },
      ],
    ]) {
      state.tools = tools;
      await run(async () => {
        await expect(list()).rejects.toThrow(EnterpriseAccessError);
      });
    }
  });

  it('blocks oversized catalogs and results without retrying', async () => {
    const { state, run, list, invoke, calls } = setup();
    state.tools = [{ ...entry, description: 'x'.repeat(2 * 1024 * 1024) }];
    await run(async () => {
      await expect(list()).rejects.toThrow(EnterpriseAccessError);
    });
    state.tools = [entry];
    state.content = 'x'.repeat(1024 * 1024);
    await run(async () => {
      await list();
      await expect(invoke()).rejects.toThrow(EnterpriseAccessError);
    });
    expect(calls).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 503])('sanitizes HTTP %i without replay', async (status) => {
    const { state, run, list, invoke, rpc } = setup();
    await run(async () => {
      await list();
      state.http = status;
      await expect(invoke()).rejects.toMatchObject({
        status,
        message: new EnterpriseAccessError().message,
      });
    });
    expect(rpc.filter((x) => x.method === 'tools/call')).toHaveLength(1);
  });

  it('does not treat a protocol business error as an empty successful query', async () => {
    const { state, run, list, invoke } = setup();
    state.error = true;
    await run(async () => {
      await list();
      expect(await invoke()).toMatchObject({ status: 'error', content: 'query_failed' });
    });
  });

  it('denies a generic connection, config override and stale direct transport', async () => {
    const { access, run, list, invoke } = setup();
    expect(() => new MCPConnection({ serverName: 'other', serverConfig: config })).toThrow(
      EnterpriseAccessError,
    );
    expect(
      () =>
        new MCPConnection({
          serverName: 'sales',
          serverConfig: { type: 'sse', url: 'https://old.example/mcp' },
        }),
    ).toThrow(EnterpriseAccessError);
    expect(access.gateway.servers({ sales: { ...endpoint, url: url + '?spoof' } })).toEqual({});
    expect(() =>
      access.loadConfig({
        ...settings,
        mcpServers: { sales: { ...endpoint, headers: { X: 'secret' } } },
      }),
    ).toThrow();
    await run(async () => {
      await list();
      access.loadConfig({
        ...settings,
        enterpriseAccess: { ...settings.enterpriseAccess!, mcpGateway: {} },
      });
      await expect(invoke()).rejects.toThrow(EnterpriseAccessError);
    });
    expect(access.gateway.protects('sales')).toBe(true);
  });

  it('replaces stale YAML slots in a strict registry read and never falls back to personal overrides', async () => {
    const { access, run, state } = setup();
    let visible = true;
    let allowedDomains = [origin, internal];
    const resolve = createMCPPolicyResolver(async () => ({
      config: {},
      fileStrategy: FileSources.local,
      imageOutputType: 'png',
      mcpConfig: visible ? { sales: endpoint } : {},
      mcpSettings: { allowedDomains },
    }));
    const registry = new MCPServersRegistry(mongoose, null, null, resolve);
    const stale: ParsedServerConfig = {
      type: 'sse',
      url: 'https://old.example/mcp',
      source: 'yaml',
    };
    const personal: ParsedServerConfig = { ...stale, source: 'user' };
    jest.spyOn(registry['dbConfigsRepo'], 'getAll').mockResolvedValue({
      sales: personal,
      'sales!': personal,
      private: personal,
    });
    await run(async () => {
      await expect(
        registry.getServerConfig('sales', user.id, { sales: stale }, user.role),
      ).resolves.toEqual(config);
      expect(await registry.getAllServerConfigs(user.id, { sales: stale }, user.role)).toEqual({
        sales: config,
        private: personal,
      });
      visible = false;
      expect(await registry.getServerConfig('sales', user.id, { sales: personal })).toBeUndefined();
      expect(await registry.getAllServerConfigs(user.id)).toEqual({ private: personal });
      visible = true;
      allowedDomains = [origin];
      expect(await registry.getServerConfig('sales', user.id)).toBeUndefined();
      allowedDomains = [internal];
      expect(await registry.getServerConfig('sales', user.id)).toBeUndefined();
    });
    state.denied = true;
    allowedDomains = [origin, internal];
    await run(async () => {
      expect(await registry.getServerConfig('sales', user.id)).toBeUndefined();
    });
    expect(() =>
      access.loadConfig({ ...settings, mcpServers: { sales: endpoint, 'sales!': stale } }),
    ).toThrow();
  });

  it('rejects non-family requests, aborted discovery and sibling substitution', async () => {
    const { access, run, calls, state, rpc } = setup();
    await new Promise<void>((resolve, reject) =>
      access.run(
        user,
        () => {
          access
            .allows('mcp', 'sales', user.id)
            .then((value) => {
              expect(value).toBe(false);
            })
            .then(resolve, reject);
        },
        'Bearer unbound',
      ),
    );
    await run(async () => {
      await expect(
        access.gateway.list('sales', config, user.id, AbortSignal.abort()),
      ).rejects.toThrow();
    });
    expect(rpc).toHaveLength(0);
    state.tools.push({
      ...entry,
      name: 'sibling',
      _meta: { ...entry._meta, 'metactic/tool': 'other' },
    });
    await run(async () => {
      await access.gateway.list('sales', config, user.id);
      await expect(
        access.gateway.run(name, { ...identity, serverToolName: 'other' }, () =>
          access.gateway.call('sales', config, user.id, 'other'),
        ),
      ).rejects.toThrow(EnterpriseAccessError);
      expect(calls).not.toHaveBeenCalled();
    });
  });

  it('only accepts a schema-only gateway card probe', () => {
    const server = { key: 'sales', tools: [{ name: 'sales_query', inputSchema: raw }] };
    const probe = { action: 'gateway-card', config: {}, server };
    expect(isGatewayCardProbe(probe)).toBe(true);
    expect(isGatewayCardProbe({ ...probe, server: { ...server, url } })).toBe(false);
    expect(
      isGatewayCardProbe({
        ...probe,
        config: { mcpSettings: { allowedDomains: ['example.com'] } },
      }),
    ).toBe(false);
  });

  it('prompts confirm_required gateway tools when MT_LC_MCP_WRITE_APPROVAL is enabled and consumes approved toolCallId once', async () => {
    const prevEnv = process.env.MT_LC_MCP_WRITE_APPROVAL;
    delete process.env.MT_LC_MCP_WRITE_APPROVAL;
    try {
      const { access, run, state, rpc } = setup();
      state.tools = [
        entry,
        {
          name: 'opaque_write_7',
          description: 'Create order',
          inputSchema: raw,
          _meta: {
            'metactic/resource_id': 'rid-1',
            'metactic/server': 'sales',
            'metactic/tool': 'sales_create',
            'metactic/revision': 7,
            'metactic/policy': 'confirm_required' as const,
          },
        },
      ];
      const hookFactory = createEnterpriseGatewayWriteApprovalHook(access.gateway);
      await run(async () => {
        await access.gateway.authorize({ sales: config }, user.id, [origin, internal]);
        await access.gateway.list('sales', config, user.id);
        const hook = hookFactory({});
        expect(hook).toBeDefined();

        // Read-only tool does not ask
        await expect(
          hook!(
            {
              hook_event_name: 'PreToolUse',
              runId: 'r1',
              toolName: 'query_mcp_sales',
              toolInput: {},
              toolUseId: 'call-read',
            },
            new AbortController().signal,
          ),
        ).resolves.toEqual({});

        // confirm_required tool asks
        await expect(
          hook!(
            {
              hook_event_name: 'PreToolUse',
              runId: 'r1',
              toolName: 'create_mcp_sales',
              toolInput: {},
              toolUseId: 'call-write-1',
            },
            new AbortController().signal,
          ),
        ).resolves.toMatchObject({ decision: 'ask' });

        // Approve call-write-1 -> PreToolUse skips ask and call sends X-MT-LC-HITL-Approved: 1 ONCE
        access.gateway.approveToolCalls(['call-write-1']);
        await expect(
          hook!(
            {
              hook_event_name: 'PreToolUse',
              runId: 'r1',
              toolName: 'create_mcp_sales',
              toolInput: {},
              toolUseId: 'call-write-1',
            },
            new AbortController().signal,
          ),
        ).resolves.toEqual({});

        const writeIdentity = { serverName: 'sales', serverToolName: 'sales_create', url };
        await access.gateway.run(
          'create_mcp_sales',
          writeIdentity,
          () => access.gateway.call('sales', config, user.id, 'sales_create', {}),
          { toolCallId: 'call-write-1' },
        );
        expect(rpc[rpc.length - 1]?.headers.get('X-MT-LC-HITL-Approved')).toBe('1');

        // Second invocation with same toolCallId does NOT replay X-MT-LC-HITL-Approved
        await access.gateway.run(
          'create_mcp_sales',
          writeIdentity,
          () => access.gateway.call('sales', config, user.id, 'sales_create', {}),
          { toolCallId: 'call-write-1' },
        );
        expect(rpc[rpc.length - 1]?.headers.get('X-MT-LC-HITL-Approved')).toBeNull();
      });

      // When 09 LC 配置 disables ordinary chat confirmation: hook factory opts out (returns undefined)
      process.env.MT_LC_MCP_WRITE_APPROVAL = 'false';
      expect(hookFactory({})).toBeUndefined();
    } finally {
      if (prevEnv === undefined) {
        delete process.env.MT_LC_MCP_WRITE_APPROVAL;
      } else {
        process.env.MT_LC_MCP_WRITE_APPROVAL = prevEnv;
      }
    }
  });
});
