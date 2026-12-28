import { z } from 'zod';
import { createHash } from 'node:crypto';
import { FileContext } from 'librechat-data-provider';

// LC-015. File identity stays on the private hop. Never accept a storage path from MT.
const budget = 12 * 1024 * 1024;
const ref = z
  .object({
    id: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
    version: z.string().regex(/^[a-f0-9]{64}$/),
    binary: z.boolean(),
  })
  .strict();
type Ref = { id: string; version: string; binary: boolean };
export const fileRefs: z.ZodType<Ref[]> = z.array(ref).min(1).max(22);
type User = { id: string; tenantId: string };
type FileRow = {
  _id: { toString(): string };
  file_id: string;
  updatedAt: Date;
  expiresAt?: Date | null;
  expiredAt?: Date | null;
  type: string;
  filename: string;
  metadata?: { routingMimeType?: string };
  source?: string;
  storageKey?: string;
  storageRegion?: string;
  filepath?: string;
  bytes: number;
  llmDeliveryPath?: string;
};
type Attachment = {
  id: string;
  version: string;
  name: string;
  kind: 'image' | 'text';
  content: string;
  raw_base64?: string;
  mime_type?: string;
};
export type EmployeeFileStore = {
  getFiles(
    filter: Record<string, unknown>,
    sort: null,
    fields: Record<string, 1>,
    limit: number,
    primary: true,
  ): Promise<FileRow[] | null>;
  read(
    req: { user: User },
    id: string,
    remaining: number,
    file: FileRow,
    binary: boolean,
  ): Promise<{ attachment?: Attachment } | null>;
};
export type FileResult = { ok: false } | { ok: true; attachments?: Attachment[] };

/** Pin the Mongo version and backing object without disclosing the storage locator. */
export function employeeFileVersion(file: FileRow): { version?: string } {
  if (!file._id || !(file.updatedAt instanceof Date)) return {};
  const fields = [
    file._id.toString(),
    file.updatedAt.getTime(),
    file.filename,
    file.type,
    file.metadata?.routingMimeType,
    file.llmDeliveryPath,
    file.source,
    file.storageKey,
    file.storageRegion,
    file.filepath,
    file.bytes,
  ];
  return { version: createHash('sha256').update(JSON.stringify(fields)).digest('hex') };
}

async function catalog(store: EmployeeFileStore, user: User, refs: Ref[], content: boolean) {
  const now = new Date();
  const rows = await store.getFiles(
    {
      user: user.id,
      tenantId: user.tenantId || null,
      file_id: { $in: refs.map((item) => item.id) },
      context: FileContext.message_attachment,
      $and: [
        { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
        { $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }] },
      ],
    },
    null,
    {
      file_id: 1,
      updatedAt: 1,
      expiresAt: 1,
      expiredAt: 1,
      filename: 1,
      type: 1,
      'metadata.routingMimeType': 1,
      source: 1,
      filepath: 1,
      bytes: 1,
      storageKey: 1,
      storageRegion: 1,
      llmDeliveryPath: 1,
      ...(content && { text: 1 as const }),
    },
    refs.length + 1,
    true,
  );
  if (rows?.length !== refs.length) return null;
  const deadline = Math.min(
    ...rows.flatMap((row) => [
      row.expiresAt?.getTime() ?? Infinity,
      row.expiredAt?.getTime() ?? Infinity,
    ]),
  );
  if (!(Date.now() < deadline)) return null;
  const files = new Map(rows.map((row) => [row.file_id, row]));
  for (const item of refs) {
    const file = files.get(item.id);
    if (!file || employeeFileVersion(file).version !== item.version) return null;
  }
  return { files, deadline };
}

/** The monitor only checks current metadata. Fetch original bytes once per cold restore. */
export async function employeeFiles(
  store: EmployeeFileStore,
  user: User,
  refs: Ref[],
  restore: boolean,
  stillAuthorized: () => Promise<boolean>,
): Promise<FileResult> {
  if (new Set(refs.map((item) => item.id)).size !== refs.length || (restore && refs.length > 10)) {
    return { ok: false };
  }
  const initial = await catalog(store, user, refs, restore);
  if (!initial) return { ok: false };
  if (!restore) return { ok: (await stillAuthorized()) && Date.now() < initial.deadline };
  const attachments: Attachment[] = [];
  let remaining = budget;
  for (const item of refs) {
    const file = initial.files.get(item.id);
    if (!file) return { ok: false };
    const outcome = await store.read({ user }, item.id, remaining, file, item.binary);
    const value = outcome?.attachment;
    if (
      !value ||
      value.id !== item.id ||
      value.version !== item.version ||
      Boolean(value.raw_base64) !== item.binary
    )
      return { ok: false };
    remaining -= Buffer.byteLength(JSON.stringify(value));
    if (remaining < 0) return { ok: false };
    attachments.push(value);
  }
  const final = await catalog(store, user, refs, false);
  if (
    !final ||
    !(await stillAuthorized()) ||
    Date.now() >= Math.min(initial.deadline, final.deadline)
  ) {
    return { ok: false };
  }
  return { ok: true, attachments };
}
