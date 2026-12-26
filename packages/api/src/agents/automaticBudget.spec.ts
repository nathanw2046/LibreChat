import { z } from 'zod';
import { DynamicStructuredTool } from '@librechat/agents/langchain/tools';
import { formatAgentMessages, Providers, GraphEvents } from '@librechat/agents';
import type { ToolExecuteBatchRequest } from '@librechat/agents';
import { enterpriseAccess } from '~/enterprise/access';
import { createRun } from './run';

const toolName = 'query_mcp_sales';

afterEach(() => jest.restoreAllMocks());

it.each(['direct', 'dispatched', 'failed'])(
  'retires an exhausted MCP after a %s tool call and retains evidence',
  async (mode) => {
    const execute = jest.fn(async () => 'verified-result-123');
    const tool = new DynamicStructuredTool({
      name: toolName,
      description: 'Read sales',
      schema: z.object({}),
      func: execute,
    });
    jest.spyOn(enterpriseAccess, 'hasAutomaticTools').mockReturnValue(true);
    const batch = jest.spyOn(enterpriseAccess, 'finishAutomaticTool').mockReturnValue({
      names: new Map([[toolName, 'digest']]),
      reason: 'calls',
      requested: 1,
      admitted: 1,
      dispatched: 1,
    });
    const requests: Array<{ tools?: unknown[]; messages: unknown[] }> = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)));
      const again = requests.length === 1;
      const delta = again
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: 'call-1',
                type: 'function',
                function: { name: toolName, arguments: '{}' },
              },
            ],
          }
        : { role: 'assistant', content: 'Limited answer' };
      const reason = again ? 'tool_calls' : 'stop';
      const chunks = [delta, {}].map(
        (part, index) =>
          'data: ' +
          JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            model: 'gpt-4o',
            created: 1,
            choices: [
              {
                index: 0,
                delta: part,
                finish_reason: index ? reason : null,
              },
            ],
          }) +
          '\n\n',
      );
      return new Response(chunks.join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const agent = {
      id: 'agent_root',
      name: 'agent_root',
      provider: Providers.OPENAI,
      endpoint: Providers.OPENAI,
      instructions: 'Query sales.',
      tools: mode === 'direct' ? [tool] : [],
      toolDefinitions:
        mode === 'direct'
          ? undefined
          : [
              {
                name: toolName,
                description: 'Read sales',
                schema: { type: 'object', properties: {} },
              },
            ],
      maxContextTokens: 8192,
      model_parameters: {
        model: 'gpt-4o',
        maxTokens: 128,
        streaming: true,
        apiKey: 'fixture',
        configuration: { baseURL: 'https://model.invalid/v1' },
      },
    };
    const { messages } = formatAgentMessages([{ role: 'user', content: 'Sales?' }] as never, {});
    const run = await createRun({
      customHandlers:
        mode === 'direct'
          ? undefined
          : {
              [GraphEvents.ON_TOOL_EXECUTE]: {
                handle: async (_event: string, data: ToolExecuteBatchRequest) => {
                  data.resolve([
                    {
                      toolCallId: data.toolCalls[0].id,
                      content: await execute(),
                      errorMessage: mode === 'failed' ? 'lookup failed' : undefined,
                      status: mode === 'failed' ? 'error' : 'success',
                    },
                  ]);
                },
              },
            },
      agents: [agent] as never,
      messages,
      runId: 'test-limited',
      signal: new AbortController().signal,
      streaming: true,
      streamUsage: true,
      user: { id: 'test' } as never,
    });
    await run.processStream(
      { messages },
      { configurable: { thread_id: 'test-limited' }, recursionLimit: 8, version: 'v2' },
    );
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[0].tools)).toContain(toolName);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(requests[1].tools ?? []).toHaveLength(0);
    expect(JSON.stringify(requests[1].messages)).toContain(
      mode === 'failed' ? 'lookup failed' : 'verified-result-123',
    );
    expect(JSON.stringify(requests[1].messages)).toContain('Automatic MCP queries have ended');
    if (mode === 'direct') expect(agent.tools).toEqual([tool]);
    else expect(agent.toolDefinitions).toHaveLength(1);
  },
);
