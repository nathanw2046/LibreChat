import { Button, EmptyState } from '@librechat/client';
import { FileText, Folder, History as HistoryIcon, Pin } from 'lucide-react';
import type { Directory, History, Labels } from './types';
import useLocalize from '~/hooks/useLocalize';

function More({ onMore, labels }: Pick<Directory, 'onMore'> & { labels: Labels }) {
  return onMore ? (
    <Button type="button" className="w-full" variant="quiet" onClick={onMore}>
      {labels.more}
    </Button>
  ) : null;
}

/** Browse one authorized page of one directory at a time, without retaining a client-side tree. */
export function Files({ directory, labels }: { directory: Directory; labels: Labels }) {
  const localize = useLocalize();
  return (
    <>
      <nav aria-label={labels.files} className="flex flex-wrap items-center gap-1">
        {directory.ancestors.map((folder) => (
          <Button
            key={folder.id}
            type="button"
            variant="link"
            size="compact"
            className="h-auto min-w-0 whitespace-normal"
            onClick={folder.onOpen}
          >
            <bdi>{folder.name}</bdi>
          </Button>
        ))}
        <strong aria-current="location" className="p-2">
          <bdi>{directory.name}</bdi>
        </strong>
      </nav>
      {!directory.entries.length && <EmptyState icon={Folder} title={labels.emptyFolder} />}
      <ul className="divide-border-light divide-y">
        {directory.entries.map((entry) => (
          <li key={entry.id} className="py-2">
            {entry.kind === 'folder' ? (
              <Button
                type="button"
                variant="card"
                size="dense"
                className="h-auto w-full"
                onClick={entry.onOpen}
              >
                <Folder className="size-4 shrink-0" aria-hidden />
                <bdi>{entry.name}</bdi>
              </Button>
            ) : (
              <div className="space-y-1 px-2">
                <div className="flex items-start gap-2 font-medium">
                  <FileText className="mt-0.5 size-4 shrink-0" aria-hidden />
                  <bdi>{entry.name}</bdi>
                </div>
                <div className="text-text-secondary flex flex-wrap gap-x-3 gap-y-1 text-xs">
                  <span>{labels[entry.origin]}</span>
                  <span>
                    {labels.version} {entry.version}
                  </span>
                  <span>{entry.size}</span>
                  <span>
                    {labels.actor} <bdi>{entry.modifiedBy}</bdi>
                  </span>
                  {entry.run && (
                    <span>
                      {labels.run} <bdi>{entry.run}</bdi>
                    </span>
                  )}
                </div>
              </div>
            )}
            <div className="flex flex-wrap gap-1" role="group" aria-label={entry.name}>
              {entry.kind === 'file' && entry.onPreview && (
                <Button type="button" size="compact" variant="ghost" onClick={entry.onPreview}>
                  {localize('com_ui_preview')}
                </Button>
              )}
              {entry.kind === 'file' && entry.onDownload && (
                <Button type="button" size="compact" variant="ghost" onClick={entry.onDownload}>
                  {localize('com_ui_download')}
                </Button>
              )}
              {entry.onHistory && (
                <Button type="button" size="compact" variant="ghost" onClick={entry.onHistory}>
                  {labels.history}
                </Button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <More onMore={directory.onMore} labels={labels} />
    </>
  );
}

export function ScopeLabel({ scope, labels }: Pick<History, 'scope'> & { labels: Labels }) {
  return (
    <span>
      {labels[scope.kind]} {scope.kind !== 'project' && <bdi>{scope.path}</bdi>}
    </span>
  );
}

export function HistoryPanel({
  history,
  labels,
  editable,
}: {
  history: History;
  labels: Labels;
  editable: boolean;
}) {
  return (
    <>
      <h3 className="p-2 font-medium">
        <ScopeLabel scope={history.scope} labels={labels} />
      </h3>
      {!history.checkpoints.length && <EmptyState icon={HistoryIcon} title={labels.emptyHistory} />}
      <ol className="divide-border-light divide-y">
        {history.checkpoints.map((item) => (
          <li key={item.version} className="space-y-2 p-2">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{item.version}</strong>
              {item.pinned && (
                <span className="inline-flex items-center gap-1 text-xs">
                  <Pin className="size-3" aria-hidden />
                  {labels.pinned}
                </span>
              )}
              <span className="text-text-secondary text-xs">
                <bdi>{item.actor}</bdi> · {item.time}
              </span>
            </div>
            <p>{item.summary}</p>
            {editable && item.onPreview && (
              <Button type="button" variant="outline" size="compact" onClick={item.onPreview}>
                {labels.previewRestore} {item.version}
              </Button>
            )}
          </li>
        ))}
      </ol>
      <More onMore={history.onMore} labels={labels} />
    </>
  );
}
