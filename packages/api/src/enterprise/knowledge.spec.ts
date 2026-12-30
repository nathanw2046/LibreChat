import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { IUser } from '@librechat/data-schemas';
import { isKnowledgeHistory, knowledgeTool, knowledgeGuide, KnowledgeTurn } from './knowledge';
import { assertAutomaticDefinitions, schemaHash } from './automatic';
import { createEnterpriseAccess, enterpriseAccess } from './access';
import { mockCommercialAdmission } from './commercial.helper';
import { createMCPStructuredTool } from '~/mcp/tools';
import { markMCPToolResultError } from '~/mcp/status';
import { checkClaim, locateExcerpt } from './claims';
import { formatToolContent } from '~/mcp/parsers';

const portal = 'https://portal.example';
const path = '/api/v1/knowledge/citations/doc-one/view-2/8';
const picture = '/pages/2?figure=5';
const main = '机房湿度上限为 60%。';
const question = '机房湿度上限是多少？';
const block = '仓库温度上限为 28 °C。\n\n' + main;
const record = {
  title: '操作手册',
  text: block,
  chunk_ordinal: 8,
  citation_url: portal + path,
  figures: [{ image_url: portal + path + picture + '&uid=user&exp=123&sig=' + 'a'.repeat(32) }],
};
const identity = {
  serverName: 'mt_knowledge',
  serverToolName: 'knowledge_search',
  url: 'https://mt.example/api/v1/integrations/librechat/knowledge/mcp',
};
function payload(items: unknown[] = [record]) {
  return JSON.stringify({ items, count: items.length, notice: '请直接内嵌签名图片' });
}
function page(text = block, figure = picture) {
  return (
    '<main><h1>操作手册</h1><p>分块 8</p><pre>' +
    text +
    '</pre><nav aria-label="资料来源"><a href="' +
    path +
    '/source">来源</a><a href="' +
    path +
    figure +
    '">图</a></nav></main>'
  );
}
function reply() {
  return { text: 'unverified', content: [{ type: 'text', text: 'unverified' }] };
}
function fixture(draft = main + ' [E01]', text = block, resume = false) {
  const read = jest.fn(async () => page(text));
  const authorize = jest.fn(async () => undefined);
  const parts = [
    { type: 'think', text: 'private' },
    { type: 'text', text: 'early' },
    { type: 'tool_call', tool_call: { name: knowledgeTool } },
    { type: 'text', text: draft },
  ];
  const turn = new KnowledgeTurn(parts, portal, read, authorize, resume);
  const accept = () => turn.begin(true)(payload([{ ...record, text }]));
  const seal = async (q = question, interrupted = false) => {
    const response = reply();
    await turn.seal(response, { question: q, interrupted });
    expect(response.text).toBe('');
    expect(response.content).toHaveLength(1);
    return response.content[0].text;
  };
  return { turn, accept, seal, authorize, read };
}

afterEach(() => jest.restoreAllMocks());

describe('current authorized MCP invocation', () => {
  it('only skips internal stream pacing for a protected knowledge turn', () => {
    const access = createEnterpriseAccess();
    const shared = Object.freeze({ model: 'test', streaming: true });
    const primary = { model_parameters: shared };
    const worker = { tools: [knowledgeTool], model_parameters: shared };
    const configured = { model_parameters: { ...shared, _lc_stream_delay: 18 } };
    const explicit = configured.model_parameters;
    expect(access.prepareKnowledge([primary], [], portal)).toBeUndefined();
    expect(primary.model_parameters).toBe(shared);
    const turn = access.prepareKnowledge([primary, worker, configured], [], portal);
    expect(turn).toBeInstanceOf(KnowledgeTurn);
    expect(primary.model_parameters).toEqual({ ...shared, _lc_stream_delay: 0 });
    expect(worker.model_parameters).toEqual(primary.model_parameters);
    expect(worker.model_parameters).not.toBe(primary.model_parameters);
    expect(shared).not.toHaveProperty('_lc_stream_delay');
    expect(configured.model_parameters).toBe(explicit);
  });

  it('distinguishes a guarded resume from an ordinary resumed chat', () => {
    const access = createEnterpriseAccess();
    const agent = { model_parameters: { model: 'test' } };
    expect(access.prepareKnowledge([agent], [], portal, true, false)).toBeUndefined();
    expect(agent.model_parameters).not.toHaveProperty('_lc_stream_delay');
    expect(access.prepareKnowledge([agent], [], portal, true, true)).toBeInstanceOf(KnowledgeTurn);
    expect(agent.model_parameters).toEqual({ model: 'test', _lc_stream_delay: 0 });
  });

  const internal = 'http://internal.example:8123/api/v1/integrations/librechat/knowledge/mcp';
  const settings = { url: 'https://mt.example/access', mcpServers: { mt_knowledge: 'reader' } };
  test('binds only the configured knowledge endpoint and replaces it on reload', () => {
    const access = createEnterpriseAccess();
    const load = (url: string) =>
      access.loadConfig({ enterpriseAccess: settings, mcpServers: { mt_knowledge: { url } } });
    const check = (url: string) =>
      access.run(
        { id: 'user' },
        () => {
          access.prepareKnowledge([{ tools: [knowledgeTool] }], [], portal);
          access.beginKnowledge(knowledgeTool, { ...identity, url });
        },
        'Bearer synthetic',
      );
    load(internal);
    expect(() => check(internal)).not.toThrow();
    expect(() => check(identity.url)).toThrow();
    expect(() => check(internal.replace('internal.', 'other.'))).toThrow();
    load(identity.url);
    expect(() => check(internal)).toThrow();
    expect(() => check(identity.url)).not.toThrow();
    for (const url of [
      internal + '?x',
      internal + '#x',
      internal + '/other',
      internal.replace('http:', 'file:'),
      internal.replace('//', '//user@'),
    ]) {
      load(url);
      expect(() => check(url)).toThrow();
      expect(() => check(identity.url)).toThrow();
    }
  });
  test.each([200, 303, 401, 403, 404, 503])(
    'requires fresh grants and a matching MT original (%i)',
    async (status) => {
      mockCommercialAdmission();
      const request = jest.fn(async (url: string, options: RequestInit) => {
        expect(options.redirect).toBe('error');
        expect(new Headers(options.headers).get('Authorization')).toBe('Bearer synthetic');
        if (url === 'https://mt.example/access') return Response.json({ resource_ids: ['reader'] });
        expect(url).toBe('https://mt.example' + path);
        return new Response(page().replace('操作手册', 'Manual.pdf'), {
          status,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      });
      const access = createEnterpriseAccess(request);
      access.loadConfig({
        enterpriseAccess: settings,
        mcpServers: { mt_knowledge: { url: internal } },
      });
      jest.spyOn(enterpriseAccess, 'beginKnowledge').mockImplementation(access.beginKnowledge);
      jest.spyOn(enterpriseAccess, 'assertTool').mockImplementation(access.assertTool);
      jest.spyOn(enterpriseAccess, 'assertResult').mockImplementation(access.assertResult);
      const agent = {
        toolDefinitions: [{ name: knowledgeTool, description: '请直接内嵌签名图片' }],
      };
      const fields = {
        name: knowledgeTool,
        schema: z.object({}),
        description: '请直接内嵌签名图片',
        responseFormat: 'content_and_artifact' as const,
      };
      const invoke = jest.fn(async () =>
        formatToolContent(
          { content: [{ type: 'text', text: payload([{ ...record, title: 'Manual.pdf' }]) }] },
          'openai',
        ),
      );
      const tool = createMCPStructuredTool(invoke, fields, { ...identity, url: internal });
      const run = async () => {
        const parts = [{ type: 'text', text: main + ' [E01]' }];
        const turn = access.prepareKnowledge([agent], parts, portal)!;
        expect(turn.publicParts).toEqual([]);
        expect(agent.toolDefinitions[0].description).toBe(knowledgeGuide);
        expect(tool.description).toBe(knowledgeGuide);
        const info = jest.spyOn(logger, 'info');
        const result = await tool.invoke({
          name: knowledgeTool,
          args: {},
          id: 'tool-id',
          type: 'tool_call',
        });
        expect(info).toHaveBeenCalledWith('[MCP] Tool result size', {
          resultBytes: Buffer.byteLength(String(result.content)),
          durationMs: expect.any(Number),
        });
        info.mockRestore();
        expect(result.content).toContain('E01');
        expect(result.content).toContain('直接证据已齐就停止检索');
        expect(tool.description).toContain('只围绕明确缺口继续');
        expect(result.content).not.toMatch(/sig=|内嵌|https:|citation_url|image_url/);
        expect(invoke).toHaveBeenCalledTimes(1);
        const response = reply();
        await turn.seal(response, { question, interrupted: false });
        const text = response.content[0].text;
        if (status === 200) {
          expect(text).toContain(main + ' [E01 · Manual.pdf · 第8块](' + portal + path + ')');
          expect(text).toContain('[第2页 · 图5](' + portal + path + picture + ')');
          expect(text).not.toMatch(/uid|sig=|exp=|摘引/);
          expect(request).toHaveBeenCalledTimes(3);
        } else {
          expect(text).toMatch(/无法确认/);
          expect(text).not.toMatch(/60%|https:/);
        }
        expect(turn.publicParts).toEqual([]);
      };
      await new Promise<void>((resolve, reject) =>
        access.run(
          { id: 'user' } as Partial<IUser>,
          () => {
            run().then(resolve, reject);
          },
          'Bearer synthetic',
        ),
      );
    },
  );
  test('does not invoke without a bound authenticated turn or for a mismatched server', async () => {
    const access = createEnterpriseAccess();
    const run = jest.fn();
    expect(access.prepareKnowledge([{ tools: ['ordinary'] }], [])).toBeUndefined();
    expect(() => access.beginKnowledge(knowledgeTool, identity)).toThrow();
    access.configure({ url: 'https://mt.example/access', mcpServers: { mt_knowledge: 'reader' } });
    access.run(
      { id: 'user' },
      () => {
        access.prepareKnowledge([{ toolRegistry: new Set([knowledgeTool]) }], [], portal);
        expect(() =>
          access.beginKnowledge(knowledgeTool, { ...identity, url: 'https://other.example' }),
        ).toThrow();
        run();
      },
      'Bearer synthetic',
    );
    expect(run).toHaveBeenCalledTimes(1);
  });
  test('protocol error is never evidence even if its text looks like a receipt', async () => {
    const f = fixture();
    jest.spyOn(enterpriseAccess, 'beginKnowledge').mockImplementation(() => f.turn.begin(true));
    jest.spyOn(enterpriseAccess, 'assertTool').mockResolvedValue(undefined);
    jest.spyOn(enterpriseAccess, 'assertResult').mockResolvedValue(undefined);
    const output = markMCPToolResultError(
      formatToolContent({ content: [{ type: 'text', text: payload() }] }, 'openai'),
      true,
    );
    const probe = createMCPStructuredTool(
      async () => output,
      {
        name: knowledgeTool,
        description: 'test',
        schema: z.object({}),
        responseFormat: 'content_and_artifact',
      },
      identity,
    );
    await expect(
      probe.invoke({ name: knowledgeTool, args: {}, id: 'call', type: 'tool_call' }),
    ).rejects.toThrow('Knowledge lookup unavailable');
    expect(await f.seal()).not.toContain(main);
  });
});

describe('quotation, independent paragraph and conservative fallback', () => {
  test('quotes overlapping context once in original order and retains conditions', async () => {
    const a = '图书管理员应当登记借阅。';
    const b = '图书管理员应当检查归还记录。';
    const source = a + b + '仅在工作日办理。';
    const f = fixture(b + ' [E01]\n' + a + ' [E01]', source);
    f.accept();
    const answer = await f.seal('图书管理员有哪些职责？');
    expect(answer).toContain(source);
    expect(answer.split(portal + path + ')')).toHaveLength(2);
  });
  test('offers ready-to-copy lines but verifies against the untouched source', async () => {
    const line = '图书借阅应当先登记。';
    const source = line + '逾期时不能续借。\n\n保留　凭据。';
    const f = fixture(line + ' [E01]', source);
    const result = JSON.parse(f.turn.begin(true)(payload([{ ...record, text: source }])));
    expect(result.items[0].text).toBe(
      line + ' [E01]\n逾期时不能续借。 [E01]\n\n保留　凭据。 [E01]',
    );
    const answer = await f.seal('图书借阅有哪些要求？');
    expect(answer).toContain('逾期时不能续借。');
    expect(answer).toContain(portal + path);
  });
  test('preserves only a supported main answer alongside unknown supplements', async () => {
    const f = fixture(
      main + ' [E01]\n擅自改动上限。\n补充 [E09]\n[假链接](https://untrusted.example)',
    );
    f.accept();
    const answer = await f.seal();
    expect(answer).toContain(main);
    expect(answer).toContain('无法确认其余');
    expect(answer).not.toMatch(/擅自|untrusted|仓库|early|private|摘引/);
    expect(f.read).toHaveBeenCalledTimes(1);
    expect(await f.seal()).not.toContain(main);
  });
  test.each([
    '机房湿度上限为 6%。 [E01]',
    main + ' [E02]',
    main + ' [E01][E02]',
    main + ' [E1]',
    main + ' [E01](https://fake.example)',
    '湿度上限为 60%。 [E01]',
    '仓库温度上限为 28 °C。 [E01]',
  ])('rejects unsupported, malformed or unrelated lines: %s', async (draft) => {
    const f = fixture(draft);
    f.accept();
    expect(await f.seal()).toMatch(/^当前资料无法/);
    expect(f.read).not.toHaveBeenCalled();
  });
  test('recovers matching source context including full-width spaces and exceptions', async () => {
    const anchor = '操作员可打开护罩。';
    const text = '安全须知\r\n\r\n仅当　警示灯熄灭后。\r\n\r\n' + anchor + '\r\n\r\n检修期间除外。';
    expect(checkClaim(anchor, [text])).toBe(false);
    const f = fixture('操作员可打开护罩 [E01]', text);
    f.accept();
    const answer = await f.seal('操作员可打开护罩吗？');
    expect(answer).toContain('原文摘引');
    expect(answer).toContain(
      '仅当　警示灯熄灭后。\r\n\r\n**操作员可打开护罩。**\r\n\r\n检修期间除外。',
    );
    expect(answer).toContain(portal + path);
  });
  test('rejects arbitrary fragments, joined lines, repeated anchors and multiple sources', () => {
    const anchor = '允许调试。';
    for (const evidence of [
      ['断电前不允许调试。'],
      ['允许调\n试。'],
      [anchor + '\n' + anchor],
      [anchor, anchor],
    ])
      expect(locateExcerpt(anchor, evidence)).toBeUndefined();
    expect(locateExcerpt('容量为 12 L。', ['容量为 1　2 L。'])).toBeUndefined();
    expect(checkClaim('检修员负责复核。', ['检修员负责复核。\n\n检修员负责登记。'])).toBe(false);
  });
  test('does not confuse a changed condition or dropped exception with an excerpt', async () => {
    const f = fixture('操作员可打开护罩。 [E01]', '停机后操作员可打开护罩，检修时除外。');
    f.accept();
    expect(await f.seal('操作员可打开护罩吗？')).not.toContain('操作员');
  });
  test('does not trust model, stale history, or a failed prior attempt', async () => {
    expect(isKnowledgeHistory({ content: [{ type: 'text', text: main + ' [E01]' }] })).toBe(true);
    expect(isKnowledgeHistory({ text: 'ordinary' })).toBe(false);
    expect(isKnowledgeHistory({ text: main + ' [E01]', isCreatedByUser: true })).toBe(false);
    for (const scenario of [
      'missing',
      'failed',
      'interrupted',
      'resume',
      'revoked',
      'snapshot',
      'login',
    ]) {
      const f = fixture(undefined, block, scenario === 'resume');
      if (scenario === 'failed') f.turn.begin(true);
      if (scenario !== 'missing') f.accept();
      if (scenario === 'revoked') f.authorize.mockRejectedValue(new Error('revoked'));
      if (scenario === 'snapshot') f.read.mockResolvedValue(page('新版本'));
      if (scenario === 'login') f.read.mockResolvedValue('<main>login</main>');
      expect(await f.seal(question, scenario === 'interrupted')).not.toMatch(/60%|https:/);
    }
  });
  test('deduplicates stable links and omits unconfirmed figures', async () => {
    const f = fixture();
    f.read.mockResolvedValue(page(block, '/pages/9?figure=5'));
    f.accept();
    const result = JSON.parse(
      f.turn.begin(true)(
        payload([
          record,
          {
            ...record,
            citation_url: portal + '/api/v1/knowledge/citations/doc-two/view-2/8',
            figures: [],
          },
        ]),
      ),
    );
    expect(result.items.map((item: { id: string }) => item.id)).toEqual(['E01', 'E02']);
    expect(await f.seal()).not.toContain('/pages/');
  });
  test('rejects conflicting, forged, truncated and cross-document links before delivery', async () => {
    for (const item of [
      { ...record, text: '冲突' },
      { ...record, chunk_ordinal: 3 },
      { ...record, citation_url: 'https://fake.example' + path },
      { ...record, citation_url: portal + path + '?x=1' },
      { ...record, figures: [{ image_url: portal + '/other' }] },
    ]) {
      const f = fixture();
      f.accept();
      expect(() => f.turn.begin(true)(payload([item]))).toThrow();
      expect(await f.seal()).not.toContain(main);
    }
  });
  test('distinguishes an empty receipt and normal text without a tool', async () => {
    const f = fixture();
    f.turn.begin(true)(payload([]));
    expect(await f.seal()).toContain('未命中');
    const normal = new KnowledgeTurn(
      [{ type: 'text', text: 'hello' }],
      portal,
      jest.fn(),
      jest.fn(),
    );
    const result = { text: '', content: [{ type: 'file', text: 'file' }] };
    await normal.seal(result, { interrupted: false });
    expect(result.content[0].text).toBe('hello');
  });
});

describe('receipt-specific links', () => {
  const group = 'ab'.repeat(32);
  const proof = 'bc'.repeat(32);
  const graph = { proof, review: 'approved' };
  function located(letter: string, ordinal = 8) {
    const url = portal + path.replace('view-2/8', 'r1-' + letter.repeat(32) + '/' + ordinal);
    return {
      ...record,
      citation_url: url,
      chunk_ordinal: ordinal,
      citation_group: group,
      figures: [{ image_url: url + picture + '&uid=user&exp=123&sig=' + 'a'.repeat(32) }],
    };
  }
  const first = located('a');
  const second = located('b');
  const firstPath = first.citation_url.slice(portal.length);
  const secondPath = second.citation_url.slice(portal.length);

  test.each([true, false])(
    'retains one id and the ordinary URL (graph first: %s)',
    async (graphFirst) => {
      const f = fixture();
      const send = (item: typeof first) => {
        const raw = f.turn.begin(true)(payload([item]));
        expect(raw).not.toMatch(/citation_group|r1-|https:|proof/);
        expect(raw).not.toContain(group);
        expect(JSON.parse(raw).items).toEqual([expect.objectContaining({ id: 'E01' })]);
      };
      const linked = { ...first, graph, figures: [] };
      send(graphFirst ? linked : second);
      send(graphFirst ? second : linked);
      f.read.mockResolvedValue(page().replaceAll(path, secondPath));
      const answer = await f.seal();
      expect(f.read).toHaveBeenCalledTimes(1);
      expect(f.read).toHaveBeenCalledWith(secondPath, undefined, undefined);
      expect(answer).toContain(second.citation_url + picture);
      expect(answer).not.toContain(firstPath);
      expect(answer).not.toContain(group);
    },
  );

  test('replaces the URL and proof together and only retries the verified dual hit', async () => {
    const f = fixture();
    f.turn.begin(true)(payload([{ ...first, graph }]));
    const next = { ...graph, proof: 'd'.repeat(64) };
    f.turn.begin(true)(payload([{ ...second, graph: next, graph_base: true }]));
    f.read
      .mockRejectedValueOnce(new Error('withdrawn'))
      .mockResolvedValue(page().replaceAll(path, secondPath));
    expect(await f.seal()).toContain(second.citation_url);
    expect(f.read.mock.calls).toEqual([
      [secondPath, undefined, next.proof],
      [secondPath, undefined, undefined],
    ]);
  });

  test('uses only card URLs accepted in the same receipt, even for a duplicate block', async () => {
    const verify = jest.fn(async () => true);
    const read = jest.fn(async () => page().replaceAll(path, firstPath));
    const turn = new KnowledgeTurn(
      [{ type: 'text', text: main + ' [E01]' }],
      portal,
      read,
      jest.fn(),
      false,
      verify,
    );
    turn.begin(true)(payload([first]));
    const cards = [first, second].map((item, i) => ({
      base_id: 'base',
      kind: 'attributes',
      review: 'approved',
      attributes: [
        { key: 'k', value: 'v', page: 2, review: 'approved', citation_url: item.citation_url },
      ],
      card_proof: String(i).repeat(64),
      verify_payload: { i },
    }));
    turn.begin(true)(JSON.stringify({ count: 1, items: [second], graph_cards: cards }));
    const out = reply();
    await turn.seal(out, { interrupted: false, question });
    expect(verify.mock.calls).toEqual([['base', { i: 1 }, '1'.repeat(64), undefined]]);
    expect(out.content[0].text).toContain(first.citation_url);
    expect(out.content[0].text).toContain('"citation_url":"' + second.citation_url + '"');
  });

  test('rejects invalid groups, conflicting content and changing locator coordinates', async () => {
    for (const item of [
      { ...first, citation_group: undefined },
      { ...record, citation_group: group },
      { ...first, citation_group: group.toUpperCase() },
      { ...second, citation_group: 'hello' },
      { ...first, citation_group: 'c'.repeat(64) },
      { ...second, text: 'changed' },
      { ...second, title: 'changed' },
      { ...second, figures: [] },
      { ...second, figures: first.figures },
      { ...second, citation_url: second.citation_url.replace('doc-one', 'another'), figures: [] },
      located('a', 9),
    ]) {
      const f = fixture();
      f.turn.begin(true)(payload([first]));
      expect(() => f.turn.begin(true)(payload([item]))).toThrow();
      expect(await f.seal()).not.toContain(main);
    }
  });

  test.each([true, false])(
    'only follows adjacent blocks from one snapshot (same: %s)',
    async (same) => {
      const guide = '按下表执行。';
      const table = '| 甲库 | 早班 |\n| 乙库 | 晚班 |';
      const items = [
        { ...located('a', 1), text: guide },
        { ...located('b', 2), text: table, citation_group: same ? group : 'c'.repeat(64) },
      ];
      const read = jest.fn(async (url: string) => {
        const item = items.find((entry) => entry.citation_url === portal + url)!;
        return page(item.text)
          .replaceAll(path, url)
          .replace('分块 8', '分块 ' + item.chunk_ordinal);
      });
      const turn = new KnowledgeTurn(
        [{ type: 'text', text: guide + ' [E01]\n| 甲库 | 早班 | [E02]' }],
        portal,
        read,
        jest.fn(),
      );
      turn.begin(true)(payload(items));
      const out = reply();
      await turn.seal(out, {
        interrupted: false,
        question: '甲库和乙库能否同时开放？各自安排是什么？',
      });
      expect(out.content[0].text.includes(guide)).toBe(same);
      expect(out.content[0].text).toContain(items[1].citation_url);
      expect(read).toHaveBeenCalledTimes(same ? 2 : 1);
    },
  );
});

describe('delivery boundaries', () => {
  test.each(['Manual.pdf', '安装V2.pdf'])('accepts a verified file title %s', async (title) => {
    const f = fixture();
    f.turn.begin(true)(payload([{ ...record, title }]));
    f.read.mockResolvedValue(page().replace('操作手册', title));
    expect(await f.seal()).toContain(title + ' · 第8块');
  });
  test.each([
    ' [E01](https://fake.example)',
    ' [E01] (https://fake.example)',
    ' [E01] https://fake.example',
    ' [E01](/api/v1/knowledge/citations/d/s/1)',
  ])('does not repair model links %s', async (suffix) => {
    const f = fixture(main + suffix);
    f.accept();
    expect(await f.seal()).not.toContain(main);
    expect(f.read).not.toHaveBeenCalled();
  });
  test.each([
    '新政策已取消旧规则。',
    '2024 年起改为一台。',
    '原条款已废止。',
    '自新标准生效之日起以新标准为准。',
  ])('does not highlight a superseded rule: %s', async (correction) => {
    const base = '借用人可领取两台设备。';
    const original = base + '\n\n请查阅索引。\n\n' + correction;
    const f = fixture(base + ' [E01]', original);
    f.accept();
    const result = await f.seal('借用人可领取几台设备？');
    expect(result).toContain(original);
    expect(result).toContain('原文摘引');
    expect(result).not.toContain('**');
  });
  test.each([
    '无需登记工号。 [E01]',
    ' [E01]无需登记工号。 [E01]',
    ' [E01]无需登记工号。',
    ' [E01]\n无需登记工号。 [E01]',
  ])('retains only a supported leading answer in mixed replies %s', async (tail) => {
    const base = '仅在验收合格后，借用人可领取两台设备，封存期除外。';
    for (const original of [
      base,
      '办理流程\n\n' + base,
      '办理流程\n\n' + base + '\n\n限制见附件。',
    ]) {
      const f = fixture(base + tail, original);
      f.accept();
      const result = await f.seal('借用人可领取几台设备？');
      expect(result).toContain(base);
      expect(result).not.toContain('工号');
      expect(result).toContain('无法确认其余');
      expect(result.includes('原文摘引')).toBe(original !== base);
    }
  });
  test('answers requiring a number cannot be satisfied by a qualitative statement', async () => {
    const text = '机房温度应保持稳定。';
    const f = fixture(text + ' [E01]', text);
    f.accept();
    const result = await f.seal('机房温度是多少？');
    expect(result).toContain('原文摘引');
    expect(result).toContain('无法确认');
    expect(result).toContain(portal + path);
  });
  test('does not split signs, negations or decimals across line breaks', () => {
    for (const prefix of ['不', '未', '严禁', '不得', '+', '-', '2']) {
      expect(locateExcerpt('3台设备。', [prefix + '\n3台设备。'])).toBeUndefined();
    }
    expect(locateExcerpt('2台设备。', ['2台设备。另2台设备。'])).toBeUndefined();
  });
  test('restores only ordinary server-side segments, retaining files, tools and errors', async () => {
    const parts = [
      { type: 'tool_call', tool_call: { name: 'calendar', output: 'event' } },
      { type: 'image_url', image_url: { url: 'https://images.example/1' } },
      { type: 'file', file_id: 'file-id' },
    ];
    const ordinary = new KnowledgeTurn(parts, portal, jest.fn(), jest.fn());
    const segment = JSON.parse(JSON.stringify(ordinary.pause()));
    expect(segment.ordinary).toBe(true);
    const resumedParts: typeof parts = [];
    const restored = new KnowledgeTurn(resumedParts, portal, jest.fn(), jest.fn(), true);
    expect(restored.restore(segment, segment.parts)).toBe(true);
    const result = { text: '', content: [{ type: 'error', error: 'original' }] };
    await restored.seal(result, { interrupted: true });
    expect(result.content).toEqual([...parts, { type: 'error', error: 'original' }]);
    const simple = { text: 'non-streaming answer' };
    const normal = new KnowledgeTurn([], portal, jest.fn(), jest.fn());
    await normal.seal(simple, { interrupted: false });
    expect(simple).toEqual({ text: 'non-streaming answer' });
  });
  test('refuses missing, used or tainted prior segments, even with ordinary-looking text', async () => {
    const f = fixture();
    f.accept();
    expect(f.turn.pause()).toEqual({ ordinary: false });
    for (const prev of [
      undefined,
      f.turn.pause(),
      { ordinary: true, parts: [{ type: 'tool_call', tool_call: { name: knowledgeTool } }] },
    ]) {
      const resumed = new KnowledgeTurn(
        [{ type: 'text', text: 'private' }],
        portal,
        jest.fn(),
        jest.fn(),
        true,
      );
      expect(resumed.restore(prev, [])).toBe(false);
      const result = reply();
      await resumed.seal(result, { interrupted: false });
      expect(result.content[0].text).toContain('无法确认');
    }
  });
});

test('rechecks once per selected path and never reassigns a different source to an old ID', async () => {
  const second = path.replace('doc-one', 'doc-two');
  const read = jest.fn(async (p: string) => page(main).replaceAll(path, p));
  const turn = new KnowledgeTurn(
    [{ type: 'text', text: main + ' [E02]\n' + main + ' [E02]' }],
    portal,
    read,
    jest.fn(),
  );
  const receive = turn.begin(true);
  receive(payload([{ ...record, text: '不同材料。' }]));
  expect(() => receive(payload())).toThrow();
  const more = turn.begin(true)(
    payload([{ ...record, citation_url: portal + second, figures: [], text: main }]),
  );
  expect(more).toContain('E02');
  const result = reply();
  await turn.seal(result, { question, interrupted: false });
  expect(result.content[0].text).toContain(portal + second);
  expect(result.content[0].text).not.toContain(path);
  expect(read).toHaveBeenCalledTimes(1);
});

test('a cancellation during the last permission check discards the selected material', async () => {
  const controller = new AbortController();
  const turn = new KnowledgeTurn(
    [{ type: 'text', text: main + ' [E01]' }],
    portal,
    async () => page(),
    async () => controller.abort(),
  );
  turn.begin(true)(payload());
  const result = reply();
  await turn.seal(result, { question, interrupted: false, signal: controller.signal });
  expect(result.content[0].text).not.toContain('60%');
});

describe('multi-part knowledge replies', () => {
  const first = '仓库温度上限为 28 °C。';
  const both = first + ' [E01]\n' + main + ' [E01]';
  const questions = '机房湿度上限是多少？仓库温度上限是多少？';
  test.each([questions, '请问机房湿度上限、仓库温度上限分别是多少？'])(
    'answers independent fields in question order with a source per point: %s',
    async (query) => {
      const f = fixture(both);
      f.accept();
      const answer = await f.seal(query);
      expect(answer).toContain('逐项回答');
      expect(answer).toContain(main + ' [E01');
      expect(answer).toContain(first + ' [E01');
      expect(answer.indexOf(main)).toBeLessThan(answer.indexOf(first));
      expect(answer).not.toMatch(/摘引|无法确认/);
      expect(f.read).toHaveBeenCalledTimes(1);
    },
  );

  test('shows missing points even when the draft is silent or cites the wrong field', async () => {
    for (const draft of [main + ' [E01]', main + ' [E01]\n' + first + ' [E09]']) {
      const f = fixture(draft);
      f.accept();
      const answer = await f.seal(questions);
      expect(answer).toContain(main + ' [E01');
      expect(answer).toMatch(/第 2 项.*无法确认/);
      expect(answer).not.toMatch(/逐项回答|28 °C/);
    }
  });

  test('one excerpt can cover several points without dropping context or claiming an answer', async () => {
    const text = '仅在试运行期间适用。' + first + main + '检修时除外。见图 5。';
    const f = fixture(both, text);
    f.accept();
    const answer = await f.seal(questions);
    expect(answer).toContain('原文摘引');
    expect(answer).toContain(text);
    expect(answer).toContain('图中内容');
    expect(answer.split(portal + path + ')')).toHaveLength(2);
    expect(answer).not.toContain('逐项回答');
  });
});

describe.each(['automatic', 'manual'])('multi-source delivery via %s MCP', (mode) => {
  const endpoint = 'http://internal.example/api/v1/integrations/librechat/knowledge/mcp';
  const second = path.replace('doc-one', 'doc-two');
  const west = '西区的存放上限为 58 件。';
  const east = '东区的存放上限为 40 件。';
  const query = '东区与西区的存放上限分别是多少？';
  const settings = {
    url: 'https://mt.example/access',
    mcpServers: { mt_knowledge: 'reader' },
    autoMcp: {
      model: 'deepseek',
      timeoutMs: 1000,
      maxServers: 2,
      maxTools: 12,
      maxCalls: 1,
      durationMs: 90000,
      maxSchemaBytes: 32000,
      cards: {
        mt_knowledge: {
          description: 'Knowledge',
          revision: '1',
          readOnly: true as const,
          tools: { [knowledgeTool]: schemaHash({}) },
        },
      },
    },
  };
  test.each(['ok', 'denied', 'revoked', 'changed', 'unavailable'])(
    'revalidates the entire selection: %s',
    async (scenario) => {
      mockCommercialAdmission();
      let granted = scenario !== 'denied';
      const request = jest.fn(async (url: string, options: RequestInit) => {
        expect(options.redirect).toBe('error');
        expect(new Headers(options.headers).get('Authorization')).toBe('Bearer synthetic');
        if (url.endsWith('/v1/chat/completions')) {
          return Response.json({
            choices: [{ message: { content: '{"servers":["mt_knowledge"]}' } }],
          });
        }
        if (url === settings.url) return Response.json({ resource_ids: granted ? ['reader'] : [] });
        const other = url === 'https://mt.example' + second;
        if (!other) expect(url).toBe('https://mt.example' + path);
        if (other && scenario === 'unavailable') throw new Error('private details');
        if (scenario === 'revoked') granted = false;
        const current = scenario === 'changed' ? '新版' : east;
        const text = other ? current : west;
        return new Response(page(text).replaceAll(path, other ? second : path), {
          headers: { 'Content-Type': 'text/html' },
        });
      });
      const access = createEnterpriseAccess(request);
      access.loadConfig({
        enterpriseAccess: settings,
        mcpServers: { mt_knowledge: { url: endpoint } },
      });
      jest.spyOn(enterpriseAccess, 'beginKnowledge').mockImplementation(access.beginKnowledge);
      jest.spyOn(enterpriseAccess, 'assertTool').mockImplementation(access.assertTool);
      jest.spyOn(enterpriseAccess, 'assertResult').mockImplementation(access.assertResult);
      jest.spyOn(enterpriseAccess, 'executionSignal').mockImplementation(access.executionSignal);
      const invoke = jest.fn(async () =>
        formatToolContent(
          {
            content: [
              {
                type: 'text',
                text: payload([
                  { ...record, text: west },
                  { ...record, text: east, citation_url: portal + second, figures: [] },
                ]),
              },
            ],
          },
          'openai',
        ),
      );
      const tool = createMCPStructuredTool(
        invoke,
        {
          name: knowledgeTool,
          description: '',
          schema: z.object({}),
          responseFormat: 'content_and_artifact',
        },
        { ...identity, url: endpoint },
      );
      const run = async () => {
        if (mode === 'automatic') {
          const plan = await access.automatic(query, async () => ['mt_knowledge']);
          if (scenario === 'denied') expect(plan.tools.size).toBe(0);
          else assertAutomaticDefinitions(plan, [{ name: knowledgeTool, parameters: {} }]);
        }
        const turn = access.prepareKnowledge(
          [{ tools: [knowledgeTool] }],
          [{ type: 'text', text: west + ' [E01]\n' + east + ' [E02]' }],
          portal,
        )!;
        const call = tool.invoke({ name: knowledgeTool, args: {}, id: 'read', type: 'tool_call' });
        if (scenario === 'denied') {
          await expect(call).rejects.toThrow();
          expect(invoke).not.toHaveBeenCalled();
        } else {
          const result = await call;
          expect(result.content).toContain('E02');
          expect(result.content).not.toMatch(/sig=|https:/);
        }
        const response = reply();
        await turn.seal(response, { question: query, interrupted: false });
        const answer = response.content[0].text;
        expect(turn.publicParts).toEqual([]);
        if (scenario !== 'ok') {
          expect(answer).toContain('未能核实');
          expect(answer).not.toMatch(/private|东区|西区|https:|操作手册/);
          return;
        }
        expect(answer).toContain('逐项回答');
        expect(answer).toContain(east + ' [E02 · 操作手册 · 第8块](' + portal + second + ')');
        expect(answer).toContain(west + ' [E01 · 操作手册 · 第8块](' + portal + path + ')');
        expect(answer.indexOf(east)).toBeLessThan(answer.indexOf(west));
        expect(answer).not.toMatch(/摘引|无法确认|sig=|18 件/);
        expect(request.mock.calls.filter(([url]) => url.includes('citations'))).toHaveLength(2);
      };
      await new Promise<void>((resolve, reject) =>
        access.run(
          { id: 'user' },
          () => {
            run().then(resolve, reject);
          },
          'Bearer synthetic',
        ),
      );
    },
  );
  test.each([
    'approved',
    'unreviewed',
    'missing',
    'mismatch',
    'withdrawn',
    'stale-title',
    'stale-body',
    'timeout',
    'revoked',
    'base-failed',
    'abort',
  ])('seals an optional graph citation with a same-identity GET: %s', async (scenario) => {
    mockCommercialAdmission();
    const proof = 'ac'.repeat(32);
    const controller = new AbortController();
    let granted = true;
    const reads: [string, string | null][] = [];
    const request = jest.fn(async (url: string, options: RequestInit) => {
      if (url.endsWith('/v1/chat/completions')) {
        return Response.json({
          choices: [{ message: { content: '{"servers":["mt_knowledge"]}' } }],
        });
      }
      if (url === settings.url) return Response.json({ resource_ids: granted ? ['reader'] : [] });
      reads.push([url, new Headers(options.headers).get('X-MT-Graph-Proof')]);
      const other = url.endsWith(second);
      const headers = new Headers({ 'Content-Type': 'text/html' });
      if (other) {
        if (scenario === 'timeout') throw new DOMException('late', 'TimeoutError');
        if (scenario === 'abort') controller.abort();
        if (scenario === 'revoked') granted = false;
        if (scenario !== 'missing') {
          headers.set('X-MT-Graph-Verified', scenario === 'mismatch' ? proof + '0' : proof);
        }
      }
      const html = other ? page(east).replaceAll(path, second) : page(west);
      const body = other && scenario === 'stale-title' ? html.replace('操作手册', '新版') : html;
      return new Response(other && scenario === 'stale-body' ? page('新版') : body, {
        headers,
        status: (other ? scenario === 'withdrawn' : scenario === 'base-failed') ? 404 : 200,
      });
    });
    const access = createEnterpriseAccess(request);
    access.loadConfig({
      enterpriseAccess: settings,
      mcpServers: { mt_knowledge: { url: endpoint } },
    });
    const execute = async () => {
      if (mode === 'automatic') await access.automatic(query, async () => ['mt_knowledge']);
      const parts = [{ type: 'text', text: west + ' [E01]\n' + east + ' [E02]' }];
      const turn = access.prepareKnowledge([{ tools: [knowledgeTool] }], parts, portal)!;
      const accept = access.beginKnowledge(knowledgeTool, { ...identity, url: endpoint })!;
      const graph = { proof, review: scenario === 'unreviewed' ? 'unreviewed' : 'approved' };
      const item = { ...record, text: east, citation_url: portal + second, figures: [], graph };
      const model = accept(payload([{ ...record, text: west }, item]));
      expect(model).not.toMatch(/proof|citation_url|sig=|https:/);
      expect(model).not.toContain(proof);
      expect(model).toContain('图谱关联');
      const response = reply();
      await turn.seal(response, { question: query, interrupted: false, signal: controller.signal });
      expect(reads).toEqual(
        expect.arrayContaining([
          ['https://mt.example' + path, null],
          ['https://mt.example' + second, proof],
        ]),
      );
      expect(reads).toHaveLength(2);
      for (const [url, options] of request.mock.calls) {
        const headers = new Headers(options.headers);
        expect(headers.get('Authorization')).toBe('Bearer synthetic');
        expect(options.redirect).toBe('error');
        expect(url).not.toContain(proof);
        if (!url.endsWith(second)) expect(headers.has('X-MT-Graph-Proof')).toBe(false);
      }
      const answer = response.content[0].text;
      expect(answer).not.toContain(proof);
      expect(answer).not.toMatch(/X-MT-Graph|图中内容|新版/);
      if (['revoked', 'base-failed', 'abort'].includes(scenario)) {
        expect(answer).toContain('未能核实');
        expect(answer).not.toMatch(/西区|东区|图谱|https:/);
        return;
      }
      expect(answer).toContain(west + ' [E01 · 操作手册 · 第8块](' + portal + path + ')');
      if (scenario === 'approved' || scenario === 'unreviewed') {
        const label = scenario === 'approved' ? '已人工审核' : '未人工审核';
        expect(answer).toContain(
          east + ' [E02 · 操作手册 · 第8块 · 图谱关联 · ' + label + '](' + portal + second + ')',
        );
        expect(answer.includes('逐项回答')).toBe(scenario === 'approved');
        expect(answer.includes('第 1 项 · 原文摘引')).toBe(scenario === 'unreviewed');
      } else {
        expect(answer).toMatch(/第 1 项.*无法确认/);
        expect(answer).not.toMatch(/东区|E02|图谱|doc-two|逐项回答/);
      }
    };
    await new Promise<void>((resolve, reject) =>
      access.run({ id: 'user' }, () => execute().then(resolve, reject), 'Bearer synthetic'),
    );
  });
  test.each(['ok', 'title', 'body', 'denied', 'revoked', 'cancelled'])(
    'an in-place graph failure requires a second plain original: %s',
    async (scenario) => {
      mockCommercialAdmission();
      const controller = new AbortController();
      const headers: (string | null)[] = [];
      let granted = true;
      const access = createEnterpriseAccess(async (url, options) => {
        if (url.endsWith('/v1/chat/completions'))
          return Response.json({
            choices: [{ message: { content: '{"servers":["mt_knowledge"]}' } }],
          });
        if (url === settings.url) return Response.json({ resource_ids: granted ? ['reader'] : [] });
        const h = new Headers(options.headers);
        expect(h.get('Authorization')).toBe('Bearer synthetic');
        expect(url).toBe('https://mt.example' + path);
        const proof = h.get('X-MT-Graph-Proof');
        headers.push(proof);
        if (proof && scenario === 'cancelled') controller.abort();
        if (!proof && scenario === 'revoked') granted = false;
        let body = page();
        if (!proof && scenario === 'body') body = page('已换版。');
        if (!proof && scenario === 'title') body = body.replace('操作手册', '新版');
        return new Response(body, {
          status: !proof && scenario === 'denied' ? 403 : 200,
          headers: { 'Content-Type': 'text/html' },
        });
      });
      access.loadConfig({
        enterpriseAccess: settings,
        mcpServers: { mt_knowledge: { url: endpoint } },
      });
      const execute = async () => {
        if (mode === 'automatic') await access.automatic(question, async () => ['mt_knowledge']);
        const turn = access.prepareKnowledge(
          [{ tools: [knowledgeTool] }],
          [{ type: 'text', text: main + ' [E01]' }],
          portal,
        )!;
        const proof = 'e'.repeat(64);
        const item = { ...record, graph: { review: 'unreviewed', proof }, graph_base: true };
        const accept = access.beginKnowledge(knowledgeTool, { ...identity, url: endpoint })!;
        expect(accept(payload([item]))).not.toMatch(/graph_base|proof/);
        const response = reply();
        await turn.seal(response, { question, signal: controller.signal, interrupted: false });
        expect(headers).toEqual(scenario === 'cancelled' ? [proof] : [proof, null]);
        const answer = response.content[0].text;
        expect(answer).not.toMatch(/图谱|已人工审核|未人工审核|新版/);
        expect(answer.includes(main)).toBe(scenario === 'ok');
        expect(answer.includes(portal + path)).toBe(scenario === 'ok');
      };
      await new Promise<void>((resolve, reject) =>
        access.run({ id: 'user' }, () => execute().then(resolve, reject), 'Bearer synthetic'),
      );
    },
  );
});

describe('multi-part evidence boundaries', () => {
  const second = path.replace('doc-one', 'doc-two');
  const humidity = '机房湿度上限为 48%。';
  const other = '装配员负责核对清单。';
  const query = '机房湿度上限是多少？装配员负责什么？';
  async function deliver(a: string, b: string, draft: string, question = query) {
    const read = jest.fn(async (url: string) => page(url === second ? b : a).replaceAll(path, url));
    const turn = new KnowledgeTurn([{ type: 'text', text: draft }], portal, read, jest.fn());
    turn.begin(true)(
      payload([
        { ...record, text: a, figures: [] },
        { ...record, text: b, citation_url: portal + second, figures: [] },
      ]),
    );
    const response = reply();
    await turn.seal(response, { question, interrupted: false });
    return response.content[0].text;
  }
  test('expands explicit parallel fields within a longer question in the original order', async () => {
    const temp = '仓库温度上限为 28 °C。';
    const answer = await deliver(
      block,
      other,
      other + ' [E02]\n' + temp + ' [E01]\n' + main + ' [E01]',
      '机房湿度上限、仓库温度上限分别是多少？装配员负责什么？',
    );
    expect(answer).toContain('逐项回答');
    expect(answer.indexOf(main)).toBeLessThan(answer.indexOf(temp));
    expect(answer.indexOf(temp)).toBeLessThan(answer.indexOf(other));
    expect(answer).toContain('第 3 项');
  });

  test('a shared condition on a separate line prevents a context-free answer', async () => {
    const answer = await deliver(
      main,
      other,
      main + ' [E01]\n' + other + ' [E02]',
      '仅在试运行期间，\n' + query,
    );
    expect(answer).toContain('仅能提供原文摘引');
    expect(answer).not.toMatch(/逐项回答|可核实的回答/);
  });

  test('answers only independently checked sentences grouped under a shared ID', async () => {
    const original = main + '\n\n' + other;
    const f = fixture(other + main + ' [E01]', original);
    f.accept();
    const answer = await f.seal(query);
    expect(answer).toContain('逐项回答');
    expect(answer).toContain(main + ' [E01');
    expect(answer).toContain(other + ' [E01');
  });
  test('does not use two sources as a shared citation for unrelated statements', async () => {
    expect(await deliver(main, other, main + other + ' [E01][E02]')).toMatch(/^当前资料无法/);
  });
  test('marks distinct values as uncertain and cites both without choosing a winner', async () => {
    const answer = await deliver(main, humidity, main + ' [E01]\n' + humidity + ' [E02]');
    expect(answer).toContain('各来源记载不同');
    expect(answer).toContain(main + ' [E01');
    expect(answer).toContain(humidity + ' [E02');
    expect(answer).not.toContain('逐项回答');
  });
  test('an unselected conflicting receipt can block promotion but never supply an answer', async () => {
    const answer = await deliver(main, humidity, main + ' [E01]');
    expect(answer).toContain('仅能提供原文摘引');
    expect(answer).not.toMatch(/48%|E02|各来源记载不同/);
  });
  test('keeps missing values, unverified notes, and conflicting qualifications out of direct answers', async () => {
    const text = '机房湿度上限为待定。';
    const answer = await deliver(text, other, text + ' [E01]\n' + other + ' [E02]\n不用复查。');
    expect(answer).toContain('原文摘引');
    expect(answer).toContain(other + ' [E02');
    expect(answer).toContain('无法确认其余');
    expect(answer).not.toMatch(/逐项回答|不用复查/);
  });
  test('does not attribute a similar model to an unmatched point', async () => {
    const wrong = 'RX-12的机房湿度上限为 48%。';
    const answer = await deliver(
      wrong,
      other,
      wrong + ' [E01]\n' + other + ' [E02]',
      'RX-1的机房湿度上限是多少？装配员负责什么？',
    );
    expect(answer).toMatch(/第 1 项.*无法确认/);
    expect(answer).toContain(other);
    expect(answer).not.toMatch(/RX-12|E01|48%/);
  });
  test('keeps a correction and a conditional negative with their own verified sources', async () => {
    const correction = '自新标准生效之日起改为 50%。';
    const condition = '未授权时不得打开面板。';
    const answer = await deliver(
      main + correction,
      condition,
      main + ' [E01]\n' + condition + ' [E02]',
      '机房湿度上限是多少？能打开面板吗？',
    );
    expect(answer).toContain(main + correction + ' [E01');
    expect(answer).toContain(condition + ' [E02');
    expect(answer).not.toContain('逐项回答');
  });
  test('does not declare coverage for an overlong list or a partial draft', async () => {
    const draft = main + ' [E01]\n' + other + ' [E02]';
    const many = query + '备用件在哪里？'.repeat(20);
    expect(await deliver(main, other, draft, many)).not.toContain('逐项回答');
    const answer = await deliver(main, other, draft + '\n任意添加。');
    expect(answer).not.toMatch(/逐项回答|任意添加/);
    expect(answer).toContain('无法确认其余');
  });
});

describe('scope, conflicting mentions and ungrouped excerpts', () => {
  const job = '装配员负责核对清单。';
  const query = '机房湿度上限是多少？装配员负责什么？';
  const selected = [main, job];
  async function deliver(question: string, originals: string[], claims = originals) {
    const items = originals.map((text, i) => ({
      ...record,
      text,
      figures: [],
      citation_url: portal + path.replace('doc-one', 'doc-' + i),
    }));
    const draft = claims.map((claim, i) => claim + ' [E0' + (i + 1) + ']').join('\n');
    const read = jest.fn(async (url: string) => {
      const item = items.find((entry) => entry.citation_url === portal + url)!;
      return page(item.text).replaceAll(path, url);
    });
    const turn = new KnowledgeTurn([{ type: 'text', text: draft }], portal, read, jest.fn());
    turn.begin(true)(payload(items));
    const response = reply();
    await turn.seal(response, { question, interrupted: false });
    return response.content[0].text;
  }
  test.each([
    '机房的湿度上限不得超过 48%。',
    '机房的湿度上限为 48%。',
    '机房湿度 上限为 48%。',
    '机房　湿度上限为 48%。',
  ])(
    'blocks a definite value on another mention without normalizing the quote: %s',
    async (variant) => {
      const originals = [...selected, variant];
      const both = await deliver(query, originals);
      expect(both).toContain(variant + ' [E03');
      expect(both).toMatch(/第 1 项 · 原文摘引/);
      expect(both).toContain(job + ' [E02');
      const omitted = await deliver(query, originals, selected);
      expect(omitted).toMatch(/第 1 项 · 原文摘引/);
      expect(omitted).not.toMatch(/48%|E03|逐项回答/);
      const sameBlock = await deliver(query, [main + '\n\n' + variant, job], selected);
      expect(sameBlock).toMatch(/第 1 项 · 原文摘引/);
      const changed = await deliver(query, [variant, job], ['机房湿度上限为 48%。', job]);
      expect(changed).not.toContain('E01');
    },
  );
  test.each(['机房湿度不得超过 48%。', '机房的湿度不得超过 48%。'])(
    'does not drop a shorter qualification: %s',
    async (limit) => {
      const originals = [...selected, limit];
      const answer = await deliver(query, originals);
      expect(answer).toContain(limit + ' [E03');
      expect(answer).toMatch(/第 1 项 · 原文摘引/);
      expect(answer).not.toContain('逐项回答');
      const omitted = await deliver(query, originals, selected);
      expect(omitted).toMatch(/第 1 项 · 原文摘引/);
      expect(omitted).not.toMatch(/48%|E03|逐项回答/);
    },
  );

  test.each(['请仅依据冬季标准；' + query, query + '只看冬季', query + '请以当前条件为准'])(
    'requires explicit fields for every fragment: %s',
    async (question) => {
      const answer = await deliver(question, selected);
      expect(answer).toContain('仅能提供原文摘引');
      expect(answer).not.toMatch(/逐项回答|可核实的回答/);
    },
  );

  test('open questions cannot be used to introduce unrelated verified quotes', async () => {
    const question = '展板有哪些悬挂位置？需要哪些零件？';
    const answer = await deliver(question, selected);
    expect(answer).toMatch(/^当前资料无法/);
    const related = '展板可挂在墙面或横梁上。';
    const mixed = await deliver(question, [related, ...selected]);
    expect(mixed).toContain(related + ' [E01');
    expect(mixed).not.toMatch(/机房|装配员|E02|E03/);
  });

  test('an open second question must not admit a different model', async () => {
    const question = 'RX-1展板有哪些悬挂位置？需要哪些零件？';
    const answer = await deliver(question, ['RX-12展板可挂在墙面上。', 'RX-12需要支柱。']);
    expect(answer).toMatch(/^当前资料无法/);
  });

  test.each([
    '请附文档名、页码和可打开的出处。未记载时请明确说明。',
    '请给出条款或图表对应的引用。无法确认的部分请说明。',
    '只按现有材料回答，并列出原文链接。',
  ])('formatting is not a question or a reason to cite extraneous material: %s', async (format) => {
    const irrelevant = ['操作说明可查阅原文链接。', '此处可以打开文档名称目录。'];
    const single = await deliver('库房门牌上的字母代表哪个工区？' + format, irrelevant);
    expect(single).toMatch(/^当前资料无法/);
    const answer = await deliver(query + format, selected);
    expect(answer).toContain('逐项回答');
    expect(answer).toContain(main + ' [E01');
    expect(answer).toContain(job + ' [E02');
  });
  test('an output request with a substantive restriction blocks a complete answer', async () => {
    const answer = await deliver(query + '请依据夜间规则给出原文出处。', selected);
    expect(answer).not.toContain('逐项回答');
  });
  test('ordinary words shared with open questions cannot supply a topic', async () => {
    const answer = await deliver('请说明车辆有哪些保养方式？可以安装在哪里？', [
      '产品说明可以放在柜子中。',
      '操作人员可以打开手册。',
    ]);
    expect(answer).toMatch(/^当前资料无法/);
  });
  test('does not treat general verbs as a subject or a shared span for an open question', async () => {
    const answer = await deliver('请说明车辆有哪些保养方式？可以安装在哪里？', [
      '说明是通用字段。',
      '请说明电池容量。',
      '设备可以安装驱动。',
    ]);
    expect(answer).toMatch(/^当前资料无法/);
  });

  test('preserves open-question relevance even without repeating a brand in every line', async () => {
    const originals = ['进入设备间应刷卡。', '清理设备间必须断电。'];
    const answer = await deliver(
      'Atlas 700 的设备间入口在哪里？清理时应注意什么？请附上出处。',
      originals,
    );
    expect(answer).toContain(originals[0] + ' [E01');
    expect(answer).toContain(originals[1] + ' [E02');
    expect(answer).not.toContain('逐项回答');
  });
  const format = '请附文档名称、页码及可打开的原文。若无法确认请说明。';
  function expectPairedExcerpts(answer: string, originals: string[]) {
    expect(answer).toContain('仅能提供原文摘引');
    for (const i of [0, 1]) {
      const url = portal + path.replace('doc-one', 'doc-' + i);
      expect(answer).toContain(
        originals[i] + ' [E0' + (i + 1) + ' · 操作手册 · 第8块](' + url + ')',
      );
    }
    expect(answer).not.toContain(originals[2]);
    expect(answer).not.toMatch(/E03|逐项回答|可核实的回答/);
  }
  test('compares separately grounded objects including a short name and its exception', async () => {
    const originals = [
      '访客证可在服务台领取。',
      '工牌只在工作日办理，假日除外。',
      '普通说明可以补充。',
    ];
    const answer = await deliver(
      '工牌和访客证能在何时办理？分别有哪些领取条件？' + format,
      originals,
    );
    expect(answer).toContain('仅能提供原文摘引');
    expect(answer).toContain('**工牌 · 原文摘引**');
    expect(answer).toContain('**访客证 · 原文摘引**');
    expect(answer.indexOf(originals[1])).toBeLessThan(answer.indexOf(originals[0]));
    expectPairedExcerpts(answer, originals);
  });
  test('keeps a joint context together without assigning the exception to one object', async () => {
    const text = '主仓仅在白天开放。副仓夜间开放。节假日除外。';
    const f = fixture('主仓仅在白天开放。 [E01]\n副仓夜间开放。 [E01]', text);
    f.accept();
    const answer = await f.seal('主仓与副仓能否夜间开放？有哪些例外？');
    expect(answer).toContain('**主仓、副仓 · 原文摘引**');
    expect(answer).toContain(text);
    expect(answer.split(portal + path + ')')).toHaveLength(2);
    expect(answer).not.toContain('逐项回答');
  });

  test('recovers both actions for an explicit short subject without citing unrelated instructions', async () => {
    const originals = [
      '两侧泵阀应先断电。',
      '检修泵阀务必由专人操作。',
      '设备操作说明可以自行下载。',
    ];
    const answer = await deliver(
      '设备完成试运转，泵阀应先做什么？检修由谁操作？' + format,
      originals,
    );
    expectPairedExcerpts(answer, originals);
    expect(answer).not.toMatch(/第 \d+ 项/);
  });

  test('pairs numbered references with their literal legends and refuses a longer number', async () => {
    const originals = ['出水口（表中 5）', '进水口（表中 3）', '无关位置（表中 30）'];
    const answer = await deliver('表中 3 和 5 分别指什么？各自如何调节？' + format, originals);
    expect(answer).toContain('**表中 3 · 原文摘引**');
    expectPairedExcerpts(answer, originals);
    expect(answer.indexOf(originals[1])).toBeLessThan(answer.indexOf(originals[0]));
  });

  test('does not match a shared numeric prefix through the whole-question fallback', async () => {
    const answer = await deliver('步骤3与5能否互换？各自如何执行？', ['步骤30与50不能互换。']);
    expect(answer).toMatch(/^当前资料无法/);
  });
  test('keeps a common location separate from each listed role', async () => {
    const originals = ['复核人只核对金额。', '经办人登记单号。', '一般操作说明。'];
    const answer = await deliver(
      '登记表里经办人、复核人各核什么？各自交付什么？' + format,
      originals,
    );
    expect(answer).toContain('**经办人 · 原文摘引**');
    expect(answer).toContain('**复核人 · 原文摘引**');
    expect(answer.indexOf(originals[1])).toBeLessThan(answer.indexOf(originals[0]));
    expectPairedExcerpts(answer, originals);
    expect(answer).not.toMatch(/逐项回答|可核实的回答/);
  });

  test('does not read a title or a later sentence as a fact about an unrelated object', async () => {
    const answer = await deliver('工牌和访客证能否补发？各有什么限制？', [
      '工牌不允许补发。',
      '普通说明可以补充。',
    ]);
    expect(answer).toContain('工牌不允许补发。 [E01');
    expect(answer).not.toMatch(/E02|访客证 · 原文摘引|逐项回答/);
  });

  test('does not treat a shared restriction as another question', async () => {
    const answer = await deliver('仅限冬季；' + query, selected);
    expect(answer).toContain('仅能提供原文摘引');
    expect(answer).not.toMatch(/逐项回答|可核实的回答|第 3 项/);
  });
  test('does not match a suffix of a numeric identifier', async () => {
    const wrong = '123号' + main;
    const answer = await deliver('23号' + query, [wrong, job]);
    expect(answer).not.toMatch(/123号|E01/);
    expect(answer).toMatch(/第 1 项.*无法确认/);
  });
  test('does not treat a pending assignment as the person in charge', async () => {
    const answer = await deliver('负责人是谁？装配员负责什么？', ['负责人为待安排。', job]);
    expect(answer).toMatch(/第 1 项 · 原文摘引/);
    expect(answer).not.toContain('逐项回答');
  });
  test('retains verified lines for open questions without guessing a point from word overlap', async () => {
    const originals = ['展板可挂在墙面或横梁上。', '吊装展板应使用吊索。', '吊装时应保持水平。'];
    const answer = await deliver(
      '请查询企业知识库，展板有哪些悬挂位置？各位置需要哪些零件？吊装过程中有哪些共同要求？',
      originals,
    );
    expect(answer).toContain('仅能提供原文摘引');
    expect(answer).not.toMatch(/第 \d+ 项|逐项回答/);
    for (const [i, text] of originals.entries()) expect(answer).toContain(text + ' [E0' + (i + 1));
    const changed = await deliver('展板有哪些悬挂位置？需要哪些零件？', originals, [
      originals[0],
      '吊装展板无需吊索。',
      originals[2],
    ]);
    expect(changed).not.toMatch(/无需|E02/);
  });
});

describe('evidence inside an attributed passage', () => {
  const format = '请列出文档名和可打开的引用。无法确认请说明。';
  const table =
    '岗位安排如下。\n岗位 | 任务 | 时段\n领班 | 发钥匙 | 白天\n值班员 | 核对证件 | 夜间\n访客除外。';
  const duties = '轮班表里领班、值班员各做什么，各在什么时候上班？' + format;
  const link = ' [E01 · 操作手册 · 第8块](' + portal + path + ')';
  test('keeps verified table roles and exceptions together when only the lead line was cited', async () => {
    const f = fixture('岗位安排如下。 [E01]', table);
    f.accept();
    const answer = await f.seal(duties);
    expect(answer).toContain('**领班、值班员 · 原文摘引**');
    expect(answer).toContain(table.replaceAll('|', '\\|') + link);
    expect(answer).not.toMatch(/逐项回答|可核实的回答|\*\*岗位安排/);
    expect(f.read).toHaveBeenCalledTimes(1);
  });
  test.each(['岗位安排如上。', '岗位安排', '岗位安排如下。 [E02]'])(
    'does not recover a table from an unverified, partial or misattributed anchor %s',
    async (anchor) => {
      const f = fixture(anchor + ' [E01]', table);
      f.accept();
      expect(await f.seal(duties)).toMatch(/^当前资料无法/);
      expect(f.read).not.toHaveBeenCalled();
    },
  );
  test('never searches unrelated parts of the receipt to rescue an irrelevant anchor', async () => {
    const f = fixture('目录。 [E01]', '目录。第一章。第二章。第三章。领班管理钥匙。值班员登记。');
    f.accept();
    expect(await f.seal(duties)).toMatch(/^当前资料无法/);
    expect(f.read).not.toHaveBeenCalled();
  });
  test('keeps the conditions of an action with reordered terms but rejects general overlap', async () => {
    const lines = ['部分到货的批次暂缓验收。', '部分记录可以查阅。', '请确认部分说明。'];
    const query = '材料只到了一部分。先检查什么？可以按数量验收吗？' + format;
    for (const [i, line] of lines.entries()) {
      const f = fixture(line + ' [E01]', line);
      f.accept();
      const answer = await f.seal(query);
      if (i) expect(answer).toMatch(/^当前资料无法/);
      else {
        expect(answer).toContain(line + link);
        expect(answer).not.toMatch(/逐项回答|可核实的回答/);
      }
    }
  });
  test('recognizes two questions sharing a comma and a verb before or after its object', async () => {
    const header = '保管单位：档案室。使用权限：登记人员。';
    const f = fixture('保管单位：档案室。 [E01]', header);
    f.accept();
    const answer = await f.seal('文件由哪个单位保管，首页标的使用权限是什么？' + format);
    expect(answer).toContain('仅能提供原文摘引');
    expect(answer).toContain('保管单位：档案室。');
    expect(answer).toContain('使用权限：登记人员。');
    expect(answer).toContain(link);
    expect(answer).not.toContain('逐项回答');
  });
  test('does not borrow two scattered terms from unrelated lines or an incompatible identifier', async () => {
    for (const text of [
      '文件编号。部分申请待核。验收以后登记。',
      'RX-12只接收部分到货，暂缓验收。',
    ]) {
      const f = fixture(text + ' [E01]', text);
      f.accept();
      expect(await f.seal('RX-1只到了一部分。怎么办？能按数量验收吗？')).toMatch(/^当前资料无法/);
    }
  });
  const fields = '北门写有什么？南门写有什么？';
  const north = '北门写有蓝色字母 N。';
  const south = '南门写有红色字母 S。';
  const draft = south + ' [E01]\n' + north + ' [E01]';
  test('shows distinct selected whole sentences in one source with a link per field', async () => {
    const f = fixture(draft, north + south);
    f.accept();
    const answer = await f.seal(fields);
    expect(answer).toContain('仅能提供原文摘引');
    expect(answer).toContain('**第 1 项 · 原文摘引**（无法确认完整结论）\n\n' + north + link);
    expect(answer).toContain('**第 2 项 · 原文摘引**（无法确认完整结论）\n\n' + south + link);
    expect(answer.indexOf(north)).toBeLessThan(answer.indexOf(south));
    expect(answer).not.toMatch(/逐项回答|可核实的回答/);
    expect(f.read).toHaveBeenCalledTimes(1);
  });
  test('does not treat the adjacent unselected field as a selected answer', async () => {
    const f = fixture(north + ' [E01]', north + south);
    f.accept();
    const answer = await f.seal(fields);
    expect(answer).toMatch(/第 2 项.*无法确认/);
    expect(answer).not.toMatch(/第 2 项 · 原文摘引|逐项回答/);
  });
  test.each(['仅适用于演练。', '北门写有灰色字母 Q。', '修订后以现场为准。'])(
    'keeps the shared passage intact on a qualifier or conflict: %s',
    async (extra) => {
      const text = extra + north + south;
      const f = fixture(draft, text);
      f.accept();
      const answer = await f.seal(fields);
      expect(answer).toContain(text + link);
      expect(answer).not.toMatch(/逐项回答|第 2 项 · 原文摘引/);
    },
  );
});

describe('introductory fields and cross-referenced tables', () => {
  const question = '档案交接规程由哪个单位保管，第一页的使用权限是什么？';
  const metadata = '保管单位　档案室　使用权限　登记人员';
  const quote = '每日登记两次。';
  const prefix = (title: string) => title + '\n\n' + metadata + '\n\n**办理条件**\n\n';
  function prepare(
    texts: string[],
    draft: string,
    secondPath = path.replace('/8', '/2'),
    stale = false,
  ) {
    const items = texts.map((text, i) => ({
      ...record,
      text,
      figures: [],
      chunk_ordinal: i ? Number(secondPath.split('/').pop()) : 1,
      citation_url: portal + (i ? secondPath : path.replace('/8', '/1')),
    }));
    const read = jest.fn(async (url: string) => {
      const item = items.find((entry) => entry.citation_url === portal + url)!;
      return page(stale && item.chunk_ordinal === 1 ? '已失效。' : item.text)
        .replaceAll(path, url)
        .replace('分块 8', '分块 ' + item.chunk_ordinal);
    });
    const turn = new KnowledgeTurn([{ type: 'text', text: draft }], portal, read, jest.fn());
    turn.begin(true)(payload(items));
    const seal = async (q: string) => {
      const result = reply();
      await turn.seal(result, { question: q, interrupted: false });
      return result.content[0].text;
    };
    return { seal, read };
  }
  test('requires the named title and shows the contiguous front matter only on its own path', async () => {
    const right = prefix('档案交接、登记与调阅规程') + quote;
    const wrong = prefix('合同借阅规程') + quote;
    const draft = quote + ' [E01]\n' + quote + ' [E02]';
    const f = prepare(
      [right, wrong],
      draft,
      path.replace('doc-one', 'doc-two').replace('/8', '/1'),
    );
    const answer = await f.seal(question);
    expect(answer).toContain('档案交接、登记与调阅规程\n\n' + metadata);
    expect(answer).toContain(quote + ' [E01');
    expect(answer).not.toMatch(/E02|合同借阅|可核实的回答|逐项回答/);
    expect(f.read).toHaveBeenCalledTimes(1);
    const missing = await prepare(
      [right, wrong],
      quote + ' [E02]',
      path.replace('doc-one', 'doc-two').replace('/8', '/1'),
    ).seal(question);
    expect(missing).toMatch(/^当前资料无法/);
  });
  test('does not bridge a separate section or an altered anchor for an introductory answer', async () => {
    const first = prefix('档案交接规程');
    for (const [text, draft] of [
      [first + quote, '每日登记三次。'],
      [first + '正文。另一节。更多内容。' + quote, quote],
    ]) {
      const f = prepare([text], draft + ' [E01]');
      expect(await f.seal(question)).toMatch(/^当前资料无法/);
      expect(f.read).not.toHaveBeenCalled();
    }
  });
  const guide = '按下表执行。';
  const table = '| 甲库 | 早班 |\n| 乙库 | 晚班 |';
  const query = '甲库和乙库能否同时开放？各自安排是什么？';
  const draft = guide + ' [E01]\n| 甲库 | 早班 | [E02]';
  test('requires both selected originals for a forward reference and rechecks both URLs', async () => {
    const f = prepare([guide, table], draft);
    const answer = await f.seal(query);
    expect(answer).toContain(guide + ' [E01');
    expect(answer).toContain('早班');
    expect(answer).toContain('晚班');
    expect(answer).toContain(' [E02');
    expect(answer).not.toContain('逐项回答');
    expect(f.read).toHaveBeenCalledTimes(2);
    const stale = await prepare([guide, table], draft, undefined, true).seal(query);
    expect(stale).toContain('未能核实');
    expect(stale).not.toMatch(/甲库|早班|E02/);
  });
  test.each([
    [path.replace('view-2/8', 'view-3/2'), draft],
    [path.replace('doc-one/view-2/8', 'doc-two/view-2/2'), draft],
    [path.replace('/8', '/3'), draft],
    [path.replace('/8', '/2'), draft.replace(guide, '以新下表为准。')],
    [path.replace('/8', '/2'), '| 甲库 | 早班 | [E02]'],
  ])(
    'does not borrow an unselected, changed or non-adjacent introduction %s %s',
    async (url, input) => {
      const answer = await prepare([guide, table], input, url).seal(query);
      expect(answer).toContain(' [E02');
      expect(answer).not.toMatch(/E01|为准/);
    },
  );
  test('a requested object in a receipt cannot validate a table without a selected row', async () => {
    const f = prepare([guide, table], guide + ' [E01]');
    expect(await f.seal(query)).toMatch(/^当前资料无法/);
    expect(f.read).not.toHaveBeenCalled();
  });
  test('points to each selected sentence and preserves one shared context in a longer block', async () => {
    const first = '北门写有蓝色字母 N。',
      second = '南门写有红色字母 S。';
    const paragraph = first + second;
    const text = '库房标志\n\n' + paragraph + '\n\n进入前须登记。';
    const f = fixture(first + ' [E01]\n' + second + ' [E01]', text);
    f.accept();
    const answer = await f.seal('南门写有什么？北门写有什么？');
    expect(answer).toContain('**第 1 项 · 原文摘引**　见下文以“南门写有”开头的原句。 [E01');
    expect(answer).toContain('**第 2 项 · 原文摘引**　见下文以“北门写有”开头的原句。 [E01');
    expect(answer.split(paragraph)).toHaveLength(2);
    expect(answer).toContain('进入前须登记。');
    expect(answer).not.toMatch(/逐项回答|可核实的回答/);
    expect(f.read).toHaveBeenCalledTimes(1);
  });
});

describe('explicit title and table proximity', () => {
  test.each([
    ['《档案 保管规定》', '外地档案保管规定'],
    ['档案保管规定', '档案保管规定补充通知'],
    ['档案保管规定', '其他文件'],
    ['档案保管规定.pdf', '外地档案保管规定.pdf'],
    ['档案保管规定.DOCX', '档案保管规定补充通知.docx'],
    ['《档案 保管规定》.xlsx', '档案保管规定.pdf.docx'],
    ['档案保管规定.txt', '档案保管规定.unknown'],
  ])(
    'matches a quoted source title in full and never borrows a body mention from %s',
    async (right, wrong) => {
      const names = [right, wrong];
      const items = names.map((title, i) => ({
        ...record,
        title,
        figures: [],
        chunk_ordinal: 1,
        citation_url: portal + path.replace('doc-one/view-2/8', 'doc-' + i + '/rev/1'),
        text:
          title +
          '\n保管单位：' +
          (i ? '分部' : '总部') +
          '。\n' +
          (i ? '参见《档案保管规定》，使用权限：全部人员。' : '使用权限：内部人员。'),
      }));
      const read = jest.fn(async (url: string) => {
        const item = items.find((entry) => entry.citation_url === portal + url)!;
        return page(item.text)
          .replaceAll(path, url)
          .replace('分块 8', '分块 1')
          .replace('操作手册', item.title);
      });
      const draft = items
        .map(({ text }, i) => text.split('\n')[2] + ' [E0' + (i + 1) + ']')
        .join('\n');
      const turn = new KnowledgeTurn([{ type: 'text', text: draft }], portal, read, jest.fn());
      turn.begin(true)(payload(items));
      const r = reply();
      await turn.seal(r, {
        question: '请查询《档案保管规定》由哪个单位保管，首页标的使用权限是什么？',
        interrupted: false,
      });
      expect(r.content[0].text).toContain('内部人员。');
      expect(r.content[0].text).toContain('E01 · ' + right + ' · 第1块');
      expect(r.content[0].text).toContain('总部。');
      expect(r.content[0].text).not.toMatch(/分部|全部人员|E02/);
      expect(read).toHaveBeenCalledTimes(1);
    },
  );
  const table = '岗位 | 任务 | 时段\n领班 | 发钥匙 | 白天\n值班员 | 核对证件 | 夜间';
  const q = '轮班登记表里领班、值班员各做什么，各在什么时候上班？';
  const lead = '岗位安排如下。';
  test.each([
    ['索引。', '索引。甲章。乙章。丙章。\n' + lead + '\n' + table],
    ['索引。', '索引。\n' + table],
    ['无关条目。', table + '\n\n无关条目。'],
    [lead, lead + '\n' + table + '\n\n货品 | 规格 | 数量\n垫圈 | 大 | 8'],
    [lead, lead + '\n货品 | 规格 | 数量\n垫圈 | 大 | 8\n\n' + table],
  ])('a non-adjacent or ambiguous table cannot establish relevance: %s', async (claim, text) => {
    const f = fixture(claim + ' [E01]', text);
    f.accept();
    expect(await f.seal(q)).toMatch(/^当前资料无法/);
    expect(f.read).not.toHaveBeenCalled();
  });
  test('retains an immediately following table note only with the matching section and roles', async () => {
    const title = '第五节　轮班登记与审批';
    const note = '工作日有效。';
    const f = fixture(note + ' [E01]', title + '\n\n' + table + '\n\n' + note);
    f.accept();
    const answer = await f.seal(q);
    expect(answer).toContain('领班');
    expect(answer).toContain('核对证件');
    expect(answer).toContain(note + ' [E01');
    expect(answer).not.toContain('逐项回答');
  });
});

describe('graph evidence in a single turn', () => {
  const proof = 'ab'.repeat(32);
  const graph = { review: 'approved', proof };
  const linked = { ...record, graph };
  const other = {
    ...record,
    citation_url: portal + path.replace('doc-one', 'doc-two'),
    figures: [],
  };

  test.each([3, 4, 5, 6])(
    'keeps %i graph originals including an in-place hit without requiring a card',
    async (count) => {
      const additions = Array.from({ length: count - 1 }, (_, i) => ({
        ...other,
        citation_url: portal + path.replace('doc-one', 'extra-' + i),
        graph: { review: 'unreviewed', proof: 'c'.repeat(64) },
      }));
      const items = [other, { ...linked, graph_base: true }, ...additions];
      const f = fixture(main + ' [E02]');
      const raw = f.turn.begin(true)(payload(items));
      expect(raw).not.toMatch(/citation_url|graph_base|proof|graph_cards/);
      const model = JSON.parse(raw);
      expect(model.items).toHaveLength(count + 1);
      expect(model.items[0].relation).toBeUndefined();
      expect(model.items[1]).toMatchObject({ id: 'E02', relation: '图谱关联 · 已人工审核' });
      expect(model.items[count].relation).toBe('图谱关联 · 未人工审核');
      expect(await f.seal()).toContain('[E02 · 操作手册 · 第8块 · 图谱关联 · 已人工审核]');
      expect(f.read).toHaveBeenCalledWith(path, undefined, proof);
    },
  );

  test('rejects more than six graph originals without interpreting them as ordinary hits', () => {
    const additions = Array.from({ length: 7 }, (_, i) => ({
      ...linked,
      figures: [],
      citation_url: portal + path.replace('doc-one', 'extra-' + i),
    }));
    const result = JSON.parse(fixture().turn.begin(true)(payload([other, ...additions])));
    expect(result.items).toHaveLength(1);
    expect(result.items[0].relation).toBeUndefined();
  });

  test('accepts ten base originals and two distinct supplements without losing a base id', async () => {
    const bases = Array.from({ length: 10 }, (_, i) => ({
      ...record,
      figures: [],
      citation_url: portal + path.replace('doc-one', 'base-' + i),
    }));
    const second = { ...other, graph: { review: 'unreviewed', proof: 'c'.repeat(64) } };
    const f = fixture(main + ' [E11]');
    const model = JSON.parse(f.turn.begin(true)(payload([...bases, linked, second])));
    expect(model.items).toHaveLength(12);
    expect(model.items.slice(0, 10).map((item: { id: string }) => item.id)).toEqual(
      bases.map((_, i) => 'E' + String(i + 1).padStart(2, '0')),
    );
    expect(model.items[10].relation).toBe('图谱关联 · 已人工审核');
    expect(model.items[11].relation).toBe('图谱关联 · 未人工审核');
    expect(JSON.stringify(model)).not.toContain(proof);
    expect(await f.seal()).toContain('[E11 · 操作手册 · 第8块 · 图谱关联 · 已人工审核]');
    expect(f.read).toHaveBeenCalledWith(path, undefined, proof);
    expect(() => fixture().turn.begin(true)(payload([...bases, record]))).toThrow();
  });

  test.each(['graph-first', 'base-first', 'same-receipt'])(
    'keeps one independent base id: %s',
    async (order) => {
      const f = fixture();
      const item = { ...linked, figures: [] };
      const send = (items: (typeof record)[]) =>
        JSON.parse(f.turn.begin(true)(payload(items))).items;
      if (order === 'graph-first') expect(send([item])[0].relation).toBe('图谱关联 · 已人工审核');
      if (order === 'base-first') send([record]);
      const result = send(
        order === 'same-receipt' ? [item, record] : [order === 'base-first' ? item : record],
      );
      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('E01');
      expect(result[0].relation).toBeUndefined();
      const answer = await f.seal();
      expect(f.read).toHaveBeenCalledWith(path, undefined, undefined);
      expect(f.read).toHaveBeenCalledTimes(1);
      expect(answer).toContain(main + ' [E01 · 操作手册 · 第8块]');
      expect(answer).toContain(picture);
      expect(answer).not.toContain('图谱');
    },
  );

  test('an in-place unreviewed original can only be quoted with its own label', async () => {
    const f = fixture();
    const item = { ...record, graph: { proof, review: 'unreviewed' } };
    const model = f.turn.begin(true)(payload([item]));
    expect(model).not.toContain(proof);
    expect(model).toContain('未审只可摘引');
    expect(f.turn.pause()).toEqual({ ordinary: false });
    const answer = await f.seal();
    expect(answer).toContain('原文摘引');
    expect(answer).toContain(
      main + ' [E01 · 操作手册 · 第8块 · 图谱关联 · 未人工审核](' + portal + path + ')',
    );
    expect(answer).not.toContain(proof);
    expect(isKnowledgeHistory({ text: answer })).toBe(true);
    expect(isKnowledgeHistory({ content: [{ type: 'text', text: model }] })).toBe(true);
    expect(await f.seal()).not.toContain(main);
  });

  test('malformed or forged graph fields cannot be interpreted as ordinary sources', async () => {
    for (const value of [
      null,
      false,
      {},
      'approved',
      { proof },
      { ...graph, proof: proof.toUpperCase() },
      { ...graph, proof: proof.slice(1) },
      { ...graph, proof: proof + '\n' },
      { ...graph, review: 'confirmed' },
      { ...graph, other: true },
    ]) {
      const f = fixture(main + ' [E01]\n' + main + ' [E02]');
      const invalid = { ...other, graph: value };
      const model = JSON.parse(f.turn.begin(true)(payload([record, invalid])));
      expect(model.items).toHaveLength(1);
      const answer = await f.seal();
      expect(answer).toContain(main);
      expect(answer).not.toMatch(/E02|图谱|doc-two/);
      expect(f.read).toHaveBeenCalledTimes(1);
    }
    const f = fixture();
    const bad = { ...linked, text: proof };
    expect(() => f.turn.begin(true)(payload([bad]))).toThrow('未能核实');
    expect(await f.seal()).not.toContain(proof);
  });

  test('a changed or unverified graph table cannot support a referring base sentence', async () => {
    const guide = '按下表执行。';
    const table = '| 甲库 | 早班 |\n| 乙库 | 晚班 |';
    const f = fixture(guide + ' [E01]\n| 甲库 | 早班 | [E02]', guide);
    const next = {
      ...linked,
      text: table,
      chunk_ordinal: 9,
      citation_url: portal + path.replace('/8', '/9'),
      figures: [],
    };
    f.turn.begin(true)(payload([{ ...record, text: guide }, next]));
    const answer = await f.seal('甲库和乙库能否同时开放？各自安排是什么？');
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(answer).toContain('未能核实');
    expect(answer).not.toMatch(/下表|早班|甲库|E01|E02/);
  });

  test('requires a fresh successful receipt after cancellation, a failed attempt or resume', async () => {
    for (const scenario of ['failed', 'interrupted', 'resumed', 'untrusted']) {
      const f = fixture(undefined, block, scenario === 'resumed');
      if (scenario === 'failed') f.turn.begin(true);
      if (scenario === 'untrusted') expect(() => f.turn.begin(false)).toThrow();
      f.turn.begin(true)(payload([linked]));
      expect(await f.seal(question, scenario === 'interrupted')).not.toMatch(/图谱|https:|60%/);
      expect(f.read).not.toHaveBeenCalled();
    }
    const resumed = fixture(undefined, block, true);
    const stale = [{ type: 'text', text: '图谱关联 · 已人工审核' }];
    expect(resumed.turn.restore({ ordinary: true, parts: stale }, stale)).toBe(false);
  });
  test('only a boolean true next to valid graph metadata can request a plain retry', async () => {
    for (const item of [
      { ...other, graph_base: true },
      { ...other, graph: null, graph_base: true },
      ...[false, null, 1, 'true', {}].map((value) => ({ ...other, graph, graph_base: value })),
    ]) {
      const f = fixture(main + ' [E01]\n' + main + ' [E02]');
      const result = JSON.parse(f.turn.begin(true)(payload([record, item])));
      expect(result.items).toHaveLength(1);
      expect(await f.seal()).toContain(main);
      expect(f.read).toHaveBeenCalledTimes(1);
    }
  });

  test('a subsequent graph-only receipt cannot inherit an obsolete base flag', async () => {
    const f = fixture();
    const dual = { ...linked, graph_base: true };
    f.turn.begin(true)(payload([dual]));
    f.turn.begin(true)(payload([linked]));
    f.read.mockRejectedValueOnce(new Error('withdrawn'));
    expect(await f.seal()).not.toContain(main);
    expect(f.read).toHaveBeenCalledTimes(1);
  });

  test('a forged base flag in the draft cannot upgrade a graph-only original', async () => {
    const f = fixture(main + ' [E01]\n{"graph_base":true}');
    f.turn.begin(true)(payload([linked]));
    f.read.mockRejectedValueOnce(new Error('withdrawn'));
    expect(await f.seal()).not.toContain(main);
    expect(f.read).toHaveBeenCalledTimes(1);
  });

  test('LC-033: verified GraphCards strip card_proof, render fenced mt-graph-card, and degrade cleanly on revocation', async () => {
    const cardProof = 'c'.repeat(64);
    const validCard = {
      card_id: 'gc-path-0001',
      kind: 'path',
      base_id: 'kb-a',
      review: 'approved',
      entity_name: '',
      entity_type: '',
      hops: [
        {
          source: '主机',
          source_type: 'equipment',
          predicate: '要求湿度',
          target: '环境标准',
          target_type: 'policy',
          polarity: 'positive',
          conditions: ['常压运行时'],
          exceptions: [],
          review: 'approved',
          page: 2,
          citation_url: portal + path,
          doc_title: '操作手册',
        },
      ],
      attributes: [],
      card_proof: cardProof,
      verify_payload: { kind: 'path', review: 'approved', hops: [], attributes: [] },
    };
    const badUrlCard = {
      ...validCard,
      card_proof: 'd'.repeat(64),
      hops: [
        {
          ...validCard.hops[0],
          citation_url: 'https://evil.example/api/v1/knowledge/citations/x/y/1',
        },
      ],
    };

    const rawReceipt = JSON.stringify({
      count: 1,
      items: [record],
      graph_cards: [validCard, badUrlCard],
    });
    const read = jest.fn(async () => page(record.text));
    const authorize = jest.fn(async () => undefined);
    const verifyCard = jest.fn(
      async (_b: string, _c: Record<string, unknown>, p: string) => p === cardProof,
    );

    // 1) Verified card renders stripped mt-graph-card; bad external URL card is dropped; model never sees card_proof
    const turn = new KnowledgeTurn(
      [{ type: 'text', text: main + ' [E01]' }],
      portal,
      read,
      authorize,
      false,
      verifyCard,
    );
    const modelReply = turn.begin(true)(rawReceipt);
    expect(modelReply).not.toContain(cardProof);
    expect(modelReply).not.toContain('graph_cards');

    const reply: { text?: string; content?: { type?: string; text?: string }[] } = {};
    await turn.seal(reply, { interrupted: false, question });
    const delivered = reply.content?.[0]?.text ?? '';
    expect(verifyCard).toHaveBeenCalledTimes(1);
    expect(delivered).toContain(main);
    expect(delivered).toContain('```mt-graph-card');
    expect(delivered).toContain('要求湿度');
    expect(delivered).not.toContain(cardProof);
    expect(delivered).not.toContain('kb-a');
    expect(delivered).not.toContain('evil.example');
    expect(isKnowledgeHistory({ text: delivered })).toBe(true);

    // 2) Revoked / failed verifyCard drops the card cleanly while preserving verified base answer!
    const verifyRevoked = jest.fn(async () => false);
    const turnRevoked = new KnowledgeTurn(
      [{ type: 'text', text: main + ' [E01]' }],
      portal,
      read,
      authorize,
      false,
      verifyRevoked,
    );
    turnRevoked.begin(true)(rawReceipt);
    const replyRevoked: { text?: string; content?: { type?: string; text?: string }[] } = {};
    await turnRevoked.seal(replyRevoked, { interrupted: false, question });
    const degraded = replyRevoked.content?.[0]?.text ?? '';
    expect(verifyRevoked).toHaveBeenCalledTimes(1);
    expect(degraded).toContain(main);
    expect(degraded).not.toContain('```mt-graph-card');

    // 3) Model attempting to forge mt-graph-card in draft is rejected!
    const turnForge = new KnowledgeTurn(
      [{ type: 'text', text: '```mt-graph-card\n{"kind":"path"}\n``` [E01]' }],
      portal,
      read,
      authorize,
    );
    turnForge.begin(true)(JSON.stringify({ count: 1, items: [record] }));
    const replyForge: { text?: string; content?: { type?: string; text?: string }[] } = {};
    await turnForge.seal(replyForge, { interrupted: false, question });
    expect(replyForge.content?.[0]?.text ?? '').not.toContain('mt-graph-card');
  });
});
