import { useRef } from 'react';
import { Download, FileText, Plus } from 'lucide-react';
import { Alert, Button, Checkbox, EmptyState } from '@librechat/client';
import type { Entry, Labels, Ready, WorkspaceView } from './types';
import { formatFileSize } from '~/utils/files';
import useLocalize from '~/hooks/useLocalize';
import useDraft from './useDraft';

type Copy = Pick<
  Labels,
  'personal' | 'revoked' | 'archived' | 'version' | 'emptyFolder' | 'exclusive' | 'selected'
> &
  Record<
    | 'add'
    | 'noSelection'
    | 'unavailable'
    | 'confirmAdd'
    | 'formats'
    | 'invalid'
    | 'remaining'
    | 'slots'
    | 'limit'
    | 'full'
    | 'duplicate'
    | 'checking'
    | 'failed',
    string
  >;

type Original = Pick<
  Extract<Entry, { kind: 'file' }>,
  'id' | 'version' | 'name' | 'size' | 'usable'
> & {
  onDelete?: () => void;
  onDownload?: (id: string, version: string) => void;
};

type Scope = { project: string; conversation: string; revision: string };
type Version = Pick<Original, 'id' | 'version'>;

/** Controlled selection for one question. An empty list uses no project files. */
type Turn = {
  scope: Scope;
  selected: readonly Version[];
  onChange: (files: readonly Version[], mode: 'exclusive') => void;
};

/** Authorized originals only. The host rechecks content, name, quota and rights at use. */
type PersonalView = Pick<Ready, 'state' | 'project' | 'revision' | 'archived'> & {
  conversation: string;
  files: readonly Original[];
  quota: { remainingBytes: number; remainingFiles: number; fileLimit: number };
  onAdd?: (file: File) => void;
  /** Increment only for each new definitive result in this scope, including repeated errors. */
  saveRevision: number;
  save?: 'saving' | 'checking' | 'saved' | 'failed' | 'duplicate' | 'full';
};

type Props = {
  /** Supplied separately from the last response. Rotate revision on question or authority change. */
  expected: Scope;
  turn?: Turn;
  view: PersonalView | Extract<WorkspaceView, { state: 'disabled' | 'loading' | 'revoked' }>;
  labels: Copy;
};

function matches(view: PersonalView, scope: Scope) {
  return (
    view.project.id === scope.project &&
    view.conversation === scope.conversation &&
    view.revision === scope.revision
  );
}

function selection(view: PersonalView, turn?: Turn) {
  if (!turn || view.archived || !matches(view, turn.scope)) {
    return;
  }
  const available = new Map<string, string>();
  const ids = new Set<string>();
  for (const file of view.files) {
    if (ids.has(file.id)) {
      return;
    }
    ids.add(file.id);
    if (file.usable === true && file.id.trim() && file.version.trim()) {
      available.set(file.id, file.version);
    }
  }
  if (!available.size) {
    return;
  }
  // A missing or replaced item invalidates the whole choice, never silently send a subset.
  const selected = new Set<string>();
  for (const { id, version } of turn.selected) {
    if (!available.has(id) || available.get(id) !== version || selected.has(id)) {
      return;
    }
    selected.add(id);
  }
  return {
    available,
    selected,
    toggle(file: Version, checked: boolean) {
      const next = view.files
        .filter(({ id }) => (id === file.id ? checked : selected.has(id)))
        .map(({ id, version }) => ({ id, version }));
      turn.onChange(next, 'exclusive');
    },
  };
}

function issue(file: File, view: PersonalView) {
  const name = file.name.normalize();
  if (!/^[^/\\\r\n]+\.(txt|csv)$/i.test(name) || name.trim() !== name) {
    return 'invalid';
  }
  if (view.files.some((item) => item.name.normalize() === name)) {
    return 'duplicate';
  }
  if (file.size > view.quota.fileLimit || file.size > view.quota.remainingBytes) {
    return 'full';
  }
}

type AddProps = { view: PersonalView; labels: Copy; room: boolean };

function Picker({ view, labels, room, onSubmit }: AddProps & { onSubmit: () => void }) {
  const localize = useLocalize();
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const locked = useRef(false);
  const [draft, setDraft] = useDraft<File | 'invalid' | null>(null);
  const file = draft instanceof File ? draft : null;
  const problem = draft === 'invalid' ? 'invalid' : file && issue(file, view);
  const onAdd = room && view.onAdd;
  const cancel = () => {
    setDraft(null);
    trigger.current?.focus();
  };
  return (
    <div className="space-y-2">
      {!draft && view.save === 'saved' && <p role="status">{localize('com_ui_saved')}</p>}
      {!draft && (view.save === 'failed' || view.save === 'duplicate' || view.save === 'full') && (
        <Alert variant="warning">{labels[view.save]}</Alert>
      )}
      {onAdd && (
        <>
          <p className="text-text-secondary text-xs">{labels.formats}</p>
          <input
            ref={input}
            type="file"
            hidden
            aria-label={localize('com_ui_select_file')}
            accept=".txt,.csv"
            onChange={(event) => {
              const files = event.currentTarget.files;
              if (files?.length && !locked.current) {
                setDraft(files.length === 1 ? files[0] : 'invalid');
              }
              event.currentTarget.value = '';
            }}
          />
          <Button ref={trigger} type="button" size="compact" onClick={() => input.current?.click()}>
            <Plus className="size-4" aria-hidden />
            {labels.add}
          </Button>
          {problem && <Alert variant="warning">{labels[problem]}</Alert>}
          {file && (
            <div
              className="bg-surface-secondary space-y-2 rounded-lg p-3"
              role="group"
              aria-label={labels.confirmAdd}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  cancel();
                }
              }}
            >
              <p aria-live="polite">
                <bdi>{file.name}</bdi> · {formatFileSize(file.size)}
              </p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="compact" onClick={cancel}>
                  {localize('com_ui_cancel')}
                </Button>
                <Button
                  type="button"
                  size="compact"
                  disabled={!!problem}
                  onClick={() => {
                    if (locked.current || problem) {
                      return;
                    }
                    locked.current = true;
                    onSubmit();
                    onAdd(file);
                  }}
                >
                  {labels.confirmAdd}
                </Button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default function Personal(props: Props) {
  const { project, conversation, revision } = props.expected;
  return <ScopedPersonal key={JSON.stringify([project, conversation, revision])} {...props} />;
}

function ScopedPersonal({ expected, view, labels, turn }: Props) {
  // A temporary loading view or a stale response may unmount the picker. Keep only
  // the pending receipt number here, never the file, until the host changes scope.
  const [removing, setRemoving] = useDraft<Version | null>(null);
  const deleting = useRef(false);
  const [submitted, setSubmitted] = useDraft<number | null>(null);
  const localize = useLocalize();
  if (view.state === 'disabled') {
    return null;
  }
  if (view.state === 'loading') {
    return <p role="status">{localize('com_ui_loading')}</p>;
  }
  if (
    view.state !== 'ready' ||
    view.project.mode !== 'personal' ||
    !expected.revision.trim() ||
    !expected.project.trim() ||
    !expected.conversation.trim() ||
    !matches(view, expected)
  ) {
    return <Alert variant="warning">{labels.revoked}</Alert>;
  }
  const { remainingBytes, remainingFiles, fileLimit } = view.quota;
  const known = [remainingBytes, remainingFiles, fileLimit].every(
    (amount) => Number.isSafeInteger(amount) && amount >= 0,
  );
  const room = known && remainingBytes > 0 && remainingFiles > 0 && fileLimit > 0;
  const choice = selection(view, turn);
  const pending =
    view.save === 'saving' ||
    view.save === 'checking' ||
    (submitted !== null && !(view.saveRevision > submitted));
  return (
    <section
      aria-label={labels.personal}
      className="bg-surface-primary text-text-primary min-w-0 space-y-3 p-3 text-sm [overflow-wrap:anywhere]"
    >
      <header className="space-y-1">
        <p className="text-text-secondary text-xs">{labels.personal}</p>
        <h2 className="text-lg font-semibold">
          <bdi>{view.project.name}</bdi>
        </h2>
        {known && (
          <p className="text-text-secondary text-xs">
            {labels.remaining} {formatFileSize(remainingBytes)} · {labels.slots} {remainingFiles} ·{' '}
            {labels.limit} {formatFileSize(fileLimit)}
          </p>
        )}
      </header>
      {view.archived ? (
        <Alert variant="neutral" role="status">
          {labels.archived}
        </Alert>
      ) : (
        <>
          {!room && view.save !== 'full' && <Alert variant="warning">{labels.full}</Alert>}
          {pending ? (
            <p role="status">
              {view.save === 'saving' ? localize('com_ui_saving') : labels.checking}
            </p>
          ) : (
            <Picker
              key={JSON.stringify([view.saveRevision, room && !!view.onAdd])}
              view={view}
              labels={labels}
              room={room}
              onSubmit={() => setSubmitted(view.saveRevision)}
            />
          )}
        </>
      )}
      {turn && !view.archived && (
        <div aria-live="polite" className="bg-surface-secondary space-y-1 rounded-lg p-3">
          {choice ? (
            <>
              <p className="font-medium">
                {labels.exclusive} · {labels.selected} {choice.selected.size}
              </p>
              {!choice.selected.size && (
                <p className="text-text-secondary text-xs">{labels.noSelection}</p>
              )}
            </>
          ) : (
            <p>{labels.unavailable}</p>
          )}
        </div>
      )}
      {!view.files.length && <EmptyState icon={FileText} title={labels.emptyFolder} />}
      <ul className="divide-border-light divide-y">
        {view.files.map((file) => (
          <li
            key={JSON.stringify([file.id, file.version])}
            className="flex flex-wrap items-center gap-2 py-2"
          >
            {choice?.available.has(file.id) ? (
              <Checkbox
                aria-label={[localize('com_ui_select'), file.name, file.version].join(' ')}
                checked={choice.selected.has(file.id)}
                onCheckedChange={(checked) => choice.toggle(file, checked === true)}
              />
            ) : (
              <FileText className="text-text-secondary size-4 shrink-0" aria-hidden />
            )}
            <div className="min-w-0 flex-1">
              <bdi className="font-medium">{file.name}</bdi>
              <p className="text-text-secondary text-xs">
                {file.size} · {labels.version} <bdi>{file.version}</bdi>
              </p>
            </div>
            {file.onDownload && file.id.trim() && file.version.trim() && (
              <Button
                type="button"
                variant="outline"
                size="compact"
                aria-label={[localize('com_ui_download'), file.name, file.version].join(' ')}
                onClick={() => file.onDownload?.(file.id, file.version)}
              >
                <Download className="size-4" aria-hidden />
                {localize('com_ui_download')}
              </Button>
            )}
            {!view.archived &&
              !pending &&
              file.onDelete &&
              file.id.trim() &&
              file.version.trim() &&
              (removing?.id === file.id && removing.version === file.version ? (
                <div
                  role="group"
                  aria-label={localize('com_ui_personal_delete_confirm')}
                  className="bg-surface-secondary w-full space-y-2 rounded-lg p-3"
                >
                  <p role="alert">
                    <bdi>{file.name}</bdi> · <bdi>{file.version}</bdi>
                  </p>
                  <p>{localize('com_ui_personal_delete_impact')}</p>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="compact"
                      variant="outline"
                      onClick={() => setRemoving(null)}
                    >
                      {localize('com_ui_cancel')}
                    </Button>
                    <Button
                      type="button"
                      size="compact"
                      variant="destructive"
                      onClick={() => {
                        if (deleting.current) return;
                        deleting.current = true;
                        file.onDelete?.();
                      }}
                    >
                      {localize('com_ui_personal_delete_confirm')}
                    </Button>
                  </div>
                </div>
              ) : (
                <Button
                  type="button"
                  size="compact"
                  variant="outline"
                  aria-label={[localize('com_ui_delete'), file.name, file.version].join(' ')}
                  onClick={() => setRemoving({ id: file.id, version: file.version })}
                >
                  {localize('com_ui_delete')}
                </Button>
              ))}
          </li>
        ))}
      </ul>
    </section>
  );
}
