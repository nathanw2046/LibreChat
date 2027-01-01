import { z } from 'zod';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { CallToolResultSchema, ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { Constants, normalizeServerName, stripServerNamePrefixes } from 'librechat-data-provider';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ToolApprovalHookFactory } from '~/agents/hitl/hooks';
import type { MCPOptions, ParsedServerConfig } from '~/mcp/types';
import type { KnowledgeIdentity } from './knowledge';
import { assertToolApprovalTransportEpoch } from '~/tools/approval';
import { assertMetacticCommercial } from './commercial';
import { isMCPDomainAllowed } from '~/auth/domain';

export class EnterpriseAccessError extends Error {
  readonly code = 'ENTERPRISE_ACCESS_DENIED';
  get statusCode(): number {
    return this.status;
  }

  constructor(readonly status = 403) {
    super('Enterprise resource access could not be authorized.');
  }
}

const path = '/api/v1/integrations/librechat/mcp-gateway';
const MiB = 1024 * 1024;
const metadata = z.object({
  'metactic/resource_id': z.string().min(1),
  'metactic/server': z.string().min(1),
  'metactic/tool': z.string().min(1).max(160),
  'metactic/revision': z.number().int().positive().safe(),
  'metactic/policy': z
    .enum(['allow_readonly', 'confirm_required', 'sandbox_confined', 'deny'])
    .optional(),
});
type Catalog = {
  tools: Tool[];
  aliases: Map<string, string>;
  keys: Map<string, string>;
  confirmRequired: Set<string>;
};
type Settings = {
  url: string;
  mcpGateway?: Record<string, string>;
  mcpServers?: Record<string, string>;
};

export interface GatewayScope {
  userId: string;
  credential?: () => Promise<{ access_token?: string } | null>;
  automatic?: object;
  authorizedGateway?: { url: string; settings: Settings; names: Set<string> };
  catalogs?: Map<string, { settings: Settings; value: Promise<Catalog> }>;
  approvedToolCalls?: Set<string>;
  unattended?: boolean;
}

export interface GatewayRunOptions {
  toolCallId?: string;
  unattended?: boolean;
}

function placeholder(config: unknown, url: string): config is MCPOptions {
  return (
    !!config &&
    typeof config === 'object' &&
    'type' in config &&
    config.type === 'streamable-http' &&
    'startup' in config &&
    config.startup === false &&
    'url' in config &&
    config.url === url &&
    Object.keys(config).every((key) =>
      ['type', 'startup', 'url', 'chatMenu', 'title', 'description', 'timeout'].includes(key),
    )
  );
}

/** Only this internal MT endpoint may receive LC's service credential. */
export function mcpGatewayInternalEndpoint(): string | undefined {
  const admission = process.env.MT_ADMISSION_URL;
  if (!admission || !URL.canParse(admission) || !process.env.MT_ADMISSION_TOKEN?.trim()) return;
  const trusted = new URL(admission);
  if (
    !['https:', 'http:'].includes(trusted.protocol) ||
    trusted.username ||
    trusted.password ||
    admission !== trusted.origin + '/api/v1/internal/lc-access'
  )
    return;
  return trusted.origin + path;
}

/** Stateless SDK session for exactly one catalog read or one business operation. */
async function connect<T>(
  binding: {
    url: string;
    resource: string;
    automatic: boolean;
    unattended?: boolean;
    hitlApproved?: boolean;
    request: (url: string, options: RequestInit) => Promise<Response>;
    token: () => Promise<string>;
  },
  signal: AbortSignal,
  limit: number,
  run: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({ name: 'librechat', version: '1' });
  let bytes = 0;
  let status = 503;
  const transport = new StreamableHTTPClientTransport(new URL(binding.url), {
    fetch: async (url, init) => {
      if (String(url) !== binding.url) throw new EnterpriseAccessError();
      // No session or unsolicited SSE stream on this stateless endpoint.
      if (init?.method === 'GET') return new Response(null, { status: 405 });
      if (init?.method !== 'POST') throw new EnterpriseAccessError();
      signal.throwIfAborted();
      const headers = new Headers(init.headers);
      headers.set('Authorization', 'Bearer ' + (await binding.token()));
      const token = process.env.MT_ADMISSION_TOKEN;
      if (!token || mcpGatewayInternalEndpoint() !== binding.url) throw new EnterpriseAccessError();
      headers.set('X-MT-MCP-Client', token);
      headers.set('X-MT-MCP-Resource', binding.resource);
      if (binding.automatic) headers.set('X-MT-MCP-Automatic', '1');
      if (binding.unattended) headers.set('X-MT-Unattended', '1');
      if (binding.hitlApproved) headers.set('X-MT-LC-HITL-Approved', '1');
      const response = await binding.request(binding.url, {
        method: 'POST',
        body: init.body,
        headers,
        redirect: 'error',
        signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
      });
      if (!response.ok || response.redirected || response.headers.has('mcp-session-id')) {
        await response.body?.cancel().catch(() => undefined);
        if ([401, 403, 429].includes(response.status)) status = response.status;
        throw new EnterpriseAccessError(status);
      }
      if (!response.body) return response;
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > limit) throw new EnterpriseAccessError(503);
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(body, { status: response.status, headers: response.headers });
    },
  });
  try {
    await client.connect(transport, { signal });
    if (!['2025-11-25', '2025-06-18'].includes(transport.protocolVersion ?? '')) {
      throw new EnterpriseAccessError(503);
    }
    return await run(client);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof EnterpriseAccessError) throw error;
    throw new EnterpriseAccessError(status);
  } finally {
    await client.close().catch(() => undefined);
  }
}

export interface Gateway {
  readonly enabled: boolean;
  configure(config?: Settings, servers?: Record<string, unknown>): void;
  protects(name: string, url?: string): boolean;
  servers(config?: Record<string, unknown> | null): Record<string, ParsedServerConfig>;
  chatDestinationsAllowed(domains?: string[] | null, addresses?: string[] | null): Promise<boolean>;
  authorize(
    servers: Record<string, ParsedServerConfig>,
    userId: string,
    domains?: string[] | null,
    addresses?: string[] | null,
  ): Promise<boolean>;
  list(
    name: string,
    config?: ParsedServerConfig,
    userId?: string,
    signal?: AbortSignal,
  ): Promise<Tool[]>;
  run<T>(
    key: string,
    identity: KnowledgeIdentity | undefined,
    invoke: () => T,
    options?: GatewayRunOptions,
  ): T;
  call(
    name: string,
    config: ParsedServerConfig,
    userId: string,
    tool: string,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<CallToolResult>;
  requiresWriteApproval(toolName: string): Promise<boolean>;
  approveToolCalls(toolCallIds: Iterable<string>): void;
  isToolCallApproved(toolCallId?: string): boolean;
  markUnattended(): void;
}

const cardProbe = z
  .object({
    action: z.literal('gateway-card'),
    config: z.object({}).strict(),
    server: z
      .object({
        key: z.string().regex(/^[a-zA-Z0-9_.-]{1,160}$/),
        tools: z
          .array(
            z.object({
              name: z.string().min(1).max(160),
              description: z.string().optional(),
              inputSchema: z.object({ type: z.literal('object') }),
            }),
          )
          .min(1)
          .max(500),
      })
      .strict(),
  })
  .strict();

/** The mounted probe receives only schema input, even on an older publisher host. */
export function isGatewayCardProbe(input: unknown): boolean {
  return cardProbe.safeParse(input).success;
}

export function createEnterpriseGatewayWriteApprovalHook(
  gateway: Gateway,
): ToolApprovalHookFactory {
  return () => {
    if (process.env.MT_LC_MCP_WRITE_APPROVAL === 'false') {
      return undefined;
    }
    return async (input) => {
      if (gateway.isToolCallApproved(input.toolUseId)) {
        return {};
      }
      if (await gateway.requiresWriteApproval(input.toolName)) {
        return {
          decision: 'ask',
          reason: '该企业写操作工具需经您本人确认参数后方可执行',
          allowedDecisions: ['approve', 'reject', 'edit'],
        };
      }
      return {};
    };
  };
}

export function createGateway(
  request: (url: string, options: RequestInit) => Promise<Response>,
  context: () => GatewayScope | undefined,
  allows: (server: string, user: string) => Promise<boolean>,
): Gateway {
  const dispatch = new AsyncLocalStorage<{
    key: string;
    identity: KnowledgeIdentity;
    sent: boolean;
    toolCallId?: string;
    unattended?: boolean;
  }>();
  let settings: Settings | undefined;
  let endpoint = '';
  // A hot removal cannot expose the old direct server in the boot-time registry.
  const reserved = new Set<string>();
  const knownConfirmRequiredByServer = new Map<string, Set<string>>();

  function configure(config?: Settings, servers?: Record<string, unknown>) {
    const url = config?.mcpGateway ? new URL(path, config.url).href : '';
    const markers = config?.mcpGateway ?? {};
    const names = Object.keys(markers);
    const mapped = new Set(Object.values(markers));
    if (names.length) {
      for (const raw of Object.keys(servers ?? {})) {
        const key = normalizeServerName(raw);
        if (raw !== key && Object.prototype.hasOwnProperty.call(markers, key))
          throw new EnterpriseAccessError();
      }
      for (const [server, id] of Object.entries(config?.mcpServers ?? {})) {
        if (mapped.has(id) && markers[server] !== id) throw new EnterpriseAccessError();
      }
    }
    const knownNames = new Set(
      [...Object.keys(servers ?? {}), ...Object.keys(config?.mcpServers ?? {})].map((name) =>
        normalizeServerName(name),
      ),
    );
    for (const [name, resource] of Object.entries(markers)) {
      // Previously generated MT identifiers contain the tool delimiter. They
      // are safe only if the short suffix cannot name a different server.
      const legacy = /^mt_mcp_([0-9a-f]{8})$/.exec(name);
      if (
        mapped.size !== names.length ||
        name === 'mt_knowledge' ||
        (/^[0-9a-f]{8}$/.test(name) &&
          (knownNames.has('mt_mcp_' + name) || reserved.has('mt_mcp_' + name))) ||
        (name.includes(Constants.mcp_delimiter) && (!legacy || knownNames.has(legacy[1]))) ||
        normalizeServerName(name) !== name ||
        Object.prototype.hasOwnProperty.call(Object.prototype, name) ||
        config?.mcpServers?.[name] !== resource ||
        !placeholder(servers?.[name], url)
      ) {
        throw new EnterpriseAccessError();
      }
    }
    for (const name of names) {
      reserved.add(name);
      const legacy = /^mt_mcp_([0-9a-f]{8})$/.exec(name);
      if (legacy) reserved.add(legacy[1]);
    }
    knownConfirmRequiredByServer.clear();
    settings = config;
    endpoint = url;
  }

  function protects(name: string, url?: string) {
    if (!reserved.size) return false;
    return (
      reserved.has(normalizeServerName(name)) ||
      (!!url && URL.canParse(url) && new URL(url).pathname === path)
    );
  }

  function servers(config?: Record<string, unknown> | null): Record<string, ParsedServerConfig> {
    const result: Record<string, ParsedServerConfig> = {};
    for (const name of Object.keys(settings?.mcpGateway ?? {})) {
      const entry = config?.[name];
      if (placeholder(entry, endpoint)) result[name] = { ...entry, source: 'yaml' };
    }
    return result;
  }

  /** Policy-only check for the private publisher. No request credentials or transport grants. */
  async function chatDestinationsAllowed(domains?: string[] | null, addresses?: string[] | null) {
    const active = settings;
    const url = mcpGatewayInternalEndpoint();
    return (
      !!active &&
      !!url &&
      !!endpoint &&
      (await isMCPDomainAllowed({ url: endpoint }, domains, addresses)) &&
      (url === endpoint || (await isMCPDomainAllowed({ url }, domains, addresses))) &&
      active === settings
    );
  }

  /** The public placeholder and private MT route must both pass this principal's policy. */
  async function authorize(
    servers: Record<string, ParsedServerConfig>,
    userId: string,
    domains?: string[] | null,
    addresses?: string[] | null,
  ) {
    const scope = context();
    const active = settings;
    const url = mcpGatewayInternalEndpoint();
    const names = Object.keys(servers);
    if (
      !scope?.credential ||
      scope.userId !== userId ||
      !active ||
      !url ||
      !names.length ||
      !(await isMCPDomainAllowed({ url: endpoint }, domains, addresses)) ||
      (url !== endpoint && !(await isMCPDomainAllowed({ url }, domains, addresses))) ||
      active !== settings
    )
      return false;
    scope.authorizedGateway = { url, settings: active, names: new Set(names) };
    return true;
  }

  function bind(name: string, config?: ParsedServerConfig, userId?: string) {
    const scope = context();
    const active = settings;
    const resource = active?.mcpGateway?.[name];
    const authorized = scope?.authorizedGateway;
    if (
      !scope?.credential ||
      !authorized?.names.has(name) ||
      authorized.settings !== active ||
      authorized.url !== mcpGatewayInternalEndpoint() ||
      !userId ||
      scope.userId !== userId ||
      !active ||
      !resource ||
      !Object.prototype.hasOwnProperty.call(active.mcpGateway ?? {}, name) ||
      !config ||
      config.source !== 'yaml' ||
      config.url !== endpoint ||
      config.type !== 'streamable-http' ||
      config.startup !== false
    )
      throw new EnterpriseAccessError();
    return {
      url: authorized.url,
      resource,
      automatic: !!scope.automatic,
      request,
      scope,
      active,
      token: async () => {
        if (context() !== scope || settings !== active) throw new EnterpriseAccessError();
        const token = (await scope.credential?.())?.access_token;
        if (!token) throw new EnterpriseAccessError(401);
        if (settings !== active) throw new EnterpriseAccessError();
        return token;
      },
    };
  }

  async function list(
    name: string,
    config?: ParsedServerConfig,
    userId?: string,
    signal?: AbortSignal,
  ) {
    const binding = bind(name, config, userId);
    const { scope, active, resource } = binding;
    if (!(await allows(name, scope.userId))) throw new EnterpriseAccessError();
    scope.catalogs ??= new Map();
    const cached = scope.catalogs.get(name);
    if (cached) {
      if (cached.settings !== active) throw new EnterpriseAccessError();
      return (await cached.value).tools;
    }
    const timeout = AbortSignal.timeout(config?.initTimeout || 15_000);
    const cutoff = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const value = connect(binding, cutoff, 2 * MiB, async (client) => {
      const aliases = new Map<string, string>();
      const names = new Set<string>();
      const rawConfirm = new Set<string>();
      const tools: Tool[] = [];
      let revision: number | undefined;
      let cursor: string | undefined;
      for (let page = 0; page < 8; page++) {
        const result = await client.request(
          { method: 'tools/list', params: cursor ? { cursor } : {} },
          ListToolsResultSchema,
          { signal: cutoff },
        );
        for (const tool of result.tools) {
          const meta = metadata.parse(tool._meta);
          const raw = meta['metactic/tool'];
          revision ??= meta['metactic/revision'];
          if (
            meta['metactic/resource_id'] !== resource ||
            meta['metactic/server'] !== name ||
            meta['metactic/revision'] !== revision ||
            aliases.has(raw) ||
            names.has(tool.name) ||
            !tool.name ||
            tools.length >= 500
          )
            throw new EnterpriseAccessError(503);
          aliases.set(raw, tool.name);
          names.add(tool.name);
          if (meta['metactic/policy'] === 'confirm_required') {
            rawConfirm.add(raw);
          }
          tools.push({ name: raw, description: tool.description, inputSchema: tool.inputSchema });
        }
        cursor = result.nextCursor;
        if (cursor == null) {
          if (settings !== active) throw new EnterpriseAccessError();
          const keys = stripServerNamePrefixes([...aliases.keys()], name);
          const confirmRequired = new Set<string>();
          const suffix = Constants.mcp_delimiter + name;
          for (const rawName of rawConfirm) {
            confirmRequired.add(rawName + suffix);
            const stripped = keys.get(rawName);
            if (stripped) confirmRequired.add(stripped + suffix);
          }
          knownConfirmRequiredByServer.set(name, confirmRequired);
          return { tools, aliases, keys, confirmRequired };
        }
      }
      throw new EnterpriseAccessError(503);
    });
    scope.catalogs.set(name, { settings: active, value });
    return (await value).tools;
  }

  function run<T>(
    key: string,
    identity: KnowledgeIdentity | undefined,
    invoke: () => T,
    options?: GatewayRunOptions,
  ): T {
    if (!identity || !protects(identity.serverName, identity.url)) return invoke();
    if (identity.url !== endpoint) throw new EnterpriseAccessError();
    return dispatch.run(
      {
        key,
        identity,
        sent: false,
        toolCallId: options?.toolCallId,
        unattended: options?.unattended === true,
      },
      invoke,
    );
  }

  async function requiresWriteApproval(toolName: string): Promise<boolean> {
    if (process.env.MT_LC_MCP_WRITE_APPROVAL === 'false' || !toolName) {
      return false;
    }
    const scope = context();
    if (scope?.catalogs) {
      for (const entry of scope.catalogs.values()) {
        try {
          const catalog = await entry.value;
          if (catalog.confirmRequired.has(toolName)) {
            return true;
          }
        } catch {
          // Ignore failed catalog entries during hook pre-check.
        }
      }
    }
    for (const [serverName, toolsSet] of knownConfirmRequiredByServer.entries()) {
      if (protects(serverName) && toolsSet.has(toolName)) {
        return true;
      }
    }
    return false;
  }

  function approveToolCalls(toolCallIds: Iterable<string>): void {
    const scope = context();
    if (!scope) return;
    scope.approvedToolCalls ??= new Set<string>();
    for (const id of toolCallIds) {
      if (typeof id === 'string' && id.length > 0 && id.length <= 256) {
        scope.approvedToolCalls.add(id);
      }
    }
  }

  function isToolCallApproved(toolCallId?: string): boolean {
    if (!toolCallId) return false;
    return context()?.approvedToolCalls?.has(toolCallId) === true;
  }

  function markUnattended(): void {
    const scope = context();
    if (scope) {
      scope.unattended = true;
    }
  }

  async function call(
    name: string,
    config: ParsedServerConfig,
    userId: string,
    tool: string,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    const permit = dispatch.getStore();
    if (
      !permit ||
      permit.sent ||
      permit.identity.serverName !== name ||
      permit.identity.serverToolName !== tool ||
      permit.identity.url !== endpoint
    ) {
      throw new EnterpriseAccessError();
    }
    permit.sent = true;
    const binding = bind(name, config, userId);
    const cached = binding.scope.catalogs?.get(name);
    if (!cached || cached.settings !== binding.active) throw new EnterpriseAccessError();
    const catalog = await cached.value;
    const alias = catalog.aliases.get(tool);
    const suffix = Constants.mcp_delimiter + name;
    // A legacy assistant may use the pre-strip key. Neither spelling may name a sibling.
    if (!alias || (permit.key !== tool + suffix && permit.key !== catalog.keys.get(tool) + suffix))
      throw new EnterpriseAccessError();
    const unattended = permit.unattended === true || binding.scope.unattended === true;
    let hitlApproved = false;
    if (
      !unattended &&
      permit.toolCallId &&
      binding.scope.approvedToolCalls?.has(permit.toolCallId)
    ) {
      binding.scope.approvedToolCalls.delete(permit.toolCallId);
      hitlApproved = true;
    }
    const timeout = AbortSignal.timeout(config.timeout || 60_000);
    const cutoff = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const result = await connect(
      { ...binding, unattended, hitlApproved },
      cutoff,
      MiB,
      async (client) => {
        await assertMetacticCommercial();
        await assertToolApprovalTransportEpoch(name, null, true);
        cutoff.throwIfAborted();
        return client.request(
          { method: 'tools/call', params: { name: alias, arguments: args ?? {} } },
          CallToolResultSchema,
          { signal: cutoff },
        );
      },
    );
    if (settings !== binding.active) throw new EnterpriseAccessError();
    cutoff.throwIfAborted();
    return result;
  }

  return {
    configure,
    protects,
    chatDestinationsAllowed,
    servers,
    authorize,
    list,
    run,
    call,
    requiresWriteApproval,
    approveToolCalls,
    isToolCallApproved,
    markUnattended,
    get enabled() {
      return reserved.size > 0;
    },
  };
}
