import { useRef, useEffect } from 'react';
import { useStore } from 'jotai';
import { useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { launchedConversationFamily } from '@librechat/chat/react';
import {
  Constants,
  QueryKeys,
  Permissions,
  PermissionTypes,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import type { TEndpointsConfig, TStartupConfig } from 'librechat-data-provider';
import type { ChatTurnsParams, TurnServices } from '@librechat/chat/react';
import {
  autoMcpConversation,
  autoMcpPreference,
  autoMcpEnabled,
  hasScopedPrivateInput,
  targetMcpMode,
  isUnifiedMcp,
  bindMcpLaunch,
  hasManualMcpRecord,
  manualMcp,
} from '~/store/autoMcp';
import {
  logger,
  requestChatFocus,
  markPasteSubmitted,
  bindComposerLaunch,
  getRouteChatProjectId,
  isTemporaryConversation,
} from '~/utils';
import { chatKnowledgeChoice, chatKnowledgeScope } from '~/store/chatKnowledge';
import useGetConversation from '~/hooks/Conversations/useGetConversation';
import useDiscardPastedFiles from '~/hooks/Files/useDiscardPastedFiles';
import useCodeApprovalMode from '~/hooks/Agents/useCodeApprovalMode';
import useSetFilesToDelete from '~/hooks/Files/useSetFilesToDelete';
import { useAgentsMapContext } from '~/Providers/AgentsMapContext';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { personalProjectChoice } from '~/store/personalProject';
import useCodeWorkspace from '~/hooks/Agents/useCodeWorkspace';
import { cancelUploads } from '~/hooks/Files/useFileHandling';
import { chatAttachments } from '~/store/chatAttachments';
import useHasAccess from '~/hooks/Roles/useHasAccess';
import { captureComposerDraft } from '~/utils/drafts';
import useUserKey from '~/hooks/Input/useUserKey';
import { isTargetReady } from './ask/guards';

/** The app's side of a pane's turns: its catalogs, router, composer files, code workspace and
 *  logger, for the package's `useTurns`. */
export default function useTurnServices({
  index,
  conversation,
}: Pick<ChatTurnsParams, 'index' | 'conversation'>): TurnServices {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const discardFiles = useDiscardPastedFiles(index, conversation?.conversationId);
  const setFilesToDelete = useSetFilesToDelete();
  const agentsMap = useAgentsMapContext();
  const settings = useChatSettings();
  const { config, auth, getEphemeralAgent } = settings;
  const canUseMcp = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  /**
   * The conversation main chat is being compared with rides along with main chat's turns, from
   * either of its panes. A conversation in any other pane is on its own: that comparison's
   * readiness, workspace and approvals have no say in what it can send.
   */
  const ridesMainChat = index === 0 || index === 1;
  const addedConversation = ridesMainChat ? settings.addedConversation : null;
  /**
   * Whether main chat's turns are temporary is the page's setting, which the route keeps in step
   * with the conversation on screen. A conversation in any other pane is not that conversation,
   * so its turns are temporary when it is, or when the deployment makes every chat so.
   */
  const isTemporary = ridesMainChat
    ? settings.isTemporary
    : isTemporaryConversation(conversation) || isForcedTemporaryRetention(config.retentionMode);
  const { getExpiry } = useUserKey(conversation?.endpoint ?? '');
  const getConversation = useGetConversation(index);
  const codeWorkspaceState = useCodeWorkspace(conversation, addedConversation);
  const codeApprovalState = useCodeApprovalMode(
    conversation,
    addedConversation,
    codeWorkspaceState.mode,
  );

  /** A send reads the newest render's values, even through a `readCodeInputs` it captured from an
   *  earlier render. */
  const codeReaders = useRef({
    workspace: codeWorkspaceState.readInputs,
    approval: codeApprovalState.readInputs,
  });
  codeReaders.current = {
    workspace: codeWorkspaceState.readInputs,
    approval: codeApprovalState.readInputs,
  };

  const readiness = useRef({ config, addedConversation });
  readiness.current = { config, addedConversation };

  const store = useStore();
  const hasSpecs = !!config.modelSpecs?.length;
  const unified = settings.mcpMode != null && isUnifiedMcp(settings.mcpMode);
  const privateInput = () =>
    hasScopedPrivateInput({
      userId: auth.user?.id,
      convoKey: conversation?.conversationId ?? Constants.NEW_CONVO,
      personalProjectChoice: store.get(personalProjectChoice),
      chatAttachments: store.get(chatAttachments),
    });
  /** The composer draft follows the conversation a submission launches; the package writes the
   *  launch just before it publishes the submission, and the subscription binds it inside that
   *  write. */
  useEffect(() => {
    const launched = launchedConversationFamily(index);
    let release: (() => void) | undefined;
    const unsubscribe = store.sub(launched, () => {
      const target = store.get(launched);
      if (target && index === 0) store.set(chatKnowledgeChoice, null);
      bindComposerLaunch(target, index);
      release?.();
      const id = auth.user?.id;
      if (
        !target ||
        !id ||
        index !== 0 ||
        (conversation?.conversationId ?? Constants.NEW_CONVO) !== Constants.NEW_CONVO
      )
        return;
      const draft = captureComposerDraft(index, Constants.NEW_CONVO);
      const source = autoMcpConversation(`${id}:${Constants.NEW_CONVO}`);
      const assign = (assigned: string) => {
        const next = autoMcpConversation(`${id}:${assigned}`);
        const choice = store.get(source);
        if (choice === null || store.get(next) !== null) return;
        if (unified && hasManualMcpRecord(store.get(manualMcp(id, assigned, hasSpecs)))) return;
        store.set(next, choice);
        if (unified) {
          const picks = store.get(manualMcp(id, Constants.NEW_CONVO, hasSpecs));
          if (picks?.length) store.set(manualMcp(id, assigned, hasSpecs), picks);
        }
      };
      if (draft.registered) {
        release = draft.onAssignment((_, assigned) => assign(assigned));
      } else if (unified && store.get(source) !== null) {
        // No private draft persistence. The capture still fences route and new-chat resets.
        release = bindMcpLaunch(target, id, (assigned) => {
          if (draft() && store.get(launched) === target) assign(assigned);
        });
      }
    });
    return () => {
      release?.();
      unsubscribe();
    };
  }, [store, index, auth.user?.id, conversation?.conversationId, hasSpecs, unified]);

  return {
    logger,
    isTemporary,
    user: auth.user,
    modelSpecs: config.modelSpecs,
    getEndpointsConfig: () => queryClient.getQueryData<TEndpointsConfig>([QueryKeys.endpoints]),
    agentsMap,
    getEphemeralAgent: (key) => {
      const existing = getEphemeralAgent(key);
      // Hosts without enterprise selection keep their native tool settings.
      if (settings.mcpMode == null) return existing;
      const id = auth.user?.id;
      const scoped = privateInput();
      const mode = targetMcpMode(
        canUseMcp && id?.trim() ? settings.mcpMode : 'off',
        index,
        conversation,
        settings,
        scoped,
        key,
      );
      const choiceKey = store.get(chatKnowledgeChoice);
      if (
        choiceKey &&
        canUseMcp &&
        choiceKey === chatKnowledgeScope(settings, index, key, conversation, id, scoped)
      ) {
        return { ...existing, autoMcp: false, mcp: ['mt_knowledge'] };
      }
      if (!id || mode === 'off') {
        if (id && key === Constants.NEW_CONVO && index === 0) {
          store.set(autoMcpConversation(`${id}:${key}`), null);
        }
        if (!existing?.autoMcp && !existing?.mcp?.length) return existing;
        const copy = { ...existing, autoMcp: false };
        delete copy.mcp;
        return copy;
      }
      const picks = unified ? store.get(manualMcp(id, key, hasSpecs)) : existing?.mcp;
      if (mode === 'manual') {
        return { ...existing, autoMcp: false, mcp: picks ?? undefined };
      }
      const snapshot = autoMcpConversation(`${id}:${key}`);
      const preference = store.get(autoMcpPreference(id));
      const choice = store.get(snapshot);
      const manual = (unified && picks === null) || !!picks?.length;
      if (key === Constants.NEW_CONVO || choice === null) {
        store.set(snapshot, preference ?? (manual ? false : undefined));
      }
      const autoMcp = autoMcpEnabled(mode, key, choice, preference, manual);
      const copy = { ...existing, autoMcp };
      if (unified) {
        if (autoMcp || !picks?.length) delete copy.mcp;
        else copy.mcp = picks;
      }
      return copy;
    },
    getUserKey: getExpiry,
    getRouteProjectId: getRouteChatProjectId,
    readChatAttachments: () => {
      const batch = store.get(chatAttachments);
      if (index !== 0 || !batch?.items.length) return;
      const startup = queryClient.getQueryData<TStartupConfig>([
        QueryKeys.startupConfig,
        true,
        'default',
      ]);
      if (
        batch.viewer !== auth.user?.id ||
        batch.conversation !== (conversation?.conversationId ?? 'new') ||
        startup?.mtWebChatHarness !== true ||
        addedConversation ||
        store.get(personalProjectChoice)
      )
        return null;
      const ids = batch.items.flatMap((item) => (item.id ? [item.id] : []));
      return ids.length === batch.items.length ? ids : null;
    },
    clearChatAttachments: () => store.get(chatAttachments)?.clear(),
    readPersonalSelection: () => {
      const choice = store.get(personalProjectChoice);
      if (!choice || index !== 0) return;
      const startup = queryClient.getQueryData<TStartupConfig>([
        QueryKeys.startupConfig,
        true,
        'default',
      ]);
      if (
        choice.viewer !== auth.user?.id ||
        (choice.conversation ?? 'new') !== (conversation?.conversationId ?? 'new') ||
        startup?.mtWebChatHarness !== true ||
        addedConversation
      )
        return null;
      return choice.request;
    },
    clearPersonalSelection: () => store.set(personalProjectChoice, null),
    canSubmit: (submitted) => {
      const { config, addedConversation } = readiness.current;
      return (
        config.loaded !== false &&
        isTargetReady(queryClient, submitted) &&
        (addedConversation == null || isTargetReady(queryClient, addedConversation))
      );
    },
    readCodeInputs: () => ({
      workspace: codeReaders.current.workspace(),
      approval: codeReaders.current.approval(),
      latest: getConversation(),
    }),
    openNewChat: (path) => {
      requestChatFocus();
      navigate(path);
    },
    cancelUploads,
    discardFiles,
    releaseFiles: (fileIds) => markPasteSubmitted(...fileIds),
    clearFilesToDelete: () => setFilesToDelete({}),
  };
}
