import { createHash, randomUUID } from 'node:crypto';

type Placeholder = {
  messageId: string;
  parentMessageId: string;
  conversationId: string;
  text: string;
  isCreatedByUser: boolean;
  model?: string;
  endpoint?: string;
  unfinished?: boolean;
  error?: boolean;
};
type Saved = Placeholder & {
  _id: string;
  user: string;
  files?: unknown[];
  content?: unknown[];
  isTemporary?: boolean;
  expiredAt?: unknown;
};
type Boundary = { version: string; last_seq: number; deletions: number };

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid conversation projection');
}

type Head = Boundary & { _id: string; write: string };
type Replacement = {
  user: string;
  conversationId: string;
  tenantId?: string;
  boundary: Boundary;
  hide: string[];
  endpoint: string;
  rows: Placeholder[];
  verify: (index: number, saved: Saved) => void;
};

/** Replace only the authenticated conversation's restricted projection. The
 * transaction and durable fence must share a replica set. No standalone fallback. */
export function createChatProjectionStorage(
  mongoose: typeof import('mongoose'),
  site: string,
): (
  value: Replacement,
  refresh: () => Promise<void>,
  confirm: () => Promise<void>,
) => Promise<void> {
  const database = mongoose.connection.db;
  requireValid(database && site.trim());
  const conversations = database.collection(mongoose.model('Conversation').collection.name);
  const messages = database.collection(mongoose.model('Message').collection.name);
  const heads = database.collection<Head>('chatProjectionHeads');
  return async function replaceProjection(
    value: Replacement,
    refresh: () => Promise<void>,
    confirm: () => Promise<void>,
  ) {
    const { endpoint } = value;
    const { user, conversationId, tenantId, rows, hide, boundary } = value;
    requireValid(site.trim() && user && conversationId);
    const scope = { user, conversationId, tenantId: tenantId ?? null };
    const anchor = {
      ...scope,
      endpoint,
      mtAttachmentChat: true,
      mtProjectChat: { $ne: true },
      mtKnowledgeChat: { $ne: true },
      isTemporary: { $ne: true },
      expiredAt: null,
      subagentThread: null,
      chatProjectId: null,
    };
    const _id = createHash('sha256')
      .update(JSON.stringify([site, scope]))
      .digest('hex');
    const next = { _id, ...boundary, write: randomUUID() };
    await database.client.withSession(async (session) => {
      const options = {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority', j: true },
        readPreference: 'primary',
      } as const;
      await session.withTransaction(async () => {
        const head = await heads.findOne({ _id }, { session });
        if (head) {
          requireValid(
            Number.isSafeInteger(head.last_seq) &&
              head.last_seq > 0 &&
              Number.isSafeInteger(head.deletions) &&
              head.deletions >= 0 &&
              /^[0-9a-f]{64}$/.test(head.version) &&
              head.write &&
              head.last_seq <= boundary.last_seq &&
              head.deletions <= boundary.deletions,
          );
        }
        // Take the local snapshot first. A concurrent writer invalidates the
        // transaction. Driver retries must also obtain a new authoritative read.
        await refresh();
        if (head) {
          const result = await heads.replaceOne({ _id, write: head.write }, next, { session });
          requireValid(result.matchedCount === 1);
        } else {
          await heads.insertOne(next, { session });
        }
        const existing = await conversations.findOne(anchor, { session, projection: { _id: 1 } });
        requireValid(existing);
        if (hide.length) {
          await messages.deleteMany(
            {
              ...scope,
              messageId: { $in: hide },
              text: { $in: ['[Attachment chat]', ''] },
              isTemporary: { $ne: true },
              expiredAt: null,
              'files.0': { $exists: false },
              'content.0': { $exists: false },
            },
            { session },
          );
        }
        const now = new Date();
        const ids = rows.map((row) => row.messageId);
        const prior = await messages
          .find(scope, { session, projection: { messageId: 1 } })
          .toArray();
        const refs = new Map(prior.map((item) => [item.messageId, item._id]));
        requireValid(refs.size === prior.length);
        const missing = rows.filter((row) => !refs.has(row.messageId));
        if (missing.length) {
          const inserted = await messages.insertMany(
            missing.map((row) => ({
              ...row,
              ...scope,
              createdAt: now,
              updatedAt: now,
            })),
            { session },
          );
          missing.forEach((row, i) => refs.set(row.messageId, inserted.insertedIds[i]));
        }
        requireValid(refs.size === ids.length && ids.every((id) => refs.get(id)));
        const result = await conversations.updateOne(
          { ...anchor, _id: existing._id },
          { $set: { messages: ids.map((id) => refs.get(id)) } },
          { session },
        );
        requireValid(result.matchedCount === 1);
      }, options);
      // A committed write alone does not license an ACK. Verify every retained
      // placeholder, reference and the absence of hidden rows in one fresh snapshot.
      // Hold a short write lock on the verified head through the final receipt.
      // Never auto-retry delivery or persist the temporary lock update.
      session.startTransaction(options);
      try {
        const held = await heads.replaceOne(next, { ...next, write: randomUUID() }, { session });
        requireValid(held.matchedCount === 1);
        const convo = await conversations.findOne(anchor, { session, projection: { messages: 1 } });
        const stored = await messages.find(scope, { session }).toArray();
        const byId = new Map(stored.map((row) => [row.messageId, row]));
        requireValid(
          convo &&
            Array.isArray(convo.messages) &&
            convo.messages.length === rows.length &&
            byId.size === stored.length &&
            stored.length === rows.length,
        );
        rows.forEach((row, index) => {
          const item = byId.get(row.messageId);
          requireValid(item && item._id.equals(convo.messages[index]));
          value.verify(index, { ...item, _id: String(item._id) } as Saved);
        });
        await confirm();
      } finally {
        await session.abortTransaction();
      }
    });
  };
}
