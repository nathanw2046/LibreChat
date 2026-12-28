import { Constants } from 'librechat-data-provider';
import type { TSubmission } from 'librechat-data-provider';
import { newConversationAbortStream } from '../resumable/newConversationAbort';
import { createHost, createScheduler } from '../__fixtures__/resumable';
import { hydrateSubmissionMessages } from '../resumable/messages';
import { ResumableRun, mountSubmission } from '../resumable';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const makeSubmission = () =>
  ({
    clientRequestId: 'same-request-id',
    userMessage: {
      messageId: 'user',
      parentMessageId: Constants.NO_PARENT,
      conversationId: null,
      isCreatedByUser: true,
      text: 'question',
    },
    initialResponse: { messageId: 'answer' },
    conversation: { conversationId: Constants.NEW_CONVO, endpoint: 'MT Models' },
    endpointOption: { endpoint: 'MT Models' },
  }) as unknown as TSubmission;
const result = (streamId: string) => ({
  status: 'started',
  streamId,
  conversationId: streamId,
  generationCreatedAt: 123,
  generationProtocolVersion: 2,
  bindNewConversationAbort: true,
});
function mount(value: object, submission = makeSubmission()) {
  const host = createHost();
  const run = new ResumableRun(createScheduler().scheduler);
  (host.start as jest.Mock).mockResolvedValue(value);
  (host.cache.addOptimisticConversation as jest.Mock).mockImplementation(
    (streamId: string, source: TSubmission) => hydrateSubmissionMessages(source, streamId),
  );
  const close = mountSubmission(run, host, submission);
  return { host, run, close, submission };
}

describe('early stop before CREATED', () => {
  it('addresses only this exact mounted request even when two sessions share an epoch and request fields', async () => {
    const a = mount(result('first'));
    const b = mount(result('other'));
    expect(newConversationAbortStream(a.submission, 123)).toBeUndefined();
    await flush();
    expect(newConversationAbortStream(a.submission, 123)).toBe('first');
    expect(newConversationAbortStream(b.submission, 123)).toBe('other');
    expect(newConversationAbortStream({ ...a.submission }, 123)).toBeUndefined();
    expect(newConversationAbortStream(a.submission, 124)).toBeUndefined();
    expect(newConversationAbortStream(null, 123)).toBeUndefined();
    a.close();
    expect(newConversationAbortStream(a.submission, 123)).toBeUndefined();
    expect(newConversationAbortStream(b.submission, 123)).toBe('other');
    b.close();
  });

  it('an unmounted start cannot displace a newer binding even on the same source object', async () => {
    let release: (value: object) => void = () => {};
    const old = mount(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    old.close();
    const live = mount({ ...result('live'), status: 'resumed' }, old.submission);
    await flush();
    release(result('old'));
    await flush();
    expect(newConversationAbortStream(live.submission, 123)).toBe('live');
    live.close();
  });

  it.each([
    { bindNewConversationAbort: undefined },
    { generationProtocolVersion: 1 },
    { generationCreatedAt: undefined },
    { status: 'settled' },
    { conversationId: 'wrong' },
  ])('requires an explicit matching live v2 response %j', async (details) => {
    const fixture = mount({ ...result('first'), ...details });
    await flush();
    expect(newConversationAbortStream(fixture.submission, 123)).toBeUndefined();
    fixture.close();
  });

  it.each(['created', 'handoff', 'terminal', 'released'])(
    'does not survive %s',
    async (transition) => {
      const fixture = mount(result('first'));
      await flush();
      expect(newConversationAbortStream(fixture.submission, 123)).toBe('first');
      if (transition === 'created') fixture.run.createdStreamIds.add('first');
      if (transition === 'handoff') fixture.run.replacementHandoff = true;
      if (transition === 'terminal') fixture.run.runEndPublished = true;
      if (transition === 'released') fixture.run.releaseStream('first');
      expect(newConversationAbortStream(fixture.submission, 123)).toBeUndefined();
      fixture.close();
    },
  );
});
