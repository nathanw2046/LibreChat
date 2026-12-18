import { z } from 'zod';
import type { IUser } from '@librechat/data-schemas';
import { isKnowledgeHistory, knowledgeTool, knowledgeGuide, KnowledgeTurn } from './knowledge';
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
function payload(items = [record]) {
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
        const result = await tool.invoke({
          name: knowledgeTool,
          args: {},
          id: 'tool-id',
          type: 'tool_call',
        });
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
