import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import {
  attachmentResponse,
  attachmentRecovery,
  attachmentRecoveryLimit,
} from 'librechat-data-provider';
import type { AttachmentLocationStorage } from '@librechat/data-schemas';
import type { Request } from 'express';
import type { OpenIDFamilyService, OpenIDFamilyConfig } from '../../auth/openid/family';
import { createPrivateTextCipher } from '../../protection/private/crypto';
import { PortalError } from './contract';

type Input = Request & { user?: { id?: string } };

/** Explicit host injection only. A private, durable namespace, never the
 * chat projection or a cache. The host owns continuity and retention. */
export type AttachmentLocations = {
  removalReceipts?: true;
  storage: AttachmentLocationStorage;
  site: string;
  family: Pick<OpenIDFamilyService, 'assertRequestCurrent'>;
  getConfig: () => Promise<OpenIDFamilyConfig | undefined>;
  getKey: () => string;
};

const uuid = attachmentResponse.shape.file_id;
const records = z
  .object({
    generation: uuid,
    entries: z.array(
      z
        .object({
          key: uuid,
          removing: z.boolean(),
          id: uuid.optional(),
          declined: z.literal(true).optional(),
        })
        .strict(),
    ),
  })
  .strict();
type Operations = z.infer<typeof records>;

function denied(): never {
  throw new PortalError(403, 'CHAT_ACCESS_DENIED');
}
function unavailable(): never {
  throw new PortalError(503, 'CHAT_UNAVAILABLE');
}

async function binding(host: AttachmentLocations, req: Input, signal: AbortSignal) {
  signal.throwIfAborted();
  const [config, owner] = await Promise.all([
    host.getConfig(),
    host.family.assertRequestCurrent({ req, user: req.user }),
  ]);
  const app = config?.applicationId?.trim();
  if (!host.site?.trim() || !config?.enabled || !app) return unavailable();
  if (
    !owner?.appUserId ||
    owner.appUserId !== req.user?.id ||
    !owner.openidSubject ||
    !owner.openidIssuer ||
    !owner.familyId ||
    !Number.isSafeInteger(owner.lifecycleRevision) ||
    owner.lifecycleRevision < 1
  )
    return denied();
  signal.throwIfAborted();
  return [
    'attachment-locations-v1',
    host.site,
    app,
    owner.tenantId ?? '',
    owner.appUserId,
    owner.openidIssuer,
    owner.openidSubject,
    owner.familyId,
    String(owner.lifecycleRevision),
  ];
}

export async function attachmentLocations(
  host: AttachmentLocations,
  req: Input,
  signal: AbortSignal,
): Promise<{
  recover(viewer: string): Promise<z.infer<typeof attachmentRecovery>>;
  decline(key: string): Promise<void>;
  protect(
    action: 'upload' | 'lookup' | 'remove',
    key: string,
  ): Promise<(id?: string) => Promise<boolean>>;
}> {
  const identity = await binding(host, req, signal);
  const cipher = createPrivateTextCipher(host.getKey());
  const location = cipher.revision(identity);
  const scope = (state: Operations) => cipher.revision([...identity, 'page', state.generation]);
  const current = async () => {
    const active = await binding(host, req, signal);
    if (createPrivateTextCipher(host.getKey()).revision(active) !== location) denied();
  };

  // Replace a single encrypted login record conditionally. Never overwrite a
  // concurrent withdrawal or a pinned receipt with an older page's snapshot.
  async function update(change: (state: Operations) => boolean, create = false) {
    for (let attempt = 0; attempt < 4; attempt++) {
      await current();
      const row = await host.storage.read(location);
      if (!row && !create) return denied();
      const state: Operations = row
        ? records.parse(JSON.parse(cipher.open(row.envelope, identity)))
        : { generation: randomUUID(), entries: [] };
      if (!create && req.get('X-LibreChat-Attachment-Scope') !== scope(state)) denied();
      if (change(state) || !row) {
        const envelope = cipher.seal(JSON.stringify(state), identity);
        await current();
        const result = await host.storage.write({
          key: location,
          previous: row ? row.envelope : null,
          envelope,
        });
        if (result === 'conflict') continue;
        if (result !== 'saved') return unavailable();
      }
      await current();
      return state;
    }
    return unavailable();
  }

  return {
    async recover(viewer: string) {
      if (viewer !== req.user?.id) return denied();
      const state = await update(() => false, true);
      return attachmentRecovery.parse({
        revision: scope(state),
        recovered: state.entries
          .filter((item) => !item.declined)
          .map(({ key, removing }) => ({ key, removing })),
      });
    },
    async decline(key: string) {
      // A verified input rejection is not an unresolved operation. Keep the
      // occupied key and always preserve a concurrent removal or acceptance.
      await update((state) => {
        const item = state.entries.find((entry) => entry.key === key);
        if (!item || item.removing || item.id) return false;
        item.declined = true;
        return true;
      });
    },
    async protect(action: 'upload' | 'lookup' | 'remove', key: string) {
      await update((state) => {
        const item = state.entries.find((entry) => entry.key === key);
        if (!item) {
          if (action !== 'upload') return denied();
          if (state.entries.length >= attachmentRecoveryLimit) return unavailable();
          state.entries.push({ key, removing: false });
          return true;
        }
        if (action === 'upload') throw new PortalError(409, 'CHAT_UPLOAD_CONFLICT');
        if (item.declined) return denied();
        if (action !== 'remove' || item.removing) return false;
        item.removing = true;
        return true;
      });
      let pinned: string | undefined;
      return async (id?: string) => {
        await update((state) => {
          const item = state.entries.find((entry) => entry.key === key);
          if (!item || item.declined || (action === 'remove' && !item.removing)) return denied();
          if ((id || pinned || action === 'upload') && item.removing)
            throw new PortalError(409, 'CHAT_UPLOAD_CONFLICT');
          if ((id && item.id && id !== item.id) || (pinned && pinned !== item.id))
            throw new PortalError(409, 'CHAT_UPLOAD_CONFLICT');
          if (!id) return false;
          pinned = id;
          if (item.id) return false;
          item.id = id;
          return true;
        });
        return true;
      };
    },
  };
}
