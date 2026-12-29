import { ArrowRight, SearchX } from 'lucide-react';
import { Alert, Button, EmptyState } from '@librechat/client';
import type { Change, Decision, Labels, Review } from './types';
import type { Filter } from './Search';
import type { Batch } from './batch';
import useLocalize from '~/hooks/useLocalize';
import Search, { includes } from './Search';
import { ScopeLabel } from './Browser';
import useDraft from './useDraft';

type Pending = Extract<Review, { state: 'pending' }>;

const groups = ['added', 'modified', 'moved', 'deleted'] as const;
const risky = (entry: Change) => entry.original || entry.kind === 'deleted';

function Comparison({ entry, labels }: { entry: Change; labels: Labels }) {
  return (
    <li className="border-border-light space-y-2 rounded-lg border p-3">
      {entry.kind === 'moved' && (
        <p>
          {labels.from} <bdi>{entry.from}</bdi>
        </p>
      )}
      <p className="font-medium">
        {entry.kind === 'moved' && labels.to} <bdi>{entry.path}</bdi>
      </p>
      {entry.original && <strong className="text-status-warning block">{labels.original}</strong>}
      <p className="bg-surface-secondary rounded-lg p-2 text-xs" dir="auto">
        <code className="whitespace-pre-wrap">{entry.comparison}</code>
      </p>
      {entry.values && (
        <dl className="grid grid-cols-2 gap-2">
          {(['before', 'after'] as const).map((side) => (
            <div key={side} className="min-w-0">
              <dt className="text-text-secondary text-xs">{labels[side]}</dt>
              <dd dir="auto" className="font-mono whitespace-pre-wrap">
                {entry.values?.[side]}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {entry.limitation && <p className="text-text-secondary text-xs">{entry.limitation}</p>}
    </li>
  );
}

const initialRows = 30;

function PendingBatch({
  review,
  labels,
  onDecide,
}: {
  review: Pending;
  labels: Labels;
  onDecide: (decision: Decision) => void;
}) {
  const localize = useLocalize();
  const [{ filter, expanded }, setView] = useDraft<{ filter: Filter; expanded: boolean }>({
    filter: { query: '' },
    expanded: false,
  });
  const { changes } = review;
  const filtered = Boolean(filter.query.trim() || filter.category);
  const matches = filtered
    ? changes.filter(
        (entry) =>
          (!filter.category ||
            (filter.category === 'risk' ? risky(entry) : filter.category === entry.kind)) &&
          (includes(entry.path, filter.query) ||
            (entry.kind === 'moved' && includes(entry.from, filter.query))),
      )
    : changes;
  const collapsed = !expanded && matches.length > initialRows;
  const shown = collapsed ? matches.slice(0, initialRows) : matches;
  const accept = ({ proposal: 'approve', management: 'apply', restore: 'restore' } as const)[
    review.kind
  ];
  const deletions = changes.filter((entry) => entry.kind === 'deleted').length;
  return (
    <div className="space-y-3">
      <h3 className="font-semibold">
        {review.kind === 'restore' && labels.restoreImpact}
        {review.kind === 'management' && (
          <>
            {labels.management} · {labels[review.operation]}
          </>
        )}
        {review.kind === 'proposal' && labels.pending}
      </h3>
      {review.kind === 'restore' && (
        <>
          <p>
            {labels.source} {review.source} · <ScopeLabel scope={review.scope} labels={labels} />
          </p>
          <Alert variant="neutral" role="note">
            {labels.restoreNote}
          </Alert>
        </>
      )}
      <p className="text-text-secondary text-xs">
        {labels.baseline} {review.baseline} · {labels.delta} {review.usageDelta}
      </p>
      <p className="flex flex-wrap gap-x-3 gap-y-1 font-medium">
        <span>
          {labels.total} {changes.length}
        </span>
        <span>
          {labels.original} {changes.filter((entry) => entry.original).length}
        </span>
        <span>
          {labels.deleted} {deletions}
        </span>
      </p>
      <Search
        title={labels.searchChanges}
        labels={labels}
        categories={[...groups, 'risk']}
        filter={filter}
        onChange={(next) => setView({ filter: next, expanded: false })}
      />
      {filtered && (
        <p aria-live="polite">
          {matches.length} / {changes.length}
        </p>
      )}
      {matches.length === 0 && (
        <EmptyState icon={SearchX} title={localize('com_ui_no_results_found')} />
      )}
      {matches.length > initialRows && (
        <Button
          type="button"
          variant="outline"
          aria-expanded={expanded}
          onClick={() => setView({ filter, expanded: !expanded })}
        >
          {expanded ? localize('com_ui_collapse') : labels.expand} ({shown.length} /{' '}
          {matches.length})
        </Button>
      )}
      {groups.map((kind) => {
        const entries = shown.filter((entry) => entry.kind === kind);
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
                <Comparison key={entry.id} entry={entry} labels={labels} />
              ))}
            </ul>
          </section>
        );
      })}
      {!review.canApply && <Alert variant="warning">{labels.restricted}</Alert>}
      {(filtered || collapsed) && (
        <p className="text-text-secondary text-xs">{labels.clearFilters}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {review.kind === 'proposal' ? (
          <>
            <Button type="button" variant="ghost" size="compact" onClick={() => onDecide('reject')}>
              {labels.reject}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="compact"
              onClick={() => onDecide('adjust')}
            >
              {labels.adjust}
            </Button>
          </>
        ) : (
          <Button type="button" variant="ghost" size="compact" onClick={() => onDecide('cancel')}>
            {review.kind === 'restore' ? labels.cancel : localize('com_ui_cancel')}
          </Button>
        )}
        <Button
          type="button"
          size="compact"
          variant={deletions ? 'destructive' : 'default'}
          disabled={!review.canApply || filtered || collapsed}
          onClick={() => onDecide(accept)}
        >
          {labels[accept]}
          <ArrowRight aria-hidden className="size-4" />
        </Button>
      </div>
    </div>
  );
}

export default function ReviewPanel({
  review,
  labels,
  head,
  batch,
}: {
  review: Review;
  labels: Labels;
  head: string;
  batch?: Batch;
}) {
  if (review.state === 'published') {
    if (!review.version || review.version !== head) {
      return (
        <Alert variant="neutral" role="status">
          {labels.checking}
        </Alert>
      );
    }
    return (
      <Alert variant="success" role="status">
        {labels.published} {review.version}
      </Alert>
    );
  }
  if (review.state !== 'pending') {
    if (review.state === 'failed') {
      return <Alert variant="error">{labels.failed}</Alert>;
    }
    const warn = ['blocked', 'expired', 'conflict'].includes(review.state);
    return (
      <Alert variant={warn ? 'warning' : 'neutral'} role={warn ? 'alert' : 'status'}>
        {labels[review.state]}
      </Alert>
    );
  }
  if (!batch || batch.status === 'blocked' || batch.status === 'conflict') {
    return <Alert variant="warning">{labels[batch?.status ?? 'blocked']}</Alert>;
  }
  if (batch.status === 'checking') {
    return <p role="status">{labels.checking}</p>;
  }
  return (
    <PendingBatch key={review.batch} review={review} labels={labels} onDecide={batch.decide} />
  );
}
