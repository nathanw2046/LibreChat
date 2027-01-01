import { KnowledgeTurn, knowledgeGuide, knowledgeTool } from './knowledge';
import { mockCommercialAdmission } from './commercial.helper';
import { createEnterpriseAccess } from './access';

const origin = 'https://portal.example';
const path = '/api/v1/knowledge/citations/doc-one/view-2/1';
const heading = '合成材料登记表';
const row = '类别　普通组、特别组';
const quote = heading + '\n\n' + row;
const title = 'AA-102.docx';
const proof = 'a'.repeat(64);
const cardProof = 'b'.repeat(64);
const item = {
  text: quote + '\n其他说明',
  title,
  chunk_ordinal: 1,
  citation_url: origin + path,
  graph: { review: 'approved', proof },
  graph_base: true,
};
const card = {
  base_id: 'library',
  kind: 'path',
  review: 'approved',
  card_proof: cardProof,
  verify_payload: { example: true },
  hops: [
    {
      source: heading,
      target: '普通组',
      predicate: '类别',
      page: 1,
      review: 'approved',
      citation_url: item.citation_url,
      doc_title: title,
    },
  ],
};
const page =
  '<main><h1>' +
  title +
  '</h1><p>分块 1</p><pre>' +
  item.text +
  '</pre><nav aria-label="资料来源"><a href="' +
  path +
  '/source">来源</a></nav></main>';
const question = '《合成材料登记表》的类别栏写了什么？';

function fixture(draft = row + ' [E01]', extra = false) {
  const read = jest.fn(async () => page);
  const authorize = jest.fn(async () => undefined);
  const excerpt = { heading, quote, path };
  const verify = jest.fn(
    async (...args: unknown[]): Promise<boolean | { excerpt: unknown }> =>
      args.length === 5 ? { excerpt } : true,
  );
  const turn = new KnowledgeTurn(
    [
      { type: 'tool_call', tool_call: { name: knowledgeTool } },
      { type: 'text', text: draft },
    ],
    origin,
    read,
    authorize,
    false,
    verify,
  );
  const items = extra
    ? [
        {
          ...item,
          graph: undefined,
          graph_base: undefined,
          citation_url: origin + path.replace('doc-one', 'doc-two'),
        },
        item,
      ]
    : [item];
  const model = turn.begin(true)(
    JSON.stringify({ items, count: items.length, graph_cards: [card] }),
  );
  async function seal() {
    const reply = { text: '', content: [{ type: 'text', text: '' }] };
    await turn.seal(reply, { question, interrupted: false });
    return reply.content[0].text;
  }
  return { verify, excerpt, read, authorize, model, seal };
}

it.each([false, true])(
  'keeps the verbatim selection contract on graph results, mixed %s',
  (mixed) => {
    const { notice } = JSON.parse(fixture(undefined, mixed).model);
    expect(notice).toContain(knowledgeGuide);
    expect(notice).toContain('未审只可摘引原文');
    expect(notice).toContain('JSON 字符串数组');
  },
);

describe('structured selections for reviewed paths', () => {
  const selected = row + ' [E01]';

  it.each([
    JSON.stringify([selected]),
    JSON.stringify([heading + ' [E01]', selected]),
    '```json\n' + JSON.stringify([selected]) + '\n```',
  ])('verifies each selected line without displaying the envelope: %s', async (draft) => {
    const f = fixture(draft);
    const answer = await f.seal();
    expect(answer).toContain(quote);
    expect(answer).toContain('mt-graph-card');
    expect(answer).not.toContain('无法确认其余');
    expect(answer).not.toContain(selected);
    expect(f.verify).toHaveBeenCalledTimes(2);
  });

  it.each(['额外说明', '无法确认', '未经核对的结论 [E01]'])(
    'keeps a genuine omission visible for %s',
    async (extra) => {
      const f = fixture(JSON.stringify([extra, selected]));
      const answer = await f.seal();
      expect(answer).toContain(quote);
      expect(answer).toContain('无法确认其余');
      expect(f.verify.mock.calls[0][4]).toEqual({
        question,
        block_proof: proof,
        selections: [row],
      });
    },
  );

  it.each([
    JSON.stringify([selected, { hidden: true }]),
    JSON.stringify([[selected]]),
    JSON.stringify([selected + '\n其他说明']),
    JSON.stringify([selected]) + '\n额外说明',
    JSON.stringify([row + ' [E99]']),
    JSON.stringify([row + ' [E01](https://other.example)']),
  ])('does not accept malformed, mixed or unbound selections: %s', async (draft) => {
    const f = fixture(draft);
    const answer = await f.seal();
    expect(answer).not.toContain(quote);
    expect(f.verify).not.toHaveBeenCalled();
  });
});

it('uses the approved span only after checking the exact block, card and current authorization', async () => {
  const f = fixture();
  const reply = await f.seal();
  expect(f.verify).toHaveBeenNthCalledWith(
    1,
    'library',
    card.verify_payload,
    cardProof,
    undefined,
    { question, block_proof: proof, selections: [row] },
  );
  expect(f.verify).toHaveBeenCalledTimes(2);
  expect(f.read).toHaveBeenCalledWith(path, undefined, proof);
  expect(f.authorize).toHaveBeenCalledTimes(1);
  expect(reply).toContain(quote);
  expect(reply).toContain(origin + path);
  expect(reply).toContain('mt-graph-card');
  for (const s of [reply, f.model])
    for (const secret of [proof, cardProof, 'verify_payload', 'base_id'])
      expect(s).not.toContain(secret);
});

it.each(['path', 'quote', 'heading', 'duplicate', 'block', 'card', 'grant', 'legacy'])(
  'rejects a changed %s',
  async (kind) => {
    const f = fixture(kind === 'duplicate' ? row + ' [E02]' : undefined, kind === 'duplicate');
    if (kind === 'path') f.excerpt.path = path + 'other';
    if (kind === 'quote') f.excerpt.quote = 'another line';
    if (kind === 'heading') f.excerpt.heading = '另一来源';
    if (kind === 'block') f.read.mockResolvedValue(page.replace(title, '其他标题'));
    if (kind === 'card')
      f.verify.mockResolvedValueOnce({ excerpt: f.excerpt }).mockResolvedValueOnce(false);
    if (kind === 'grant') f.authorize.mockRejectedValue(new Error('denied'));
    if (kind === 'legacy') f.verify.mockResolvedValue(true);
    const reply = await f.seal();
    expect(reply).not.toContain(path);
    expect(reply).not.toContain(row);
    expect(reply).not.toContain('mt-graph-card');
  },
);
it.each([
  row + ' [E02]',
  row + ' [E01](https://other.example)',
  '类别 [E01]',
  '普通组 [E01]',
  '[E01]',
])('never forwards unbound or partial text %s', async (draft) => {
  const f = fixture(draft);
  await f.seal();
  expect(f.verify).not.toHaveBeenCalled();
});

it.each([true, false])(
  'rechecks the signed occurrence with an independent duplicate, graph first %s',
  async (first) => {
    const read = jest.fn(async () => page);
    const verify = jest.fn(async (...args: unknown[]) =>
      args.length === 5 ? { excerpt: { heading, quote, path } } : true,
    );
    const turn = new KnowledgeTurn(
      [
        { type: 'tool_call', tool_call: { name: knowledgeTool } },
        { type: 'text', text: '附加内容\n' + row + ' [E01]' },
      ],
      origin,
      read,
      async () => undefined,
      false,
      verify,
    );
    const signed = { items: [item], count: 1, graph_cards: [card] };
    const independent = { items: [{ ...item, graph: undefined, graph_base: undefined }], count: 1 };
    for (const batch of first ? [signed, independent] : [independent, signed])
      turn.begin(true)(JSON.stringify(batch));
    const reply = { text: '', content: [{ type: 'text', text: '' }] };
    await turn.seal(reply, { question, interrupted: false });
    expect(reply.content[0].text).toContain(quote);
    expect(reply.content[0].text).not.toContain('附加内容');
    expect(read).toHaveBeenCalledWith(path, undefined, proof);
    expect(verify).toHaveBeenCalledTimes(2);
  },
);

// A draft may select both a relevant row and the surrounding lines. The
// employee sees one continuous excerpt, not a separate answer per line.
describe('final excerpt coverage', () => {
  const name = '成组设备核查记录单';
  const meta = '归口 技术服务处    出具 2025-01-01    状态 已完成';
  const field = '送达　项目甲组、质量乙部';
  const block = [
    '标准设备     /     记录单     ·     AA-102',
    name,
    meta,
    field,
    '操作时不得遗漏资料。',
  ].join('\n\n');
  const lookup = (group: string) =>
    `请用企业知识库按关键词“${name} 送达 ${group}”检索。这份记录单除了${group}还送达了谁？请直接引用送达栏完整一行作为回答，保留原文，并附该文档的引用。`;
  const byTitle = `${name}的送达栏写了什么？请在企业知识库按完整标题和“送达”检索，逐字摘录“送达”这一行，保留两个收件方的原名和分隔符，并附原文出处。`;
  const selection = [name, meta, field].map((s) => s + ' [E01]').join('\n');
  const warning = '当前资料无法确认其余内容。';

  async function ordinary(question: string, draft: string, text = block) {
    const read = jest.fn(async () => page.replace(item.text, text));
    const turn = new KnowledgeTurn(
      [{ type: 'text', text: draft }],
      origin,
      read,
      async () => undefined,
    );
    const base = { title, text, chunk_ordinal: 1, citation_url: origin + path };
    const second = { ...base, citation_url: base.citation_url.replace('doc-one', 'doc-two') };
    const items = draft.includes('[E02]') ? [base, second] : [base];
    turn.begin(true)(JSON.stringify({ items, count: items.length }));
    const reply = { text: '', content: [{ type: 'text', text: '' }] };
    await turn.seal(reply, { question, interrupted: false });
    return reply.content[0].text;
  }

  it.each([lookup('项目甲组'), lookup('质量乙部'), byTitle])(
    'does not report a verified row twice as missing for %s',
    async (q) => {
      const answer = await ordinary(q, selection);
      expect(answer).toContain(field);
      expect(answer).toContain(meta);
      expect(answer).toContain(origin + path);
      expect(answer).not.toContain(warning);
      expect(answer).not.toContain('**逐项回答**');
    },
  );

  it.each(['额外信息', '擅自改动 [E01]', meta + ' [E02]', meta + ' [E09]', '技术服务处 [E01]'])(
    'keeps a real omission when another rejected row was displayed: %s',
    async (extra) => {
      const answer = await ordinary(lookup('项目甲组'), selection + '\n' + extra);
      expect(answer).toContain(field);
      expect(answer).toContain(warning);
      expect(answer).not.toMatch(/额外信息|擅自改动/);
    },
  );

  it('keeps a missing row outside the displayed slice', async () => {
    const more = '测试批号　十四';
    const text = [block.replace('操作时不得遗漏资料。', '样品交接。'), '资料存档。', more].join(
      '\n',
    );
    const answer = await ordinary(lookup('项目甲组'), field + ' [E01]\n' + more + ' [E01]', text);
    expect(answer).toContain(field);
    expect(answer).not.toContain(more);
    expect(answer).toContain(warning);
  });

  it('does not drop an unverified supplement when MT authorizes one excerpt', async () => {
    const answer = await fixture(row + ' [E01]\n未选附加说明').seal();
    expect(answer).toContain(quote);
    expect(answer).not.toContain('未选附加说明');
    expect(answer).toContain(warning);
  });

  it('does not warn about display padding, but never submits an inexact line to MT', async () => {
    const padded = row.replace('　', '   ');
    const f = fixture(JSON.stringify([row + ' [E01]', padded + ' [E01]']));
    const answer = await f.seal();
    expect(f.verify.mock.calls[0][4]).toEqual({ question, block_proof: proof, selections: [row] });
    expect(answer).toContain(quote);
    expect(answer).not.toContain(padded);
    expect(answer).not.toContain(warning);
    const alone = fixture(padded + ' [E01]');
    expect(await alone.seal()).not.toContain(quote);
    expect(alone.verify).not.toHaveBeenCalled();
  });

  it.each([row.replace('　', ''), row.replace('、', ' '), row.replace('普通', '特殊')])(
    'keeps omissions for missing separators or changed values: %s',
    async (changed) => {
      const answer = await fixture(JSON.stringify([row + ' [E01]', changed + ' [E01]'])).seal();
      expect(answer).toContain(quote);
      expect(answer).not.toContain(changed);
      expect(answer).toContain(warning);
    },
  );

  it('counts only selections within the excerpt authorized by MT', async () => {
    const both = [heading, row].map((s) => s + ' [E01]').join('\n');
    const shown = await fixture(both).seal();
    expect(shown).toContain(quote);
    expect(shown).not.toContain(warning);
    const omitted = await fixture(both + '\n其他说明 [E01]').seal();
    expect(omitted).toContain(quote);
    expect(omitted).not.toContain('其他说明');
    expect(omitted).toContain(warning);
  });

  it('cannot credit an unbound additional claim before an exact row', async () => {
    const answer = await ordinary(lookup('项目甲组'), '另外还送达了第三组。\n' + selection);
    expect(answer).toContain(field);
    expect(answer).not.toContain('第三组');
    expect(answer).toContain(warning);
  });
});

describe('request deadlines for verified excerpts', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([undefined, 1500, 3000])('respects explicit timeout %s', async (timeoutMs) => {
    mockCommercialAdmission();
    const timer = jest.spyOn(AbortSignal, 'timeout');
    const limits: number[] = [];
    const capabilities = origin + '/capabilities';
    const access = createEnterpriseAccess(async (url: string) => {
      limits.push(timer.mock.calls[timer.mock.calls.length - 1][0]);
      if (url === capabilities) return Response.json({ resource_ids: ['reader'] });
      if (url === origin + path)
        return new Response(page, {
          headers: { 'Content-Type': 'text/html', 'X-MT-Graph-Verified': proof },
        });
      return Response.json(
        { verified: true, excerpt: { heading, quote, path } },
        { headers: { 'X-MT-Graph-Card-Verified': cardProof } },
      );
    });
    const url = origin + '/api/v1/integrations/librechat/knowledge/mcp';
    access.loadConfig({
      enterpriseAccess: { url: capabilities, mcpServers: { mt_knowledge: 'reader' }, timeoutMs },
      mcpServers: { mt_knowledge: { url } },
    });
    async function deliver() {
      const turn = access.prepareKnowledge(
        [{ tools: [knowledgeTool] }],
        [{ type: 'text', text: row + ' [E01]' }],
        origin,
      )!;
      const accept = access.beginKnowledge(knowledgeTool, {
        serverName: 'mt_knowledge',
        serverToolName: 'knowledge_search',
        url,
      })!;
      accept(JSON.stringify({ items: [item], count: 1, graph_cards: [card] }));
      const response = { text: '', content: [{ type: 'text', text: '' }] };
      await turn.seal(response, { question, interrupted: false });
      expect(response.content[0].text).toContain(quote);
      expect(limits).toEqual([12000, 6000, 6000, 3000].map((ms) => timeoutMs ?? ms));
    }
    await new Promise<void>((resolve, reject) =>
      access.run({ id: 'user' }, () => deliver().then(resolve, reject), 'Bearer synthetic'),
    );
  });
});
