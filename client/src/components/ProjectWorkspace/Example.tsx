import type { Change, Directory, History, Panel, Ready, Review, Scope, Selection } from './types';
import { audit, directory, labels, personal, proposal, restoreChanges, samples } from './examples';
import Workspace from './Workspace';
import { contains } from './batch';
import useDraft from './useDraft';

type Navigation = {
  project: Ready['project'];
  archived: readonly string[];
  folder: string;
  tab: Panel['tab'];
  scope: Scope;
  review: Review;
  generation: number;
  origin: string;
  checking: readonly string[];
};

const root: Scope = { kind: 'project' };
const empty: Review = { tab: 'review', state: 'emptyReview' };
const initial: Navigation = {
  project: personal.project,
  archived: [],
  folder: '',
  scope: root,
  tab: 'files',
  review: proposal,
  generation: 1,
  origin: '',
  checking: [],
};

/** Interactive fixture for isolated component checks. Only navigation and preview state change. */
export default function Example({ onUse }: Pick<Directory, 'onUse'>) {
  const [page, setPage] = useDraft(initial);
  const { project, folder, scope, tab, archived, generation } = page;
  const navigate = (next: Partial<Navigation>) => setPage({ ...page, ...next });
  const replace = (next: Partial<Navigation>) => navigate({ ...next, generation: generation + 1 });
  const personalMode = project.mode === 'personal';
  const projects = [personal.project, ...personal.alternatives];
  const folders = personalMode ? ['输入', '成果', '脚本', '分析'] : ['证据', '存档'];
  const files = personalMode ? samples : audit;
  const isArchived = archived.includes(project.id);
  const revision = project.id + '-' + generation;
  const open = (name: string) => navigate({ tab: 'files', folder: name, scope: root });
  const versions = (value: Scope) => navigate({ tab: 'history', scope: value });
  const tree = folders.map((name) => ({ id: name, name, children: [], onOpen: () => open(name) }));

  const preview = (selection: Selection) => {
    const { operation } = selection;
    const changes = selection.entries.map((entry): Change => {
      const path = folder + '/' + entry.name;
      const item = { id: entry.id, original: entry.kind === 'file' && entry.origin === 'input' };
      if (selection.operation === 'delete') {
        return { ...item, kind: 'deleted', path, comparison: '将从当前目录移除' };
      }
      const target = selection.target + '/' + entry.name;
      if (selection.operation === 'copy') {
        return { ...item, kind: 'added', path: target, comparison: '复制自 ' + path };
      }
      return { ...item, kind: 'moved', from: path, path: target, comparison: '内容未变' };
    });
    const usage = { move: '不变', copy: '增加当前用量', delete: '可能增加历史用量' };
    replace({
      tab: 'review',
      origin: folder,
      review: { ...proposal, kind: 'management', changes, operation, usageDelta: usage[operation] },
    });
  };
  const checking = page.checking.includes(project.id);
  const listing: Directory = {
    ...directory,
    id: folder,
    tree,
    name: folder || directory.name,
    ancestors: folder ? [{ id: 'root', name: directory.name, onOpen: () => open('') }] : [],
    onUse: folder ? onUse : undefined,
    management:
      folder && !checking
        ? {
            targets: folders
              .filter((name) => name !== folder)
              .map((name) => ({ id: name, path: name })),
            onPreview: preview,
          }
        : undefined,
    entries: folder
      ? files
          .filter((item) => item.folder === folder)
          .map((item) => ({
            ...item,
            kind: 'file',
            operations: item.origin === 'reference' ? [] : ['move', 'copy', 'delete'],
            onHistory: () => versions({ kind: 'file', path: folder + '/' + item.name }),
          }))
      : tree.map((branch) => ({
          ...branch,
          kind: 'folder',
          onHistory: () => versions({ kind: 'folder', path: branch.name }),
        })),
  };
  const changes: readonly Change[] = personalMode
    ? restoreChanges
    : [
        {
          id: 'audit',
          kind: 'modified',
          path: '证据/复核清单.txt',
          comparison: '恢复至上次复核内容',
        },
      ];
  // Include both ends of a move. The review rejects the entire range if either end escapes it.
  const impacts = changes.filter(
    (item) => contains(scope, item.path) || (item.kind === 'moved' && contains(scope, item.from)),
  );
  const history: History = {
    tab: 'history',
    scope,
    onProject: () => versions(root),
    checkpoints: [
      { version: 'R12', time: '12月28日 09:00', actor: '甲', summary: '当前快照' },
      {
        version: 'R11',
        time: '12月27日 16:00',
        actor: '甲',
        summary: '月末复核前',
        pinned: true,
        onPreview:
          checking || !impacts.length
            ? undefined
            : () =>
                replace({
                  tab: 'review',
                  origin: folder,
                  review: {
                    ...proposal,
                    kind: 'restore',
                    source: 'R11',
                    scope,
                    changes: impacts,
                    usageDelta: '需核对当前及历史用量',
                  },
                }),
      },
      {
        version: 'R10',
        time: '12月26日 09:00',
        actor: '甲',
        summary: '月初草稿',
        unavailable: 'expiredVersion',
      },
    ],
  };
  const previewed = page.review;
  let review: Review = previewed;
  if (checking) {
    review = { tab: 'review', state: 'checking' };
  } else if (previewed.state === 'pending') {
    review = {
      ...previewed,
      batch: revision,
      onDecision: (_, decision) => {
        if (decision === 'cancel') {
          replace({
            tab: previewed.kind === 'restore' ? 'history' : 'files',
            scope: previewed.kind === 'restore' ? previewed.scope : root,
            folder: page.origin,
            review: empty,
          });
          return;
        }
        replace({ review: empty, checking: [...page.checking, project.id] });
      },
    };
  }
  const panels: Record<Panel['tab'], Panel> = { files: listing, history, review };
  const view: Ready = {
    ...personal,
    project,
    revision,
    alternatives: projects.filter((item) => item.id !== project.id),
    archived: isArchived,
    panel: panels[tab],
    onTab: (next) => navigate({ tab: next }),
    onSwitch: (id) => {
      const next = projects.find((item) => item.id === id);
      if (next) {
        replace({
          project: next,
          tab: 'files',
          scope: root,
          folder: '',
          origin: '',
          review: empty,
        });
      }
    },
    onArchive: () =>
      replace({
        archived: isArchived
          ? archived.filter((id) => id !== project.id)
          : [...archived, project.id],
        review: empty,
      }),
  };
  return <Workspace view={view} expected={revision} labels={labels} />;
}
