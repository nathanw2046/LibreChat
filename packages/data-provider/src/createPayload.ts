import type * as t from './types';
import { attachmentIds } from './chatAttachments';
import { EndpointURLs } from './config';
import * as s from './schemas';

/** Resolves the browser's IANA timezone so the server can localize prompt variables. */
function getUserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The route a turn for an agents-route endpoint is posted to. Custom endpoint names are
 * user-defined and may contain `/`, which would otherwise split into extra path segments and
 * miss the `/:endpoint` route.
 */
export const generationServer = (endpoint: string): string =>
  `${EndpointURLs[s.EModelEndpoint.agents]}/${encodeURIComponent(endpoint)}`;

export default function createPayload(submission: t.TSubmission) {
  const {
    isEdited,
    addedConvo,
    userMessage,
    isContinued,
    isTemporary,
    isRegenerate,
    compact,
    conversation,
    editedContent,
    ephemeralAgent,
    endpointOption,
    manualSkills,
    codeApprovalMode,
    codeEnvironmentMode,
    codeWorkspaces,
    clientRequestId,
    recoverySteerId,
    expectedPredecessorCreatedAt,
  } = submission;
  const { conversationId } = s.tConvoUpdateSchema.parse(conversation);
  const { endpoint: _e, endpointType } = endpointOption as {
    endpoint: s.EModelEndpoint;
    endpointType?: s.EModelEndpoint;
  };

  const endpoint = _e as s.EModelEndpoint;
  // Never route a stale private selection through a different endpoint or scope.
  if (
    (submission.mtProject || submission.mtAttachmentIds) &&
    (String(endpoint) !== 'MT Models' ||
      isTemporary ||
      (submission.mtProject &&
        conversationId &&
        conversationId !== 'new' &&
        conversation?.mtProjectChat !== true) ||
      (submission.mtAttachmentIds &&
        (submission.mtProject ||
          conversation?.mtProjectChat ||
          !attachmentIds.safeParse(submission.mtAttachmentIds).success ||
          userMessage.files?.length)) ||
      addedConvo ||
      isRegenerate ||
      isEdited ||
      isContinued ||
      compact)
  ) {
    throw new Error('UNSUPPORTED_CHAT_REQUEST');
  }
  let server = generationServer(endpoint);
  if (s.isAssistantsEndpoint(endpoint)) {
    server =
      EndpointURLs[(endpointType ?? endpoint) as 'assistants' | 'azureAssistants'] +
      (isEdited ? '/modify' : '');
  }

  // The local submission also seeds the next turn's composer, which must keep manual picks.
  let agent = s.isAssistantsEndpoint(endpoint) ? undefined : ephemeralAgent;
  if (agent?.autoMcp === true && agent.mcp != null) {
    agent = { ...agent };
    delete agent.mcp;
  }

  const payload: t.TPayload = {
    ...userMessage,
    ...endpointOption,
    mtProject: submission.mtProject,
    mtAttachmentIds: submission.mtAttachmentIds,
    endpoint,
    addedConvo,
    isTemporary,
    /** A compaction borrows the regenerate shape client-side only: the server
     *  must see it as a compaction, never as a regenerated user turn. */
    isRegenerate: compact === true ? undefined : isRegenerate,
    ...(compact === true && { compact: true }),
    editedContent,
    conversationId,
    isContinued: !!(isEdited && isContinued),
    ephemeralAgent: agent,
    manualSkills: s.isAssistantsEndpoint(endpoint) ? undefined : manualSkills,
    codeApprovalMode: s.isAssistantsEndpoint(endpoint) ? undefined : codeApprovalMode,
    codeEnvironmentMode: s.isAssistantsEndpoint(endpoint) ? undefined : codeEnvironmentMode,
    codeWorkspaces: s.isAssistantsEndpoint(endpoint) ? undefined : codeWorkspaces,
    timezone: getUserTimezone(),
    clientRequestId,
    recoverySteerId,
    expectedPredecessorCreatedAt,
  };

  return { server, payload };
}
