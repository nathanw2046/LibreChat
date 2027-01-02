import { z } from 'zod';
import { attachmentResponse, removalReceipt } from 'librechat-data-provider';
import { PortalError } from './contract';

type Action = 'upload' | 'lookup' | 'remove';

const failure = z
  .object({
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        request_id: z.string().optional(),
      })
      .strict(),
  })
  .strict();

function unconfirmed(): never {
  throw new PortalError(503, 'CHAT_UPLOAD_UNCONFIRMED');
}

function reject(status: number, action: Action, text: string): never {
  const result = failure.safeParse(JSON.parse(text));
  if (!result.success) return unconfirmed();
  const { code, message, request_id } = result.data.error;
  // Ignore punctuation inside request ids when counting envelope fields.
  const fields = text.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
  if (code !== String(status) || fields !== (request_id == null ? 3 : 4)) {
    return unconfirmed();
  }
  if (action === 'upload' && status === 413 && message === 'CHAT_STORAGE_LIMIT')
    throw new PortalError(413, 'CHAT_STORAGE_LIMIT');
  if (message !== 'CHAT_FILE_UNAVAILABLE') return unconfirmed();
  if (action === 'upload') {
    if (status === 413) throw new PortalError(413, 'CHAT_SIZE_LIMIT');
    if (status === 400) throw new PortalError(400, 'INVALID_CHAT_UPLOAD');
    if (status === 422) throw new PortalError(422, 'CHAT_INPUT_UNAVAILABLE');
  }
  if (status === 403 || status === 404) throw new PortalError(status, 'CHAT_ACCESS_DENIED');
  if (status === 409) throw new PortalError(status, 'CHAT_UPLOAD_CONFLICT');
  if (status === 429) throw new PortalError(status, 'CHAT_REQUEST_LIMIT');
  if (status === 503) throw new PortalError(status, 'CHAT_UNAVAILABLE');
  return unconfirmed();
}

export function parseAttachmentReceipt(
  status: number,
  action: Action,
  text: string,
  mayConfirmRemoval = false,
): { file_id: string } | { removed: true } {
  try {
    if (status !== 200) return reject(status, action, text);
    if (text.split(':').length !== 2) return unconfirmed();
    if (action === 'remove') {
      if (!mayConfirmRemoval) return unconfirmed();
      const receipt = removalReceipt.safeParse(JSON.parse(text));
      return receipt.success ? receipt.data : unconfirmed();
    }
    const result = attachmentResponse.safeParse(JSON.parse(text));
    if (result.success) return result.data;
  } catch (error) {
    if (error instanceof PortalError) throw error;
  }
  return unconfirmed();
}
