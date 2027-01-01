import { configSchema } from './config';

const base = { version: '1.3.5', enterpriseAccess: { url: 'https://mt.example/capabilities' } };
test('old deployments do not implicitly enable automatic routing', () => {
  expect(configSchema.parse(base).enterpriseAccess?.autoMcp).toBeUndefined();
});
test('keeps omitted and explicit enterprise request deadlines distinct', () => {
  expect(configSchema.parse(base).enterpriseAccess?.timeoutMs).toBeUndefined();
  const parse = (timeoutMs: number) =>
    configSchema.parse({ ...base, enterpriseAccess: { ...base.enterpriseAccess, timeoutMs } });
  expect(parse(3000).enterpriseAccess?.timeoutMs).toBe(3000);
  expect(parse(1500).enterpriseAccess?.timeoutMs).toBe(1500);
  expect(() => parse(99)).toThrow();
  expect(() => parse(30001)).toThrow();
});
test('automatic routing has bounded defaults and no implicit source cards', () => {
  const config = configSchema.parse({
    ...base,
    enterpriseAccess: { ...base.enterpriseAccess, autoMcp: { cards: {} } },
  });
  expect(config.enterpriseAccess?.autoMcp).toMatchObject({
    model: 'deepseek',
    maxServers: 2,
    maxTools: 12,
    maxCalls: 12,
    durationMs: 90000,
    cards: {},
  });
});
test('write-capable declarations, invalid hashes and unbounded budgets are rejected', () => {
  const card = {
    description: 'Sales',
    revision: '1',
    readOnly: true,
    tools: { query_mcp_sales: 'a'.repeat(64) },
  };
  const input = (autoMcp: object) => ({
    ...base,
    enterpriseAccess: { ...base.enterpriseAccess, autoMcp },
  });
  expect(configSchema.safeParse(input({ cards: { sales: card } })).success).toBe(true);
  expect(
    configSchema.safeParse(input({ cards: { sales: { ...card, readOnly: false } } })).success,
  ).toBe(false);
  expect(
    configSchema.safeParse(
      input({ cards: { sales: { ...card, tools: { query_mcp_sales: 'invalid' } } } }),
    ).success,
  ).toBe(false);
  expect(configSchema.safeParse(input({ cards: {}, maxCalls: 0 })).success).toBe(false);
});
