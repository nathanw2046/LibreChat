import { once } from 'node:events';
import { ActivityLabelEvents, StepEvents, StepTypes } from 'librechat-data-provider';
import type { Response } from 'express';
import type { Generation, Event, Snapshot } from './contract';
import type { projection } from './projection';
import type { transport } from './transport';
import type { Check } from './transport';
import { checkSnapshot, isControlled, knowledgeScope, requireValid } from './contract';
import { userMessage, resumeState, reviewedKnowledgeAnswer } from './projection';
import { describeCreatedTurn } from '../../agents/turn';
import { confirmControlled } from './history';

export async function subscribe(
  res: Response & { flush?: () => void },
  expected: Generation & { snapshot: Snapshot },
  store: ReturnType<typeof projection>,
  resume: boolean,
  frames: AsyncIterable<Event>,
  check: Check,
  signal: AbortSignal,
  api: ReturnType<typeof transport>,
) {
  let current: Snapshot | undefined;
  let sequence = -1;
  let stepStarted = false;
  const write = async (value: object) => {
    signal.throwIfAborted();
    if (!res.headersSent) {
      res.set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store, no-transform',
        'X-Accel-Buffering': 'no',
      });
    }
    if (
      !res.write(
        'event: message\ndata: ' +
          JSON.stringify({ ...value, generationProtocolVersion: 2 }) +
          '\n\n',
      )
    ) {
      await once(res, 'drain', { signal });
    }
    res.flush?.();
  };
  for await (const event of frames) {
    requireValid(event.generation_id === expected.generation_id);
    if (event.public_seq <= sequence) continue;
    if (event.type === 'snapshot') {
      requireValid(!current && event.status === 'running');
      checkSnapshot(event, expected);
      const prior = expected.snapshot;
      requireValid(
        event.knowledge_chat === prior.knowledge_chat &&
          JSON.stringify(event.source_servers) === JSON.stringify(prior.source_servers) &&
          event.knowledge_text_only === prior.knowledge_text_only &&
          event.project_chat === prior.project_chat &&
          event.attachment_chat === prior.attachment_chat &&
          event.model === prior.model &&
          event.user.message_id === prior.user.message_id &&
          event.user.parent_message_id === prior.user.parent_message_id &&
          event.user.text === prior.user.text &&
          event.assistant.message_id === prior.assistant.message_id &&
          (prior.status === 'running'
            ? event.public_seq >= prior.public_seq
            : event.public_seq + 1 === prior.public_seq && !event.assistant.text),
      );
      await store.persist(event, check);
      current = event;
      sequence = event.public_seq;
      if (!resume) {
        if (isControlled(event)) await confirmControlled(api, event);
        await write({
          created: true,
          streamId: event.conversation_id,
          message: userMessage(event),
          turn: describeCreatedTurn({ responseMessageId: event.assistant.message_id }),
        });
      }
      if (resume || event.assistant.text) {
        if (isControlled(event)) await confirmControlled(api, event);
        await write({ sync: true, resumeState: resumeState(event), pendingEvents: [] });
      }
      continue;
    }
    requireValid(current && event.public_seq === sequence + 1);
    if (expected.snapshot.status !== 'running') {
      requireValid(
        event.type === 'final' &&
          event.status === expected.snapshot.status &&
          event.text === expected.snapshot.assistant.text,
      );
    }
    sequence = event.public_seq;
    if (event.type === 'final') {
      const result = {
        ...current,
        public_seq: sequence,
        status: event.status,
        assistant: { ...current.assistant, text: event.text },
      };
      checkSnapshot(result, expected);
      const packet = await store.persist(result, check);
      if (isControlled(result)) await confirmControlled(api, result);
      await write(
        result.knowledge_chat && !result.knowledge_text_only
          ? { ...packet, responseMessage: reviewedKnowledgeAnswer(packet.responseMessage) }
          : packet,
      );
      res.end();
      return;
    }
    await check();
    if (event.type === 'activity') {
      if (current.knowledge_chat)
        await api.checkKnowledge(check, knowledgeScope(current, 'delivery'));
      await write({
        event: ActivityLabelEvents.ON_ACTIVITY_LABEL,
        data: {
          index: 0,
          part: {
            type: 'activity_label',
            activity_label: event.label === 'reviewing' ? 'Reviewing' : 'Processing',
            activity_label_type: 'phase',
          },
        },
      });
      continue;
    }
    // Hold controlled text until its complete snapshot has passed the final check.
    if (isControlled(current)) continue;
    const responseId = current.assistant.message_id;
    if (!stepStarted) {
      stepStarted = true;
      await write({
        event: StepEvents.ON_RUN_STEP,
        data: {
          id: responseId,
          runId: responseId,
          index: 0,
          type: StepTypes.MESSAGE_CREATION,
          stepDetails: {
            type: StepTypes.MESSAGE_CREATION,
            message_creation: { message_id: responseId },
          },
        },
      });
    }
    await write({
      event: StepEvents.ON_MESSAGE_DELTA,
      data: { id: responseId, delta: { content: [{ type: 'text', text: event.text }] } },
    });
  }
  // No final, or a gap: disconnect. LC v2 fetches an authorized fresh snapshot.
  throw new Error('Incomplete projection');
}
