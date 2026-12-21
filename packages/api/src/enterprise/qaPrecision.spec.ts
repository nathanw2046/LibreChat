import {
  checkClaim,
  containsIdentifier,
  extractIdentifiers,
  hasIdentifierConflict,
  normalizeDraftClaim,
  queryIdentifiers,
} from './claims';
import { KnowledgeTurn, knowledgeTool } from './knowledge';

const portal = 'https://portal.example';
const basePath = '/api/v1/knowledge/citations/doc-one/view-2/8';

function makePage(text: string, path = basePath, title = '操作手册', ordinal = 8) {
  return (
    `<main><h1>${title}</h1><p>分块 ${ordinal}</p><pre>` +
    text +
    `</pre><nav aria-label="资料来源"><a href="${path}/source">来源</a></nav></main>`
  );
}

async function sealTurn(
  question: string,
  originals: { text: string; title?: string; ordinal?: number }[],
  draft: string,
): Promise<string> {
  const items = originals.map((entry, idx) => {
    const ordinal = entry.ordinal ?? 8;
    const p = basePath.replace('doc-one', `doc-${idx + 1}`).replace(/\/8$/, `/${ordinal}`);
    return {
      title: entry.title ?? '操作手册',
      text: entry.text,
      chunk_ordinal: ordinal,
      citation_url: portal + p,
      figures: [],
      _path: p,
    };
  });
  const read = jest.fn(async (urlPath: string) => {
    const found = items.find((i) => i._path === urlPath);
    if (!found) throw new Error('unexpected path');
    return makePage(found.text, found._path, found.title, found.chunk_ordinal);
  });
  const turn = new KnowledgeTurn(
    [
      { type: 'tool_call', tool_call: { name: knowledgeTool } },
      { type: 'text', text: draft },
    ],
    portal,
    read,
    async () => undefined,
  );
  const wireItems = items.map(({ _path, ...rest }) => rest);
  turn.begin(true)(JSON.stringify({ items: wireItems, count: wireItems.length }));
  const reply = { text: 'draft', content: [{ type: 'text', text: 'draft' }] };
  await turn.seal(reply, { question, interrupted: false });
  return reply.content[0].text ?? '';
}

describe('RAG 2.1: strict identifier boundary checks', () => {
  test('distinguishes 619 from 6190/0619-B and Touring 2000 from Touring 1000/3000', () => {
    expect(containsIdentifier('型号 619 的变速手柄', '619')).toBe(true);
    expect(containsIdentifier('型号 6190 的变速手柄', '619')).toBe(false);
    expect(containsIdentifier('配件 0619-B 安装说明', '619')).toBe(false);
    expect(containsIdentifier('配件 619-B 安装说明', '619')).toBe(false);
    expect(containsIdentifier('Touring-2000 的胎压上限为 85 psi', 'Touring 2000')).toBe(true);
    expect(containsIdentifier('Touring-1000 的胎压上限为 80 psi', 'Touring 2000')).toBe(false);
    expect(containsIdentifier('Touring 3000 的胎压上限为 90 psi', 'Touring 2000')).toBe(false);

    const parsed = queryIdentifiers('产品 6190（不是 619）的曲柄磨合后是否检查两侧？');
    expect(parsed).toEqual({ targets: ['6190'], excluded: ['619'] });
    expect(
      extractIdentifiers('2024 年 5 月预算 15000 元，骑行 300 公里，载重 50kg，气压 85psi'),
    ).toEqual([]);
    expect(hasIdentifierConflict('型号 619 是否禁止润滑？', '型号 6190 禁止润滑。')).toBe(true);
    expect(hasIdentifierConflict('Touring 2000 胎压是多少？', 'Touring-1000 胎压为 80 psi。')).toBe(
      true,
    );
  });

  test('blocks cross-model extrapolation in both single-part and multi-part answers', async () => {
    const wrong6190 = '型号 6190 的变速手柄切勿涂抹润滑脂。';
    const ans1 = await sealTurn(
      '型号 619 的变速手柄能否涂抹润滑脂？',
      [{ text: wrong6190 }],
      `${wrong6190} [E01]`,
    );
    expect(ans1).toMatch(/^当前资料无法/);
    expect(ans1).not.toContain('6190');

    // Even quoting a model-free line from a 6190-only block must be rejected for 619.
    const block6190 = '型号 6190 保养说明\n\n变速手柄切勿涂抹润滑脂。';
    const ans2 = await sealTurn(
      '型号 619 的变速手柄能否涂抹润滑脂？',
      [{ text: block6190 }],
      '变速手柄切勿涂抹润滑脂。 [E01]',
    );
    expect(ans2).toMatch(/^当前资料无法/);

    const multiAns = await sealTurn(
      'Touring 2000 的前叉气压上限是多少？装配员负责什么？',
      [{ text: 'Touring-1000 的前叉气压上限为 80 psi。' }, { text: '装配员负责核对清单。' }],
      'Touring-1000 的前叉气压上限为 80 psi。 [E01]\n装配员负责核对清单。 [E02]',
    );
    expect(multiAns).toMatch(/第 1 项.*无法确认/);
    expect(multiAns).toContain('装配员负责核对清单。');
    expect(multiAns).not.toContain('80 psi');
  });
});

describe('RAG 2.1: eliminate over-degradation to excerpt-only while keeping safety guards', () => {
  test('promotes faithful numbered, labelled, quoted and connective-prefixed multi-part answers', async () => {
    const east = '东区存放上限为 40 件。';
    const west = '西区存放上限为 58 件。';
    const draft = [
      '1. **东区**：根据资料，东区存放上限为 40 件； [E01]',
      '2. **西区**：此外，“西区存放上限为 58 件。” [E02]',
    ].join('\n');
    const answer = await sealTurn(
      '请问东区的存放上限与西区的存放上限分别是多少件？',
      [{ text: east }, { text: west }],
      draft,
    );
    expect(answer).toContain('**逐项回答**');
    expect(answer).toContain(east + ' [E01');
    expect(answer).toContain(west + ' [E02');
    expect(answer).not.toMatch(/仅能提供原文摘引|原文摘引|无法确认/);
  });

  test('promotes model-named independent paragraphs, ranges, compound units and durations', async () => {
    const block =
      'Touring-2000 的前叉气压上限为 85 psi。\n\nTouring-3000 的前叉气压上限为 95 psi。';
    expect(checkClaim('Touring-2000 的前叉气压上限为 85 psi。', [block])).toBe(true);
    const answer = await sealTurn(
      'Touring 2000 的前叉气压上限、Touring 3000 的前叉气压上限分别是多少？',
      [{ text: block }],
      '1. Touring-2000 的前叉气压上限为 85 psi；2. Touring-3000 的前叉气压上限为 95 psi。 [E01]',
    );
    expect(answer).toContain('**逐项回答**');
    expect(answer).not.toContain('原文摘引');

    // Single-question complete conditional rule with numeric value is a direct answer, not an excerpt.
    const rule = '仅在验收合格后，借用人可领取两台设备，封存期除外。';
    const single = await sealTurn(
      '请问借用人最多可领取几台设备？',
      [{ text: rule }],
      `答：${rule} [E01]`,
    );
    expect(single).toContain(rule + ' [E01');
    expect(single).not.toContain('原文摘引');

    // Duration question with Chinese numeral value
    const retention = '凭证保存期限为三个月。';
    const durAns = await sealTurn(
      '凭证保存期限是多久？',
      [{ text: retention }],
      `${retention} [E01]`,
    );
    expect(durAns).toContain(retention + ' [E01');
    expect(durAns).not.toContain('原文摘引');
  });

  test('strictly intercepts ungrounded numbers, approval conditions, negation flips and dropped limits', async () => {
    const east = '东区的存放上限为 40 件。';
    for (const badDraft of [
      '东区的存放上限为 45 件。 [E01]',
      '无需主管审批，东区的存放上限为 40 件。 [E01]',
      '仅在夜间，东区的存放上限为 40 件。 [E01]',
      '东区的存放上限不是 40 件。 [E01]',
    ]) {
      expect(normalizeDraftClaim(badDraft.replace(' [E01]', ''), [east])).not.toBe(east);
      const res = await sealTurn('东区的存放上限是多少？', [{ text: east }], badDraft);
      expect(res).toMatch(/^当前资料无法/);
    }

    // Trailing ungrounded addition on the same line keeps only the verified sentence + unknown notice.
    const mixed = await sealTurn(
      '东区的存放上限是多少？',
      [{ text: east }],
      '东区的存放上限为 40 件。超出部分免批加领 10 件。 [E01]',
    );
    expect(mixed).toContain(east + ' [E01');
    expect(mixed).not.toContain('10 件');
    expect(mixed).toContain('无法确认其余');
  });
});
