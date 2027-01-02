import { z } from 'zod';
import { chatUpload } from './api-endpoints';
import request from './request';

const uuid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const types = new Map([
  ['pdf', 'application/pdf'],
  ['xls', 'application/vnd.ms-excel'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
]);
const binary = 'application/octet-stream';

export const attachmentIds = z
  .array(uuid)
  .min(1)
  .max(50)
  .refine((ids) => new Set(ids).size === ids.length);
export const attachmentHeader = z
  .object({
    name: z
      .string()
      .max(255)
      .refine(
        (s) =>
          s === s.trim() &&
          s === s.normalize() &&
          !/[\p{C}/\\:]/u.test(s) &&
          s.lastIndexOf('.') > 0 &&
          types.has(s.substring(s.lastIndexOf('.') + 1).toLowerCase()) &&
          new TextEncoder().encode(s).length <= 255,
      ),
    operation_id: uuid,
  })
  .strict();
export const attachmentResponse = z.object({ file_id: uuid }).strict();
export const removalReceipt = z.object({ removed: z.literal(true) }).strict();

export function privateRemoval(headers: Headers) {
  const directives = headers
    .get('cache-control')
    ?.toLowerCase()
    .split(',')
    .map((s) => s.trim())
    .sort();
  return (
    directives?.length === 2 &&
    directives[0] === 'no-store' &&
    directives[1] === 'private' &&
    /^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get('content-type') ?? '')
  );
}

export const attachmentAccept = [...types.keys()].map((ext) => '.' + ext).join(',');
export const attachmentSizeLimit = 100 * 1024 * 1024;

export class AttachmentError extends Error {
  constructor(
    readonly status: number,
    readonly reason?: AttachmentIssue,
  ) {
    super('ATTACHMENT_UNAVAILABLE');
  }
}

function packet(file: File, operationId: string) {
  const header = attachmentHeader.safeParse({ name: file.name, operation_id: operationId });
  const type = types.get(file.name.substring(file.name.lastIndexOf('.') + 1).toLowerCase());
  if (!header.success || !file.size || (file.type && file.type !== binary && file.type !== type))
    throw new AttachmentError(400, 'type');
  if (file.size > attachmentSizeLimit) throw new AttachmentError(413, 'size');
  return new Blob([JSON.stringify(header.data), '\n', file], { type: binary });
}

/** Only the original bytes and a stable operation id are sent to the private MT route.
 * No multipart processing, image conversion, file library record or draft. */
export async function uploadAttachment(file: File, operationId: string, signal: AbortSignal) {
  const body = packet(file, operationId);
  const result = await request.authenticatedFetch(chatUpload(), {
    method: 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': binary },
    signal: AbortSignal.any([signal, AbortSignal.timeout(195000)]),
    body,
  });
  if (
    result.status !== 200 ||
    result.headers.get('content-type')?.split(';')[0] !== 'application/json'
  ) {
    await result.body?.cancel().catch(() => undefined);
    throw new AttachmentError(result.status);
  }
  const response = attachmentResponse.safeParse(await result.json());
  if (!response.success) throw new AttachmentError(503);
  signal.throwIfAborted();
  return response.data.file_id;
}

export type AttachmentIssue =
  | 'type'
  | 'size'
  | 'storage'
  | 'denied'
  | 'conflict'
  | 'limited'
  | 'unavailable'
  | 'unconfirmed';

export const attachmentCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('lookup'), operation_id: uuid }).strict(),
  z
    .object({ action: z.literal('remove'), operation_id: uuid, confirmed: z.literal(true) })
    .strict(),
]);

type Command = z.infer<typeof attachmentCommand>;
type AttachmentExchange = (packet: Blob, signal: AbortSignal) => Promise<Response>;

export const attachmentRecoveryRequest = z
  .object({
    action: z.literal('recover'),
    viewer: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  })
  .strict();
// Bound the recovery packet to 1 MiB, reserving room for the envelope.
export const attachmentRecoveryLimit = Math.floor((1024 * 1024 - 128) / 64);
const revision = z.string().regex(/^[a-f0-9]{32}$/);
export const attachmentRecovery = z
  .object({
    revision,
    recovered: z
      .array(z.object({ key: uuid, removing: z.boolean() }).strict())
      .max(attachmentRecoveryLimit)
      .refine((items) => new Set(items.map((item) => item.key)).size === items.length),
  })
  .strict();

function post(body: Blob, signal: AbortSignal, scope?: string, removalReceipts = false) {
  return request.authenticatedFetch(chatUpload(), {
    method: 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: {
      'Content-Type': body.type,
      'X-LibreChat-Attachment-Protocol': removalReceipts ? '2' : '1',
      ...(scope ? { 'X-LibreChat-Attachment-Scope': scope } : {}),
    },
    signal,
    body,
  });
}

export const sendAttachment =
  (scope: string, removalReceipts = false): AttachmentExchange =>
  (body, signal) =>
    post(body, signal, revision.parse(scope), removalReceipts);

/** Local session binding only. A failure must not be treated as an empty history. */
export async function recoverAttachments(
  viewer: string,
  signal: AbortSignal,
  removalReceipts = false,
) {
  const bound = AbortSignal.any([signal, AbortSignal.timeout(195000)]);
  try {
    const command = attachmentRecoveryRequest.parse({ action: 'recover', viewer });
    bound.throwIfAborted();
    const response = await post(
      new Blob([JSON.stringify(command)], { type: 'application/json' }),
      bound,
      undefined,
      removalReceipts,
    );
    if (response.status === 200) {
      const data = attachmentRecovery.safeParse(await readReceipt(response, true));
      bound.throwIfAborted();
      if (
        data.success &&
        (!removalReceipts || response.headers.get('X-LibreChat-Attachment-Protocol') === '2')
      )
        return { ...data.data, ...(removalReceipts ? { removalReceipts: true as const } : {}) };
    } else await response.body?.cancel();
  } catch {
    // Never display diagnostics or fall back to an unprotected upload.
  }
  throw new AttachmentError(503, 'unavailable');
}

const fault = z
  .object({
    generationProtocolVersion: z.literal(2),
    code: z.string(),
  })
  .strict();

function issue(status: number, code: string, upload: boolean): AttachmentIssue {
  if (upload) {
    if (status === 413 && code === 'CHAT_STORAGE_LIMIT') return 'storage';
    if (status === 413 && code === 'CHAT_SIZE_LIMIT') return 'size';
    if (status === 400 && code === 'INVALID_CHAT_UPLOAD') return 'type';
    if (status === 422 && code === 'CHAT_INPUT_UNAVAILABLE') return 'type';
  }
  if ((status === 403 || status === 404) && code === 'CHAT_ACCESS_DENIED') return 'denied';
  if (status === 409 && code === 'CHAT_UPLOAD_CONFLICT') return 'conflict';
  if (status === 429 && code === 'CHAT_REQUEST_LIMIT') return 'limited';
  if (status === 503 && code === 'CHAT_UNAVAILABLE') return 'unavailable';
  return 'unconfirmed';
}

/** Only flat portal receipts are valid. Do not consume arbitrary service diagnostics. */
async function readReceipt(response: Response, recovery = false) {
  if (
    ![200, 400, 403, 404, 409, 413, 422, 429, 503].includes(response.status) ||
    response.headers.get('content-type')?.split(';')[0] !== 'application/json'
  ) {
    await response.body?.cancel();
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > (recovery ? 1024 * 1024 : 1024)) return;
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    // Approved keys and values contain no colons. Reject duplicates before JSON.parse collapses them.
    if (recovery) {
      const data = JSON.parse(text) as unknown;
      if (JSON.stringify(data) !== text) return;
      return data;
    }
    if (text.split(':').length !== (response.status === 200 ? 2 : 3)) return;
    return JSON.parse(text) as unknown;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

/** The bound portal must protect the operation before forwarding any bytes. */
export async function exchangeAttachment(
  exchange: AttachmentExchange,
  request: Command | { action: 'upload'; operation_id: string; file: File },
  signal: AbortSignal,
  removalReceipts = false,
): Promise<string | true> {
  const upload = request.action === 'upload';
  const body = upload
    ? packet(request.file, request.operation_id)
    : new Blob([JSON.stringify(attachmentCommand.parse(request))], { type: 'application/json' });
  const bound = AbortSignal.any([signal, AbortSignal.timeout(195000)]);
  let error = new AttachmentError(503, 'unconfirmed');
  try {
    bound.throwIfAborted();
    const response = await exchange(body, bound);
    const data = await readReceipt(response);
    bound.throwIfAborted();
    if (response.status === 200 && request.action === 'remove') {
      if (
        removalReceipts &&
        response.headers.get('X-LibreChat-Attachment-Protocol') === '2' &&
        privateRemoval(response.headers) &&
        removalReceipt.safeParse(data).success
      )
        return true;
    } else if (response.status === 200) {
      const parsed = attachmentResponse.safeParse(data);
      if (parsed.success) return parsed.data.file_id;
    } else {
      const parsed = fault.safeParse(data);
      if (parsed.success) {
        error = new AttachmentError(
          response.status,
          issue(response.status, parsed.data.code, upload),
        );
      }
    }
  } catch {
    // The request may have committed. Never replay, disclose errors or infer a successful removal.
  }
  throw error;
}
