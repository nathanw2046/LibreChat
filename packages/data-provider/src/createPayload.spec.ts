import type { TSubmission } from './types';
import type { TMessage } from './schemas';
import createPayload from './createPayload';
import { EModelEndpoint } from './schemas';

const previewedResponse = {
  messageId: 'response-1',
  conversationId: 'convo-1',
  parentMessageId: 'user-1',
  isCreatedByUser: false,
  text: '',
  content: [
    {
      type: 'tool_call',
      tool_call: {
        id: 'call_1',
        name: 'bash_tool',
        args: '{"command":"make"}',
        output: 'head…tail',
        outputTruncated: true,
        outputLength: 40_000,
      },
    },
  ],
} as unknown as TMessage;

describe('createPayload', () => {
  it('omits hidden manual choices only from the automatic request, including retries', () => {
    const agent = { autoMcp: true, mcp: ['manual'], skills: true };
    const submission: TSubmission = {
      userMessage: { ...previewedResponse, text: 'hello', isCreatedByUser: true },
      messages: [],
      isTemporary: false,
      conversation: { conversationId: 'new', endpoint: EModelEndpoint.openAI },
      endpointOption: { endpoint: EModelEndpoint.openAI },
      ephemeralAgent: agent,
    };
    const first = createPayload(submission).payload;
    expect(first.ephemeralAgent).toStrictEqual({ autoMcp: true, skills: true });
    expect(createPayload(submission).payload).toEqual(first);
    expect(agent.mcp).toEqual(['manual']);
    const manual = { ...agent, autoMcp: false };
    const next = createPayload({ ...submission, ephemeralAgent: manual }).payload;
    expect(next.ephemeralAgent).toStrictEqual(manual);
  });

  it('keeps attachment ids in the command alone and refuses scope changes', () => {
    const mtAttachmentIds = ['43c2cce6-aaf0-4d69-800b-d1896fff60e0'];
    const submission = {
      userMessage: { text: '' },
      conversation: { conversationId: 'new', endpoint: 'MT Models' },
      endpointOption: { endpoint: 'MT Models' },
      mtAttachmentIds,
    } as unknown as TSubmission;
    const { server, payload } = createPayload(submission);
    expect(server).not.toContain(mtAttachmentIds[0]);
    expect(payload.mtAttachmentIds).toEqual(mtAttachmentIds);
    expect(payload.files).toBeUndefined();
    expect(() => createPayload({ ...submission, isTemporary: true })).toThrow();
    expect(() =>
      createPayload({ ...submission, mtProject: { id: 'a', files: [{ id: 'i', version: 'v' }] } }),
    ).toThrow();
    expect(() =>
      createPayload({
        ...submission,
        conversation: { ...submission.conversation, mtProjectChat: true },
      }),
    ).toThrow();
  });
  it('keeps private project references only on the submitted command across retries', () => {
    const mtProject = { id: 'private-id', files: [{ id: 'entry', version: 'v2' }] };
    const submission = {
      userMessage: { text: 'read' },
      conversation: { conversationId: 'new', endpoint: 'MT Models' },
      endpointOption: { endpoint: 'MT Models' },
      mtProject,
      clientRequestId: 'first-turn',
    } as unknown as TSubmission;
    const { server, payload } = createPayload(submission);
    expect(server).not.toContain(mtProject.id);
    expect(payload.mtProject).toEqual(mtProject);
    expect(() => createPayload({ ...submission, isTemporary: true })).toThrow(
      'UNSUPPORTED_CHAT_REQUEST',
    );
    expect(() =>
      createPayload({
        ...submission,
        endpointOption: { ...submission.endpointOption, endpoint: EModelEndpoint.agents },
      }),
    ).toThrow('UNSUPPORTED_CHAT_REQUEST');
    const existing = {
      ...submission,
      conversation: { ...submission.conversation, conversationId: 'convo-1' },
    };
    expect(() => createPayload(existing)).toThrow('UNSUPPORTED_CHAT_REQUEST');
    const follow = createPayload({
      ...existing,
      conversation: { ...existing.conversation, mtProjectChat: true },
    });
    expect(follow.payload.mtProject).toEqual(mtProject);
    expect(follow.payload).not.toHaveProperty('mtProjectChat');
    expect(createPayload(submission).payload).toEqual(payload);
    expect(JSON.stringify([submission.userMessage, submission.conversation])).not.toContain(
      mtProject.id,
    );
  });

  it.each([
    ['regenerate', { isRegenerate: true }],
    ['continue', { isEdited: true, isContinued: true }],
    ['edit and rerun', { isEdited: true, editedContent: { index: 0, type: 'text', text: 'x' } }],
  ])('never carries cached tool-call content on %s', (_name, flags) => {
    const submission = {
      userMessage: {
        messageId: 'user-1',
        conversationId: 'convo-1',
        parentMessageId: '00000000-0000-0000-0000-000000000000',
        isCreatedByUser: true,
        text: 'build it',
      },
      conversation: { conversationId: 'convo-1', endpoint: EModelEndpoint.agents },
      endpointOption: { endpoint: EModelEndpoint.agents, agent_id: 'agent_1' },
      messages: [previewedResponse],
      initialResponse: previewedResponse,
      ...flags,
    } as unknown as TSubmission;

    const { payload } = createPayload(submission);
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain('tool_call');
    expect(serialized).not.toContain('outputTruncated');
    expect(payload).not.toHaveProperty('content');
    expect(payload).not.toHaveProperty('messages');
  });
});
