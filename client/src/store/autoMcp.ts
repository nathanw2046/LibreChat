import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import {
  Constants,
  isAgentsEndpoint,
  isAssistantsEndpoint,
  isEphemeralAgentId,
  specWithholdsUserToggles,
} from 'librechat-data-provider';
import type { TConversation, TModelSpec } from 'librechat-data-provider';
import { createStorageAtom } from './jotai-utils';

export type McpMode = 'off' | 'manual' | 'legacy' | 'on-demand' | 'opt-in';

export interface ScopedPrivateInput {
  userId?: string | null;
  convoKey: string;
  personalProjectChoice?: {
    viewer?: string | null;
    conversation?: string | null;
  } | null;
  chatAttachments?: {
    viewer?: string | null;
    conversation?: string | null;
    items?: readonly unknown[];
  } | null;
}

/** Private project selections and temporary attachments only suppress MCP for the matching viewer and conversation. */
export function hasScopedPrivateInput({
  userId,
  convoKey,
  personalProjectChoice,
  chatAttachments,
}: ScopedPrivateInput): boolean {
  if (!userId) return false;
  const projectMatches =
    !!personalProjectChoice &&
    personalProjectChoice.viewer === userId &&
    (personalProjectChoice.conversation ?? Constants.NEW_CONVO) === convoKey;
  const attachmentsMatch =
    !!chatAttachments?.items?.length &&
    chatAttachments.viewer === userId &&
    (chatAttachments.conversation ?? Constants.NEW_CONVO) === convoKey;
  return projectMatches || attachmentsMatch;
}

/** A deployment can use the unified chat entry before it supports MCP. */
export function chatMcpMode(harness?: boolean, sources?: boolean): McpMode {
  if (harness && sources) return 'opt-in';
  return harness === false ? 'legacy' : 'off';
}

export function targetMcpMode(
  mode: McpMode,
  index: number,
  conversation: Partial<TConversation> | null,
  specs?: TModelSpec[],
  privateInput = false,
): McpMode {
  if (!conversation?.endpoint || mode === 'off') return 'off';
  if (
    mode === 'opt-in' &&
    (String(conversation.endpoint) !== 'MT Models' ||
      conversation.isTemporary ||
      conversation.spec ||
      conversation.chatProjectId ||
      (conversation.conversationId &&
        conversation.conversationId !== Constants.NEW_CONVO &&
        !conversation.mtKnowledgeChat))
  )
    return 'off';
  const endpoint = conversation.endpointType ?? conversation.endpoint;
  if (
    index === 1 ||
    (index === 0 && privateInput) ||
    !isEphemeralAgentId(conversation.agent_id) ||
    conversation.assistant_id ||
    isAgentsEndpoint(endpoint) ||
    isAssistantsEndpoint(endpoint) ||
    conversation.mtProjectChat ||
    conversation.mtAttachmentChat
  )
    return 'off';
  if (conversation.spec) {
    const spec = specs?.find((item) => item.name === conversation.spec);
    if (!spec || specWithholdsUserToggles(spec)) return 'off';
  }
  return index === 0 ? mode : 'manual';
}

/** Missing is distinct from an explicit opt-out. A corrupt or unreadable key never opts in. */
export const autoMcpPreference = atomFamily((userId: string) => {
  const key = `mt:auto-mcp:${userId}`;
  const stored = createStorageAtom<boolean | undefined>(key, undefined);
  return atom(
    (get) => {
      const value = get(stored);
      if (value !== undefined) return value === true;
      try {
        return localStorage.getItem(key) === null ? undefined : false;
      } catch {
        return false;
      }
    },
    (_get, set, enabled: boolean) => set(stored, enabled),
  );
});

/** null is unmounted, undefined is a snapshot of an account with no preference. */
export const autoMcpConversation = atomFamily((_key: string) =>
  atom<boolean | undefined | null>(null),
);

export function autoMcpEnabled(
  mode: McpMode,
  conversationId: string,
  choice: boolean | null | undefined,
  preference: boolean | undefined,
  manual: boolean,
) {
  if (mode !== 'on-demand' && mode !== 'legacy' && mode !== 'opt-in') return false;
  const selected = conversationId === Constants.NEW_CONVO || choice === null ? preference : choice;
  return selected ?? (mode === 'on-demand' && !manual);
}
