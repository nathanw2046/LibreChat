const { StepTypes } = require('librechat-data-provider');
const { GraphEvents, createContentAggregator } = require('@librechat/agents');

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
          tool_calls: [{ args: '{"path":"sales-commission-review-pack/references/commission-rules.md"}' }],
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
          artifact: { content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] },
        },
      },
      { run_id: 'r1', thread_id: 't1' },
    );
    expect(artifactPromises).toHaveLength(0);
  });
});
