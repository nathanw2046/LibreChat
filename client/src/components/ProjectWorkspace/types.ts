/** Local presentation inputs only. The host supplies already authorized, localized slices.
 * Never pass hidden rows, raw errors, download credentials or transport events here. */
type Project = { id: string; name: string } & (
  | { mode: 'personal' | 'ownerOnly' }
  | { mode: 'dedicated'; employee: string }
);

type Entry = {
  id: string;
  name: string;
  onHistory?: () => void;
} & (
  | { kind: 'folder'; onOpen: () => void }
  | {
      kind: 'file';
      origin: 'input' | 'output' | 'reference';
      version: string;
      size: string;
      modifiedBy: string;
      run?: string;
      onPreview?: () => void;
      onDownload?: () => void;
    }
);

export type Directory = {
  tab: 'files';
  ancestors: readonly { id: string; name: string; onOpen: () => void }[];
  name: string;
  entries: readonly Entry[];
  onMore?: () => void;
};

type Scope = { kind: 'project' } | { kind: 'folder' | 'file'; path: string };

export type History = {
  tab: 'history';
  scope: Scope;
  checkpoints: readonly {
    version: string;
    actor: string;
    time: string;
    summary: string;
    pinned?: boolean;
    onPreview?: () => void;
  }[];
  onMore?: () => void;
};

type Change = {
  id: string;
  path: string;
  original?: boolean;
  /** Authorized, bounded plain text, e.g. a hunk or a workbook region comparison. */
  comparison: string;
  limitation?: string;
} & ({ kind: 'added' | 'modified' | 'deleted' } | { kind: 'moved'; from: string });

export type Decision = 'approve' | 'adjust' | 'reject' | 'restore' | 'cancel';

export type Review = {
  tab: 'review';
} & (
  | {
      state:
        | 'emptyReview'
        | 'checking'
        | 'adjusting'
        | 'rejected'
        | 'expired'
        | 'cancelled'
        | 'unchanged'
        | 'conflict'
        | 'submitting'
        | 'blocked';
    }
  | { state: 'published'; version: string }
  | ({
      state: 'pending';
      /** The host replaces the entire batch, including this identity, on reissue. */
      batch: string;
      baseline: string;
      usageDelta: string;
      changes: readonly Change[];
      canApply: boolean;
      onDecision: (batch: string, decision: Decision) => void;
    } & ({ kind: 'proposal' } | { kind: 'restore'; scope: Scope; source: string }))
);

export type Panel = Directory | History | Review;

export type Ready = {
  state: 'ready';
  /** Opaque host view identity. Changes with principal, project, authorization or batch. */
  revision: string;
  project: Project;
  alternatives: readonly Project[];
  head: string;
  archived: boolean;
  quota: { usage: string; exceeded: boolean };
  panel: Panel;
  onSwitch: (id: string) => void;
  onTab: (tab: Panel['tab']) => void;
  onChat?: () => void;
  onUpload?: () => void;
  onCreate?: () => void;
};

export type WorkspaceView =
  | { state: 'disabled' | 'loading' | 'revoked' }
  | { state: 'error'; onRetry: () => void }
  | { state: 'empty'; onCreate?: () => void }
  | Ready;

/** PW-only strings are provided by the host until its locale keys are integrated. */
export type Labels = Record<
  | Exclude<WorkspaceView['state'], 'disabled' | 'ready' | 'loading'>
  | Review['state']
  | Decision
  | Change['kind']
  | Scope['kind']
  | Panel['tab']
  | Project['mode']
  | 'workspace'
  | 'switchProject'
  | 'create'
  | 'archived'
  | 'quota'
  | 'input'
  | 'output'
  | 'reference'
  | 'emptyFolder'
  | 'emptyHistory'
  | 'more'
  | 'previewRestore'
  | 'pinned'
  | 'baseline'
  | 'source'
  | 'delta'
  | 'original'
  | 'version'
  | 'actor'
  | 'run'
  | 'from'
  | 'to'
  | 'restoreImpact',
  string
>;
