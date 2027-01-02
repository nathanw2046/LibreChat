import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ProjectionStore } from './store';
import type { transport } from './transport';
import { serveHistory, verifyPredecessor } from './history';
import { projection } from './projection';
import { endpoint } from './contract';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => (release = resolve));
  return { wait, release };
}

afterEach(() => jest.restoreAllMocks());

function fixture() {
  const conversationId = randomUUID();
  const ids = Array.from({ length: 8 }, () => randomUUID());
  const generations = Array.from({ length: 4 }, () => randomUUID());
  const messages = ids.map((message_id, i) => ({
    message_id,
    parent_message_id: i === 0 ? null : ids[i === 6 ? 1 : i - 1],
    text: 'example ' + i,
    ...(i % 2 === 0
      ? { role: 'user' }
      : { role: 'assistant', model_id: 'model', status: 'completed' }),
  }));
  const snapshot = {
    conversation_id: conversationId,
    attachment_chat: true,
    generation_created_at: 4,
    generation_id: generations[3],
    public_seq: 1,
    type: 'snapshot',
    model: 'model',
    status: 'completed',
    user: { message_id: ids[6], parent_message_id: ids[1], text: messages[6].text },
    assistant: { message_id: ids[7], text: messages[7].text },
  };
  const read = (hidden: boolean) => {
    const rows = ids.map((message_id, i) => ({
      seq: i + 1,
      message_id,
      revision: 1,
      generation_id: generations[i >> 1],
      generation_created_at: (i >> 1) + 1,
      action: hidden && i >= 2 && i < 6 ? 'hide' : 'show',
    }));
    return {
      snapshot,
      anchor_pending: false,
      messages: messages.filter((_, i) => rows[i].action === 'show'),
      projection: {
        rows,
        version: (hidden ? 'b' : 'a').repeat(64),
        last_seq: 8,
        ack_seq: 8,
        deletions: hidden ? 1 : 0,
      },
    };
  };
  const user = randomUUID();
  const anchor = { user, conversationId, endpoint, mtAttachmentChat: true };
  const saved = new Map<string, unknown>();
  const calls: string[] = [];
  const sent: Record<string, unknown>[] = [];
  const delivered = jest.fn();
  const state = {
    current: read(false),
    pause: false,
    started: gate(),
    resume: gate(),
    response: (value: unknown) => value,
  };
  const api = {
    async request(
      operation: string,
      body: Record<string, unknown>,
      schema: { parse: (v: unknown) => unknown },
      consume: (v: unknown, check: () => Promise<void>) => Promise<unknown>,
    ) {
      const data = state.current;
      const kind = String(body.projection ?? operation);
      calls.push(kind);
      sent.push(body);
      const value =
        kind === 'status'
          ? {
              conversation_id: conversationId,
              generation_id: snapshot.generation_id,
              generation_created_at: 4,
              state: 'settled',
              response_message_id: ids[7],
              active: false,
              snapshot,
            }
          : kind === 'history'
            ? { snapshot, anchor_pending: false, messages: data.messages }
            : kind === 'confirm_v1'
              ? { ok: true, version: data.projection.version, ack_seq: 8 }
              : data;
      if (state.pause) {
        state.pause = false;
        state.started.release();
        await state.resume.wait;
      }
      return consume(schema.parse(state.response(value)), async () => {});
    },
  } as unknown as ReturnType<typeof transport>;
  const db = {
    searchConversation: async () => anchor,
    getMessage: async ({ messageId }: { messageId: string }) => saved.get(messageId),
    getMessages: async ({ messageId }: { messageId: { $in: string[] } }) =>
      messageId.$in.map((m) => saved.get(m)).filter(Boolean),
    saveMessage: async (_: unknown, row: { messageId: string }) => {
      const result = { ...row, user, _id: row.messageId };
      saved.set(row.messageId, result);
      return result;
    },
    saveConvo: async () => anchor,
    attachmentProjection: jest.fn<
      ReturnType<NonNullable<ProjectionStore['attachmentProjection']>>,
      Parameters<NonNullable<ProjectionStore['attachmentProjection']>>
    >(async (input, refresh, confirm) => {
      await refresh();
      saved.clear();
      for (const row of input.rows) saved.set(row.messageId, { ...row, user });
      await confirm();
    }),
  };
  const store = projection(db as unknown as ProjectionStore, user);
  const get = async (messageId?: string) => {
    const json = delivered;
    await serveHistory(
      { params: { conversationId, messageId }, query: {} } as unknown as Request,
      { json } as unknown as Response,
      api,
      store,
    );
    return json.mock.calls[json.mock.calls.length - 1][0] as { messageId: string }[];
  };
  return { state, get, read, saved, calls, ids, db, store, delivered, anchor, sent, api };
}

test('a delayed response cannot restore a hidden branch under the same current snapshot', async () => {
  const { state, get, read, saved, ids } = fixture();
  state.pause = true;
  const old = get();
  await state.started.wait;
  state.current = read(true);
  const fresh = await get();
  expect(fresh.map((m) => m.messageId)).toEqual([ids[0], ids[1], ids[6], ids[7]]);
  state.resume.release();
  await expect(old).rejects.toThrow();
  expect(saved.size).toBe(4);
});

test('rebuilds already acknowledged coverage and confirms without sending projection metadata to the client', async () => {
  const { state, get, read, saved, calls, ids, sent } = fixture();
  await get();
  expect(saved.size).toBe(8);
  state.current = read(true);
  const result = await get();
  expect(saved.size).toBe(4);
  expect(result).toHaveLength(4);
  expect(JSON.stringify(result)).not.toContain(state.current.projection.version);
  expect(JSON.stringify(result)).not.toContain(ids[2]);
  expect(JSON.stringify([...saved.values()])).not.toContain('example');
  expect(await get(ids[2])).toEqual([]);
  expect(calls).toEqual(Array(3).fill(['read_v1', 'read_v1', 'confirm_v1']).flat());
  const { snapshot, projection } = state.current;
  expect(sent[5]).toEqual({
    conversation_id: snapshot.conversation_id,
    projection: 'confirm_v1',
    generation_id: snapshot.generation_id,
    generation_created_at: snapshot.generation_created_at,
    last_seq: 8,
    version: projection.version,
  });
});

test.each([
  'unanchored',
  'hole',
  'duplicate',
  'reordered',
  'wrong generation',
  'unknown key',
  'wrong visibility',
  'rollback',
  'zero revision',
  'missing proof',
])('refuses invalid coverage before writing (%s)', async (issue) => {
  const { state, get, calls, saved, delivered } = fixture();
  const { rows } = state.current.projection;
  switch (issue) {
    case 'unanchored':
      state.current.projection.ack_seq = 0;
      break;
    case 'hole':
      rows.splice(2, 1);
      break;
    case 'duplicate':
      rows[2].message_id = rows[0].message_id;
      break;
    case 'reordered':
      rows.reverse();
      break;
    case 'wrong generation':
      rows[1].generation_id = rows[3].generation_id;
      break;
    case 'unknown key':
      Object.assign(rows[0], { extra: true });
      break;
    case 'wrong visibility':
      rows[0].action = 'hide';
      break;
    case 'rollback':
      state.current.projection.ack_seq = 9;
      break;
    case 'zero revision':
      rows[0].revision = 0;
      break;
    case 'missing proof':
      state.response = () => ({
        messages: state.current.messages,
        snapshot: state.current.snapshot,
        anchor_pending: false,
      });
      break;
  }
  await expect(get()).rejects.toThrow();
  expect(saved.size).toBe(0);
  expect(delivered).not.toHaveBeenCalled();
  expect(calls).toEqual(['read_v1']);
});

test.each(['wrong version', 'wrong cursor', 'extra field', 'no permission', 'lost'])(
  'does not deliver or downgrade on failed confirmation (%s)',
  async (issue) => {
    const { state, get, calls, delivered } = fixture();
    state.response = (value) => {
      if (calls.length !== 3) return value;
      switch (issue) {
        case 'wrong version':
          return { ok: true, version: 'f'.repeat(64), ack_seq: 8 };
        case 'wrong cursor':
          return { ok: true, version: state.current.projection.version, ack_seq: 7 };
        case 'extra field':
          return Object.assign({}, value, { extra: true });
        case 'no permission':
          throw new Error('denied');
        default:
          throw new Error('lost');
      }
    };
    await expect(get()).rejects.toThrow();
    expect(calls).toEqual(['read_v1', 'read_v1', 'confirm_v1']);
    expect(delivered).not.toHaveBeenCalled();
    state.current = fixture().read(true);
    // A different conversation can never repair a missing result.
    await expect(get()).rejects.toThrow();
    expect(delivered).not.toHaveBeenCalled();
  },
);

test('does not acknowledge a failed durable readback or allow an old producer to append', async () => {
  const { db, get, calls, delivered, saved, store, state } = fixture();
  db.attachmentProjection.mockRejectedValueOnce(new Error('not durable'));
  await expect(get()).rejects.toThrow();
  expect(calls).toEqual(['read_v1']);
  expect(delivered).not.toHaveBeenCalled();
  await store.persist(
    state.current.snapshot as Parameters<typeof store.persist>[0],
    async () => {},
  );
  expect(saved.size).toBe(0);
});

test('does not contact the authority for a different owner', async () => {
  const { anchor, get, calls } = fixture();
  anchor.user = randomUUID();
  await expect(get()).rejects.toMatchObject({ status: 404 });
  expect(calls).toEqual([]);
});

test('rejects different versions at identical counts, but accepts a fresh higher cursor', async () => {
  const { state, get, calls, saved } = fixture();
  state.current.projection.ack_seq = 2;
  state.response = (value) => {
    if (calls.length !== 2) return value;
    return {
      ...state.current,
      projection: { ...state.current.projection, version: 'c'.repeat(64) },
    };
  };
  await expect(get()).rejects.toThrow();
  expect(saved.size).toBe(0);
  state.response = (value) =>
    calls.length === 4
      ? { ...state.current, projection: { ...state.current.projection, ack_seq: 8 } }
      : value;
  expect(await get()).toHaveLength(8);
  expect(calls).toEqual(['read_v1', 'read_v1', 'read_v1', 'read_v1', 'confirm_v1']);
});

test('the next turn can use a streamed reply before a history GET, without restoring a hidden sibling', async () => {
  const { store, state, read, ids, api, calls, saved } = fixture();
  state.current = read(true);
  await store.persist(
    state.current.snapshot as Parameters<typeof store.persist>[0],
    async () => {},
  );
  const check = (message_id: string) =>
    verifyPredecessor(api, store, {
      conversation_id: state.current.snapshot.conversation_id,
      turn: { parent: { message_id } },
      targets: [{ mcp: { mode: 'off' } }],
    } as Parameters<typeof verifyPredecessor>[2]);
  await check(ids[7]);
  expect(calls).toEqual(['read_v1', 'read_v1', 'confirm_v1']);
  expect(saved.size).toBe(4);
  await expect(check(ids[3])).rejects.toMatchObject({ code: 'INVALID_CHAT_PARENT' });
  expect(saved.size).toBe(4);
});
