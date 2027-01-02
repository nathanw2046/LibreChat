import { z } from 'zod';
import { isArrayBuffer } from 'node:util/types';
import { privateRemoval } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ZodType } from 'zod';
import type { AuthorizeKnowledge, KnowledgeScope } from './knowledge';
import type { EmployeeSessions } from '../employeeSession';
import { parseAttachmentReceipt } from './attachmentReceipts';
import { PortalError, requireValid, frame } from './contract';
import { EMPLOYEE_TURN_TIMEOUT } from '../employeeSession';
import { enterpriseAccess } from '../access';

const prefix = '/api/v1/integrations/librechat/';
type ProjectPath =
  `projects/${'list' | 'view' | 'create' | 'add' | 'delete' | 'download' | 'deliver'}`;
const maxFrame = 4 * 1024 * 1024;
const conflict = z.object({
  error: z.discriminatedUnion('code', [
    z.object({
      code: z.literal('409'),
      message: z.enum([
        'GENERATION_REPLACED',
        'GENERATION_PREDECESSOR_MISMATCH',
        'GENERATION_SETTLED',
      ]),
    }),
    z.object({ code: z.literal('410'), message: z.literal('CHAT_DELETED') }),
  ]),
});
type Operation =
  | 'start'
  | 'upload'
  | 'status'
  | 'active'
  | 'abort'
  | 'events'
  | 'history'
  | 'delete'
  | 'projected';
type Connection = Awaited<ReturnType<EmployeeSessions['open']>>;
export type Check = () => Promise<void>;

function isBinary(value: object): value is Buffer<ArrayBuffer> {
  return Buffer.isBuffer(value) && isArrayBuffer(value.buffer);
}

async function* chunks(response: globalThis.Response) {
  const reader = response.body?.getReader();
  requireValid(reader);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      yield decoder.decode(chunk.value, { stream: true });
    }
    yield decoder.decode();
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function json(response: globalThis.Response) {
  let body = '';
  for await (const chunk of chunks(response)) {
    body += chunk;
    requireValid(body.length <= maxFrame);
  }
  return JSON.parse(body) as unknown;
}

/** Only accept MT's one-line JSON envelope, never pass through raw SSE fields. */
async function* events(response: globalThis.Response) {
  let pending = '';
  for await (const chunk of chunks(response)) {
    pending += chunk;
    let end;
    while ((end = pending.indexOf('\n\n')) >= 0) {
      const packet = pending.slice(0, end);
      pending = pending.slice(end + 2);
      requireValid(end <= maxFrame);
      if (packet.startsWith(':') && !packet.includes('\n')) continue;
      const match = /^event: message\ndata: ([^\r\n]+)$/.exec(packet);
      requireValid(match);
      yield frame.parse(JSON.parse(match[1]));
    }
    requireValid(pending.length <= maxFrame);
  }
  requireValid(!pending);
}

async function failure(response: globalThis.Response): Promise<never> {
  if (response.status === 409 || response.status === 410) {
    // MT's application handler wraps HTTPException.detail in error.message.
    // Only literal protocol signals with the corresponding HTTP status are usable.
    const parsed = conflict.safeParse(await json(response));
    if (parsed.success && parsed.data.error.code === String(response.status))
      throw new PortalError(response.status, parsed.data.error.message);
  } else {
    await response.body?.cancel().catch(() => undefined);
  }
  const status = [400, 401, 403, 404, 409, 410, 413, 422, 429, 503, 504].includes(response.status)
    ? response.status
    : 503;
  if (status === 413) throw new PortalError(status, 'CHAT_SIZE_LIMIT');
  if (status === 422) throw new PortalError(status, 'CHAT_INPUT_UNAVAILABLE');
  if (status === 429) throw new PortalError(status, 'CHAT_REQUEST_LIMIT');
  throw new PortalError(status, 'CHAT_REQUEST_FAILED');
}

export function transport(
  req: Request,
  res: Response,
  sessions: EmployeeSessions | undefined,
  send: typeof fetch,
  authorizeKnowledge?: AuthorizeKnowledge,
) {
  const disconnect = new AbortController();
  const close = () => disconnect.abort();
  if (res.destroyed || req.aborted) close();
  res.once('close', close);
  req.once('aborted', close);
  const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(EMPLOYEE_TURN_TIMEOUT)]);
  async function withReceipt<T>(
    operation: Operation | ProjectPath,
    payload: object,
    consume: (response: globalThis.Response, check: Check) => Promise<T>,
    trackedUpload = false,
  ): Promise<T> {
    signal.throwIfAborted();
    const context = await enterpriseAccess.employeeAppContext();
    requireValid(sessions && context);
    const path = operation.startsWith('projects/') ? operation : 'chat/' + operation;
    const url = new URL(prefix + path, context.origin);
    const body = isBinary(payload) ? payload : JSON.stringify(payload);
    const connection: Connection = await sessions.open(
      req,
      url.pathname,
      context.token,
      body,
      signal,
    );
    const check = async () => {
      if (!(await connection.mayDeliver())) throw new PortalError(403, 'CHAT_ACCESS_DENIED');
      signal.throwIfAborted();
    };
    try {
      signal.throwIfAborted();
      const response = await send(url, {
        method: 'POST',
        redirect: 'error',
        body,
        signal,
        headers: {
          'Content-Type': isBinary(payload) ? 'application/octet-stream' : 'application/json',
          ...(operation === 'projects/download' ? { 'Accept-Encoding': 'identity' } : {}),
          Authorization: 'Bearer ' + context.token,
          'X-MT-Employee-Receipt': connection.receipt,
        },
      });
      if (trackedUpload && operation === 'upload') return await consume(response, check);
      if (!response.ok && operation.startsWith('projects/')) {
        await response.body?.cancel().catch(() => undefined);
        const status = [400, 403, 404, 409, 413, 429, 503, 504].includes(response.status)
          ? response.status
          : 503;
        throw new PortalError(status, 'PROJECT_UNAVAILABLE');
      }
      if (!response.ok) return await failure(response);
      if (operation === 'history' && 'projection' in payload) requireValid(response.status === 200);
      const type = response.headers.get('content-type')?.split(';')[0];
      if (operation.startsWith('projects/') || operation === 'upload')
        requireValid(response.status === 200);
      if (operation === 'projects/download') {
        requireValid(type === 'application/octet-stream');
      } else {
        requireValid(type === (operation === 'events' ? 'text/event-stream' : 'application/json'));
      }
      return await consume(response, check);
    } catch (error) {
      if (trackedUpload && !(error instanceof PortalError))
        throw new PortalError(503, 'CHAT_UPLOAD_UNCONFIRMED');
      throw error;
    } finally {
      connection.close();
    }
  }
  return {
    async checkKnowledge(check?: Check, scope: KnowledgeScope = 'source') {
      if ((await authorizeKnowledge?.(req, check, scope)) !== true)
        throw new PortalError(403, 'CHAT_ACCESS_DENIED');
      signal.throwIfAborted();
    },
    attachment(
      action: 'upload' | 'lookup' | 'remove',
      payload: object,
      current: (id?: string) => Promise<boolean>,
      deliver: (receipt: { file_id: string } | { removed: true }) => void,
      removalReceipts = false,
    ) {
      return withReceipt(
        'upload',
        payload,
        async (response, check) => {
          if (
            ![200, 400, 403, 404, 408, 409, 413, 422, 429, 503].includes(response.status) ||
            response.headers.get('content-type')?.split(';')[0] !== 'application/json'
          ) {
            await response.body?.cancel().catch(() => undefined);
            throw new PortalError(503, 'CHAT_UPLOAD_UNCONFIRMED');
          }
          let text = '';
          for await (const chunk of chunks(response)) {
            text += chunk;
            if (text.length > 1024) throw new PortalError(503, 'CHAT_UPLOAD_UNCONFIRMED');
          }
          await check();
          if (!(await current())) throw new PortalError(403, 'CHAT_ACCESS_DENIED');
          const receipt = parseAttachmentReceipt(
            response.status,
            action,
            text,
            removalReceipts && action === 'remove' && privateRemoval(response.headers),
          );
          if ('file_id' in receipt && !(await current(receipt.file_id)))
            throw new PortalError(409, 'CHAT_UPLOAD_CONFLICT');
          await check();
          if (!(await current())) throw new PortalError(403, 'CHAT_ACCESS_DENIED');
          signal.throwIfAborted();
          deliver(receipt);
        },
        true,
      );
    },
    request<T, R>(
      operation: Exclude<Operation | ProjectPath, 'events' | 'projects/download'>,
      payload: object,
      schema: ZodType<T>,
      consume: (value: T, check: Check) => Promise<R>,
    ) {
      return withReceipt(operation, payload, async (response, check) => {
        const data = schema.parse(await json(response));
        await check();
        return consume(data, check);
      });
    },
    download<T>(
      payload: object,
      consume: (response: globalThis.Response, check: Check) => Promise<T>,
    ) {
      return withReceipt('projects/download', payload, consume);
    },
    signal,
    stream(
      payload: object,
      consume: (
        frames: ReturnType<typeof events>,
        check: Check,
        signal: AbortSignal,
      ) => Promise<void>,
    ) {
      return withReceipt('events', payload, (response, check) =>
        consume(events(response), check, signal),
      );
    },
    close() {
      res.off('close', close);
      req.off('aborted', close);
      close();
    },
  };
}
