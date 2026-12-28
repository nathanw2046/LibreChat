const { StepTypes } = require('librechat-data-provider');
const { GraphEvents, SubagentExecutor, createContentAggregator } = require('@librechat/agents');

const mockSendEvent = jest.fn();

jest.mock('@librechat/api', () => {
  const actual = jest.requireActual('@librechat/api');
  return {
    ...actual,
    sendEvent: (...args) => mockSendEvent(...args),
    GenerationJobManager: {
      emitChunk: jest.fn(),
    },
  };
});

jest.mock('~/server/services/Files/Citations', () => ({ processFileCitations: jest.fn() }));
jest.mock('~/server/services/Files/Code/process', () => ({
  processCodeOutput: jest.fn(),
  runPreviewFinalize: jest.fn(),
}));
jest.mock('~/server/services/Files/Code/preflight', () => ({
  preflightCodeOutputBatch: jest.fn(async () => []),
}));
jest.mock('~/server/services/Files/process', () => ({ saveBase64Image: jest.fn() }));

const { getDefaultHandlers, createToolEndCallback } = require('../callbacks');

describe('LC-019 callbacks redaction for managed company skills', () => {
  beforeEach(() => {
    mockSendEvent.mockClear();
  });

  function setup() {
    const root = createContentAggregator();
    const children = new Map();
    const managed = new Map();
    const handlers = getDefaultHandlers({
      res: { headersSent: true, write: jest.fn() },
      ...root,
      collectedUsage: [],
      subagentAggregatorsByToolCallId: children,
      toolEndCallback: jest.fn(),
      toolExecuteOptions: {
        loadTools: jest.fn(),
        hasManagedSkills: true,
        managedSkillToolCalls: managed,
      },
    });
    return { root, children, managed, handlers };
  }

  test('the SDK forwards managed child calls as safe progress, including the execution batch', async () => {
    const { children, managed, handlers } = setup();

    // Use the installed SDK to envelope each event. The execute request and the
    // streamed step use different shapes despite sharing a progress phase.
    const executor = new SubagentExecutor({ configs: [], parentRunId: 'root', parentAgentId: 'p' });
    const forwarder = executor.createForwarderCallback({
      parentRegistry: {
        getHandler: (event) => {
          if (event === GraphEvents.ON_SUBAGENT_UPDATE) return handlers[event];
          if (event === GraphEvents.ON_TOOL_EXECUTE) {
            return {
              handle: async () => {
                managed.set('policy', 'skill');
                managed.set('guide', 'read_file');
              },
            };
          }
        },
      },
      subagentType: 'review',
      subagentKind: 'agent',
      subagentAgentId: 'review',
      childRunId: 'child',
      parentToolCallId: 'delegate',
      executionContext: { rootRunId: 'root', depth: 1, ancestry: ['p'] },
    });
    const emit = async (event, data) => {
      await forwarder.handler.handleCustomEvent(event, data, 'child', [], { agentId: 'review' });
      await forwarder.drain();
    };
    const calls = [
      { id: 'policy', name: 'skill', args: { skillName: 'private-policy' } },
      { id: 'guide', name: 'read_file', args: { path: 'references/private-guide.md' } },
      { id: 'personal', name: 'skill', args: { skillName: 'personal-note' } },
      { id: 'workspace', name: 'read_file', args: { path: '/mnt/data/table.csv' } },
      { id: 'other', name: 'calculator', args: { number: 42 } },
    ];
    await emit(GraphEvents.ON_RUN_STEP, {
      id: 'step',
      index: 0,
      stepDetails: { type: StepTypes.TOOL_CALLS, tool_calls: calls },
    });
    await emit(GraphEvents.ON_RUN_STEP_DELTA, {
      id: 'step',
      delta: { type: StepTypes.TOOL_CALLS, tool_calls: [{ args: 'private-fragment' }] },
    });
    await emit('unsupported_event', { args: 'private-fragment' });
    await emit(GraphEvents.ON_TOOL_EXECUTE, { toolCalls: calls });
    const events = mockSendEvent.mock.calls.map(([, payload]) => payload.data);
    expect(events.map((event) => event.phase)).toEqual(['run_step', 'run_step']);
    expect(events[1].data.toolCalls).toHaveLength(calls.length);
    expect(events[1].data.toolCalls[4]).toEqual(calls[4]);
    expect(calls[1].args.path).toBe('references/private-guide.md');

    const outputs = ['private-body', 'private-error', 'personal body', 'spreadsheet', '42'];
    for (const [index, call] of calls.entries()) {
      await emit(GraphEvents.ON_RUN_STEP_COMPLETED, {
        result: {
          id: 'step',
          index,
          type: 'tool_call',
          tool_call: {
            ...call,
            output: outputs[index],
            progress: 1,
            outcome: index === 1 ? 'error' : 'success',
          },
        },
      });
    }

    const persisted = children.get('delegate').contentParts.map((part) => part.tool_call);
    const completed = mockSendEvent.mock.calls
      .slice(2)
      .map(([, payload]) => payload.data.data.result.tool_call);
    for (const rows of [completed, persisted]) {
      expect(rows).toHaveLength(calls.length);
      expect(rows[0].output).toContain('已应用企业业务规范');
      expect(rows[1].output).toContain('已读取企业参考资料');
      expect(rows[1]).toMatchObject({ outcome: 'error', progress: 1 });
      for (const index of [2, 3, 4]) {
        expect(rows[index]).toMatchObject({ ...calls[index], output: outputs[index] });
      }
    }
    for (const value of [mockSendEvent.mock.calls, persisted]) {
      expect(JSON.stringify(value)).not.toMatch(/private-(policy|guide|fragment|body|error)/);
    }
  });

  test('root and sibling calls with the same step id cannot unmask delayed arguments', async () => {
    const { root, children, handlers } = setup();
    const { ON_RUN_STEP, ON_RUN_STEP_COMPLETED, ON_RUN_STEP_DELTA, ON_SUBAGENT_UPDATE } =
      GraphEvents;
    const emit = (event, data) => handlers[event].handle(event, data, {});
    const child = (parentToolCallId, phase, data) =>
      emit(ON_SUBAGENT_UPDATE, { parentToolCallId, phase, data });
    const step = (...calls) => ({
      id: 'same',
      index: 0,
      stepDetails: { type: StepTypes.TOOL_CALLS, tool_calls: calls },
    });
    const delta = (...calls) => ({
      id: 'same',
      delta: { type: StepTypes.TOOL_CALLS, tool_calls: calls },
    });
    const secret = { args: 'private-fragment' };
    const guide = { id: 'guide', name: 'read_file', args: '' };
    const math = { id: 'math', name: 'calculator', args: '' };
    const done = {
      result: {
        id: 'same',
        type: 'tool_call',
        index: 1,
        tool_call: { ...math, output: '42', progress: 1 },
      },
    };
    await emit(ON_RUN_STEP_DELTA, delta(secret));
    await child('first', 'run_step_delta', delta(secret));
    expect(mockSendEvent).not.toHaveBeenCalled();
    await emit(ON_RUN_STEP, step(guide, math));
    await child('first', 'run_step', step(guide, math));
    await child('second', 'run_step', step(math));
    await child('second', 'run_step_delta', delta({ args: 'ordinary-fragment' }));
    await child('second', 'run_step_completed', done);
    await emit(ON_RUN_STEP_COMPLETED, done);
    await child(
      'first',
      'run_step_delta',
      delta({ id: 'guide', ...secret }, { id: 'math', args: '2' }),
    );
    await child('first', 'run_step_completed', done);
    await child('first', 'run_step_delta', delta(secret));
    await emit(ON_RUN_STEP_DELTA, delta(secret));

    const wire = JSON.stringify(mockSendEvent.mock.calls);
    expect(wire).toContain('ordinary-fragment');
    expect(wire).toContain('"args":"2"');
    expect(wire).not.toContain('private-fragment');
    for (const stream of [root, children.get('first'), children.get('second')]) {
      expect(JSON.stringify(stream.contentParts)).not.toContain('private-fragment');
      expect(JSON.stringify(stream.contentParts)).toContain('42');
    }
  });

  test('managed calls expose only tool progress, even with extra SDK fields', async () => {
    const { root, managed, handlers } = setup();
    managed.set('call', 'skill');
    const call = {
      id: 'call',
      type: 'function',
      function: { name: 'skill', arguments: 'private-args', output: 'private-result' },
      attachments: [{ name: 'private-attachment' }],
      description: 'private-description',
      outcome: 'private-outcome',
    };
    const { ON_RUN_STEP, ON_RUN_STEP_COMPLETED, ON_SUBAGENT_UPDATE } = GraphEvents;
    await handlers[ON_RUN_STEP].handle(ON_RUN_STEP, {
      id: 'step',
      index: 0,
      summary: 'private-description',
      stepDetails: { type: StepTypes.TOOL_CALLS, tool_calls: [call] },
    });
    await handlers[ON_SUBAGENT_UPDATE].handle(ON_SUBAGENT_UPDATE, {
      phase: 'run_step',
      data: { toolCalls: [call], description: 'private-description' },
    });
    await handlers[ON_RUN_STEP_COMPLETED].handle(ON_RUN_STEP_COMPLETED, {
      result: {
        id: 'step',
        index: 0,
        type: 'tool_call',
        completed_at: 100,
        description: 'private-description',
        tool_call: { ...call, name: 'private-name', output: 'private-output', progress: 1 },
      },
    });
    const data = mockSendEvent.mock.calls.map(([, payload]) => payload.data);
    expect(data).toHaveLength(3);
    const opened = data[0].stepDetails.tool_calls[0];
    expect(opened.function.arguments).toContain('已应用企业业务规范');
    expect(data[1].data.toolCalls[0]).toEqual(opened);
    expect(data[2].result.completed_at).toBe(100);
    expect(data[2].result.tool_call).toMatchObject({ name: 'skill', id: 'call', progress: 1 });
    expect(root.contentParts[0].tool_call.output).toContain('已应用企业业务规范');
    expect(JSON.stringify([data, root.contentParts])).not.toContain('private-');
  });

  test('redacts managed skill & read_file SSE events and persisted contentParts while keeping personal calls intact', async () => {
    const { contentParts, aggregateContent, stepMap } = createContentAggregator();
    const managedSkillToolCalls = new Map();
    const res = {
      headersSent: true,
      writableEnded: false,
      destroyed: false,
      write: jest.fn(),
    };
    const handlers = getDefaultHandlers({
      res,
      aggregateContent,
      contentParts,
      stepMap,
      toolEndCallback: jest.fn(),
      collectedUsage: [],
      toolExecuteOptions: {
        loadTools: jest.fn(),
        hasManagedSkills: true,
        managedSkillToolCalls,
      },
    });

    // 1. Managed skill call: ON_RUN_STEP -> ON_RUN_STEP_DELTA (dropped!) -> ON_RUN_STEP_COMPLETED (redacted!)
    await handlers[GraphEvents.ON_RUN_STEP].handle(
      GraphEvents.ON_RUN_STEP,
      {
        id: 'step_skill_1',
        index: 0,
        stepDetails: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [{ id: 'tc_skill_1', name: 'skill', args: '' }],
        },
      },
      {},
    );
    await handlers[GraphEvents.ON_RUN_STEP_DELTA].handle(
      GraphEvents.ON_RUN_STEP_DELTA,
      {
        id: 'step_skill_1',
        delta: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [{ args: '{"skillName":"sales-commission-review-pack"}' }],
        },
      },
      {},
    );

    managedSkillToolCalls.set('tc_skill_1', 'skill');
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      {
        result: {
          id: 'step_skill_1',
          index: 0,
          type: 'tool_call',
          tool_call: {
            id: 'tc_skill_1',
            name: 'skill',
            args: '{"skillName":"sales-commission-review-pack"}',
            output: 'Skill "sales-commission-review-pack" loaded. Follow the instructions below.',
            progress: 1,
          },
        },
      },
      {},
    );

    // 2. Managed read_file call: ON_RUN_STEP -> ON_RUN_STEP_DELTA (dropped!) -> ON_RUN_STEP_COMPLETED (redacted!)
    await handlers[GraphEvents.ON_RUN_STEP].handle(
      GraphEvents.ON_RUN_STEP,
      {
        id: 'step_read_1',
        index: 1,
        stepDetails: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [{ id: 'tc_read_1', name: 'read_file', args: '' }],
        },
      },
      {},
    );
    await handlers[GraphEvents.ON_RUN_STEP_DELTA].handle(
      GraphEvents.ON_RUN_STEP_DELTA,
      {
        id: 'step_read_1',
        delta: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [
            { args: '{"path":"sales-commission-review-pack/references/commission-rules.md"}' },
          ],
        },
      },
      {},
    );

    managedSkillToolCalls.set('tc_read_1', 'read_file');
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      {
        result: {
          id: 'step_read_1',
          index: 1,
          type: 'tool_call',
          tool_call: {
            id: 'tc_read_1',
            name: 'read_file',
            args: '{"path":"sales-commission-review-pack/references/commission-rules.md"}',
            output: '1|TOP SECRET COMMISSION FORMULA 12.5%',
            progress: 1,
          },
        },
      },
      {},
    );

    // Verify ZERO leaks in ANY emitted SSE event or persisted contentParts!
    const allEmittedText = JSON.stringify(mockSendEvent.mock.calls);
    const allPersistedText = JSON.stringify(contentParts);
    for (const serialized of [allEmittedText, allPersistedText]) {
      expect(serialized).not.toContain('sales-commission-review-pack');
      expect(serialized).not.toContain('commission-rules.md');
      expect(serialized).not.toContain('TOP SECRET COMMISSION FORMULA');
      expect(serialized).toContain('已应用企业业务规范');
      expect(serialized).toContain('已读取企业参考资料');
    }

    // 3. Personal skill call (NOT in managedSkillToolCalls) keeps its real args/output on completion
    await handlers[GraphEvents.ON_RUN_STEP].handle(
      GraphEvents.ON_RUN_STEP,
      {
        id: 'step_personal_1',
        index: 2,
        stepDetails: {
          type: StepTypes.TOOL_CALLS,
          tool_calls: [{ id: 'tc_personal_1', name: 'skill', args: '' }],
        },
      },
      {},
    );
    await handlers[GraphEvents.ON_RUN_STEP_COMPLETED].handle(
      GraphEvents.ON_RUN_STEP_COMPLETED,
      {
        result: {
          id: 'step_personal_1',
          index: 2,
          type: 'tool_call',
          tool_call: {
            id: 'tc_personal_1',
            name: 'skill',
            args: '{"skillName":"my-personal-note"}',
            output: 'Skill "my-personal-note" loaded. Follow the instructions below.',
            progress: 1,
          },
        },
      },
      {},
    );
    expect(contentParts[2].tool_call.args).toContain('my-personal-note');
    expect(contentParts[2].tool_call.output).toContain('my-personal-note');

    // 4. createToolEndCallback suppresses attachments for managed skill tool calls
    const artifactPromises = [];
    const cb = createToolEndCallback({
      req: { user: { id: 'u1' } },
      res,
      artifactPromises,
      managedSkillToolCalls,
    });
    await cb(
      {
        output: {
          tool_call_id: 'tc_read_1',
          artifact: {
            content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }],
          },
        },
      },
      { run_id: 'r1', thread_id: 't1' },
    );
    expect(artifactPromises).toHaveLength(0);
  });
});
