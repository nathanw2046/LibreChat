import { atom } from 'jotai';
import { Constants } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import type { ChatSettings } from '~/hooks/Chat/contract';
import { targetMcpMode } from './autoMcp';

/** Explicit intent for a single send. Never restore it from MCP pins or preferences. */
export const chatKnowledgeChoice = atom<string | null>(null);

export function chatKnowledgeScope(
  settings: ChatSettings,
  index: number,
  conversationId: string,
  conversation: Partial<TConversation> | null | undefined,
  userId: string | undefined,
  privateInput: boolean,
) {
  if (
    !settings.knowledgeChat ||
    settings.mcpMode !== 'off' ||
    !userId ||
    index !== 0 ||
    settings.isTemporary ||
    settings.addedConversation ||
    !conversation ||
    String(conversation.endpoint) !== 'MT Models' ||
    conversation.isTemporary ||
    conversation.chatProjectId ||
    conversation.spec ||
    (conversation.conversationId ?? Constants.NEW_CONVO) !== conversationId ||
    (conversationId !== Constants.NEW_CONVO && !conversation.mtKnowledgeChat) ||
    targetMcpMode('manual', index, conversation, undefined, privateInput) !== 'manual'
  ) {
    return null;
  }
  return JSON.stringify([userId, conversationId]);
}
