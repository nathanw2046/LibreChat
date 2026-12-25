/** Run only against an isolated MT fixture with synthetic identities and a read-only service.
 * Build the local workspaces, then run node scripts/verify-mcp-gateway.cjs /path/to/fixture.json
 * The fixture supplies base, endpoint, resource, server, tool, arguments, expected,
 * subject and no_grant_subject. No request or credential is written to the result.
 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');

async function verify(file) {
  const fixture = JSON.parse(readFileSync(file, 'utf8'));
  const { base, endpoint, resource, server, tool, subject, no_grant_subject: denied } = fixture;
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(endpoint, base + '/api/v1/integrations/librechat/mcp-gateway');
  assert.ok(subject && denied && subject !== denied);
  const expected = fixture.expected ?? { total: 123, region: '华东' };
  const capabilities = base + '/api/v1/integrations/librechat/me/capabilities';
  let calls = 0;
  const send = global.fetch;
  process.env.MT_ADMISSION_URL = base + '/api/v1/internal/lc-access';
  process.env.MT_ADMISSION_TOKEN = 'test-internal-service-token';
  global.fetch = async (url, init) => {
    if (url === process.env.MT_ADMISSION_URL) {
      assert.equal(init.redirect, 'error');
      return send(url, init);
    }
    assert.ok(url === endpoint || url === capabilities);
    assert.equal(init.redirect, 'error');
    if (url === endpoint) {
      assert.ok(
        new Headers(init.headers).get('X-MT-MCP-Client') === process.env.MT_ADMISSION_TOKEN,
      );
      assert.equal(new Headers(init.headers).get('X-MT-MCP-Resource'), resource);
      if (JSON.parse(init.body).method === 'tools/call') calls++;
    } else {
      assert.ok(!new Headers(init.headers).has('X-MT-MCP-Client'));
    }
    return send(url, init);
  };

  const mongoose = require('mongoose');
  const api = require('@librechat/api');
  const { configSchema } = require('librechat-data-provider');
  const access = api.enterpriseAccess;
  const mapping = { [server]: resource };
  const settings = configSchema.parse(
    fixture.config ?? {
      version: '1.3.19',
      mcpServers: { [server]: { type: 'streamable-http', startup: false, url: endpoint } },
      enterpriseAccess: { url: capabilities, mcpGateway: mapping, mcpServers: mapping },
    },
  );
  access.loadConfig(settings);
  // Use the actual registry with an isolated policy resolver. No LC database or IdP is needed.
  const policy = api.createMCPPolicyResolver(async ({ role }) => ({
    mcpConfig: role === 'HIDDEN' ? {} : settings.mcpServers,
    mcpSettings: { allowedDomains: [base] },
  }));
  const registry = api.MCPServersRegistry.createInstance(mongoose, null, null, policy);
  const manager = new api.MCPManager();
  function run(id, token, work) {
    return new Promise((resolve, reject) => {
      const user = { id, role: 'USER', provider: 'openid' };
      void access.runRequest(
        { user, headers: {} },
        (error) => (error ? reject(error) : work(user).then(resolve, reject)),
        async () => ({ access_token: token, expires_at: Math.floor(Date.now() / 1000) + 60 }),
      );
    });
  }
  if (fixture.revoked) {
    await run('fixture-1', subject, async (user) => {
      assert.equal(
        await registry.getServerConfig(server, user.id, undefined, user.role),
        undefined,
      );
    });
    assert.equal(calls, 0);
    console.log('PASS: revoked LC subject cannot discover or invoke the tool');
    return;
  }
  await run('fixture-1', subject, async (user) => {
    const config = await registry.getServerConfig(server, user.id, undefined, user.role);
    assert.equal(config?.url, endpoint);
    assert.equal(await registry.getServerConfig(server, user.id, undefined, 'HIDDEN'), undefined);
    const catalog = await api.resolveMCPReinitializeConfig(registry, server, config, user.id);
    const entries = Object.values(catalog.result.availableTools);
    const found = entries.find(
      (entry) => (entry.serverToolName ?? entry.function.name.split('_mcp_')[0]) === tool,
    );
    assert.ok(found);
    const fields = found.function;
    const selected = api.createMCPStructuredTool(
      (input, opts) =>
        manager.callTool({
          user,
          serverName: server,
          serverConfig: config,
          toolName: tool,
          provider: 'openai',
          toolArguments: input,
          options: { signal: opts?.signal },
          flowManager: {},
        }),
      {
        name: fields.name,
        schema: fields.parameters,
        description: fields.description,
        responseFormat: 'content_and_artifact',
      },
      { serverName: server, serverToolName: tool, url: endpoint },
    );
    const result = await selected.invoke({
      type: 'tool_call',
      name: fields.name,
      id: 'fixture',
      args: fixture.arguments,
    });
    assert.equal(result.status, 'success');
    assert.deepEqual(JSON.parse(result.content), expected);
  });
  await run('fixture-2', denied, async (user) => {
    assert.equal(await registry.getServerConfig(server, user.id, undefined, user.role), undefined);
  });
  assert.equal(calls, 1);
  console.log(
    'PASS: LC gateway discovery, logical identity, result, hidden role, denied subject, one call',
  );
}

verify(process.argv[2]).then(
  () => process.exit(0),
  () => {
    console.error(
      'LC gateway verification failed. Check the isolated fixture and local workspace build.',
    );
    process.exit(1);
  },
);
