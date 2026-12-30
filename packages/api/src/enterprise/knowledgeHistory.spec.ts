import { isKnowledgeHistory, KnowledgeTurn } from './knowledge';
import { projectKnowledgeHistory } from './knowledgeHistory';

const owner = { user: 'person', conversationId: 'room' };
const portal = 'https://portal.example';
const path = '/api/v1/knowledge/citations/doc/view/8';
const visible = '湿度上限为 60%。';
const link = ' [E01 · 手册 · 第8块](' + portal + path + ')';
const text = visible + link;
const answer = {
  ...owner,
  messageId: 'reply',
  parentMessageId: 'question',
  isCreatedByUser: false,
  text: '',
  content: [{ type: 'text', text }],
};

it('keeps published words on their branch and strips navigation and cards without mutating storage', () => {
  const body =
    text +
    ' [第2页 · 图1](' +
    portal +
    path +
    '/pages/2?figure=1)' +
    '\n\n```mt-graph-card\n{"kind":"path","hops":[]}\n```';
  const stored = { ...answer, content: [{ type: 'text', text: body }] };
  const question = { messageId: 'question', isCreatedByUser: true, text: 'E01' };
  const ordinary = { messageId: 'ordinary', text: 'hello' };
  const { messages, forMemory } = projectKnowledgeHistory([question, stored, ordinary], {
    ...owner,
    rows: [stored],
  });
  expect(messages[0]).toBe(question);
  expect(messages[1].content).toEqual([{ type: 'text', text: visible }]);
  expect(messages[2]).toBe(ordinary);
  expect(forMemory(null, messages)).toEqual([question, ordinary]);
  expect(forMemory([ordinary, stored], [stored])).toEqual([ordinary]);
  expect(forMemory(null, [{ text: visible }, ...messages])).toEqual([question, ordinary]);
  expect(stored.content[0].text).toBe(body);
  expect(isKnowledgeHistory(stored)).toBe(true);
  const turn = new KnowledgeTurn([], portal, jest.fn(), jest.fn(), true);
  expect(turn.restore({ ordinary: true, parts: stored.content }, stored.content)).toBe(false);
});

it('does not project an unstored, changed, imported or incomplete message', () => {
  const copied = { ...answer, content: [{ type: 'text', text: 'other' + link }] };
  expect(projectKnowledgeHistory([answer], owner).messages).toEqual([]);
  expect(projectKnowledgeHistory([copied], { ...owner, rows: [answer] }).messages).toEqual([]);
  for (const invalid of [
    { user: 'other' },
    { conversationId: 'elsewhere' },
    { unfinished: true },
    { expiredAt: new Date(0) },
    { expiredAt: 'invalid' },
    { finish_reason: 'length' },
    { error: true },
    { isUserSubmitted: true },
    { userSubmittedPaths: ['/content/0/text'] },
    { addedConvo: true },
    { text: 'partial' },
    { content: [...answer.content, { type: 'tool_call' }] },
    { content: [{ ...answer.content[0], reasoning: 'private' }] },
    { content: [{ type: 'text', text: 'draft [E01]' }] },
    { content: [{ type: 'text', text: text + ' [E02]' }] },
    { content: [{ type: 'text', text: text + ' citation_group' }] },
    { content: [{ type: 'text', text: text + ' {"proof":"' + 'f'.repeat(64) + '"}' }] },
    { content: [{ type: 'text', text: text + ' X-MT-Graph-Proof' }] },
    { content: [{ type: 'text', text: text + ' {"verify_payload":{}}' }] },
    { content: [{ type: 'text', text: text + '\n\n```mt-graph-card\n{"kind":"path"}' }] },
  ]) {
    const row = { ...answer, ...invalid };
    expect(projectKnowledgeHistory([row], { ...owner, rows: [row] }).messages).toEqual([]);
  }
});
