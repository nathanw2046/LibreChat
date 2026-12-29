import { useRef } from 'react';
import { Button, Checkbox, EmptyState } from '@librechat/client';
import { FileText, Folder, FolderTree, History as HistoryIcon, Pin, SearchX } from 'lucide-react';
import type { Directory, Folder as Branch, History, Labels } from './types';
import type { Filter } from './Search';
import useLocalize from '~/hooks/useLocalize';
import Search, { includes } from './Search';
import Selection from './Selection';
import useDraft from './useDraft';

function More({ onMore, labels }: Pick<Directory, 'onMore'> & { labels: Labels }) {
  return onMore ? (
    <Button type="button" className="w-full" variant="quiet" onClick={onMore}>
      {labels.more}
    </Button>
  ) : null;
}

function Folders({ nodes, current }: { nodes: readonly Branch[]; current?: string }) {
  return (
    <ul className="space-y-1">
      {nodes.map((folder) => (
        <li key={folder.id}>
          <Button
            type="button"
            variant="nav"
            size="compact"
            className="h-auto w-full justify-start whitespace-normal"
            aria-current={folder.id === current ? 'page' : undefined}
            onClick={folder.onOpen}
          >
            <Folder className="size-4 shrink-0" aria-hidden />
            <bdi>{folder.name}</bdi>
          </Button>
          {!!folder.children.length && (
            <div className="border-border-light ms-2 border-s ps-2">
              <Folders nodes={folder.children} current={current} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

type Props = { directory: Directory; labels: Labels; editable: boolean };

export function Files(props: Props) {
  const { directory } = props;
  // Drop the whole selection on replacement, even for a same-name file or a partial change
  // of rights. Filtering below only changes visibility, never the set of selected entries.
  const identity = JSON.stringify([
    !!directory.management,
    !!directory.onUse,
    directory.management?.targets,
    directory.id,
    directory.ancestors.map((item) => item.id),
    directory.name,
    directory.entries.map((entry) => [
      entry.id,
      entry.name,
      entry.kind,
      entry.operations,
      entry.kind === 'file' && [entry.version, entry.origin, entry.usable, entry.preview != null],
    ]),
  ]);
  return <Listing key={identity} {...props} />;
}

function Listing({ directory, labels, editable }: Props) {
  const localize = useLocalize();
  const [filter, setFilter] = useDraft<Filter>({ query: '' });
  const [ids, setIds] = useDraft<readonly string[]>([]);
  const [target, setTarget] = useDraft('');
  const select = (next: readonly string[]) => {
    setIds(next);
    setTarget('');
  };
  const [expanded, setExpanded] = useDraft(false);
  const [preview, setPreview] = useDraft('');
  const trigger = useRef<HTMLButtonElement>(null);
  const selectable = editable && !!(directory.management || directory.onUse);
  const visible = directory.entries.filter(
    (entry) =>
      (!filter.category ||
        filter.category === (entry.kind === 'folder' ? entry.kind : entry.origin)) &&
      includes(entry.name, filter.query),
  );
  const selectedIds = new Set(ids);
  const selected = directory.entries.filter((entry) => selectedIds.has(entry.id));
  const close = () => {
    setPreview('');
    trigger.current?.focus();
  };
  return (
    <div className="space-y-3">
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
            <span aria-hidden>/</span>
          </Button>
        ))}
        <strong aria-current="location" tabIndex={-1} className="py-1">
          <bdi>{directory.name}</bdi>
        </strong>
      </nav>
      {!!directory.tree?.length && (
        <nav aria-label={labels.tree}>
          <Button
            type="button"
            size="compact"
            variant="outline-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <FolderTree className="size-4" aria-hidden />
            {labels.tree}
          </Button>
          {expanded && <Folders nodes={directory.tree} current={directory.id} />}
        </nav>
      )}
      {!directory.entries.length ? (
        <EmptyState icon={Folder} title={labels.emptyFolder} />
      ) : (
        <>
          <Search
            title={labels.searchFiles}
            labels={labels}
            categories={['folder', 'input', 'output', 'reference']}
            filter={filter}
            onChange={(next) => {
              setFilter(next);
              setPreview('');
            }}
          />
          <p className="text-text-secondary text-xs" aria-live="polite">
            {labels.loaded} {visible.length} / {directory.entries.length}
          </p>
          {selectable && (
            <Selection
              target={target}
              onTarget={setTarget}
              directory={directory}
              labels={labels}
              visible={visible}
              selected={selected}
              onChange={(items) => select(items.map((item) => item.id))}
            />
          )}
          {!visible.length && (
            <EmptyState icon={SearchX} title={localize('com_ui_no_results_found')} />
          )}
        </>
      )}
      <ul className="divide-border-light divide-y">
        {visible.map((entry) => (
          <li
            key={entry.id}
            className="flex items-start gap-2 py-3"
            onKeyDown={(event) => {
              if (event.key === 'Escape' && preview === entry.id) {
                event.stopPropagation();
                close();
              }
            }}
          >
            {selectable && (
              <Checkbox
                className="mt-2"
                aria-label={localize('com_ui_select') + ' ' + entry.name}
                checked={selectedIds.has(entry.id)}
                onCheckedChange={(checked) =>
                  select(checked ? [...ids, entry.id] : ids.filter((id) => id !== entry.id))
                }
              />
            )}
            <div className="min-w-0 flex-1 space-y-1">
              {entry.kind === 'folder' ? (
                <Button
                  type="button"
                  variant="card"
                  size="dense"
                  className="h-auto w-full justify-start whitespace-normal"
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
                {entry.kind === 'file' && entry.preview != null ? (
                  <Button
                    type="button"
                    size="compact"
                    variant="ghost"
                    aria-expanded={preview === entry.id}
                    ref={preview === entry.id ? trigger : undefined}
                    onClick={() => setPreview(preview === entry.id ? '' : entry.id)}
                  >
                    {localize('com_ui_preview')}
                  </Button>
                ) : (
                  entry.kind === 'file' &&
                  entry.onPreview && (
                    <Button type="button" size="compact" variant="ghost" onClick={entry.onPreview}>
                      {localize('com_ui_preview')}
                    </Button>
                  )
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
              {entry.kind === 'file' && entry.preview != null && preview === entry.id && (
                <section
                  aria-label={entry.name}
                  className="bg-surface-secondary space-y-2 rounded-lg p-3"
                >
                  <p dir="auto" className="font-mono text-xs whitespace-pre-wrap">
                    {entry.preview}
                  </p>
                  <Button type="button" size="compact" variant="outline" onClick={close}>
                    {localize('com_ui_close')}
                  </Button>
                </section>
              )}
            </div>
          </li>
        ))}
      </ul>
      <More onMore={directory.onMore} labels={labels} />
    </div>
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
  head,
  labels,
  editable,
}: {
  history: History;
  head: string;
  labels: Labels;
  editable: boolean;
}) {
  return (
    <>
      <h3 className="p-2 font-medium">
        <ScopeLabel scope={history.scope} labels={labels} />
      </h3>
      {history.scope.kind !== 'project' && history.onProject && (
        <Button type="button" variant="link" size="compact" onClick={history.onProject}>
          {labels.project}
        </Button>
      )}
      {!history.checkpoints.length && <EmptyState icon={HistoryIcon} title={labels.emptyHistory} />}
      <ol className="divide-border-light divide-y">
        {history.checkpoints.map((item) => (
          <li key={item.version} className="space-y-2 p-2">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{item.version}</strong>
              {item.version === head && <span className="text-xs">{labels.current}</span>}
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
            {item.unavailable && (
              <p className="text-status-warning text-xs">{labels[item.unavailable]}</p>
            )}
            {editable && !item.unavailable && item.version !== head && item.onPreview && (
              <Button
                type="button"
                variant="outline"
                size="compact"
                data-checkpoint={item.version}
                onClick={item.onPreview}
              >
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
