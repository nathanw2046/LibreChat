import { useLayoutEffect, useRef } from 'react';
import { FolderOpen } from 'lucide-react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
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
} from 'librechat-data-provider';
import type { PersonalProjectView } from 'librechat-data-provider';
import type { OwnerProps } from '~/components/ProjectWorkspace/Owner';
import useTemporaryChat from '~/hooks/Conversations/useTemporaryChat';
import useDraft from '~/components/ProjectWorkspace/useDraft';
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

function Panel({ viewer, onRevoked }: { viewer: string; onRevoked: () => void }) {
  const [scope, setScope] = useDraft<Scope>({ revision: 1 });
  const [failures, countFailure] = useDraft(0);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);

  const load = useQuery({
    queryKey: [QueryKeys.personalProjects, viewer, scope.project, scope.revision],
    queryFn: async ({ signal }) => {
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
      conversation: 'new',
      revision: view.revision,
      archived: false,
      quota: {
        remainingBytes: view.remainingBytes,
        remainingFiles: view.remainingFiles,
        fileLimit: view.fileLimit,
      },
      saveRevision: scope.revision,
      save: scope.saved ? ('saved' as const) : undefined,
      onAdd(file: File) {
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
            current:
              current && scope.project
                ? { project: scope.project, conversation: 'new', revision: current.revision }
                : undefined,
          }}
          view={{
            state: 'ready',
            projects,
            revision,
            current: current && files(current),
            onOpen(project) {
              setScope((before) => ({ project, revision: before.revision + 1 }));
            },
            onCreate(name) {
              const key = crypto.randomUUID();
              mutate.mutate(async (signal) => {
                const created = await personalProjects.create(name.normalize(), key, signal);
                return { project: created.id };
              });
            },
          }}
        />
      </div>
    </>
  );
}

function Launcher({ viewer }: { viewer: string }) {
  const t = useLocalize();
  const [open, setOpen] = useDraft(false);
  const allowed = useQuery({
    queryKey: [QueryKeys.personalProjects, viewer, 'enabled'],
    queryFn: async ({ signal }) => (await personalProjects.list(signal)).enabled,
    onError: () => setOpen(false),
    retry: false,
    cacheTime: 0,
    refetchOnWindowFocus: 'always',
  });
  if (!allowed.isSuccess || !allowed.data) return null;
  const title = t('com_ui_your_projects');
  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="compact"
        data-testid="project-open"
        aria-label={title}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <FolderOpen className="size-4" aria-hidden />
        <span className="hidden md:inline">{title}</span>
      </Button>
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogContent className="flex max-h-[85dvh] w-11/12 max-w-xl flex-col">
          <OGDialogHeader>
            <OGDialogTitle>{title}</OGDialogTitle>
          </OGDialogHeader>
          <div data-private-projects="" className="min-h-0 space-y-3 overflow-y-auto">
            {open && <Panel viewer={viewer} onRevoked={() => setOpen(false)} />}
          </div>
        </OGDialogContent>
      </OGDialog>
    </>
  );
}

export default function Projects() {
  const { user } = useAuthContext();
  const { show, isTemporary } = useTemporaryChat();
  if (!user?.id || !show || isTemporary) return null;
  return <Launcher key={user.id} viewer={user.id} />;
}
