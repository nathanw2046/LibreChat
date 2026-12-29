import type { TSubmission } from 'librechat-data-provider';
import type { ResumableRun } from './run';
import { isInitialNewConversation } from './messages';

/** Before CREATED, the pane still names "new". Do not search a user's active
 * conversations by time: concurrent, unrelated streams may share an epoch. */
type Target = { run: ResumableRun; streamId: string; epoch: number; signal: AbortSignal };
const pending = new WeakMap<TSubmission, Target>();

export function bindNewConversationAbort(
  submission: TSubmission,
  run: ResumableRun,
  streamId: string,
  epoch: number,
  signal: AbortSignal,
): void {
  if (signal.aborted || run.submission !== submission || !isInitialNewConversation(submission))
    return;
  const target = { run, streamId, epoch, signal };
  pending.set(submission, target);
  signal.addEventListener(
    'abort',
    () => {
      if (pending.get(submission) === target) pending.delete(submission);
    },
    { once: true },
  );
}

export function newConversationAbortStream(
  submission: TSubmission | null,
  generationCreatedAt: number,
): string | undefined {
  if (!submission) return;
  const target = pending.get(submission);
  if (!target || target.epoch !== generationCreatedAt || target.signal.aborted) return;
  const { run, streamId } = target;
  if (
    run.subscribedEpoch !== generationCreatedAt ||
    !run.optimisticStreamIds.has(streamId) ||
    run.createdStreamIds.has(streamId) ||
    run.identityConfirmed ||
    run.runEndPublished ||
    run.replacementHandoff ||
    run.submission?.clientRequestId !== submission.clientRequestId ||
    run.submission?.userMessage?.messageId !== submission.userMessage?.messageId
  )
    return;
  return streamId;
}
