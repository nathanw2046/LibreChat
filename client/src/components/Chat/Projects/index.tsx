import { useLayoutEffect, useRef } from 'react';
import { FolderOpen, X } from 'lucide-react';
import { useAtom, useAtomValue } from 'jotai';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Alert,
  Button,
  OGDialog,
  OGDialogContent,
  OGDialogHeader,
  OGDialogTitle,
} from '@librechat/client';
import {
  MutationKeys,
  QueryKeys,
  ProjectRequestError,
  personalProjects,
  personalSelectionLimits,
} from 'librechat-data-provider';
import type { PersonalProjectView, PersonalSelection } from 'librechat-data-provider';
import type { OwnerProps } from '~/components/ProjectWorkspace/Owner';
import useTemporaryChat from '~/hooks/Conversations/useTemporaryChat';
import { useChatSettings } from '~/Providers/ChatSettingsContext';
import { personalProjectChoice } from '~/store/personalProject';
import useDraft from '~/components/ProjectWorkspace/useDraft';
import { chatAttachments } from '~/store/chatAttachments';
import Owner from '~/components/ProjectWorkspace/Owner';
import { useAuthContext } from '~/hooks/AuthContext';
import { formatFileSize } from '~/utils/files';
import useLocalize from '~/hooks/useLocalize';

type Scope = { project?: string; saved?: boolean; revision: number };
type Action = (signal: AbortSignal) => Promise<Omit<Scope, 'revision'>>;

function useLabels(error: unknown): OwnerProps['labels'] {
  const t = useLocalize();
  const code = error instanceof ProjectRequestError ? error.status : 0;
  let errorKey:
    | 'com_ui_personal_failure'
    | 'com_ui_project_conflict_error'
    | 'com_ui_personal_limit' = 'com_ui_personal_failure';
  if (code === 409) errorKey = 'com_ui_project_conflict_error';
  if (code === 413) errorKey = 'com_ui_personal_limit';
  return {
    personal: t('com_ui_your_projects'),
    revoked: t('com_ui_project_file_unavailable'),
    archived: t('com_ui_personal_read_only'),
    version: t('com_nav_about_version'),
    emptyFolder: t('com_ui_personal_empty'),
    exclusive: t('com_ui_personal_selection'),
    selected: t('com_ui_personal_selected'),
    noSelection: t('com_ui_personal_exclude'),
    unavailable: t('com_ui_project_file_unavailable'),
    add: t('com_ui_upload_files'),
    confirmAdd: t('com_ui_personal_confirm'),
    formats: 'UTF-8 · .txt / .csv',
    invalid: t('com_ui_attach_error_type'),
    remaining: t('com_ui_personal_remaining'),
    slots: t('com_ui_project_files'),
    limit: t('com_ui_file_size'),
    full: t('com_ui_personal_limit'),
    duplicate: t('com_ui_project_conflict_error'),
    checking: t('com_ui_loading'),
    failed: t('com_ui_project_file_failed'),
    error: t(errorKey),
  };
}

function saveAs(file: Blob, name: string) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

type PanelProps = {
  viewer: string;
  conversation?: string;
  staged?: PersonalSelection;
  onRevoked: () => void;
  onClear: () => void;
  onSelect?: (request: PersonalSelection) => void;
};

function Panel({ viewer, conversation, staged, onRevoked, onClear, onSelect }: PanelProps) {
  const t = useLocalize();
  const [scope, setScope] = useDraft<Scope>({ revision: 1, project: staged?.id });
  const [picked, pick] = useDraft<PersonalSelection | undefined>(staged);
  const [failures, countFailure] = useDraft(0);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);

  const load = useQuery({
    queryKey: [QueryKeys.personalProjects, viewer, conversation, scope.project, scope.revision],
    queryFn: async ({ signal }) => {
      if (conversation) {
        const current = await personalProjects.bound(conversation, signal);
        if (scope.project && scope.project !== current.id) throw new ProjectRequestError(403);
        return { projects: [{ id: current.id, name: current.name }], current };
      }
      const { projects } = await personalProjects.list(signal);
      if (!scope.project) return { projects };
      if (!projects.some((row) => row.id === scope.project)) throw new ProjectRequestError(403);
      const current = await personalProjects.view(scope.project, signal);
      return { projects, current };
    },
    retry: false,
    cacheTime: 0,
    refetchOnWindowFocus: 'always',
  });
  const mutate = useMutation({
    mutationKey: [MutationKeys.projectAction, viewer],
    cacheTime: 0,
    retry: false,
    mutationFn: async (action: Action) => {
      const controller = new AbortController();
      active.current?.abort();
      active.current = controller;
      const result = await action(controller.signal);
      controller.signal.throwIfAborted();
      return result;
    },
    onError: () => countFailure((before) => before + 1),
    onSuccess: (result) => setScope((before) => ({ ...result, revision: before.revision + 1 })),
  });
  const { isSuccess, reset } = mutate;
  useLayoutEffect(() => {
    if (isSuccess) reset();
  }, [isSuccess, reset]);
  const fault = mutate.error ?? load.error;
  const status = fault instanceof ProjectRequestError ? fault.status : 0;
  const revoked = status === 401 || status === 403 || status === 404;
  useLayoutEffect(() => {
    if (revoked) onRevoked();
  }, [revoked, onRevoked]);
  const labels = useLabels(fault);
  const revision = `${scope.revision}-${failures}`;
  const props = { labels, expected: { revision } };
  if ((load.isFetching && !load.data) || mutate.isLoading) {
    return <Owner {...props} view={{ state: 'loading' }} />;
  }
  if (fault || !load.data) {
    if (revoked) {
      return <Owner {...props} view={{ state: 'revoked' }} />;
    }
    const retry = mutate.isError ? mutate.variables : undefined;
    const onRetry = () => {
      // A lost mutation response can only be reconciled with the original intent/key.
      if (retry && (!status || status >= 500 || status === 429)) {
        mutate.mutate(retry);
        return;
      }
      mutate.reset();
      setScope((before) => ({ project: before.project, revision: before.revision + 1 }));
    };
    return <Owner {...props} view={{ state: 'error', revision, onRetry }} />;
  }

  function files(view: PersonalProjectView) {
    const project = view.id;
    return {
      state: 'ready' as const,
      project: { id: project, name: view.name, mode: 'personal' as const },
      conversation: conversation ?? 'new',
      revision: view.revision,
      archived: false,
      quota: {
        remainingBytes: view.remainingBytes,
        remainingFiles: view.remainingFiles,
        fileLimit: view.fileLimit,
      },
      saveRevision: scope.revision,
      save: scope.saved ? ('saved' as const) : undefined,
      onAdd: conversation
        ? undefined
        : (file: File) => {
            const meta = {
              project,
              revision: view.revision,
              name: file.name.normalize(),
              operation_id: crypto.randomUUID(),
            };
            mutate.mutate(async (signal) => {
              await personalProjects.add(meta, file, signal);
              return { project, saved: true };
            });
          },
      files: view.files.map(({ id, name, version, size }) => ({
        id,
        name,
        version,
        size: formatFileSize(size),
        usable: !!onSelect,
        onDelete:
          conversation || !view.canDelete
            ? undefined
            : () => {
                const command = {
                  project,
                  entry: id,
                  version,
                  revision: view.revision,
                  confirmed: true as const,
                  operation_id: crypto.randomUUID(),
                };
                // Retire both the draft and the question selection even if the response is lost.
                pick(undefined);
                onClear();
                mutate.mutate(async (signal) => {
                  await personalProjects.delete(command, signal);
                  return { project };
                });
              },
        onDownload() {
          mutate.mutate(async (signal) => {
            const blob = await personalProjects.download(
              { project, entry: id, version },
              size,
              signal,
            );
            signal.throwIfAborted();
            saveAs(blob, name);
            return { project };
          });
        },
      })),
    };
  }
  const { projects, current } = load.data;
  const selected = picked && picked.id === current?.id ? picked.files : [];
  const versions = new Map(selected.map((file) => [file.id, file.version]));
  const matching = current?.files.filter((file) => versions.get(file.id) === file.version) ?? [];
  const stale = selected.length !== matching.length;
  const exceeds =
    selected.length > personalSelectionLimits.count ||
    matching.reduce((total, file) => total + file.size, 0) > personalSelectionLimits.bytes;
  const turn =
    current && onSelect && current.files.length > 0
      ? {
          scope: {
            project: current.id,
            conversation: conversation ?? 'new',
            revision: current.revision,
          },
          selected: stale ? [] : selected,
          onChange(files: readonly PersonalSelection['files'][number][]) {
            pick({ id: current.id, files: [...files] });
          },
        }
      : undefined;
  // Selecting a file can refocus the window. Recheck authority without
  // destroying a confirmed draft on a transient, unchanged HEAD refresh.
  return (
    <>
      {load.isFetching && <p role="status">{labels.checking}</p>}
      <div hidden={load.isFetching}>
        <Owner
          labels={labels}
          expected={{
            revision,
            current: current
              ? {
                  project: scope.project ?? current.id,
                  conversation: conversation ?? 'new',
                  revision: current.revision,
                }
              : undefined,
          }}
          view={{
            state: 'ready',
            projects,
            revision,
            current: current && files(current),
            turn,
            onOpen: conversation
              ? undefined
              : (project) => {
                  pick(undefined);
                  setScope((before) => ({ project, revision: before.revision + 1 }));
                },
            onCreate: conversation
              ? undefined
              : (name) => {
                  const key = crypto.randomUUID();
                  mutate.mutate(async (signal) => {
                    const created = await personalProjects.create(name.normalize(), key, signal);
                    return { project: created.id };
                  });
                },
          }}
        />
        {turn && current && onSelect && (
          <div className="bg-surface-primary sticky bottom-0 space-y-2 py-2">
            {stale && <Alert variant="warning">{labels.unavailable}</Alert>}
            {exceeds && <Alert variant="warning">{t('com_ui_personal_select_limit')}</Alert>}
            <Button
              type="button"
              size="compact"
              disabled={!selected.length || exceeds || stale || load.isFetching}
              onClick={() => onSelect({ id: current.id, files: selected })}
            >
              {t('com_ui_personal_use')}
            </Button>
          </div>
        )}
      </div>
    </>
  );
}

function Launcher({
  viewer,
  conversation,
  canSelect,
}: {
  viewer: string;
  conversation?: string;
  canSelect: boolean;
}) {
  const t = useLocalize();
  const [open, setOpen] = useDraft(false);
  const [choice, choose] = useAtom(personalProjectChoice);
  const staged =
    canSelect && choice?.viewer === viewer && choice.conversation === conversation
      ? choice.request
      : undefined;
  useLayoutEffect(() => () => choose(null), [choose, canSelect]);
  function revoke() {
    choose(null);
    setOpen(false);
  }
  const allowed = useQuery({
    queryKey: [QueryKeys.personalProjects, viewer, 'enabled', conversation],
    queryFn: async ({ signal }) =>
      conversation
        ? !!(await personalProjects.bound(conversation, signal))
        : (await personalProjects.list(signal)).enabled,
    onError: revoke,
    retry: false,
    cacheTime: 0,
    refetchOnWindowFocus: 'always',
  });
  if (!allowed.isSuccess || !allowed.data) return null;
  const title = t('com_ui_your_projects');
  const count = staged?.files.length;
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="compact"
        data-testid="project-open"
        aria-label={count ? title + ' (' + count + ')' : title}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <FolderOpen className="size-4" aria-hidden />
        <span className="hidden md:inline">{title}</span>
        {!!count && <span className="tabular-nums">{count}</span>}
      </Button>
      {staged && (
        <Button
          type="button"
          variant="ghost"
          size="compact"
          onClick={() => choose(null)}
          aria-label={t('com_ui_personal_clear')}
        >
          <X aria-hidden className="size-4" />
        </Button>
      )}
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogContent className="flex max-h-[85dvh] w-11/12 max-w-xl flex-col">
          <OGDialogHeader>
            <OGDialogTitle>{title}</OGDialogTitle>
          </OGDialogHeader>
          <div data-private-projects="" className="min-h-0 space-y-3 overflow-y-auto">
            {open && (
              <Panel
                viewer={viewer}
                conversation={conversation}
                staged={staged}
                onRevoked={revoke}
                onClear={() => choose(null)}
                onSelect={
                  canSelect
                    ? (request) => {
                        choose({ viewer, conversation, request });
                        setOpen(false);
                      }
                    : undefined
                }
              />
            )}
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}

export default function Projects({
  canSelect = false,
  conversation,
}: {
  canSelect?: boolean;
  conversation?: string;
}) {
  const { addedConversation } = useChatSettings();
  const { user } = useAuthContext();
  const { show, isTemporary } = useTemporaryChat();
  const attachmentCount = useAtomValue(chatAttachments)?.items.length ?? 0;
  const selection = canSelect && !addedConversation && attachmentCount === 0;
  if (!user?.id || isTemporary || (conversation ? !selection : !show)) return null;
  return (
    <Launcher
      key={JSON.stringify([user.id, conversation])}
      viewer={user.id}
      conversation={conversation}
      canSelect={selection}
    />
  );
}
