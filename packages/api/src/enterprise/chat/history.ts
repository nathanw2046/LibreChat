import { z } from 'zod';
import type { Request, Response } from 'express';
import type { Generation, Snapshot, command } from './contract';
import type { projection } from './projection';
import type { transport } from './transport';
import {
  id,
  PortalError,
  active,
  cancelled,
  checkSnapshot,
  isControlled,
  knowledgeScope,
  history,
  projectedHistory,
  projectionConfirmation,
  requireValid,
  status,
} from './contract';
import { reviewedKnowledgeAnswer } from './projection';

type API = ReturnType<typeof transport>;
type Store = ReturnType<typeof projection>;

/** Reconcile a lost first-start response using the exact authenticated MT
 * generation. Neither ordinary reads nor a client request id grant creation. */
export async function projectFirst(
  api: API,
  store: Store,
  input: ReturnType<typeof command>,
  view: Generation,
) {
  const { conversation_id, generation_id, generation_created_at } = view;
  const pending = await api.request(
    'history',
    { conversation_id },
    history,
    async (data, check) => {
      const snapshot = data.snapshot;
      checkSnapshot(snapshot, view);
      const { mode, servers = [] } = input.targets[0].mcp;
      const multiple = mode === 'manual' && (servers.length !== 1 || servers[0] !== 'mt_knowledge');
      if (mode === 'auto' || multiple) {
        requireValid(snapshot.source_servers);
        if (multiple) {
          requireValid(
            snapshot.source_servers.length === servers.length &&
              snapshot.source_servers.every((name) => servers.includes(name)),
          );
        }
      } else {
        requireValid(!snapshot.source_servers);
      }
      requireValid(
        !input.conversation_id &&
          !input.turn.parent &&
          view.response_message_id &&
          !!snapshot.knowledge_chat === (input.targets[0].mcp.mode !== 'off') &&
          !!snapshot.project_chat === !!input.project &&
          !!snapshot.attachment_chat === !!input.turn.file_ids &&
          snapshot.user.text === (input.turn.text || '请分析所附文件。') &&
          snapshot.model === input.targets[0].model &&
          (view.state !== 'settled' || snapshot.status !== 'running'),
      );
      await store.initialize(data, check);
      return data.anchor_pending;
    },
  );
  if (pending) {
    try {
      await api.request(
        'projected',
        { conversation_id, generation_id, generation_created_at },
        cancelled,
        async () => undefined,
      );
    } catch (error) {
      // A timeout can mean the ACK committed. Never infer deletion from an
      // unknown result, a denied grant or a replacement generation.
      if (error instanceof PortalError && error.status === 410 && error.code === 'CHAT_DELETED')
        await store.removeDeleted(conversation_id);
      throw error;
    }
  }
  if (input.turn.file_ids && store.versioned) {
    await rebuild(api, store, conversation_id, () => undefined);
  }
}

/** Re-authorize after the last projection write. Never deliver an answer
 * under a replacement generation or a downgraded public snapshot. */
export async function confirmControlled(
  api: API,
  expected: Snapshot,
  operation: 'read' | 'delivery' = 'delivery',
) {
  await api.request(
    'status',
    { conversation_id: expected.conversation_id },
    status,
    async (fresh, check) => {
      requireValid('snapshot' in fresh);
      const current = fresh.snapshot;
      checkSnapshot(current, fresh);
      checkSnapshot(current, expected);
      requireValid(
        current.knowledge_chat === expected.knowledge_chat &&
          JSON.stringify(current.source_servers) === JSON.stringify(expected.source_servers) &&
          current.knowledge_text_only === expected.knowledge_text_only &&
          current.project_chat === expected.project_chat &&
          current.attachment_chat === expected.attachment_chat &&
          fresh.active === (current.status === 'running') &&
          (fresh.active
            ? fresh.state === 'started' || fresh.state === 'resumed'
            : fresh.state === 'settled') &&
          current.model === expected.model &&
          current.user.message_id === expected.user.message_id &&
          current.user.parent_message_id === expected.user.parent_message_id &&
          current.user.text === expected.user.text &&
          current.assistant.message_id === expected.assistant.message_id &&
          current.public_seq >= expected.public_seq &&
          (expected.status === 'running'
            ? current.assistant.text.startsWith(expected.assistant.text)
            : current.status === expected.status &&
              current.assistant.text === expected.assistant.text),
      );
      if (current.knowledge_chat)
        await api.checkKnowledge(check, knowledgeScope(expected, operation));
    },
  );
}

/** Only a fresh, complete authority view may replace an attachment projection.
 * Confirm inside the live receipt and finish delivery without another await. */
async function rebuild(
  api: API,
  store: Store,
  conversation_id: string,
  deliver: (messages: Awaited<ReturnType<Store['history']>>) => void,
) {
  const query = { conversation_id, projection: 'read_v1' };
  await api.request('history', query, projectedHistory, async (data, check) => {
    const { snapshot, projection } = data;
    const { version, last_seq } = projection;
    checkSnapshot(snapshot, { ...snapshot, conversation_id });
    await store.rebuild(
      data,
      async () => {
        await api.request('history', query, projectedHistory, async (fresh) => {
          requireValid(
            fresh.projection.ack_seq >= projection.ack_seq &&
              JSON.stringify({
                ...fresh,
                projection: { ...fresh.projection, ack_seq: projection.ack_seq },
              }) === JSON.stringify(data),
          );
        });
        await check();
      },
      async (rows) => {
        await check();
        await api.request(
          'history',
          {
            conversation_id,
            projection: 'confirm_v1',
            generation_id: snapshot.generation_id,
            generation_created_at: snapshot.generation_created_at,
            version,
            last_seq,
          },
          projectionConfirmation,
          async (receipt) => {
            requireValid(receipt.version === version && receipt.ack_seq === last_seq);
            deliver(rows);
          },
        );
      },
    );
  });
}

export async function serveHistory(req: Request, res: Response, api: API, store: Store) {
  const scoped = req.params.conversationId != null;
  const source = scoped ? req.params : req.query;
  const target = z.object({ conversationId: id, messageId: id.optional() }).safeParse(source);
  if (!target.success || req.query.search != null) {
    throw new PortalError(409, 'UNSUPPORTED_CHAT_REQUEST');
  }
  const { conversationId, messageId } = target.data;
  const anchor = await store.anchor(conversationId);
  const deliver = (all: Awaited<ReturnType<Store['history']>>) => {
    const messages = messageId ? all.filter((m) => m.messageId === messageId) : all;
    res.json(scoped ? messages : { messages, nextCursor: null });
  };
  if (store.versioned && anchor.mtAttachmentChat)
    return rebuild(api, store, conversationId, deliver);
  if (anchor.mtKnowledgeChat) await api.checkKnowledge(undefined, 'conversation');
  await api.request(
    'history',
    { conversation_id: conversationId },
    history,
    async (data, check) => {
      checkSnapshot(data.snapshot, { ...data.snapshot, conversation_id: conversationId });
      if (store.versioned && data.snapshot.attachment_chat) {
        return rebuild(api, store, conversationId, deliver);
      }
      const all = await store.history(data, check);
      if (isControlled(data.snapshot)) await confirmControlled(api, data.snapshot, 'read');
      deliver(data.snapshot.knowledge_chat ? all.map(reviewedKnowledgeAnswer) : all);
    },
  );
}

/** A lost start response can leave the empty parent behind the new generation.
 * Use the parent's original MT clock. Only MT can replay a matching key, and
 * a new key cannot pass its locked predecessor check with this stale clock. */
export async function verifyPredecessor(api: API, store: Store, input: ReturnType<typeof command>) {
  const { conversation_id, turn } = input;
  if (!conversation_id || !turn.parent) return;
  const { parent, textOnly } = await store.verifyParent(
    conversation_id,
    turn.parent.message_id,
    {
      selecting: !!input.project,
      attaching: !!turn.file_ids,
      knowledge: input.targets[0].mcp.mode !== 'off',
    },
    () => rebuild(api, store, conversation_id, () => undefined),
  );
  if (textOnly) await api.checkKnowledge(undefined, 'conversation');
  if (!parent) return;
  input.expected_predecessor_created_at = await api.request(
    'history',
    { conversation_id },
    history,
    async (data, check) => {
      const snapshot = data.snapshot;
      checkSnapshot(snapshot, { ...snapshot, conversation_id });
      const current = snapshot.assistant.message_id === parent.messageId;
      const status = parent.error ? 'failed' : 'interrupted';
      const matches = data.messages.filter((entry) => entry.message_id === parent.messageId);
      const marker = matches[0];
      if (
        current &&
        (snapshot.status !== status ||
          snapshot.user.message_id !== parent.parentMessageId ||
          snapshot.model !== parent.model)
      )
        throw new PortalError(409, 'INVALID_CHAT_PARENT');
      if (
        !current &&
        (!marker || marker.role !== 'assistant' || marker.placeholder_created_at == null)
      )
        throw new PortalError(409, 'INVALID_CHAT_PARENT');
      requireValid(
        matches.length === 1 &&
          marker.role === 'assistant' &&
          marker.status === status &&
          marker.parent_message_id === parent.parentMessageId &&
          marker.model_id === parent.model &&
          marker.text === '',
      );
      const epoch = marker.placeholder_created_at;
      if (
        epoch == null ||
        (current
          ? epoch !== snapshot.generation_created_at
          : epoch >= snapshot.generation_created_at) ||
        (input.expected_predecessor_created_at != null &&
          input.expected_predecessor_created_at !== epoch)
      )
        throw new PortalError(409, 'INVALID_CHAT_PARENT');
      await store.history(data, check);
      return epoch;
    },
  );
}

export async function authorizeConversation(req: Request, api: API, store: Store) {
  if (req.method === 'DELETE' && req.path === '/') {
    const parsed = id.safeParse(req.body?.arg?.conversationId);
    if (!parsed.success) throw new PortalError(409, 'UNSUPPORTED_CHAT_REQUEST');
    const conversationId = parsed.data;
    await store.anchor(conversationId);
    await api.request(
      'delete',
      { conversation_id: conversationId },
      cancelled,
      async () => undefined,
    );
    // The native, owner-scoped cleanup must never see an endpoint,
    // thread id or empty filter supplied alongside the verified id.
    req.body = { arg: { conversationId } };
    return;
  }
  const read =
    req.method === 'GET' &&
    req.query.search == null &&
    (req.path === '/' || /^\/(?:gen_title\/)?[0-9a-f-]{36}\/?$/.test(req.path));
  const metadata =
    req.method === 'POST' &&
    /^\/(?:seen|unread|update|pin|archive|archive\/all)\/?$/.test(req.path);
  if (metadata && /^\/update\/?$/.test(req.path)) {
    const parsed = id.safeParse(req.body?.arg?.conversationId);
    const existing = parsed.success && (await store.anchor(parsed.data));
    if (
      !existing ||
      existing.mtKnowledgeChat ||
      existing.mtProjectChat ||
      existing.mtAttachmentChat
    ) {
      throw new PortalError(409, 'UNSUPPORTED_CHAT_REQUEST');
    }
  }
  if (!read && !metadata) throw new PortalError(409, 'UNSUPPORTED_CHAT_REQUEST');
  await api.request('active', {}, active, async () => undefined);
}
