import { z } from 'zod';
import { createHash } from 'node:crypto';
import { finished } from 'node:stream/promises';
import {
  projectFiles,
  attachmentHeader,
  attachmentResponse,
  attachmentSizeLimit,
} from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ZodType } from 'zod';
import type { transport } from './transport';
import { PortalError, requireValid } from './contract';

type Api = ReturnType<typeof transport>;
const { request, response } = projectFiles;
const headerLimit = 4096;
const maximum = attachmentSizeLimit;
const binary = 'application/octet-stream';
const delivery = z.object({ ok: z.literal(true) }).strict();

// No file is staged in LC. Bound the number of simultaneous in-memory files,
// independently of the published request-rate and file-size policies.
let transfers = 0;
async function transfer(handle: () => Promise<void>) {
  if (transfers >= 2) throw new PortalError(429, 'PROJECT_BUSY');
  transfers++;
  try {
    await handle();
  } finally {
    transfers--;
  }
}

function invalid(): never {
  throw new PortalError(400, 'INVALID_PROJECT_REQUEST');
}

function validate<T>(schema: ZodType<T>, payload: unknown) {
  const result = schema.safeParse(payload);
  if (!result.success) invalid();
  return result.data;
}

function length(value: string | null | undefined) {
  if (value && /^(0|[1-9]\d{0,8})$/.test(value)) return Number(value);
  return -1;
}

async function upload(req: Request, api: Api, scope: 'project' | 'chat') {
  const malformed = (): never => {
    throw new PortalError(
      400,
      scope === 'chat' ? 'INVALID_CHAT_UPLOAD' : 'INVALID_PROJECT_REQUEST',
    );
  };
  const size = length(req.get('Content-Length'));
  if (!req.is(binary) || req.get('Content-Encoding') || req.get('Transfer-Encoding') || size <= 1)
    malformed();
  const tooLarge = () =>
    new PortalError(413, scope === 'chat' ? 'CHAT_SIZE_LIMIT' : 'PROJECT_SIZE_LIMIT');
  if (size > maximum + headerLimit + 1) throw tooLarge();
  const policy =
    scope === 'project'
      ? await api.request('projects/list', {}, response.list, async (result) => result)
      : null;
  const limit = policy?.fileLimit ?? maximum;
  if (limit === 0) throw new PortalError(403, 'PROJECT_UNAVAILABLE');
  if (size > limit + headerLimit + 1) throw tooLarge();

  const body = Buffer.alloc(size);
  let offset = 0;
  const abort = () => req.destroy();
  api.signal.throwIfAborted();
  api.signal.addEventListener('abort', abort, { once: true });
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (!Buffer.isBuffer(chunk) || chunk.length + offset > size) malformed();
      offset += chunk.copy(body, offset);
    }
  } finally {
    api.signal.removeEventListener('abort', abort);
  }
  const newline = body.indexOf(10);
  if (offset !== size || newline < 1 || newline > headerLimit) malformed();
  if (size - newline - 1 > limit) throw tooLarge();
  if (scope === 'chat' && size === newline + 1) malformed();
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.subarray(0, newline)));
  } catch {
    malformed();
  }
  if (!policy) {
    if (!attachmentHeader.safeParse(raw).success) malformed();
    return body;
  }
  const meta = validate(request.add, raw);
  if (!policy.projects.some((p) => p.id === meta.project)) {
    throw new PortalError(403, 'PROJECT_UNAVAILABLE');
  }
  // Send the very same buffer that the one-use session receipt authenticates.
  return body;
}

export async function chatUpload(req: Request, res: Response, api: Api) {
  if (req.method !== 'POST' || req.path !== '/chat/upload' || Object.keys(req.query).length)
    throw new PortalError(400, 'INVALID_CHAT_UPLOAD');
  return transfer(async () => {
    const body = await upload(req, api, 'chat');
    await api.request('upload', body, attachmentResponse, async (result) => res.json(result));
  });
}

async function download(res: Response, api: Api, input: object) {
  await api.download(input, async (remote, check) => {
    const proof = remote.headers.get('X-MT-Project-Proof');
    requireValid(proof && /^[!-~]{1,2048}$/.test(proof));
    const size = length(remote.headers.get('content-length'));
    requireValid(
      size >= 0 && size <= maximum && !remote.headers.has('content-encoding') && remote.body,
    );
    const reader = remote.body.getReader();
    const bytes = Buffer.alloc(size);
    let offset = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        requireValid(offset + chunk.value.byteLength <= size);
        bytes.set(chunk.value, offset);
        offset += chunk.value.byteLength;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
    requireValid(offset === size);
    // Keep the original receipt live. MT checks that the exact bytes are still
    // deliverable after buffering under a fresh receipt for this private command.
    await check();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    await api.request('projects/deliver', { ...input, proof, sha256 }, delivery, async () => {
      await check();
      res.set({
        'Content-Type': binary,
        'Content-Disposition': 'attachment',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store, no-transform',
        'Content-Length': String(size),
      });
      res.end(bytes);
      await finished(res, { cleanup: true });
    });
  });
}

/** A personal file action never creates a chat turn, projection, or LC file ID. */
export async function personalProject(req: Request, res: Response, api: Api) {
  if (req.method !== 'POST' || Object.keys(req.query).length) invalid();
  if (req.path === '/projects/add') {
    return transfer(async () => {
      const body = await upload(req, api, 'project');
      await api.request('projects/add', body, response.add, async (data) => res.json(data));
    });
  }
  if (!req.is('application/json')) invalid();
  switch (req.path) {
    case '/projects/list':
      await api.request(
        'projects/list',
        validate(request.list, req.body),
        response.list,
        async (data) => res.json(data),
      );
      break;
    case '/projects/create':
      await api.request(
        'projects/create',
        validate(request.create, req.body),
        response.create,
        async (data) => res.json(data),
      );
      break;
    case '/projects/view': {
      const input = validate(request.view, req.body);
      await api.request('projects/view', input, response.view, async (data) => {
        requireValid(!('project' in input) || input.project === data.id);
        res.json(data);
      });
      break;
    }
    case '/projects/delete':
      await api.request(
        'projects/delete',
        validate(request.delete, req.body),
        response.delete,
        async (data) => res.json(data),
      );
      break;
    case '/projects/download':
      await transfer(() => download(res, api, validate(request.download, req.body)));
      break;
    default:
      invalid();
  }
}
