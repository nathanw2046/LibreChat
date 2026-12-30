import { z } from 'zod';
import { projectAction } from './api-endpoints';
import request from './request';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const name = z
  .string()
  .min(1)
  .max(510)
  .refine(
    (value) =>
      value.trim() === value &&
      value.normalize() === value &&
      [...value].length <= 255 &&
      !/\p{C}/u.test(value),
  );
const filename = name.refine((value) => /^[^/\\:]+\.(txt|csv)$/i.test(value));
const size = z
  .number()
  .int()
  .nonnegative()
  .max(100 * 1024 * 1024);
const project = z.object({ id, name }).strict();
const version = z.object({ id, version: id }).strict();
const file = version.extend({ name: filename, size }).strict();

// The MT gateway rechecks byte lengths and access under the current owner.
export const personalSelectionLimits = { count: 10, bytes: 64 * 1024 } as const;
export const personalSelection = z
  .object({
    id,
    files: z
      .array(version)
      .min(1)
      .max(personalSelectionLimits.count)
      .refine((refs) => new Set(refs.map((ref) => ref.id)).size === refs.length),
  })
  .strict();
export type PersonalSelection = z.infer<typeof personalSelection>;

export const projectFiles = {
  request: {
    list: z.object({}).strict(),
    create: z.object({ name, operation_id: id }).strict(),
    view: z.union([
      z.object({ project: id }).strict(),
      z
        .object({ conversation: z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/) })
        .strict(),
    ]),
    add: z.object({ name: filename, operation_id: id, revision: id, project: id }).strict(),
    delete: z
      .object({
        project: id,
        revision: id,
        entry: id,
        version: id,
        operation_id: id,
        confirmed: z.literal(true),
      })
      .strict(),
    download: z.object({ project: id, entry: id, version: id }).strict(),
  },
  response: {
    list: z
      .object({
        enabled: z.literal(true),
        projects: z.array(project).max(20),
        fileLimit: size,
      })
      .strict()
      .refine(({ projects }) => new Set(projects.map((p) => p.id)).size === projects.length),
    create: project,
    view: project
      .extend({
        revision: id,
        files: z.array(file).max(5000),
        canDelete: z.literal(true).optional(),
        remainingBytes: z.number().int().nonnegative().safe(),
        remainingFiles: z.number().int().nonnegative().safe(),
        fileLimit: size,
      })
      .strict()
      .refine(({ files }) => new Set(files.map((f) => f.id)).size === files.length),
    add: version,
    delete: z.object({ ok: z.literal(true) }).strict(),
  },
};

export type PersonalProjectView = z.infer<typeof projectFiles.response.view>;
type Add = z.infer<typeof projectFiles.request.add>;
type Download = z.infer<typeof projectFiles.request.download>;

const binary = 'application/octet-stream';

export class ProjectRequestError extends Error {
  constructor(readonly status: number) {
    super('PROJECT_UNAVAILABLE');
  }
}

// Avoid storing request headers, receipt metadata or the uploaded object on an HTTP error.
async function send(action: keyof typeof projectFiles.request, body: object, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(195000);
  const result = await request.authenticatedFetch(projectAction(action), {
    method: 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': body instanceof Blob ? binary : 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: body instanceof Blob ? body : JSON.stringify(body),
  });
  if (!result.ok) {
    await result.body?.cancel().catch(() => undefined);
    throw new ProjectRequestError(result.status);
  }
  return result;
}

export const personalProjects = {
  async list(signal?: AbortSignal) {
    const result = await send('list', {}, signal);
    return projectFiles.response.list.parse(await result.json());
  },
  async create(name: string, operationId: string, signal: AbortSignal) {
    const result = await send('create', { name, operation_id: operationId }, signal);
    return projectFiles.response.create.parse(await result.json());
  },
  async view(project: string, signal?: AbortSignal) {
    const result = await send('view', { project }, signal);
    const view = projectFiles.response.view.parse(await result.json());
    if (view.id !== project) throw new ProjectRequestError(503);
    return view;
  },
  async bound(conversation: string, signal?: AbortSignal) {
    const input = projectFiles.request.view.parse({ conversation });
    const result = await send('view', input, signal);
    return projectFiles.response.view.parse(await result.json());
  },
  async add(meta: Add, original: File, signal: AbortSignal) {
    // Only the first LF is framing. Preserve the entire original, including a BOM and CRLFs.
    const header = projectFiles.request.add.safeParse(meta);
    if (!header.success) throw new ProjectRequestError(400);
    const body = new Blob([JSON.stringify(header.data), '\n', original], {
      type: binary,
    });
    const result = await send('add', body, signal);
    return projectFiles.response.add.parse(await result.json());
  },
  async delete(input: z.infer<typeof projectFiles.request.delete>, signal: AbortSignal) {
    const meta = projectFiles.request.delete.safeParse(input);
    if (!meta.success) throw new ProjectRequestError(400);
    const result = await send('delete', meta.data, signal);
    return projectFiles.response.delete.parse(await result.json());
  },
  async download(input: Download, expectedSize: number, signal: AbortSignal): Promise<Blob> {
    const result = await send('download', input, signal);
    const bytes = await result.blob();
    if (bytes.type !== binary || bytes.size !== expectedSize) throw new ProjectRequestError(503);
    return bytes;
  },
};
