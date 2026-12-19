'use strict';

// Run from the LC root. The bundle captures fetch when it creates enterpriseAccess.
const assert = require('node:assert/strict');
const { createInterface } = require('node:readline');
const { Socket } = require('node:net');
const { resolve } = require('node:path');

Socket.prototype.connect = () => {
  throw new Error('Offline test');
};
process.env.MT_ADMISSION_URL = 'https://admission.invalid/check';
process.env.MT_ADMISSION_TOKEN = 'synthetic';
process.env.LOG_TO_FILE = 'false';
let transport;
globalThis.fetch = (...args) => transport(...args);

const bundle = resolve('packages/api/dist/index.cjs');
const {
  enterpriseAccess: access,
  schemaHash,
  createMCPStructuredTool,
  isKnowledgeHistory,
} = require(bundle);
const { z } = require(require.resolve('zod', { paths: [process.cwd()] }));
const name = 'knowledge_search_mcp_mt_knowledge';
const origin = 'https://mt.invalid';
const url = origin + '/api/v1/integrations/librechat/knowledge/mcp';
const config = {
  url: origin + '/access',
  mcpServers: { mt_knowledge: 'read' },
  autoMcp: {
    model: 'offline',
    timeoutMs: 1000,
    maxServers: 1,
    maxTools: 1,
    maxCalls: 2,
    durationMs: 90000,
    maxSchemaBytes: 32000,
    cards: {
      mt_knowledge: {
        description: 'Knowledge',
        revision: '1',
        readOnly: true,
        tools: { [name]: schemaHash({}) },
      },
    },
  },
};
access.loadConfig({ enterpriseAccess: config, mcpServers: { mt_knowledge: { url } } });

function run(input, read, draft) {
  const { portal, mode, question, receipt, interrupted = false } = input;
  assert(['manual', 'automatic'].includes(mode));
  assert.equal(new URL(portal).origin, portal);
  const calls = [];
  let granted = true;
  let routes = 0;
  transport = async (target, options) => {
    assert.equal(options.redirect, 'error');
    const headers = new Headers(options.headers);
    assert.equal(headers.get('authorization'), 'Bearer synthetic');
    const proof = headers.get('X-MT-Graph-Proof');
    if (target === process.env.MT_ADMISSION_URL) {
      assert.equal(proof, null);
      return Response.json({ commercial: true, allowed: true });
    }
    if (target === config.url) {
      assert.equal(proof, null);
      return Response.json({ resource_ids: granted ? ['read'] : [] });
    }
    if (target === origin + '/v1/chat/completions') {
      assert.equal(proof, null);
      routes++;
      return Response.json({ choices: [{ message: { content: '{"servers":["mt_knowledge"]}' } }] });
    }
    assert(target.startsWith(origin + '/api/v1/knowledge/citations/'));
    const path = target.slice(origin.length);
    // Send only a reference to the trusted input, never a proof or an identity.
    const index = receipt.items.findIndex(
      (item) =>
        item.citation_url === portal + path &&
        ((item.graph?.proof ?? null) === proof || (proof === null && item.graph_base === true)),
    );
    assert(index >= 0);
    calls.push(index);
    const page = await read({ index, path, graph: proof !== null });
    if (page.revoked === true) granted = false;
    return new Response(page.body, { status: page.status, headers: page.headers });
  };
  const execute = async () => {
    if (mode === 'automatic') {
      const plan = await access.automatic(question, async () => ['mt_knowledge']);
      assert.equal(plan.tools.get(name), schemaHash({}));
    }
    assert.equal(routes, Number(mode === 'automatic'));
    const parts = [];
    const turn = access.prepareKnowledge([{ tools: [name] }], parts, portal);
    const tool = createMCPStructuredTool(
      async () => [JSON.stringify(receipt), undefined],
      { name, description: '', schema: z.object({}), responseFormat: 'content_and_artifact' },
      { serverName: 'mt_knowledge', serverToolName: 'knowledge_search', url },
    );
    const result = await tool.invoke({ name, args: {}, id: 'read', type: 'tool_call' });
    assert.equal(result.artifact, undefined);
    const model = JSON.parse(result.content);
    assert.doesNotMatch(result.content, /citation_url|graph_base|X-MT-Graph-|"proof"|[?&]sig=/i);
    const text = input.draft ?? (await draft(model));
    parts.push({ type: 'tool_call', tool_call: { name } }, { type: 'text', text });
    assert.deepEqual(turn.pause(), { ordinary: false });
    const reply = { text: 'private', content: [] };
    await turn.seal(reply, { question, interrupted });
    assert.equal(reply.text, '');
    assert.deepEqual(turn.publicParts, []);
    assert.equal(reply.content.length, 1);
    const answer = reply.content[0].text;
    for (const item of receipt.items) {
      const proof = item.graph?.proof;
      if (typeof proof === 'string' && proof.length === 64) {
        assert(!result.content.includes(proof) && !answer.includes(proof));
      }
    }
    if (answer.includes('/citations/')) assert(isKnowledgeHistory(reply));
    return { model, answer, calls };
  };
  return new Promise((resolve, reject) =>
    access.run({ id: 'offline' }, () => execute().then(resolve, reject), 'Bearer synthetic'),
  );
}

// NDJSON over private pipes. One turn per process. The external driver owns MT I/O.
async function bridge() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const input = lines[Symbol.asyncIterator]();
  const next = async () => JSON.parse((await input.next()).value);
  const send = (event) => process.stdout.write(JSON.stringify(event) + '\n');
  let queue = Promise.resolve();
  function exchange(event) {
    const response = queue.then(() => {
      send(event);
      return next();
    });
    queue = response;
    return response;
  }
  try {
    const { answer, calls } = await run(
      await next(),
      (request) => exchange({ read: request }),
      async (model) => (await exchange({ model })).draft,
    );
    send({ answer, calls });
  } finally {
    lines.close();
  }
}

async function verify() {
  const portal = 'https://portal.invalid';
  const question = '东区与西区的存放上限分别是多少？';
  const make = (doc, text) => ({
    title: doc,
    text,
    chunk_ordinal: 1,
    citation_url: portal + '/api/v1/knowledge/citations/' + doc + '/v1/1',
  });
  const west = make('west', '西区的存放上限为 58 件。');
  const east = make('east', '东区的存放上限为 40 件。');
  const proof = 'a'.repeat(64);
  const scenarios = [
    'base',
    'approved',
    'unreviewed',
    'revoked',
    'withdrawn',
    'wrong-proof',
    'missing-header',
    'stale',
    'timeout',
    'invalid-graph',
    'forged',
    'interrupted',
  ];
  for (const mode of ['automatic', 'manual']) {
    for (const variant of [
      'in-place',
      'in-place-withdrawn',
      'in-place-denied',
      'graph-only-withdrawn',
    ]) {
      const verified = variant === 'in-place';
      const dual = variant !== 'graph-only-withdrawn';
      const checks = [];
      const receipt = {
        count: 1,
        items: [
          { ...west, graph: { review: 'approved', proof }, ...(dual && { graph_base: true }) },
        ],
      };
      const { model, answer, calls } = await run(
        {
          portal,
          mode,
          question: '西区的存放上限是多少？',
          receipt,
          draft: west.text + ' [E01]',
        },
        ({ path, graph }) => {
          checks.push(graph);
          return {
            status: !graph && variant === 'in-place-denied' ? 404 : 200,
            headers: {
              'Content-Type': 'text/html',
              ...(verified && { 'X-MT-Graph-Verified': proof }),
            },
            body:
              '<h1>west</h1><p>分块 1</p><pre>' +
              west.text +
              '</pre><nav aria-label="资料来源"><a href="' +
              path +
              '/source">来源</a></nav>',
          };
        },
      );
      assert.equal(model.items.length, 1);
      assert.equal(model.items[0].relation, '图谱关联 · 已人工审核');
      assert.deepEqual(checks, !verified && dual ? [true, false] : [true]);
      assert.deepEqual(
        calls,
        checks.map(() => 0),
      );
      assert.equal(answer.includes(west.text), verified || variant === 'in-place-withdrawn');
      if (!verified) assert.doesNotMatch(answer, /图谱|人工审核/);
      if (variant === 'in-place-withdrawn')
        assert(answer.includes('第1块](' + west.citation_url + ')'));
      assert.equal(answer.includes('图谱关联 · 已人工审核](' + west.citation_url + ')'), verified);
      console.log('PASS', mode, variant);
    }
    for (const name of scenarios) {
      const graph = {
        review: name === 'unreviewed' ? 'unreviewed' : 'approved',
        proof: name === 'invalid-graph' ? proof.toUpperCase() : proof,
      };
      const items = name === 'base' ? [west] : [west, { ...east, graph }];
      const receipt = { count: items.length, items };
      const draft =
        west.text +
        ' [E01]\n' +
        (name === 'forged' ? '东区的存放上限为 90 件。 [E02]' : east.text + ' [E02]');
      const { model, answer, calls } = await run(
        { portal, mode, question, receipt, draft, interrupted: name === 'interrupted' },
        ({ index, path }) => {
          if (index && name === 'timeout') throw new DOMException('offline', 'TimeoutError');
          const { title, text } = items[index];
          const headers = { 'Content-Type': 'text/html; charset=utf-8' };
          if (index && name !== 'missing-header') {
            headers['X-MT-Graph-Verified'] = name === 'wrong-proof' ? 'b'.repeat(64) : proof;
          }
          return {
            revoked: name === 'revoked',
            status: index && name === 'withdrawn' ? 404 : 200,
            headers,
            body:
              '<h1>' +
              title +
              '</h1><p>分块 1</p><pre>' +
              (index && name === 'stale' ? '新版本' : text) +
              '</pre><nav aria-label="资料来源"><a href="' +
              path +
              '/source">来源</a></nav>',
          };
        },
      );
      const full = ['approved', 'unreviewed'].includes(name);
      const base = !['revoked', 'interrupted'].includes(name);
      assert.equal(model.items.length, ['base', 'invalid-graph'].includes(name) ? 1 : 2);
      assert.equal(answer.includes(west.text), base);
      assert.equal(answer.includes(west.citation_url), base);
      assert.equal(answer.includes(east.text), full);
      assert.equal(answer.includes(east.citation_url), full);
      assert.equal(answer.includes('逐项回答'), name === 'approved');
      assert.doesNotMatch(answer, /90 件|private|X-MT-Graph|图中内容/);
      if (full) {
        const label = name === 'approved' ? '图谱关联 · 已人工审核' : '图谱关联 · 未人工审核';
        assert(answer.includes(label + '](' + east.citation_url + ')'));
        assert.equal(model.items[1].relation, label);
        if (name === 'unreviewed') assert.match(answer, /第 1 项 · 原文摘引/);
      } else assert.doesNotMatch(answer, /图谱关联|east|东区/);
      const baseOnly = ['base', 'invalid-graph', 'forged'].includes(name);
      const expected = baseOnly ? [0] : [0, 1];
      assert.deepEqual(calls.sort(), name === 'interrupted' ? [] : expected);
      console.log('PASS', mode, name);
    }
  }
}

(process.argv[2] === '--stdio' ? bridge() : verify()).catch((error) => {
  // Never print a caller's question, document, receipt, raw page or assertion payload.
  console.error('Knowledge verification failed', error.code ?? error.name);
  process.exitCode = 1;
});
