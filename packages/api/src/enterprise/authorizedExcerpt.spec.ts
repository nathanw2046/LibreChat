import { KnowledgeTurn, knowledgeTool } from './knowledge';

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
