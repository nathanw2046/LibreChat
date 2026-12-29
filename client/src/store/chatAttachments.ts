import { v4 } from 'uuid';
import { atom } from 'jotai';
import { uploadAttachment, AttachmentError } from 'librechat-data-provider';

type Item = {
  key: string;
  name: string;
  id?: string;
  error?: number;
};
export type Intake = {
  viewer: string;
  conversation: string;
  items: readonly Item[];
  add: (files: File[]) => boolean;
  remove: (key: string) => void;
  retry: (key: string) => void;
  clear: () => void;
};

export const chatAttachments = atom<Intake | null>(null);

/** This owner lives only while its composer is mounted. Keep bytes out of
 * React state, LC file records, previews, drafts and the query cache. */
export function openIntake(
  viewer: string,
  conversation: string,
  limit: number,
  publish: (snapshot: Intake | null) => void,
) {
  const entries = new Map<string, { item: Item; source?: File; pending?: AbortController }>();
  let closed = false;
  const emit = () => {
    if (closed) return;
    publish({
      viewer,
      conversation,
      items: [...entries.values()].map(({ item }) => item),
      add,
      retry,
      remove,
      clear,
    });
  };
  // Serialize uploads so one large batch does not starve another viewer.
  let queue = Promise.resolve();
  function retry(key: string) {
    const entry = entries.get(key);
    if (!entry?.source || entry.pending || closed) return;
    const pending = new AbortController();
    entry.pending = pending;
    entry.item = { key, name: entry.item.name };
    queue = queue.then(async () => {
      if (!entry.source || pending.signal.aborted) return;
      try {
        const id = await uploadAttachment(entry.source, key, pending.signal);
        if (pending.signal.aborted) return;
        entry.item = { ...entry.item, id };
        entry.source = undefined;
      } catch (error) {
        if (pending.signal.aborted) return;
        entry.item = {
          ...entry.item,
          error: error instanceof AttachmentError ? error.status : 503,
        };
      } finally {
        entry.pending = undefined;
        if (!pending.signal.aborted) emit();
      }
    });
    emit();
  }
  function add(files: File[]) {
    if (closed || !files.length || entries.size + files.length > limit) return false;
    for (const source of files) {
      const key = v4();
      entries.set(key, { item: { key, name: source.name }, source });
      retry(key);
    }
    return true;
  }
  function remove(key: string) {
    const entry = entries.get(key);
    if (!entry) return;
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
    emit();
  }
  emit();
  return () => {
    closed = true;
    clear();
    publish(null);
  };
}
