import { applyFinalAnswerGuard } from './finalAnswer';

it('marks tool evidence and trailing reasoning incomplete and appends a visible explanation', () => {
  const content = [
    { type: 'text', text: '正在查询' },
    { type: 'tool_call' },
    { type: 'think', think: 'private' },
  ];
  const response = { content, unfinished: false };
  expect(
    applyFinalAnswerGuard(response, { interrupted: false, question: '2025年1月完工数量' }),
  ).toBe(true);
  expect(response.unfinished).toBe(true);
  expect(response.content.slice(0, 3)).toEqual(content);
  expect(response.content[response.content.length - 1]?.text).toContain('未完成');
  expect(applyFinalAnswerGuard(response, { interrupted: false })).toBe(false);
});
it.each([
  [{ type: 'tool_call' }, { type: 'text', text: 'Confirmed report' }],
  [
    { type: 'tool_call' },
    { type: 'text', text: 'Source is unavailable; result cannot be verified' },
  ],
  [{ type: 'tool_call' }, { type: 'image_url' }],
  [{ type: 'text', text: 'Hello' }],
])('preserves visible answers and explicit limitations', (...parts) => {
  const response = { content: parts };
  expect(applyFinalAnswerGuard(response, { interrupted: false })).toBe(false);
});
it('preserves cancellation, step limit, and paused states', () => {
  const response = { content: [{ type: 'think' }] };
  expect(applyFinalAnswerGuard(response, { interrupted: true })).toBe(false);
  expect(response).toEqual({ content: [{ type: 'think' }] });
  expect(applyFinalAnswerGuard({ ...response, unfinished: true }, { interrupted: false })).toBe(
    false,
  );
});
it.each(['summary', 'error'])(
  'preserves a manual compaction %s without accepting it as a regular answer',
  (type) => {
    const makeResponse = () => {
      const part =
        type === 'summary'
          ? {
              type,
              boundary: { messageId: 'step_summary', contentIndex: 0 },
              content: [{ type: 'text', text: 'Summary' }],
            }
          : { type, error: 'No summary produced' };
      return { content: [{ ...part, initiatedBy: 'user' }], unfinished: false };
    };
    const response = makeResponse();
    expect(applyFinalAnswerGuard(response, { interrupted: false, manualCompaction: true })).toBe(
      false,
    );
    expect(response).toStrictEqual(makeResponse());
    expect(applyFinalAnswerGuard(response, { interrupted: false })).toBe(true);
    expect(response).toMatchObject({ unfinished: true, finish_reason: 'missing_final_answer' });
  },
);
it('handles null content slots and reasoning-only output without disclosing it in the notice', () => {
  const response = { content: [null, { type: 'think', think: 'private' }] };
  expect(applyFinalAnswerGuard(response, { interrupted: false })).toBe(true);
  expect(response.content[response.content.length - 1]).toMatchObject({ type: 'text' });
  expect(JSON.stringify(response.content[response.content.length - 1])).not.toContain('private');
});

it('keeps a real upstream finish reason when one was retained', () => {
  const response = { content: [{ type: 'think' }], finish_reason: 'length' };
  expect(applyFinalAnswerGuard(response, { interrupted: false })).toBe(true);
  expect(response.finish_reason).toBe('length');
});

describe('MT attachment and quota errors', () => {
  it.each([
    [422, '图片附件编码无效', '附件'],
    [429, '员工模型额度不足', '员工模型额度不足'],
    [429, '模型额度不足', '员工模型额度不足'],
  ])('renders the MT rejection without a statistical fallback (%s)', (status, message, word) => {
    const response = {
      content: [
        {
          type: 'error',
          error:
            'Upstream\\n' +
            JSON.stringify({
              type: 'upstream_model_error',
              status,
              message,
            }),
        },
      ],
    } as Parameters<typeof applyFinalAnswerGuard>[0];
    expect(applyFinalAnswerGuard(response, { interrupted: false, question: '读一下附件' })).toBe(
      true,
    );
    expect(response?.content?.[response.content.length - 1]?.text).toContain(word);
    expect(response?.content?.[response.content.length - 1]?.text).not.toContain('统计口径');
  });
});

it('keeps a limited answer visible without treating a missing answer as successful', () => {
  const tool = { type: 'tool_call' };
  const result = { content: [tool, { type: 'text', text: '已有结果' }] };
  const options = { question: '销售', interrupted: false, automaticLimit: 'calls' as const };
  expect(applyFinalAnswerGuard(result, options)).toBe(false);
  expect(applyFinalAnswerGuard(result, options)).toBe(false);
  expect(result.content).toHaveLength(3);
  expect(result.content[2]).toMatchObject({ text: expect.stringContaining('次数已达上限') });
  const incomplete = { content: [tool] };
  expect(applyFinalAnswerGuard(incomplete, { ...options, automaticLimit: 'deadline' })).toBe(true);
  expect(incomplete).toMatchObject({ unfinished: true });
  expect(incomplete.content[1]).toMatchObject({ text: expect.stringContaining('时间已到') });
  const cancelled = { content: [tool] };
  expect(applyFinalAnswerGuard(cancelled, { ...options, interrupted: true })).toBe(false);
  expect(cancelled.content).toEqual([tool]);
});
