import { v4 } from 'uuid';
import { atom } from 'jotai';
import {
  uploadAttachment,
  sendAttachment,
  AttachmentError,
  exchangeAttachment,
} from 'librechat-data-provider';
import type { AttachmentIssue } from 'librechat-data-provider';

/** Supplied only by a portal with protected, login-bound operation recovery.
 * Replace the scope on login changes, including a new login by the same viewer. */
export type ReceiptScope = {
  viewer: string;
  conversation: string;
  current: () => boolean;
  revision: string;
  removalReceipts?: true;
  recovered: readonly { key: string; removing: boolean }[];
};

type Item = {
  key: string;
  name: string;
  id?: string;
  error?: number;
  issue?: AttachmentIssue;
  sent?: boolean;
};

type Review = {
  key: string;
  name?: string;
  removing: boolean;
  status: AttachmentIssue | 'checking' | 'accepted' | 'removed';
};

export type Intake = {
  viewer: string;
  conversation: string;
  items: readonly Item[];
  add: (files: File[]) => boolean;
  remove: (key: string) => void;
  retry: (key: string) => void;
  clear: () => void;
  receipts?: {
    scope: ReceiptScope;
    reviews: readonly Review[];
    lookup: (key: string) => void;
    confirmRemoval: (key: string) => void;
  };
};

export const chatAttachments = atom<Intake | null>(null);

/** This owner lives only while its composer is mounted. Keep bytes out of
 * React state, LC file records, previews, drafts and the query cache. */
export function openIntake(
  viewer: string,
  conversation: string,
  limit: number,
  publish: (snapshot: Intake | null) => void,
  scope?: ReceiptScope,
) {
  const entries = new Map<string, { item: Item; source?: File; pending?: AbortController }>();
  // The picker, paste and drop handlers can deliver the same File again.
  // Do not mint a replacement operation for a source with an unknown result.
  const unresolved = new WeakSet<File>();
  const reviews = new Map<string, Review>();
  const checks = new Map<string, AbortController>();
  const known = new Map<string, string>();
  let closed = false;
  const current = () =>
    !closed &&
    (!scope || (scope.viewer === viewer && scope.conversation === conversation && scope.current()));
  const emit = () => {
    if (closed) return;
    if (!current()) return publish(null);
    publish({
      viewer,
      conversation,
      items: [...entries.values()].map(({ item }) => item),
      add,
      retry,
      remove,
      clear,
      receipts: scope && {
        scope,
        reviews: [...reviews.values()],
        lookup: (key) => void check(key, false),
        confirmRemoval: (key) => void check(key, true),
      },
    });
  };

  // A recovered receipt is never a draft. Confirmation detaches the file
  // synchronously, even if the original response is already in flight.
  async function check(key: string, remove: boolean) {
    if (!scope || !current() || reviews.get(key)?.status === 'denied') return;
    const entry = entries.get(key);
    const review = reviews.get(key);
    if (review?.status === 'removed') return;
    if (remove) {
      if (!entry?.item.sent && !review) return;
      if (review?.removing && (!scope.removalReceipts || checks.has(key))) return;
    } else if (!review || checks.has(key) || (review.removing && scope.removalReceipts)) return;
    const removing = remove || !!review?.removing;
    const name = entry?.item.name ?? review?.name;
    entry?.pending?.abort();
    entries.delete(key);
    checks.get(key)?.abort();
    const control = new AbortController();
    checks.set(key, control);
    reviews.set(key, { key, name, removing, status: 'checking' });
    emit();
    try {
      const id = await exchangeAttachment(
        sendAttachment(scope.revision, scope.removalReceipts),
        remove
          ? { action: 'remove', operation_id: key, confirmed: true }
          : { action: 'lookup', operation_id: key },
        control.signal,
        scope.removalReceipts,
      );
      if (!current() || control.signal.aborted) return;
      if (id === true && remove && scope.removalReceipts) {
        known.delete(key);
        reviews.set(key, { key, name, removing: false, status: 'removed' });
        return;
      }
      if (id === true || remove) throw new AttachmentError(503, 'unconfirmed');
      const previous = known.get(key);
      if (previous && previous !== id) throw new AttachmentError(409, 'conflict');
      known.set(key, id);
      reviews.set(key, { key, name, removing, status: removing ? 'unconfirmed' : 'accepted' });
    } catch (error) {
      if (!current() || control.signal.aborted) return;
      const status =
        error instanceof AttachmentError && error.reason ? error.reason : 'unconfirmed';
      if (status === 'denied') known.delete(key);
      reviews.set(key, { key, removing, status, name: status === 'denied' ? undefined : name });
    } finally {
      if (checks.get(key) === control) {
        checks.delete(key);
        emit();
      }
    }
  }

  // Serialize uploads so one large batch does not starve another viewer.
  let queue = Promise.resolve();
  function retry(key: string) {
    const entry = entries.get(key);
    if (!entry?.source || entry.pending || !current() || entry.item.sent) return;
    const pending = new AbortController();
    entry.pending = pending;
    entry.item = { key, name: entry.item.name };
    queue = queue.then(async () => {
      const source = entry.source;
      if (!source || pending.signal.aborted || !current()) return;
      try {
        if (scope) {
          unresolved.add(source);
          entry.item = { ...entry.item, sent: true };
          emit();
        }
        const id = scope
          ? await exchangeAttachment(
              sendAttachment(scope.revision, scope.removalReceipts),
              { action: 'upload', file: source, operation_id: key },
              pending.signal,
            )
          : await uploadAttachment(source, key, pending.signal);
        if (pending.signal.aborted || !current()) return;
        if (id === true) throw new AttachmentError(503, 'unconfirmed');
        if (scope) {
          unresolved.delete(source);
          known.set(key, id);
        }
        entry.item = { ...entry.item, id };
        entry.source = undefined;
      } catch (error) {
        if (pending.signal.aborted || !current()) return;
        const status = error instanceof AttachmentError ? error.status : 503;
        const issue =
          error instanceof AttachmentError && error.reason ? error.reason : 'unconfirmed';
        if (!scope) {
          entry.item = { ...entry.item, error: status };
        } else if (issue === 'size' || issue === 'type' || issue === 'storage') {
          unresolved.delete(source);
          entry.item = { key, name: entry.item.name, error: status, issue };
          entry.source = undefined;
        } else {
          entries.delete(key);
          reviews.set(key, {
            key,
            name: issue === 'denied' ? undefined : entry.item.name,
            status: issue,
            removing: false,
          });
        }
      } finally {
        entry.pending = undefined;
        if (!pending.signal.aborted) emit();
      }
    });
    emit();
  }
  function add(files: File[]) {
    if (!current() || !files.length || entries.size + files.length > limit) return false;
    if (
      scope &&
      (new Set(files).size !== files.length || files.some((file) => unresolved.has(file)))
    )
      return false;
    for (const source of files) {
      const key = v4();
      entries.set(key, { item: { key, name: source.name }, source });
      retry(key);
    }
    return true;
  }
  function remove(key: string) {
    const entry = entries.get(key);
    if (!entry || entry.item.sent || !current()) return;
    entry.pending?.abort();
    entry.source = undefined;
    entries.delete(key);
    emit();
  }
  function clear() {
    for (const entry of entries.values()) {
      entry.pending?.abort();
      entry.source = undefined;
    }
    entries.clear();
    for (const control of checks.values()) control.abort();
    checks.clear();
    known.clear();
    reviews.clear();
    emit();
  }
  if (scope && current()) {
    for (const { key, removing } of scope.recovered) {
      reviews.set(key, { key, removing, status: 'unconfirmed' });
    }
  }
  emit();
  return () => {
    closed = true;
    clear();
    publish(null);
  };
}
