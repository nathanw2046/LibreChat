import { Constants } from 'librechat-data-provider';
import type { History, ProjectedHistory, Snapshot } from './contract';
import type { ProjectionStore } from './store';
import type { Check } from './transport';
import { endpoint, isControlled, PortalError, requireValid } from './contract';

export function userMessage(view: Pick<Snapshot, 'conversation_id' | 'user'>) {
  return {
    conversationId: view.conversation_id,
    messageId: view.user.message_id,
    parentMessageId: view.user.parent_message_id ?? Constants.NO_PARENT,
    text: view.user.text,
    sender: 'User',
    isCreatedByUser: true,
    error: false,
  };
}

function content(value: string) {
  return value ? [{ type: 'text', text: value }] : [];
}

function answerMessage(
  view: Pick<Snapshot, 'conversation_id' | 'assistant' | 'model' | 'status'>,
  parentMessageId: string,
) {
  return {
    conversationId: view.conversation_id,
    messageId: view.assistant.message_id,
    parentMessageId,
    sender: view.model,
    model: view.model,
    endpoint,
    isCreatedByUser: false,
    text: view.assistant.text,
    content: content(view.assistant.text),
    error: view.status === 'failed',
    unfinished: view.status !== 'completed',
    ...(view.status !== 'completed' && {
      finish_reason: view.status === 'failed' ? 'error' : 'abort',
    }),
  };
}

type Replacement = Parameters<NonNullable<ProjectionStore['attachmentProjection']>>[0];
type PublicMessage = ReturnType<typeof userMessage> | ReturnType<typeof answerMessage>;

/** Call only on the response after rechecking MT authority. Neither Mongo
 * nor a client-provided conversation flag can confer this display scope. */
export function reviewedKnowledgeAnswer(message: PublicMessage) {
  if (!('unfinished' in message) || message.isCreatedByUser || message.unfinished || message.error)
    return message;
  return { ...message, mtKnowledgeAnswer: true };
}

/** Only MT authorizes the entire history. Mongo rows are never the response
 * source, including on export, search by id or after a missed SSE final. */
function historyMessages({ messages, snapshot }: History): PublicMessage[] {
  const seen = new Map<string, 'user' | 'assistant'>();
  const result: PublicMessage[] = [];
  const { conversation_id, user, assistant, status } = snapshot;
  const userIndex = messages.length - (status === 'running' ? 1 : 2);
  requireValid(userIndex >= 0 && messages[userIndex]?.message_id === user.message_id);
  for (const entry of messages) {
    const { message_id, parent_message_id, role } = entry;
    requireValid(!seen.has(message_id) && (role === 'user') === (seen.size % 2 === 0));
    if (role === 'user') {
      requireValid(
        parent_message_id === null ? !seen.size : seen.get(parent_message_id) === 'assistant',
      );
      if (message_id === user.message_id) {
        requireValid(entry.text === user.text && parent_message_id === user.parent_message_id);
      }
      result.push(userMessage({ conversation_id, user: entry }));
    } else {
      requireValid(
        seen.get(parent_message_id) === 'user' &&
          parent_message_id === result[result.length - 1].messageId &&
          (entry.status === 'completed' ? !!entry.text.trim() : entry.text === ''),
      );
      if (message_id === assistant.message_id || parent_message_id === user.message_id) {
        requireValid(
          status === entry.status &&
            message_id === assistant.message_id &&
            parent_message_id === user.message_id &&
            entry.text === assistant.text &&
            entry.model_id === snapshot.model,
        );
      }
      result.push(
        answerMessage(
          { conversation_id, model: entry.model_id, assistant: entry, status: entry.status },
          parent_message_id,
        ),
      );
    }
    seen.set(message_id, role);
  }
  requireValid(seen.get(user.message_id) === 'user');
  if (status === 'running') requireValid(!seen.has(assistant.message_id));
  else requireValid(seen.get(assistant.message_id) === 'assistant');
  return result;
}

export function resumeState(view: Snapshot) {
  return {
    conversationId: view.conversation_id,
    sender: view.model,
    model: view.model,
    responseMessageId: view.assistant.message_id,
    userMessage: userMessage(view),
    runSteps: [],
    aggregatedContent: content(view.assistant.text),
  };
}

type Scope = Pick<Snapshot, 'knowledge_chat' | 'project_chat' | 'attachment_chat'>;

function controlledTitle(scope: Scope) {
  if (scope.knowledge_chat) return 'Knowledge chat';
  if (scope.project_chat) return 'Project chat';
  if (scope.attachment_chat) return 'Attachment chat';
}

export function projection(store: ProjectionStore, user: string) {
  const ctx = { userId: user, isTemporary: false };
  async function anchor(conversationId: string, initialModel?: string, scope: Scope = {}) {
    const existing = await store.searchConversation(conversationId, '-messages');
    if (!existing && initialModel) {
      const title = controlledTitle(scope);
      // Only a start proven to own an unacknowledged first MT outbox entry.
      const saved = await store.saveConvo(
        ctx,
        {
          conversationId,
          endpoint,
          model: initialModel,
          ...(title && { title }),
        },
        {
          appendMessageIds: [],
          mtProjectChat: scope.project_chat,
          mtAttachmentChat: scope.attachment_chat,
          mtKnowledgeChat: scope.knowledge_chat,
        },
      );
      requireValid(
        saved &&
          'conversationId' in saved &&
          saved.conversationId === conversationId &&
          saved.user === user,
      );
      return saved;
    }
    if (
      !existing ||
      existing.user !== user ||
      existing.isTemporary ||
      existing.expiredAt != null ||
      existing.endpoint !== endpoint ||
      existing.subagentThread ||
      existing.chatProjectId
    ) {
      throw new PortalError(404, 'CHAT_NOT_FOUND');
    }
    if (scope.attachment_chat && !existing.mtAttachmentChat) {
      requireValid(!existing.mtProjectChat && !existing.mtKnowledgeChat);
      const marked = await store.saveConvo(
        ctx,
        { conversationId, title: 'Attachment chat' },
        { appendMessageIds: [], noUpsert: true, preserveUpdatedAt: true, mtAttachmentChat: true },
      );
      requireValid(
        marked &&
          'conversationId' in marked &&
          marked.conversationId === conversationId &&
          marked.user === user &&
          marked.mtAttachmentChat &&
          !marked.mtKnowledgeChat &&
          !marked.mtProjectChat,
      );
      return marked;
    }
    return existing;
  }

  function verify(
    row: PublicMessage,
    controlled: true | undefined,
    saved:
      | Awaited<ReturnType<ProjectionStore['getMessages']>>[number]
      | Parameters<Replacement['verify']>[1]
      | null
      | undefined,
  ) {
    requireValid(
      saved &&
        saved.user === user &&
        saved.messageId === row.messageId &&
        saved.conversationId === row.conversationId &&
        saved.parentMessageId === row.parentMessageId &&
        saved.isCreatedByUser === row.isCreatedByUser &&
        saved.text === row.text &&
        (!controlled || (!saved.content?.length && !saved.files?.length)) &&
        !saved.isTemporary &&
        saved.expiredAt == null &&
        ('model' in row
          ? saved.model === row.model &&
            saved.endpoint === endpoint &&
            !!saved.unfinished === row.unfinished &&
            !!saved.error === row.error
          : !saved.error) &&
        saved._id != null,
    );
    return String(saved._id);
  }

  function placeholders(view: Snapshot, messages: PublicMessage[]): PublicMessage[] {
    const controlled = isControlled(view);
    const placeholder = controlled ? `[${controlledTitle(view)}]` : '';
    // MT remains the only source of controlled dialogue. Even the initial user
    // turn and failed starts must never reach Mongo, indexing or title generation.
    return controlled
      ? messages.map((row) =>
          'unfinished' in row
            ? { ...row, text: row.unfinished ? '' : placeholder, content: [] }
            : { ...row, text: placeholder },
        )
      : messages;
  }

  const host = store.attachmentProjection;
  async function rebuild(
    value: ProjectedHistory,
    refresh: Check,
    confirm: (messages: PublicMessage[]) => Promise<void>,
  ) {
    requireValid(host);
    const { snapshot, projection } = value;
    const { version, last_seq, deletions } = projection;
    const messages = historyMessages(value);
    const rows = placeholders(snapshot, messages);
    const existing = await anchor(snapshot.conversation_id, undefined, snapshot);
    requireValid(existing.mtAttachmentChat && !existing.mtKnowledgeChat && !existing.mtProjectChat);
    await host(
      {
        endpoint,
        user,
        conversationId: snapshot.conversation_id,
        tenantId: existing.tenantId,
        boundary: { version, last_seq, deletions },
        rows,
        hide: projection.rows.filter((row) => row.action === 'hide').map((row) => row.message_id),
        verify(index, saved) {
          const row = rows[index];
          if (
            saved.text !== row.text &&
            row.messageId !== snapshot.user.message_id &&
            row.messageId !== snapshot.assistant.message_id
          ) {
            verify(messages[index], undefined, saved);
          } else verify(row, true, saved);
        },
      },
      refresh,
      () => confirm(messages),
    );
  }

  async function reconcile(
    view: Snapshot,
    messages: PublicMessage[],
    check: Check,
    initialModel?: string,
  ) {
    const {
      conversation_id: conversationId,
      project_chat: projectChat,
      attachment_chat: attachmentChat,
      knowledge_chat: knowledgeChat,
    } = view;
    const controlled = isControlled(view);
    // A stream, control or predecessor has no complete version. It may
    // validate its anchor but must never append rows behind the fence.
    if (host && attachmentChat && !initialModel) {
      await check();
      return anchor(conversationId, undefined, view);
    }
    const rows = placeholders(view, messages);
    const found = await store.getMessages(
      { messageId: { $in: rows.map((row) => row.messageId) } },
      '_id user messageId conversationId parentMessageId text content files isCreatedByUser model endpoint unfinished error isTemporary expiredAt',
      { sort: false },
    );
    const byId = new Map(found.map((m) => [m.messageId, m]));
    requireValid(byId.size === found.length);
    // Reject a conflicting existing row before allocating a conversation or
    // filling any holes in the projection.
    for (const [index, row] of rows.entries()) {
      const prior = byId.get(row.messageId);
      if (!prior) continue;
      // A text-only prefix may predate the first attachment. Verify that data
      // exactly, but never recreate it from the protected history response.
      if (
        attachmentChat &&
        prior.text !== row.text &&
        row.messageId !== view.user.message_id &&
        row.messageId !== view.assistant.message_id
      ) {
        verify(messages[index], undefined, prior);
      } else {
        verify(row, controlled, prior);
      }
    }
    await check();
    const existing = await anchor(conversationId, initialModel, view);
    requireValid(
      existing.mtKnowledgeChat === knowledgeChat &&
        existing.mtProjectChat === projectChat &&
        existing.mtAttachmentChat === attachmentChat,
    );
    const ids: string[] = [];
    for (const row of rows) {
      const saved = byId.get(row.messageId);
      if (saved) {
        ids.push(String(saved._id));
      } else {
        await check();
        ids.push(verify(row, controlled, await store.saveMessage(ctx, row, { insertOnly: true })));
      }
    }
    await check();
    const saved = await store.saveConvo(
      ctx,
      { conversationId },
      { appendMessageIds: ids, noUpsert: true, preserveUpdatedAt: true },
    );
    requireValid(
      saved &&
        'conversationId' in saved &&
        saved.user === user &&
        saved.mtKnowledgeChat === knowledgeChat &&
        saved.mtProjectChat === projectChat &&
        saved.mtAttachmentChat === attachmentChat &&
        saved.conversationId === conversationId,
    );
    await check();
    return existing;
  }

  async function persist(view: Snapshot, check: Check) {
    const conversationId = view.conversation_id;
    const question = userMessage(view);
    const answer = answerMessage(view, question.messageId);
    const existing = await reconcile(
      view,
      view.status === 'running' ? [question] : [question, answer],
      check,
    );
    const title = controlledTitle(view) ?? existing.title ?? 'New Chat';
    return {
      final: true,
      conversation: {
        conversationId,
        title,
        endpoint,
        model: view.model,
        ...(view.knowledge_chat && { mtKnowledgeChat: true }),
        ...(view.project_chat && { mtProjectChat: true }),
        ...(view.attachment_chat && { mtAttachmentChat: true }),
      },
      requestMessage: question,
      responseMessage: answer,
      title,
      ...(view.status === 'interrupted' && { aborted: true }),
    };
  }

  return {
    anchor,
    versioned: !!host,
    rebuild,
    persist,
    async initialize(value: History, check: Check) {
      const { snapshot, messages } = value;
      requireValid(
        snapshot.user.parent_message_id === null &&
          messages.length === (snapshot.status === 'running' ? 1 : 2),
      );
      const rows = historyMessages(value);
      await reconcile(snapshot, rows, check, value.anchor_pending ? snapshot.model : undefined);
    },
    async removeDeleted(conversationId: string) {
      await store.deleteConvos(user, { conversationId, endpoint }, { allowEmpty: true });
    },
    async history(value: History, check: Check) {
      const rows = historyMessages(value);
      await reconcile(value.snapshot, rows, check);
      return rows;
    },
    async verifyParent(
      conversationId: string,
      messageId: string,
      {
        selecting,
        attaching,
        knowledge,
      }: { selecting: boolean; attaching: boolean; knowledge: boolean },
      rebuildMissing?: Check,
    ) {
      const [conversation, found] = await Promise.all([
        anchor(conversationId),
        store.getMessage({ user, messageId }),
      ]);
      if (
        (knowledge && !conversation.mtKnowledgeChat) ||
        (conversation.mtKnowledgeChat && (selecting || attaching)) ||
        (selecting && conversation.mtProjectChat !== true) ||
        (attaching && conversation.mtProjectChat)
      )
        throw new PortalError(409, 'UNSUPPORTED_CHAT_REQUEST');
      // A streamed reply can precede the first complete history read. Only
      // refill a missing parent through the same guarded projection.
      let parent = found;
      if (!parent && host && conversation.mtAttachmentChat && rebuildMissing) {
        await rebuildMissing();
        parent = await store.getMessage({ user, messageId });
      }
      if (
        !parent ||
        parent.user !== user ||
        parent.conversationId !== conversationId ||
        parent.messageId !== messageId ||
        parent.isCreatedByUser !== false ||
        parent.isTemporary ||
        parent.expiredAt != null ||
        parent.endpoint !== endpoint
      ) {
        throw new PortalError(409, 'INVALID_CHAT_PARENT');
      }
      const textOnly = !!conversation.mtKnowledgeChat && !knowledge;
      if (!parent.unfinished && !parent.error && parent.text?.trim()) return { textOnly };
      if (
        parent.unfinished !== true ||
        parent.text !== '' ||
        parent.finish_reason !== (parent.error ? 'error' : 'abort') ||
        (parent.files != null && (!Array.isArray(parent.files) || parent.files.length !== 0)) ||
        (parent.content != null && (!Array.isArray(parent.content) || parent.content.length !== 0))
      )
        throw new PortalError(409, 'INVALID_CHAT_PARENT');
      return { textOnly, parent };
    },
  };
}
