import { atom } from 'jotai';
import { atomFamily } from 'jotai/utils';
import {
  Constants,
  LocalStorageKeys,
  isAgentsEndpoint,
  isAssistantsEndpoint,
  isEphemeralAgentId,
  specWithholdsUserToggles,
} from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { ChatSettings } from '~/hooks/Chat/contract';
import { createStorageAtom, createTabIsolatedAtom } from './jotai-utils';
import { getRouteChatProjectId } from '~/utils/convos';
import { setTimestamp } from '~/utils/timestamps';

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
  if (harness === true && sources === true) return 'on-demand';
  return harness === false ? 'legacy' : 'off';
}

export function isUnifiedMcp(mode: McpMode) {
  return mode === 'on-demand' || mode === 'opt-in';
}

export function targetMcpMode(
  mode: McpMode,
  index: number,
  conversation: Partial<TConversation> | null,
  settings?: Pick<ChatSettings, 'config' | 'isTemporary' | 'addedConversation'>,
  privateInput = false,
  key = conversation?.conversationId ?? Constants.NEW_CONVO,
): McpMode {
  if (!conversation?.endpoint || mode === 'off') return 'off';
  if (
    isUnifiedMcp(mode) &&
    (String(conversation.endpoint) !== 'MT Models' ||
      !conversation.model?.trim() ||
      conversation.isTemporary ||
      conversation.spec ||
      conversation.chatProjectId ||
      (conversation.conversationId ?? Constants.NEW_CONVO) !== key ||
      (key !== Constants.NEW_CONVO && conversation.mtKnowledgeChat !== true) ||
      (index === 0 &&
        (settings?.isTemporary || settings?.addedConversation || getRouteChatProjectId())))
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
    const spec = settings?.config.modelSpecs?.find((item) => item.name === conversation.spec);
    if (!spec || specWithholdsUserToggles(spec)) return 'off';
  }
  return index === 0 ? mode : 'manual';
}

const empty: string[] = [];

/** Only a missing record returns the shared empty list. A saved [] is a user's
 * clear, and null is unreadable or unowned. Neither can be replaced by a retry. */
export function hasManualMcpRecord(picks: string[] | null) {
  return picks !== empty;
}

/** The native draft and its template are keyed by conversation alone. A unified
 * selection must never be restored from them or written back to them on switch.
 * null withholds the implicit default until the viewer makes a choice. */
const selections = atomFamily((scope: string) => {
  const key = LocalStorageKeys.LAST_MCP_ + scope;
  const saved = createTabIsolatedAtom<string[] | undefined>(key, undefined);
  return atom(
    (get) => {
      const list = get(saved);
      if (list !== undefined) {
        return Array.isArray(list) &&
          list.every((item) => typeof item === 'string' && item.length > 0)
          ? list
          : null;
      }
      try {
        if (localStorage.getItem(key) !== null) return null;
        // Pre-upgrade picks carry no account. Do not assign them to whoever logs in first.
        const [, suffix]: [string, string] = JSON.parse(scope);
        const raw = localStorage.getItem(LocalStorageKeys.LAST_MCP_ + suffix);
        if (raw !== null) {
          const old = JSON.parse(raw);
          if (!Array.isArray(old) || old.length) return null;
        }
        return empty;
      } catch {
        return null;
      }
    },
    (_get, set, list: string[]) => {
      set(saved, list);
      try {
        setTimestamp(key);
      } catch {
        // Storage may be unavailable. Keep the current tab's explicit selection.
      }
    },
  );
});

export function manualMcp(userId: string, key: string, hasSpecs: boolean) {
  const suffix = key === Constants.NEW_CONVO && hasSpecs ? Constants.spec_defaults_key : key;
  return selections(JSON.stringify([userId, suffix]));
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

/** Private composers have no registered draft. Match their acknowledgement by the
 * original submission object, never by the next conversation that happens to open. */
const pendingMcp = new WeakMap<object, { viewer: string; assign: (id: string) => void }>();

export function bindMcpLaunch(launch: object, viewer: string, assign: (id: string) => void) {
  const pending = { viewer, assign };
  pendingMcp.set(launch, pending);
  return () => {
    if (pendingMcp.get(launch) === pending) pendingMcp.delete(launch);
  };
}

export function adoptMcpLaunch(launch: object, viewer: string | undefined, id: string) {
  const pending = pendingMcp.get(launch);
  if (!pending) return;
  pendingMcp.delete(launch);
  if (
    viewer === pending.viewer &&
    id &&
    id !== Constants.NEW_CONVO &&
    id !== Constants.PENDING_CONVO
  ) {
    pending.assign(id);
  }
}

export function autoMcpEnabled(
  mode: McpMode,
  conversationId: string,
  choice: boolean | null | undefined,
  preference: boolean | undefined,
  manual: boolean,
) {
  if (!isUnifiedMcp(mode) && mode !== 'legacy') return false;
  const selected = conversationId === Constants.NEW_CONVO || choice === null ? preference : choice;
  return selected ?? (mode === 'on-demand' && !manual);
}
