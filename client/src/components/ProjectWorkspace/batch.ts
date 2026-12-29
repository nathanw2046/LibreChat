import { useLayoutEffect, useRef } from 'react';
import type { Change, Decision, Review, Scope, WorkspaceView } from './types';
import useDraft from './useDraft';

export type Batch = {
  status: 'checking' | 'blocked' | 'conflict' | 'pending';
  decide: (decision: Decision) => void;
};

/** These paths are already canonical display paths. This consistency check cannot
 * establish identity, permissions or subtree completeness on behalf of the host. */
export function contains(scope: Scope, path: string) {
  if (
    !path ||
    path.includes('\\') ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return false;
  }
  return (
    scope.kind === 'project' ||
    path === scope.path ||
    (scope.kind === 'folder' && path.startsWith(scope.path + '/'))
  );
}

function withinScope(scope: Scope, changes: readonly Change[]) {
  return changes.every(
    (item) => contains(scope, item.path) && (item.kind !== 'moved' || contains(scope, item.from)),
  );
}

type Pending = Extract<Review, { state: 'pending' }>;

function incomplete(review: Pending) {
  return (
    !review.complete ||
    !review.batch ||
    !review.changes.length ||
    (review.kind === 'restore' && (!review.source || !withinScope(review.scope, review.changes)))
  );
}

/** Only keep opaque action identities. Switching tabs or loading another slice must
 * neither unlock a decision nor consume an undecided batch. */
export function useBatch(view?: WorkspaceView): Batch | undefined {
  const retired = useRef(new Set<string>());
  const active = useRef<{ key: string; revision: string; project: string; head: string }>();
  const lock = useRef('');
  const [sent, setSent] = useDraft('');
  const ready = view?.state === 'ready' ? view : undefined;
  const panel = ready?.panel;
  const review = panel?.tab === 'review' && panel.state === 'pending' ? panel : undefined;
  const key = review && ready ? JSON.stringify([ready.project.id, review.batch]) : '';
  const readOnly = ready?.archived || ready?.project.mode === 'ownerOnly';
  const stale = !!review && review.baseline !== ready?.head;
  const blocked =
    !!review &&
    (!ready?.head ||
      readOnly ||
      incomplete(review) ||
      (review.kind === 'restore' && review.source === ready.head));
  const previous = active.current;
  const replaced =
    previous &&
    (view?.state === 'revoked' ||
      view?.state === 'disabled' ||
      (ready &&
        (readOnly ||
          previous.project !== ready.project.id ||
          previous.revision !== ready.revision ||
          previous.head !== ready.head ||
          (panel?.tab === 'review' && previous.key !== key))));

  useLayoutEffect(() => {
    if (previous && replaced) {
      retired.current.add(previous.key);
      active.current = undefined;
    }
    if (review && ready) {
      active.current = {
        key,
        revision: ready.revision,
        project: ready.project.id,
        head: ready.head,
      };
      if (blocked || stale) {
        retired.current.add(key);
      }
    }
  });

  if (!review) {
    return;
  }
  let status: Batch['status'] = 'pending';
  if (stale && !blocked) {
    status = 'conflict';
  } else if (blocked || retired.current.has(key) || (replaced && previous?.key === key)) {
    status = 'blocked';
  } else if (sent === key) {
    status = 'checking';
  }
  return {
    status,
    decide: (decision) => {
      if (status !== 'pending' || lock.current === key || retired.current.has(key)) {
        return;
      }
      lock.current = key;
      setSent(key);
      review.onDecision(review.batch, decision);
    },
  };
}
