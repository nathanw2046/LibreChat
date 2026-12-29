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
export const attachmentAccept = [...types.keys()].map((ext) => '.' + ext).join(',');
export const attachmentSizeLimit = 100 * 1024 * 1024;

export class AttachmentError extends Error {
  constructor(readonly status: number) {
    super('ATTACHMENT_UNAVAILABLE');
  }
}

/** Only the original bytes and a stable operation id are sent to the private MT route.
 * No multipart processing, image conversion, file library record or draft. */
export async function uploadAttachment(file: File, operationId: string, signal: AbortSignal) {
  const header = attachmentHeader.safeParse({ name: file.name, operation_id: operationId });
  const type = types.get(file.name.substring(file.name.lastIndexOf('.') + 1).toLowerCase());
  if (!header.success || !file.size || (file.type && file.type !== binary && file.type !== type))
    throw new AttachmentError(400);
  if (file.size > attachmentSizeLimit) throw new AttachmentError(413);
  const result = await request.authenticatedFetch(chatUpload(), {
    method: 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': binary },
    signal: AbortSignal.any([signal, AbortSignal.timeout(195000)]),
    body: new Blob([JSON.stringify(header.data), '\n', file], { type: binary }),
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
