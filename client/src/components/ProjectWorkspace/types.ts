/** Local presentation inputs only. The host supplies already authorized, localized slices.
 * Never pass hidden rows, raw errors, download credentials or transport events here. */
type Project = { id: string; name: string } & (
  | { mode: 'personal' | 'ownerOnly' }
  | { mode: 'dedicated'; employee: string }
);

export type Operation = 'move' | 'copy' | 'delete';

export type Entry = {
  /** For a folder the host must cover its entire subtree, including unloaded entries. */
  operations?: readonly Operation[];
  id: string;
  name: string;
  onHistory?: () => void;
} & (
  | { kind: 'folder'; onOpen: () => void }
  | {
      kind: 'file';
      origin: 'input' | 'output' | 'reference';
      usable?: boolean;
      preview?: string;
      version: string;
      size: string;
      modifiedBy: string;
      run?: string;
      onPreview?: () => void;
      onDownload?: () => void;
    }
);

export type Folder = {
  id: string;
  name: string;
  children: readonly Folder[];
  onOpen: () => void;
};

export type Selection = {
  entries: readonly Entry[];
} & ({ operation: 'delete' } | { operation: 'move' | 'copy'; target: string });

export type Directory = {
  id?: string;
  tree?: readonly Folder[];
  /** Only request a preview. The visible directory is never a plan for a subtree. */
  management?: {
    targets: readonly { id: string; path: string }[];
    onPreview: (selection: Selection) => void;
  };
  onUse?: (files: readonly Extract<Entry, { kind: 'file' }>[], mode: 'focus' | 'exclusive') => void;
  tab: 'files';
  ancestors: readonly { id: string; name: string; onOpen: () => void }[];
  name: string;
  entries: readonly Entry[];
  onMore?: () => void;
};

export type Scope = { kind: 'project' } | { kind: 'folder' | 'file'; path: string };

export type History = {
  tab: 'history';
  scope: Scope;
  onProject?: () => void;
  checkpoints: readonly {
    version: string;
    actor: string;
    time: string;
    summary: string;
    pinned?: boolean;
    unavailable?: 'expiredVersion' | 'blocked' | 'conflict';
    onPreview?: () => void;
  }[];
  onMore?: () => void;
};

export type Change = {
  id: string;
  path: string;
  original?: boolean;
  /** Authorized, bounded plain text, e.g. a hunk or a workbook region comparison. */
  comparison: string;
  values?: { before: string; after: string };
  limitation?: string;
} & ({ kind: 'added' | 'modified' | 'deleted' } | { kind: 'moved'; from: string });

export type Decision = 'approve' | 'adjust' | 'reject' | 'restore' | 'cancel' | 'apply';

export type Review = {
  tab: 'review';
} & (
  | {
      state:
        | 'failed'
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
      /** Require a complete, currently viewable impact list before showing any of it. */
      complete: boolean;
      /** The host replaces the entire batch, including this identity, on reissue. */
      batch: string;
      baseline: string;
      usageDelta: string;
      changes: readonly Change[];
      canApply: boolean;
      onDecision: (batch: string, decision: Decision) => void;
    } & (
      | { kind: 'proposal' }
      | { kind: 'restore'; scope: Scope; source: string }
      | { kind: 'management'; operation: Operation }
    ))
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
  onArchive?: () => void;
  onChat?: () => void;
  onUpload?: () => void;
  onCreate?: () => void;
};

export type WorkspaceView =
  | { state: 'disabled' | 'loading' | 'revoked' }
  | { state: 'error'; revision: string; onRetry: () => void }
  | { state: 'empty'; revision: string; onCreate?: () => void }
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
  | 'restoreImpact'
  | 'archive'
  | 'unarchive'
  | 'tree'
  | 'searchFiles'
  | 'searchChanges'
  | 'loaded'
  | 'selected'
  | 'selectVisible'
  | 'move'
  | 'copy'
  | 'delete'
  | 'destination'
  | 'management'
  | 'mixed'
  | 'focus'
  | 'exclusive'
  | 'clearFilters'
  | 'risk'
  | 'total'
  | 'before'
  | 'after'
  | 'restoreNote'
  | 'expiredVersion'
  | 'current'
  | 'restricted'
  | 'expand',
  string
>;
