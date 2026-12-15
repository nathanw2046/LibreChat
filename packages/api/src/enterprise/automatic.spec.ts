import { Constants } from 'librechat-data-provider';
import type { AutomaticSettings } from './automatic';
import {
  selectAutomaticMCP,
  schemaHash,
  assertAutomaticDefinitions,
  extractPriorUserQuestions,
} from './automatic';

const hash = schemaHash({ type: 'object' });
const settings: AutomaticSettings = {
  model: 'deepseek',
  timeoutMs: 1000,
  maxServers: 2,
  maxTools: 12,
  maxCalls: 2,
  durationMs: 90000,
  maxSchemaBytes: 32000,
  cards: {
    sales: {
      description: 'Sales analysis',
      revision: '1',
      readOnly: true,
      tools: { query_mcp_sales: hash },
    },
    hr: { description: 'Private HR', revision: '1', readOnly: true, tools: { query_mcp_hr: hash } },
  },
};
const response = (servers: string[]) =>
  new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify({ servers }) } }] }),
  );

it('passes only the intersection to the selector, then accepts exact reviewed tools', async () => {
  const invoke = jest.fn(async () => response(['sales']));
  const plan = await selectAutomaticMCP({
    question: 'Sales this year',
    native: ['sales', 'hr'],
    mapped: new Set(['sales']),
    settings,
    invoke,
  });
  expect([...plan.tools.keys()]).toEqual(['query_mcp_sales']);
  expect(JSON.stringify(invoke.mock.calls)).not.toContain('Private HR');
});
it('does not call the model for a user with no eligible sources', async () => {
  const invoke = jest.fn();
  const plan = await selectAutomaticMCP({
    question: 'Hi',
    native: [],
    mapped: new Set(['sales']),
    settings,
    invoke,
  });
  expect(plan.tools.size).toBe(0);
  expect(plan.status).toBe('no_eligible_resources');
  expect(invoke).not.toHaveBeenCalled();
});
it.each([['hr'], ['invented'], ['sales', 'hr']])(
  'rejects invented or unauthorized selection %s',
  async (...ids) => {
    await expect(
      selectAutomaticMCP({
        question: 'Sales',
        native: ['sales'],
        mapped: new Set(['sales']),
        settings,
        invoke: async () => response(ids),
      }),
    ).rejects.toMatchObject({ code: 'auto_mcp_unavailable' });
  },
);
it('allows no-tool answers and rejects tool-budget overflow rather than truncating dependencies', async () => {
  const input = {
    question: 'Hi',
    native: ['sales'],
    mapped: new Set(['sales']),
    settings,
    invoke: async () => response([]),
  };
  expect((await selectAutomaticMCP(input)).tools.size).toBe(0);
  await expect(
    selectAutomaticMCP({
      ...input,
      settings: { ...settings, maxTools: 0 },
      invoke: async () => response(['sales']),
    }),
  ).rejects.toThrow();
});
it('sanitizes malformed/provider errors without retries or secret disclosure', async () => {
  const invoke = jest.fn(async () => {
    throw new Error('SECRET');
  });
  await expect(
    selectAutomaticMCP({
      question: 'Sales',
      native: ['sales'],
      mapped: new Set(['sales']),
      settings,
      invoke,
    }),
  ).rejects.toThrow('Automatic MCP selection is unavailable');
  expect(invoke).toHaveBeenCalledTimes(1);
});
it('fingerprints nested schemas independent of property order', () => {
  expect(schemaHash({ b: { z: 1, a: 2 }, a: 1 })).toBe(schemaHash({ a: 1, b: { a: 2, z: 1 } }));
  expect(schemaHash({ type: 'string' })).not.toBe(hash);
});

it('blocks missing, changed, expanded and oversized loaded tool definitions', () => {
  const plan = { tools: new Map([['query_mcp_sales', hash]]), settings };
  const definitions = [{ name: 'query_mcp_sales', parameters: { type: 'object' } }];
  expect(() => assertAutomaticDefinitions(plan, definitions)).not.toThrow();
  expect(() => assertAutomaticDefinitions(plan, [])).toThrow();
  expect(() =>
    assertAutomaticDefinitions(plan, [{ ...definitions[0], parameters: { type: 'string' } }]),
  ).toThrow();
  expect(() =>
    assertAutomaticDefinitions(plan, [...definitions, { name: 'write_mcp_sales' }]),
  ).toThrow();
  expect(() =>
    assertAutomaticDefinitions(
      { ...plan, settings: { ...settings, maxSchemaBytes: 1 } },
      definitions,
    ),
  ).toThrow();
});
it('preserves trusted gateway auth/quota status without exposing provider bodies', async () => {
  for (const status of [401, 403, 429]) {
    const denied = new Response('SECRET', { status });
    await expect(
      selectAutomaticMCP({
        question: 'Sales',
        native: ['sales'],
        mapped: new Set(['sales']),
        settings,
        invoke: async () => denied,
      }),
    ).rejects.toMatchObject({ statusCode: status, code: 'auto_mcp_unavailable' });
    expect(denied.bodyUsed).toBe(true);
  }
});

it('routes an existing legacy grant without requiring the generic SQL resource', async () => {
  const legacy = {
    ...settings,
    cards: {
      aw_sales: {
        description: '销售趋势和订单分析',
        revision: 'reviewed-legacy',
        readOnly: true as const,
        tools: { sales_summary_mcp_aw_sales: hash },
      },
      ...settings.cards,
    },
  };
  const invoke = jest.fn(async () => response(['aw_sales']));
  const plan = await selectAutomaticMCP({
    question: '总结下最近几年的销售趋势？你觉得短板是什么',
    native: ['aw_sales'],
    mapped: new Set(['aw_sales']),
    settings: legacy,
    invoke,
  });
  expect([...plan.tools.keys()]).toEqual(['sales_summary_mcp_aw_sales']);
  expect(plan.status).toBe('selected');
  expect(JSON.stringify(invoke.mock.calls)).not.toContain('Private HR');
  const none = await selectAutomaticMCP({
    question: 'Hi',
    native: ['aw_sales'],
    mapped: new Set(['aw_sales']),
    settings: legacy,
    invoke: async () => response([]),
  });
  expect(none.status).toBe('no_match');
});

it('budgets enough completion tokens for reasoning models and accepts fenced JSON selections', async () => {
  const invoke = jest.fn(
    async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"servers":["sales"]}\n```' } }],
        }),
      ),
  );
  const plan = await selectAutomaticMCP({
    question: 'Sales this year',
    native: ['sales'],
    mapped: new Set(['sales']),
    settings,
    invoke,
  });
  expect([...plan.tools.keys()]).toEqual(['query_mcp_sales']);
  expect(invoke).toHaveBeenCalledWith(
    expect.objectContaining({ max_tokens: 1536 }),
    expect.anything(),
  );
});

describe('extractPriorUserQuestions', () => {
  it('walks only the active branch, keeps user questions in chronological order, and ignores assistant/sibling turns', () => {
    const messages = [
      {
        messageId: 'u1',
        parentMessageId: String(Constants.NO_PARENT),
        isCreatedByUser: true,
        text: '请帮我做一份 2024 年 3 月华衡销售提成复核包',
      },
      {
        messageId: 'a1',
        parentMessageId: 'u1',
        isCreatedByUser: false,
        text: 'ASSISTANT_SECRET_TOOL_OUTPUT',
      },
      {
        messageId: 'u-sibling',
        parentMessageId: String(Constants.NO_PARENT),
        isCreatedByUser: true,
        text: 'SIBLING_BRANCH_HR_QUESTION',
      },
      {
        messageId: 'u2',
        parentMessageId: 'a1',
        isCreatedByUser: true,
        text: '按销售员许泽怡核对',
      },
      {
        messageId: 'a2',
        parentMessageId: 'u2',
        isCreatedByUser: false,
        text: 'ASSISTANT_REPLY_2',
      },
    ];
    expect(extractPriorUserQuestions(messages, 'a2')).toEqual([
      '请帮我做一份 2024 年 3 月华衡销售提成复核包',
      '按销售员许泽怡核对',
    ]);
  });

  it('skips the current user message when regenerating or matching excludeMessageId', () => {
    const messages = [
      {
        messageId: 'u1',
        parentMessageId: String(Constants.NO_PARENT),
        isCreatedByUser: true,
        text: '3月销售提成复核包',
      },
      { messageId: 'a1', parentMessageId: 'u1', isCreatedByUser: false, text: 'reply' },
      { messageId: 'u2', parentMessageId: 'a1', isCreatedByUser: true, text: '2月呢' },
    ];
    expect(extractPriorUserQuestions(messages, 'u2', { isRegenerate: true })).toEqual([
      '3月销售提成复核包',
    ]);
    expect(extractPriorUserQuestions(messages, 'u2', { excludeMessageId: 'u2' })).toEqual([
      '3月销售提成复核包',
    ]);
  });

  it('bounds prior questions to the 4 most recent turns and handles cycles safely', () => {
    const messages = [
      {
        messageId: 'u1',
        parentMessageId: String(Constants.NO_PARENT),
        isCreatedByUser: true,
        text: 'q1',
      },
      { messageId: 'u2', parentMessageId: 'u1', isCreatedByUser: true, text: 'q2' },
      { messageId: 'u3', parentMessageId: 'u2', isCreatedByUser: true, text: 'q3' },
      { messageId: 'u4', parentMessageId: 'u3', isCreatedByUser: true, text: 'q4' },
      { messageId: 'u5', parentMessageId: 'u4', isCreatedByUser: true, text: 'q5' },
    ];
    expect(extractPriorUserQuestions(messages, 'u5')).toEqual(['q2', 'q3', 'q4', 'q5']);

    const cyclic = [
      { messageId: 'm1', parentMessageId: 'm2', isCreatedByUser: true, text: 'loop1' },
      { messageId: 'm2', parentMessageId: 'm1', isCreatedByUser: true, text: 'loop2' },
    ];
    expect(extractPriorUserQuestions(cyclic, 'm2')).toEqual(['loop1', 'loop2']);
    expect(extractPriorUserQuestions(messages, String(Constants.NO_PARENT))).toEqual([]);
  });
});

it('passes bounded prior user questions as structured JSON for elliptical follow-ups without sending assistant text', async () => {
  const invoke = jest.fn<Promise<Response>, [object, AbortSignal]>(async () => response(['sales']));
  const longText = 'A'.repeat(700);
  const plan = await selectAutomaticMCP({
    question: '2月呢',
    priorUserQuestions: ['   ', 'q0', 'q1', 'q2', longText, '3月华衡销售提成复核包'],
    native: ['sales'],
    mapped: new Set(['sales']),
    settings,
    invoke,
  });
  expect([...plan.tools.keys()]).toEqual(['query_mcp_sales']);
  const payload = invoke.mock.calls[0][0] as {
    messages: Array<{ role: string; content: string }>;
  };
  expect(payload.messages[0].content).toContain('prior_user_questions');
  const parsedUser = JSON.parse(payload.messages[1].content) as {
    prior_user_questions: string[];
    current_question: string;
  };
  expect(parsedUser.current_question).toBe('2月呢');
  expect(parsedUser.prior_user_questions).toHaveLength(4);
  expect(parsedUser.prior_user_questions[0]).toBe('q1');
  expect(parsedUser.prior_user_questions[2]).toHaveLength(500);
  expect(parsedUser.prior_user_questions[3]).toBe('3月华衡销售提成复核包');
});

it('reports routing counts without including user text or provider fields', async () => {
  const input = {
    question: 'private text',
    native: ['sales'],
    mapped: new Set(['sales']),
    settings,
    invoke: async () => response([]),
  };
  const none = await selectAutomaticMCP(input);
  expect(none.metrics).toMatchObject({
    candidateCount: 1,
    selectedCount: 0,
    promptTokens: null,
    completionTokens: null,
  });
  const selected = await selectAutomaticMCP({
    ...input,
    invoke: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"servers":["sales"]}' } }],
          usage: { prompt_tokens: 98, completion_tokens: 9, raw: 'private text' },
        }),
      ),
  });
  expect(selected.metrics).toEqual({
    candidateCount: 1,
    selectedCount: 1,
    routeMs: expect.any(Number),
    promptTokens: 98,
    completionTokens: 9,
  });
});
