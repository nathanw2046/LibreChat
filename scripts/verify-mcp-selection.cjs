/** Offline GW-07 probe. Feed only synthetic cards and selector answers via stdin.
 * Load the selector source directly since it is private to @librechat/api.
 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { Constants, normalizeServerName } = require('librechat-data-provider');

require('ts-node').register({
  transpileOnly: true,
  skipProject: true,
  compilerOptions: { module: 'CommonJS', moduleResolution: 'Node', target: 'ES2022' },
});
const {
  selectAutomaticMCP,
  assertAutomaticDefinitions,
  schemaHash,
} = require('../packages/api/src/enterprise/automatic.ts');

async function measure({ tools, granted, prompts }) {
  const cards = {};
  const definitions = new Map();
  for (const tool of tools) {
    const server = tool._meta['metactic/server'];
    const name =
      tool._meta['metactic/tool'] + Constants.mcp_delimiter + normalizeServerName(server);
    const card = (cards[server] ??= { description: '', readOnly: true, revision: '1', tools: {} });
    card.description += (card.description ? '、' : '') + tool.description;
    card.tools[name] = schemaHash(tool.inputSchema);
    definitions.set(name, { name, description: tool.description, parameters: tool.inputSchema });
  }
  const results = [];
  for (const { question, servers } of prompts) {
    const requests = [];
    const plan = await selectAutomaticMCP({
      question,
      settings: {
        model: 'upstream',
        maxServers: 2,
        maxTools: 12,
        timeoutMs: 1000,
        maxSchemaBytes: 32000,
        cards,
      },
      native: Object.keys(cards),
      mapped: new Set(granted),
      invoke: async (body) => {
        requests.push(body);
        return Response.json({ choices: [{ message: { content: JSON.stringify({ servers }) } }] });
      },
    });
    const selected = [...plan.tools.keys()].map((name) => definitions.get(name));
    assertAutomaticDefinitions(plan, selected);
    assert.equal(plan.metrics.candidateCount, granted.length);
    const system = requests[0].messages[0].content;
    const exposed = JSON.parse(system.slice(system.lastIndexOf('Catalog: ') + 'Catalog: '.length));
    assert.deepEqual(exposed.map((card) => card.id).sort(), [...granted].sort());
    results.push({
      cards: exposed.length,
      catalog_bytes: Buffer.byteLength(JSON.stringify(exposed)),
      first_request_bytes: Buffer.byteLength(JSON.stringify(requests[0])),
      selector_calls: requests.length,
      selected_definitions: selected.length,
    });
  }
  return results;
}

measure(JSON.parse(readFileSync(0, 'utf8'))).then((results) => {
  process.stdout.write(JSON.stringify(results));
});
