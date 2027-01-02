import { z } from 'zod';
import { Constants, personalSelection, attachmentIds } from 'librechat-data-provider';

export const endpoint = 'MT Models';
export const id = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
export const millis = z.number().int().nonnegative().safe();
const text = z.string().refine((s) => !s.includes('\0'));
const model = text.refine((s) => s.trim().length > 0 && s.length <= 120);
const terminal = z.enum(['completed', 'interrupted', 'failed']);
const cursor = { generation_id: id, public_seq: millis };

const snapshot = z
  .object({
    ...cursor,
    type: z.literal('snapshot'),
    knowledge_chat: z.literal(true).optional(),
    source_servers: z
      .array(z.string().regex(/^[a-zA-Z0-9_.-]{1,160}$/))
      .max(24)
      .refine((list) => list.every((n, i) => i === 0 || n > list[i - 1]))
      .optional(),
    knowledge_text_only: z.literal(true).optional(),
    project_chat: z.literal(true).optional(),
    attachment_chat: z.literal(true).optional(),
    conversation_id: id,
    generation_created_at: millis,
    status: z.enum(['running', ...terminal.options]),
    model,
    user: z.object({ message_id: id, parent_message_id: id.nullable(), text }).strict(),
    assistant: z.object({ message_id: id, text }).strict(),
  })
  .strict();

export const frame = z.discriminatedUnion('type', [
  snapshot,
  z
    .object({ ...cursor, type: z.literal('activity'), label: z.enum(['running', 'reviewing']) })
    .strict(),
  z
    .object({ ...cursor, type: z.literal('delta'), text: text.refine((s) => s.length > 0) })
    .strict(),
  z.object({ ...cursor, type: z.literal('final'), status: terminal, text }).strict(),
]);

export const generation = z
  .object({
    conversation_id: id,
    generation_id: id,
    generation_created_at: millis,
    state: z.enum(['started', 'resumed', 'settled', 'replaced']),
    response_message_id: id.optional(),
  })
  .strict();
export const active = z.object({ active: z.array(generation) }).strict();
export const status = z.union([
  generation.extend({ active: z.boolean(), snapshot }),
  z.object({ active: z.literal(false) }).strict(),
]);
export const cancelled = z.object({ ok: z.literal(true) }).strict();
const node = { message_id: id, text: text.refine((s) => !!s.trim()) };
export const history = z
  .object({
    anchor_pending: z.boolean(),
    snapshot,
    messages: z.array(
      z.discriminatedUnion('role', [
        z.object({ ...node, role: z.literal('user'), parent_message_id: id.nullable() }).strict(),
        z
          .object({
            message_id: id,
            text,
            role: z.literal('assistant'),
            parent_message_id: id,
            model_id: model,
            status: terminal,
            placeholder_created_at: millis.optional(),
          })
          .strict(),
      ]),
    ),
  })
  .strict();
const version = z.string().regex(/^[0-9a-f]{64}$/);
const projectedRow = z
  .object({
    seq: millis.positive(),
    action: z.enum(['show', 'hide']),
    generation_id: id,
    generation_created_at: millis,
    message_id: id,
    revision: millis.positive(),
  })
  .strict();

export const projectedHistory = history
  .extend({
    projection: z
      .object({
        version,
        ack_seq: millis.positive(),
        last_seq: millis.positive(),
        deletions: millis,
        rows: z.array(projectedRow),
      })
      .strict(),
  })
  .refine(({ projection, messages, snapshot, anchor_pending }) => {
    const { rows, ack_seq, last_seq, deletions } = projection;
    if (
      anchor_pending ||
      !snapshot.attachment_chat ||
      ack_seq > last_seq ||
      rows.length !== last_seq
    )
      return false;
    const seen = new Set<string>();
    const generations = new Set<string>();
    let shown = 0;
    let hidden = 0;
    for (const [i, row] of rows.entries()) {
      if (row.seq !== i + 1 || seen.has(row.message_id)) return false;
      seen.add(row.message_id);
      if (row.action === 'show' && messages[shown++]?.message_id !== row.message_id) return false;
      const previous = rows[i - 1];
      if (i % 2 === 0) {
        if (
          generations.has(row.generation_id) ||
          (previous && previous.generation_created_at >= row.generation_created_at)
        )
          return false;
        generations.add(row.generation_id);
        if (row.action === 'hide') hidden++;
      } else if (
        previous.action !== row.action ||
        previous.generation_id !== row.generation_id ||
        previous.generation_created_at !== row.generation_created_at
      )
        return false;
    }
    const running = snapshot.status === 'running';
    const tail = rows[last_seq - 1];
    return (
      shown === messages.length &&
      deletions <= hidden &&
      (!hidden || deletions > 0) &&
      last_seq % 2 === (running ? 1 : 0) &&
      tail.action === 'show' &&
      tail.generation_id === snapshot.generation_id &&
      tail.generation_created_at === snapshot.generation_created_at &&
      tail.message_id === (running ? snapshot.user.message_id : snapshot.assistant.message_id)
    );
  });
export type ProjectedHistory = z.infer<typeof projectedHistory>;
export const projectionConfirmation = z
  .object({
    ok: z.literal(true),
    version,
    ack_seq: millis.positive(),
  })
  .strict();

export type History = z.infer<typeof history>;
export type Generation = z.infer<typeof generation>;
export type Snapshot = z.infer<typeof snapshot>;
export type Event = z.infer<typeof frame>;

export class PortalError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new PortalError(503, 'CHAT_PROJECTION_UNAVAILABLE');
}

export function isControlled(view: Snapshot) {
  return view.project_chat || view.attachment_chat || view.knowledge_chat;
}

/** MT authorizes published history and generation controls for this owner.
 * checkSnapshot rejects any running knowledge answer before a read. Opening
 * or resuming a knowledge stream is still delivery, even after settlement. */
export function knowledgeScope(view: Snapshot, operation: 'read' | 'delivery') {
  if (view.knowledge_text_only || operation === 'read') return 'conversation' as const;
  return view.source_servers ? { servers: view.source_servers } : ('source' as const);
}

export function checkSnapshot(
  view: Snapshot,
  expected: Pick<
    Generation,
    'generation_id' | 'generation_created_at' | 'conversation_id' | 'response_message_id'
  >,
) {
  requireValid(
    [view.project_chat, view.attachment_chat, view.knowledge_chat].filter(Boolean).length <= 1 &&
      (!view.source_servers || (view.knowledge_chat && !view.knowledge_text_only)) &&
      (!view.knowledge_text_only || (view.knowledge_chat && view.user.parent_message_id)) &&
      (!view.knowledge_chat || view.status !== 'running' || !view.assistant.text) &&
      view.generation_id === expected.generation_id &&
      view.generation_created_at === expected.generation_created_at &&
      view.conversation_id === expected.conversation_id &&
      (expected.response_message_id == null ||
        view.assistant.message_id === expected.response_message_id) &&
      view.user.message_id !== view.assistant.message_id &&
      view.user.text.trim() &&
      (view.status === 'running' ||
        (view.status === 'completed' ? !!view.assistant.text.trim() : !view.assistant.text)),
  );
}

const disabled = z.literal(false).nullish();
const absent = z.null().optional();
const empty = z.array(z.never()).max(0).nullish();
// LC includes optimistic display fields and endpoint defaults. Only a closed
// allowlist is used for MT. A request for an unavailable operation must fail.
const submission = z.object({
  endpoint: z.literal(endpoint),
  model,
  text,
  clientRequestId: z
    .string()
    .regex(/^[A-Za-z0-9:_-]{1,128}$/)
    .refine((s) => !s.startsWith('steer-recovery:')),
  conversationId: id.or(z.literal('new')).nullish(),
  parentMessageId: id.nullish(),
  expectedPredecessorCreatedAt: millis.nullish(),
  isTemporary: disabled,
  isEdited: disabled,
  isContinued: disabled,
  isRegenerate: disabled,
  compact: disabled,
  editedContent: absent,
  responseMessageId: absent,
  overrideParentMessageId: absent,
  overrideConvoId: absent,
  overrideUserMessageId: absent,
  addedConvo: absent,
  agent_id: absent,
  assistant_id: absent,
  knowledge_chat: z.never().optional(),
  source_servers: z.never().optional(),
  knowledge_text_only: z.never().optional(),
  mtKnowledgeChat: z.never().optional(),
  mtKnowledgeAnswer: z.never().optional(),
  attachment_chat: z.never().optional(),
  mtAttachmentChat: z.never().optional(),
  file_ids: z.never().optional(),
  attachments: absent,
  mtAttachmentIds: attachmentIds.optional(),
  project_chat: z.never().optional(),
  mtProjectChat: z.never().optional(),
  chatProjectId: absent,
  project: absent,
  mtProject: personalSelection.optional(),
  recoverySteerId: absent,
  scheduleId: absent,
  spec: absent,
  reasoningOverride: absent,
  files: empty,
  manualSkills: empty,
  codeWorkspaces: empty,
  quotes: empty,
  ephemeralAgent: z
    .object({
      autoMcp: z.boolean().nullish(),
      mcp: z
        .array(z.string().regex(/^[a-zA-Z0-9_.-]{1,128}$/))
        .max(4)
        .nullish(),
      execute_code: disabled,
      file_search: disabled,
      web_search: disabled,
      skills: disabled,
      memory: disabled,
      run_in_background: disabled,
      ask_user_question: disabled,
      describe_intent: disabled,
      artifacts: z.literal('').nullish(),
    })
    .strict()
    .nullish(),
});

export function command(body: unknown, sources = false) {
  const result = submission.safeParse(body);
  if (!result.success) throw new PortalError(400, 'UNSUPPORTED_CHAT_REQUEST');
  const value = result.data;
  const servers = value.ephemeralAgent?.mcp ?? [];
  const auto = value.ephemeralAgent?.autoMcp === true;
  const knowledge = auto || servers.length > 0;
  if (
    (auto && servers.length) ||
    new Set(servers).size !== servers.length ||
    (!sources && (auto || servers.some((name) => name !== 'mt_knowledge')))
  ) {
    throw new PortalError(400, 'UNSUPPORTED_CHAT_REQUEST');
  }
  if (
    (knowledge && (value.mtProject || value.mtAttachmentIds)) ||
    (value.mtProject && value.mtAttachmentIds) ||
    (!value.mtAttachmentIds && !value.text.trim())
  ) {
    throw new PortalError(400, 'UNSUPPORTED_CHAT_REQUEST');
  }
  const conversation = value.conversationId === 'new' ? null : value.conversationId;
  const parent = value.parentMessageId === Constants.NO_PARENT ? null : value.parentMessageId;
  if (!!parent !== !!conversation) throw new PortalError(400, 'INVALID_CHAT_PARENT');
  const mcp = servers.length ? { mode: 'manual', servers } : { mode: auto ? 'auto' : 'off' };
  return {
    client_request_id: value.clientRequestId,
    ...(value.mtProject && { project: value.mtProject }),
    expected_predecessor_created_at: value.expectedPredecessorCreatedAt ?? undefined,
    conversation_id: conversation ?? undefined,
    is_temporary: conversation ? undefined : false,
    turn: {
      operation: 'send',
      text: value.text.trim() ? value.text : '',
      ...(value.mtAttachmentIds && { file_ids: value.mtAttachmentIds }),
      ...(parent ? { parent: { message_id: parent, revision: 1 } } : {}),
    },
    targets: [
      {
        kind: 'model',
        model: value.model,
        mcp,
      },
    ],
  };
}
