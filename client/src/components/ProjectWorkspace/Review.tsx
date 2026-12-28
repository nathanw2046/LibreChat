import { useRef, useState } from 'react';
import { Alert, Button } from '@librechat/client';
import type { Decision, Labels, Review } from './types';
import { ScopeLabel } from './Browser';

type Pending = Extract<Review, { state: 'pending' }>;

const groups = ['added', 'modified', 'moved', 'deleted'] as const;

function Changes({ review, labels }: { review: Pending; labels: Labels }) {
  return (
    <>
      {groups.map((kind) => {
        const entries = review.changes.filter((entry) => entry.kind === kind);
        if (!entries.length) {
          return null;
        }
        return (
          <section key={kind} className="space-y-2">
            <h4 className="font-semibold">
              {labels[kind]} ({entries.length})
            </h4>
            <ul className="space-y-2">
              {entries.map((entry) => (
                <li key={entry.id} className="border-border-light space-y-2 rounded-lg border p-3">
                  {entry.kind === 'moved' && (
                    <p>
                      {labels.from} <bdi>{entry.from}</bdi>
                    </p>
                  )}
                  <p className="font-medium">
                    {entry.kind === 'moved' && labels.to} <bdi>{entry.path}</bdi>
                  </p>
                  {entry.original && (
                    <strong className="text-status-warning block">{labels.original}</strong>
                  )}
                  <p className="bg-surface-secondary rounded-lg p-2 text-xs" dir="auto">
                    <code className="whitespace-pre-wrap">{entry.comparison}</code>
                  </p>
                  {entry.limitation && (
                    <p className="text-text-secondary text-xs">{entry.limitation}</p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </>
  );
}

/** A local double-click guard only. The host must replace the projection on any decision,
 * including uncertain delivery. Only a fresh batch can request a new decision. */
function PendingBatch({ review, labels }: { review: Pending; labels: Labels }) {
  const [sent, setSent] = useState(false);
  const decided = useRef(false);
  const restore = review.kind === 'restore';
  const decide = (decision: Decision) => {
    // A second activation can arrive before React removes the controls.
    if (decided.current) {
      return;
    }
    decided.current = true;
    setSent(true);
    review.onDecision(review.batch, decision);
  };
  if (sent) {
    return <p role="status">{labels.checking}</p>;
  }
  return (
    <div className="space-y-3 p-2">
      <h3 className="font-semibold">
        {review.kind === 'restore' ? labels.restoreImpact : labels.pending}
      </h3>
      {review.kind === 'restore' && (
        <p>
          {labels.source} {review.source} · <ScopeLabel scope={review.scope} labels={labels} />
        </p>
      )}
      <p className="text-text-secondary text-xs">
        {labels.baseline} {review.baseline} · {labels.delta} {review.usageDelta}
      </p>
      <Changes review={review} labels={labels} />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="ghost"
          size="compact"
          onClick={() => decide(restore ? 'cancel' : 'reject')}
        >
          {restore ? labels.cancel : labels.reject}
        </Button>
        {!restore && (
          <Button type="button" variant="outline" size="compact" onClick={() => decide('adjust')}>
            {labels.adjust}
          </Button>
        )}
        <Button
          type="button"
          size="compact"
          disabled={!review.canApply}
          onClick={() => decide(restore ? 'restore' : 'approve')}
        >
          {restore ? labels.restore : labels.approve}
        </Button>
      </div>
    </div>
  );
}

export default function ReviewPanel({
  review,
  labels,
  editable,
  head,
}: {
  review: Review;
  labels: Labels;
  editable: boolean;
  head: string;
}) {
  if (review.state === 'published') {
    return (
      <Alert variant="success" role="status">
        {labels.published} {review.version}
      </Alert>
    );
  }
  if (review.state !== 'pending') {
    const warn = ['blocked', 'expired', 'conflict'].includes(review.state);
    return (
      <Alert variant={warn ? 'warning' : 'neutral'} role={warn ? 'alert' : 'status'}>
        {labels[review.state]}
      </Alert>
    );
  }
  if (!editable || !review.changes.length || !review.batch) {
    return <Alert variant="warning">{labels.blocked}</Alert>;
  }
  if (review.baseline !== head) {
    return <Alert variant="warning">{labels.conflict}</Alert>;
  }
  return <PendingBatch key={review.batch} review={review} labels={labels} />;
}
