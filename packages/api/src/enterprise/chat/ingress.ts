import { Constants, isUUID } from 'librechat-data-provider';
import type { Request, RequestHandler } from 'express';
import type { ProjectionStore } from './store';

export function webChatIngress(
  searchConversation: ProjectionStore['searchConversation'],
  webChat: boolean,
  sources = false,
): RequestHandler {
  return async (req: Request & { _mtProjectChat?: boolean }, res, next) => {
    // Determine the scope before any denial can persist or echo a question.
    // Empty-selection turns still belong to the MT binding, even after a rollback.
    const body = req.body;
    if (
      body?.mtKnowledgeChat !== undefined ||
      body?.mtKnowledgeAnswer !== undefined ||
      body?.knowledge_chat !== undefined ||
      body?.source_servers !== undefined ||
      body?.knowledge_text_only !== undefined ||
      body?.mtProjectChat !== undefined ||
      body?.project_chat !== undefined ||
      body?.attachment_chat !== undefined ||
      body?.mtAttachmentChat !== undefined ||
      body?.file_ids !== undefined
    ) {
      res.status(400).json({ code: 'UNSUPPORTED_CHAT_REQUEST' });
      return;
    }
    let controlled = body?.mtProject !== undefined || body?.mtAttachmentIds !== undefined;
    if (!controlled && body) {
      // Match the effective target used by the native controller, including
      // the optional per-turn save index on an override.
      const override =
        typeof body.overrideConvoId === 'string'
          ? body.overrideConvoId.split(Constants.COMMON_DIVIDER)[0]
          : undefined;
      const targets = new Set([
        body.conversationId,
        body.arg?.conversationId,
        body.newConversationId,
        override,
      ]);
      for (const id of targets) {
        if (!isUUID.safeParse(id).success) continue;
        try {
          const existing = await searchConversation(
            id,
            'mtProjectChat mtAttachmentChat mtKnowledgeChat',
          );
          if (
            existing?.mtKnowledgeChat === true ||
            existing?.mtProjectChat === true ||
            existing?.mtAttachmentChat === true
          ) {
            controlled = true;
            break;
          }
        } catch {
          res.status(503).json({ code: 'CHAT_UNAVAILABLE' });
          return;
        }
      }
    }
    if (controlled && !webChat) {
      res.status(400).json({ code: 'UNSUPPORTED_CHAT_REQUEST' });
      return;
    }
    // Recognize a knowledge turn before the first denial, even on an existing
    // text chat. This only restricts disclosure. Admission still validates the selection.
    const selected = body?.ephemeralAgent?.mcp;
    const asksKnowledge =
      selected === 'mt_knowledge' ||
      (Array.isArray(selected) && selected.includes('mt_knowledge')) ||
      (sources && (body?.ephemeralAgent?.autoMcp === true || !!selected?.length));
    req._mtProjectChat = controlled || (webChat && asksKnowledge);
    next();
  };
}
