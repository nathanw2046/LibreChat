import type { AutomaticSettings } from './automatic';
import { selectAutomaticMCP, schemaHash, assertAutomaticDefinitions } from './automatic';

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
    await expect(
      selectAutomaticMCP({
        question: 'Sales',
        native: ['sales'],
        mapped: new Set(['sales']),
        settings,
        invoke: async () => new Response('SECRET', { status }),
      }),
    ).rejects.toMatchObject({ statusCode: status, code: 'auto_mcp_unavailable' });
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
