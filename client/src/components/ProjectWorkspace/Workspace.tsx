import { useLayoutEffect, useRef } from 'react';
import { Folder, FolderPlus, LockKeyhole, RefreshCw } from 'lucide-react';
import {
  Alert,
  Button,
  Dropdown,
  EmptyState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@librechat/client';
import type { Labels, Ready, WorkspaceView } from './types';
import type { Batch } from './batch';
import { Files, HistoryPanel } from './Browser';
import useLocalize from '~/hooks/useLocalize';
import ReviewPanel from './Review';
import { useBatch } from './batch';
import useDraft from './useDraft';

type Props = {
  view: WorkspaceView;
  /** Identity of the expected authorized projection, independent of the last response. */
  expected: string;
  labels: Labels;
};

function Create({ onCreate, labels }: Pick<Ready, 'onCreate'> & { labels: Labels }) {
  if (!onCreate) {
    return null;
  }
  return (
    <Button type="button" variant="outline" size="compact" onClick={onCreate}>
      <FolderPlus className="size-4" aria-hidden />
      {labels.create}
    </Button>
  );
}

function ProjectPanel({ view, labels, batch }: { view: Ready; labels: Labels; batch?: Batch }) {
  const [switching, setSwitching] = useDraft(false);
  const localize = useLocalize();
  const { project, panel, archived, quota } = view;
  const editable = !archived && project.mode !== 'ownerOnly';
  if (switching) {
    return <p role="status">{localize('com_ui_loading')}</p>;
  }
  return (
    <section
      aria-label={labels.workspace}
      className="bg-surface-primary text-text-primary min-w-0 space-y-3 p-3 text-sm [overflow-wrap:anywhere]"
    >
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Dropdown
            ariaLabel={labels.switchProject}
            className="min-w-0 flex-1"
            triggerClassName="w-full"
            variant="field"
            portal={false}
            sameWidth
            value={project.id}
            onChange={(id) => {
              if (id !== project.id) {
                setSwitching(true);
                view.onSwitch(id);
              }
            }}
            options={[project, ...view.alternatives].map((item) => ({
              value: item.id,
              label: [item.name, labels[item.mode], item.mode === 'dedicated' ? item.employee : '']
                .filter(Boolean)
                .join(' · '),
            }))}
          />
          <Create onCreate={view.onCreate} labels={labels} />
        </div>
        <h2 className="text-lg font-semibold">
          <bdi>{project.name}</bdi>
        </h2>
        <div className="text-text-secondary flex flex-wrap gap-x-3 gap-y-1 text-xs">
          <span>
            {labels[project.mode]} {project.mode === 'dedicated' && <bdi>{project.employee}</bdi>}
          </span>
          <span>
            {labels.version} <bdi>{view.head}</bdi>
          </span>
          <span>{quota.usage}</span>
        </div>
        {view.onArchive && project.mode !== 'ownerOnly' && (
          <Button type="button" size="compact" variant="outline" onClick={view.onArchive}>
            {archived ? labels.unarchive : labels.archive}
          </Button>
        )}
        {archived && (
          <Alert role="status" variant="neutral">
            {labels.archived}
          </Alert>
        )}
        {quota.exceeded && <Alert variant="warning">{labels.quota}</Alert>}
        {editable && (
          <div className="flex flex-wrap gap-2">
            {view.onChat && (
              <Button type="button" size="compact" onClick={view.onChat}>
                {localize('com_ui_new_chat')}
              </Button>
            )}
            {view.onUpload && (
              <Button type="button" variant="outline" size="compact" onClick={view.onUpload}>
                {localize('com_ui_upload')}
              </Button>
            )}
          </div>
        )}
      </header>
      <Tabs
        value={panel.tab}
        onValueChange={(tab) => {
          if (tab === 'files' || tab === 'history' || tab === 'review') {
            view.onTab(tab);
          }
        }}
      >
        <TabsList aria-label={labels.workspace} className="flex w-full flex-wrap">
          {(['files', 'review', 'history'] as const).map((tab) => (
            <TabsTrigger key={tab} value={tab} className="min-w-0 flex-1 whitespace-normal">
              <span
                className={
                  tab === panel.tab ? 'font-semibold underline underline-offset-4' : undefined
                }
              >
                {labels[tab]}
              </span>
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="files" className="min-w-0">
          {panel.tab === 'files' && <Files directory={panel} labels={labels} editable={editable} />}
        </TabsContent>
        <TabsContent value="history" className="min-w-0">
          {panel.tab === 'history' && (
            <HistoryPanel history={panel} labels={labels} editable={editable} head={view.head} />
          )}
        </TabsContent>
        <TabsContent value="review" className="min-w-0">
          {panel.tab === 'review' && (
            <ReviewPanel review={panel} labels={labels} head={view.head} batch={batch} />
          )}
        </TabsContent>
      </Tabs>
    </section>
  );
}

/** Controlled view. A replacement never waits for an effect to remove stale content. */
function Content({ view, labels, batch }: Omit<Props, 'expected'> & { batch?: Batch }) {
  const localize = useLocalize();
  switch (view.state) {
    case 'disabled':
      return null;
    case 'loading':
      return <p role="status">{localize('com_ui_loading')}</p>;
    case 'empty':
      return (
        <EmptyState
          icon={Folder}
          title={labels.empty}
          action={<Create onCreate={view.onCreate} labels={labels} />}
        />
      );
    case 'error':
      return (
        <Alert variant="error">
          <p>{labels.error}</p>
          <Button
            type="button"
            size="compact"
            variant="outline"
            className="mt-2"
            onClick={view.onRetry}
          >
            <RefreshCw className="size-4" aria-hidden />
            {localize('com_ui_retry')}
          </Button>
        </Alert>
      );
    case 'ready': {
      const key = JSON.stringify([
        view.revision,
        view.project.id,
        view.project.mode,
        view.archived,
        view.head,
      ]);
      return <ProjectPanel key={key} view={view} labels={labels} batch={batch} />;
    }
  }
  return (
    <Alert variant="warning" icon={<LockKeyhole className="size-4" />}>
      {labels.revoked}
    </Alert>
  );
}

export default function Workspace(props: Props) {
  const { view, expected } = props;
  const root = useRef<HTMLDivElement>(null);
  const inside = useRef(false);
  const checkpoint = useRef('');
  const project = useRef('');
  const current =
    'revision' in view && (!expected || view.revision !== expected) ? undefined : view;
  const batch = useBatch(current);
  const id = current?.state === 'ready' ? current.project.id : '';
  const panel = current?.state === 'ready' ? current.panel : undefined;

  // If a control was removed, return to the originating checkpoint or a safe
  // landmark. A refresh while focus is elsewhere must not steal it.
  useLayoutEffect(() => {
    const node = root.current;
    if (node && inside.current && document.activeElement === document.body) {
      const source = Array.from(node.querySelectorAll<HTMLElement>('[data-checkpoint]')).find(
        (button) => button.dataset.checkpoint === checkpoint.current,
      );
      const target =
        (project.current !== id && node.querySelector<HTMLElement>('[role="combobox"]')) ||
        source ||
        node.querySelector<HTMLElement>('[aria-current="location"]') ||
        node.querySelector<HTMLElement>('[role="tabpanel"][data-state="active"]') ||
        node;
      target.focus();
    }
    project.current = id;
    checkpoint.current =
      panel?.tab === 'review' &&
      panel.state === 'pending' &&
      panel.kind === 'restore' &&
      batch?.status === 'pending'
        ? panel.source
        : '';
  });

  if (view.state === 'disabled') {
    return null;
  }
  return (
    <div
      ref={root}
      tabIndex={-1}
      onFocusCapture={() => {
        inside.current = true;
      }}
      onBlurCapture={(event) => {
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          inside.current = false;
        }
      }}
    >
      <Content labels={props.labels} view={current ?? { state: 'revoked' }} batch={batch} />
    </div>
  );
}
