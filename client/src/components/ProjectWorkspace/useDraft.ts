import { useState } from 'react';
import { atom, useAtom } from 'jotai';

/** Ephemeral controls belong to one mounted view, never to another workspace instance. */
export default function useDraft<T>(initial: T) {
  const [draft] = useState(() => atom<T>(initial));
  return useAtom(draft);
}
