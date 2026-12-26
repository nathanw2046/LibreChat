import type { IUser } from '@librechat/data-schemas';
import { mockCommercialAdmission } from './commercial.helper';
import { createEnterpriseAccess } from './access';
import { schemaHash } from './automatic';

beforeEach(() => {
  mockCommercialAdmission();
});

const user = {
  id: 'alice',
  provider: 'openid',
  openidTokens: { access_token: 'signed' },
} as Partial<IUser>;
const config = {
  url: 'https://mt.example/api/v1/integrations/librechat/me/capabilities',
  mcpServers: { sales: 'resource-sales' },
  autoMcp: {
    model: 'deepseek',
    timeoutMs: 1000,
    maxServers: 2,
    maxTools: 12,
    maxCalls: 1,
    durationMs: 90000,
    maxSchemaBytes: 32000,
    cards: {
      sales: {
        description: 'Sales',
        revision: '1',
        readOnly: true as const,
        tools: { query_mcp_sales: schemaHash({}) },
      },
    },
  },
};
function setup() {
  let granted = true;
  const request = jest.fn(async (url: string, options: RequestInit) => {
    expect(new Headers(options.headers).get('Authorization')).toBe('Bearer signed');
    if (url.endsWith('/v1/chat/completions'))
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '{"servers":["sales"]}' } }] }),
      );
    return new Response(JSON.stringify({ resource_ids: granted ? ['resource-sales'] : [] }));
  });
  const access = createEnterpriseAccess(request);
  access.configure(config);
  const run = (work: () => Promise<void>) =>
    new Promise<void>((resolve, reject) =>
      access.run(user, () => {
        work().then(resolve, reject);
      }),
    );
  return {
    access,
    run,
    request,
    revoke: () => {
      granted = false;
    },
  };
}
it('rechecks execution after cached catalog authorization and blocks revoked results', async () => {
  const { access, run, revoke } = setup();
  await run(async () => {
    await access.automatic('Sales', async () => ['sales']);
    await access.assertTool('query_mcp_sales');
    revoke();
    await expect(access.assertResult('query_mcp_sales')).rejects.toMatchObject({ status: 403 });
    await expect(access.assertTool('query_mcp_sales')).rejects.toMatchObject({ status: 403 });
  });
});
it('rejects unauthorized injected tools and reserves budget atomically under concurrency', async () => {
  const { access, run } = setup();
  await run(async () => {
    await access.automatic('Sales', async () => ['sales']);
    await expect(access.assertTool('write_mcp_sales')).rejects.toMatchObject({ status: 403 });
    const results = await Promise.allSettled([
      access.assertTool('query_mcp_sales'),
      access.assertTool('query_mcp_sales'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });
});
it('manual calls do not reuse the request catalog decision', async () => {
  const { access, run, revoke } = setup();
  await run(async () => {
    expect(await access.allows('mcp', 'sales')).toBe(true);
    revoke();
    await expect(access.assertTool('query_mcp_sales')).rejects.toMatchObject({ status: 403 });
  });
});
it('missing authenticated scope cannot start automatic selection', async () => {
  await expect(setup().access.automatic('Sales', async () => ['sales'])).rejects.toThrow();
});

it('invalidates an in-flight plan after a reviewed publication changes', async () => {
  const { access, run } = setup();
  await run(async () => {
    await access.automatic('Sales', async () => ['sales']);
    access.configure({
      ...config,
      autoMcp: {
        ...config.autoMcp,
        cards: { sales: { ...config.autoMcp.cards.sales, revision: '2' } },
      },
    });
    await expect(access.assertTool('query_mcp_sales')).rejects.toMatchObject({ status: 403 });
  });
});

it('forwards prior user questions to the selector gateway request', async () => {
  const { access, run, request } = setup();
  await run(async () => {
    await access.automatic('2月呢', async () => ['sales'], undefined, ['3月华衡销售提成复核包']);
  });
  const selectorCall = request.mock.calls.find(([url]) => url.endsWith('/v1/chat/completions'));
  expect(selectorCall).toBeDefined();
  const body = JSON.parse(String(selectorCall?.[1]?.body)) as {
    messages: Array<{ role: string; content: string }>;
  };
  expect(JSON.parse(body.messages[1].content)).toEqual({
    prior_user_questions: ['3月华衡销售提成复核包'],
    current_question: '2月呢',
  });
});

it('rejects a result when the final catalog recheck consumes the remaining budget', async () => {
  const { access, run } = setup();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    await run(async () => {
      const native = jest.fn(async () => ['sales']);
      await access.automatic('Sales', native);
      await access.assertTool('query_mcp_sales');
      native.mockImplementationOnce(async () => {
        clock.mockReturnValue(1000 + config.autoMcp.durationMs);
        return ['sales'];
      });
      await expect(access.assertResult('query_mcp_sales')).rejects.toMatchObject({
        code: 'auto_mcp_unavailable',
      });
    });
  } finally {
    clock.mockRestore();
  }
});

it('counts a parallel batch separately from authorized calls and actual dispatch', async () => {
  const { access, run } = setup();
  await run(async () => {
    await access.automatic('Sales', async () => ['sales']);
    const name = 'query_mcp_sales';
    const outcomes = await Promise.allSettled([access.assertTool(name), access.assertTool(name)]);
    expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
    access.recordAutomaticDispatch(name);
    await access.assertResult(name);
    expect(access.finishAutomaticTool()).toMatchObject({
      reason: 'calls',
      requested: 2,
      admitted: 1,
      dispatched: 1,
    });
    expect(access.automaticLimit()).toBe('calls');
    expect(access.finishAutomaticTool()).toBeUndefined();
    await expect(access.assertTool(name)).rejects.toMatchObject({ code: 'auto_mcp_unavailable' });
    expect(() => access.recordAutomaticDispatch(name)).toThrow();
  });
  await run(async () => {
    expect(access.automaticLimit()).toBeUndefined();
    expect(access.finishAutomaticTool()).toBeUndefined();
  });
});

it('does not cut off legitimate intermediate calls, but checks time again at dispatch', async () => {
  const { access, run } = setup();
  access.configure({ ...config, autoMcp: { ...config.autoMcp, maxCalls: 3 } });
  const clock = jest.spyOn(Date, 'now').mockReturnValue(2000);
  try {
    await run(async () => {
      const name = 'query_mcp_sales';
      await access.automatic('Sales', async () => ['sales']);
      await access.assertTool(name);
      access.recordAutomaticDispatch(name);
      expect(access.finishAutomaticTool()).toBeUndefined();
      await access.assertTool(name);
      clock.mockReturnValue(2000 + config.autoMcp.durationMs);
      expect(() => access.recordAutomaticDispatch(name)).toThrow();
      expect(access.finishAutomaticTool()).toMatchObject({
        reason: 'deadline',
        requested: 2,
        admitted: 2,
        dispatched: 1,
      });
    });
  } finally {
    clock.mockRestore();
  }
});
