import { z } from 'zod';
import { isServerAuthoredMessage } from '@librechat/data-schemas';
import { isKnowledgeHistory } from './knowledge';

interface HistoryRow {
  messageId?: string;
  parentMessageId?: string;
  conversationId?: string;
  user?: string;
  sender?: string;
  isCreatedByUser?: boolean;
  isUserSubmitted?: boolean;
  userSubmittedPaths?: string[];
  userSubmittedMessageFieldPaths?: unknown[];
  addedConvo?: boolean;
  error?: boolean;
  unfinished?: boolean;
  expiredAt?: string | Date | null;
  finish_reason?: string;
  text?: string;
  content?: unknown;
}

const sealed = z.tuple([z.object({ type: z.literal('text'), text: z.string() }).strict()]);
const citation =
  / \[E\d{2} · [^\r\n]{1,1024}? · 第[1-9]\d{0,8}块(?: · 图谱关联 · (?:已|未)人工审核)?\]\(https?:\/\/[^/\s()]+\/api\/v1\/knowledge\/citations\/[a-zA-Z0-9-]{1,36}\/[a-zA-Z0-9-]{1,36}\/[1-9]\d{0,8}\)/g;
const figure =
  / \[第[1-9]\d{0,8}页 · 图[1-9]\d{0,8}\]\(https?:\/\/[^/\s()]+\/api\/v1\/knowledge\/citations\/[a-zA-Z0-9-]{1,36}\/[a-zA-Z0-9-]{1,36}\/[1-9]\d{0,8}\/pages\/[1-9]\d{0,8}\?figure=[1-9]\d{0,8}\)/g;

function publishedText(row: HistoryRow): string | undefined {
  if (
    !isServerAuthoredMessage(row) ||
    row.userSubmittedPaths?.length ||
    row.userSubmittedMessageFieldPaths?.length ||
    row.addedConvo ||
    row.error ||
    row.unfinished ||
    (row.expiredAt != null && !(new Date(row.expiredAt).getTime() > Date.now())) ||
    (row.finish_reason != null && row.finish_reason !== 'stop') ||
    row.text
  )
    return;
  const result = sealed.safeParse(row.content);
  if (!result.success) return;
  const rendered = result.data[0].text;
  if (/"(?:tool_call|proof|card_proof|verify_payload|chunk_ordinal)"\s*:/i.test(rendered)) return;
  const body = rendered.replace(/(?:\n\n```mt-graph-card\n\{[^\r\n]*\}\n```){1,2}$/, '');
  const prose = body.replace(citation, '');
  if (prose === body) return;
  const text = prose.replace(figure, '').trim();
  if (!text || isKnowledgeHistory({ text }) || /https?:\/\/|[?&]sig=/i.test(text)) return;
  return text;
}

/** Only the existing, owner-scoped history read can supply text for this branch. */
export function projectKnowledgeHistory(
  branch: HistoryRow[],
  { rows, conversationId, user }: { rows?: HistoryRow[]; conversationId?: string; user?: string },
): {
  messages: HistoryRow[];
  forMemory<T extends { messageId?: string }>(memory: T[] | null, prompt: T[]): T[] | null;
} {
  const messages: HistoryRow[] = [];
  let stored: Map<string | undefined, HistoryRow> | undefined;
  const local = new Set<string>();
  for (const message of branch) {
    if (!isKnowledgeHistory(message)) {
      messages.push(message);
      continue;
    }
    if (!message.messageId || !conversationId || !user || !rows?.length) continue;
    stored ??= new Map(rows.map((row) => [row.messageId, row]));
    const row = stored.get(message.messageId);
    if (
      !row ||
      row.conversationId !== conversationId ||
      row.user !== user ||
      row.parentMessageId !== message.parentMessageId ||
      message.conversationId !== conversationId ||
      message.user !== user
    )
      continue;
    const text = publishedText(row);
    if (!text || (message !== row && publishedText(message) !== text)) continue;
    local.add(message.messageId);
    messages.push({
      messageId: row.messageId,
      parentMessageId: row.parentMessageId,
      sender: row.sender,
      isCreatedByUser: false,
      content: [{ type: 'text', text }],
    });
  }
  return {
    messages,
    // Conversation-local answers must not become cross-conversation memory.
    forMemory(memory, prompt) {
      if (!local.size) return memory;
      return (memory ?? prompt).filter((row) => row.messageId && !local.has(row.messageId));
    },
  };
}
