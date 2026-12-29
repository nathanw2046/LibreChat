import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { Directory, Entry, WorkspaceView } from '../types';
import { directory, history, labels, largeBatch, personal, proposal } from '../examples';
import { changeLanguageSafely } from '~/locales/i18n';
import Workspace from '../Workspace';
import Example from '../Example';

const workspace = (view: WorkspaceView, expected = personal.revision) => (
  <Workspace view={view} expected={expected} labels={labels} />
);
const button = (name: string) => screen.getByRole('button', { name });

// Ariakit's select updates its option registry in a microtask after each render.
async function mount(element: JSX.Element) {
  const result = await act(async () => render(element));
  return {
    container: result.container,
    rerender: (next: JSX.Element) => act(async () => result.rerender(next)),
  };
}

beforeAll(async () => {
  await changeLanguageSafely('zh-Hans');
});

afterAll(async () => {
  await changeLanguageSafely('en');
});

describe('Project workspace', () => {
  it('renders safe loading, failure, creation, empty directory and disabled states', async () => {
    const onRetry = jest.fn();
    const onCreate = jest.fn();
    const { rerender, container } = await mount(workspace({ state: 'loading' }));
    expect(screen.getByRole('status')).toHaveTextContent('加载中');
    await rerender(workspace({ state: 'error', revision: personal.revision, onRetry }));
    fireEvent.click(button('重试'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await rerender(workspace({ state: 'empty', revision: personal.revision, onCreate }));
    fireEvent.click(button(labels.create));
    expect(onCreate).toHaveBeenCalledTimes(1);
    await rerender(workspace({ ...personal, panel: { ...directory, entries: [] } }));
    expect(screen.getByText(labels.emptyFolder)).toBeVisible();
    await rerender(workspace({ state: 'disabled' }));
    expect(container).toBeEmptyDOMElement();
  });

  it('requests a new project and exposes only the active owner or employee view', async () => {
    const user = userEvent.setup();
    const onSwitch = jest.fn();
    const onChat = jest.fn();
    const { rerender } = await mount(workspace({ ...personal, onSwitch, onChat }));
    await user.click(button('创建新对话'));
    expect(onChat).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('combobox', { name: labels.switchProject }));
    await user.click(await screen.findByRole('option', { name: /审计复核/ }));
    expect(onSwitch).toHaveBeenCalledWith('Q');
    const dedicated = {
      ...personal,
      revision: 'Q:1',
      project: personal.alternatives[0],
      alternatives: [personal.project],
      panel: { ...directory, entries: [] },
      onChat,
    };
    await rerender(workspace(dedicated, 'Q:1'));
    expect(screen.getByRole('heading', { name: '审计复核' })).toBeVisible();
    expect(screen.queryByText('成本.xlsx')).not.toBeInTheDocument();
    await user.click(button('创建新对话'));
    expect(onChat).toHaveBeenCalledTimes(2);
    await rerender(
      workspace({ ...dedicated, project: { id: 'Q', name: '审计复核', mode: 'ownerOnly' } }, 'Q:1'),
    );
    expect(screen.getByText(labels.ownerOnly)).toBeVisible();
    expect(screen.queryByRole('button', { name: '创建新对话' })).not.toBeInTheDocument();
  });

  it('removes the open project list, names and actions on revocation, including a late reply', async () => {
    const user = userEvent.setup();
    const { rerender } = await mount(workspace(personal));
    await user.click(screen.getByRole('combobox'));
    expect(await screen.findByRole('option', { name: /审计复核/ })).toBeVisible();
    await rerender(workspace({ state: 'revoked' }));
    expect(document.body).not.toHaveTextContent(/财务月结|成本.xlsx|审计复核|核算助手/);
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    await rerender(workspace({ ...personal, panel: proposal }, 'Q:2'));
    expect(document.body).not.toHaveTextContent(/合计|成果|财务月结/);
    expect(screen.getByRole('alert')).toHaveTextContent(labels.revoked);
  });

  it('keeps only authorized reads on an over-quota read-only project', async () => {
    const download = jest.fn();
    const preview = jest.fn();
    const { rerender } = await mount(
      workspace({
        ...personal,
        project: { ...personal.project, mode: 'ownerOnly' },
        quota: { usage: '3 GiB / 2 GiB', exceeded: true },
        panel: {
          ...directory,
          entries: [
            {
              kind: 'file',
              id: 'a',
              name: '成本.xlsx',
              origin: 'input',
              size: '8 MiB',
              version: 'F2',
              modifiedBy: '甲',
              onDownload: download,
              onPreview: preview,
            },
          ],
        },
        onUpload: jest.fn(),
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent(labels.quota);
    expect(screen.queryByRole('button', { name: '上传' })).not.toBeInTheDocument();
    fireEvent.click(button('预览'));
    fireEvent.click(button('下载'));
    expect(download).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledTimes(1);
    await rerender(workspace({ ...personal, panel: { ...proposal, canApply: false } }));
    expect(button(labels.approve)).toBeDisabled();
    expect(button(labels.reject)).toBeEnabled();
  });

  it('supports keyboard folder navigation and tab selection', async () => {
    const user = userEvent.setup();
    const onTab = jest.fn();
    const onOpen = jest.fn();
    const onMore = jest.fn();
    await mount(
      workspace({
        ...personal,
        onTab,
        panel: {
          ...directory,
          entries: [{ kind: 'folder', name: '输入', id: 'a', onOpen }],
          onMore,
        },
      }),
    );
    button('输入').focus();
    await user.keyboard('{Enter}');
    expect(onOpen).toHaveBeenCalledTimes(1);
    await user.tab();
    expect(button(labels.more)).toHaveFocus();
    await user.keyboard(' ');
    expect(onMore).toHaveBeenCalledTimes(1);
    act(() => screen.getByRole('tab', { name: labels.files }).focus());
    await user.keyboard('{ArrowRight}');
    expect(onTab).toHaveBeenCalledWith('review');
  });

  it('renders all pending changes as text and locks the exact batch on first decision', async () => {
    const onDecision = jest.fn();
    const user = userEvent.setup();
    const { rerender } = await mount(
      workspace({ ...personal, panel: { ...proposal, onDecision } }),
    );
    expect(screen.getByText(labels.pending)).toBeVisible();
    expect(screen.getByText(labels.original)).toBeVisible();
    expect(screen.getByText('汇总!C3 25 → 27')).toBeVisible();
    expect(screen.getByText('脚本/汇总.py')).toBeVisible();
    expect(screen.getByText('分析/汇总.py')).toBeVisible();
    expect(screen.getByText('成果/旧报表.txt')).toBeVisible();
    expect(screen.queryByText(labels.published)).not.toBeInTheDocument();
    const stale = button(labels.approve);
    await user.dblClick(button(labels.adjust));
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith('A', 'adjust');
    await rerender(workspace({ ...personal, panel: { ...proposal, batch: 'C', onDecision } }));
    fireEvent.click(stale);
    expect(onDecision).toHaveBeenCalledTimes(1);
    await user.dblClick(button(labels.approve));
    expect(onDecision).toHaveBeenCalledTimes(2);
    expect(onDecision).toHaveBeenCalledWith('C', 'approve');
    expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
    expect(screen.queryByText(labels.pending)).not.toBeInTheDocument();
    expect(screen.queryByText(labels.published)).not.toBeInTheDocument();
  });

  it('accepts at most one decision even when two controls fire in the same turn', async () => {
    const onDecision = jest.fn();
    await mount(workspace({ ...personal, panel: { ...proposal, onDecision } }));
    const approve = button(labels.approve);
    const reject = button(labels.reject);
    act(() => {
      approve.click();
      approve.click();
      reject.click();
    });
    expect(onDecision.mock.calls).toEqual([['A', 'approve']]);
  });

  it('treats filenames and changes as text and discards a rejected comparison on replacement', async () => {
    const onDecision = jest.fn();
    const comparison = '<strong>27</strong>';
    const panel = {
      ...proposal,
      onDecision,
      changes: [{ ...proposal.changes[0], path: '<em>input</em>', comparison }],
    };
    await mount(workspace({ ...personal, panel }));
    expect(screen.getByText(comparison)).toBeVisible();
    expect(screen.getByText('<em>input</em>')).toBeVisible();
    fireEvent.click(button(labels.reject));
    expect(onDecision).toHaveBeenCalledWith('A', 'reject');
    expect(screen.queryByText(comparison)).not.toBeInTheDocument();
  });

  it('hides sensitive diffs and decisions on replacement, loss of access, or a changed baseline', async () => {
    const { rerender } = await mount(workspace({ ...personal, panel: proposal }));
    for (const view of [
      { ...personal, head: 'R13', panel: proposal },
      { ...personal, archived: true, panel: proposal },
      { state: 'revoked' as const },
    ]) {
      await rerender(workspace(view));
      expect(document.body).not.toHaveTextContent(/合计|成本.xlsx|成果|确认整批/);
    }
  });

  it.each([
    'checking',
    'submitting',
    'adjusting',
    'conflict',
    'expired',
    'cancelled',
    'rejected',
    'unchanged',
    'blocked',
    'emptyReview',
  ] as const)('does not imply publication in %s', async (state) => {
    await mount(workspace({ ...personal, panel: { tab: 'review', state } }));
    expect(screen.getByText(labels[state])).toBeVisible();
    expect(screen.queryByRole('button', { name: labels.approve })).not.toBeInTheDocument();
    expect(screen.queryByText(labels.published)).not.toBeInTheDocument();
  });

  it.each([{ kind: 'project' }, { kind: 'folder', path: '输入' }, history.scope] as const)(
    'previews $kind recovery before requesting a new version',
    async (scope) => {
      const onPreview = jest.fn();
      const onDecision = jest.fn();
      const panel = { ...history, scope, checkpoints: [{ ...history.checkpoints[0], onPreview }] };
      const { rerender } = await mount(workspace({ ...personal, panel }));
      fireEvent.click(button('查看恢复影响 R11'));
      expect(onPreview).toHaveBeenCalledTimes(1);
      expect(onDecision).not.toHaveBeenCalled();
      await rerender(
        workspace({
          ...personal,
          panel: {
            ...proposal,
            kind: 'restore',
            source: 'R11',
            scope,
            onDecision,
            changes: scope.kind === 'project' ? proposal.changes : [proposal.changes[1]],
          },
        }),
      );
      expect(screen.getByText(labels.restoreImpact)).toBeVisible();
      expect(screen.getByText(/当前基线 R12/)).toHaveTextContent('历史 +8 MiB');
      fireEvent.click(button(labels.restore));
      expect(onDecision).toHaveBeenCalledWith('A', 'restore');
      await rerender(
        workspace({
          ...personal,
          panel: { tab: 'review', state: 'published', version: 'R13' },
          head: 'R13',
        }),
      );
      expect(screen.getByRole('status')).toHaveTextContent('已发布 R13');
      expect(screen.queryByText(labels.original)).not.toBeInTheDocument();
    },
  );
});

const checkbox = (name: string) => screen.getByRole('checkbox', { name });
const tab = (name: string) => screen.getByRole('tab', { name });
const row = (name: string) => within(screen.getByRole('group', { name }));
const file: Extract<Entry, { kind: 'file' }> = {
  kind: 'file',
  id: 'a',
  name: '原件.xlsx',
  origin: 'input',
  version: 'F2',
  size: '8 MiB',
  modifiedBy: '甲',
  preview: '受控内容',
  usable: true,
  operations: ['move', 'copy', 'delete'],
};

describe('Directory selection', () => {
  it('uses only visible matches for select all, keeps picked versions across filters and never defaults to all', async () => {
    const onUse = jest.fn();
    const user = userEvent.setup();
    await mount(<Example onUse={onUse} />);
    await user.click(button('输入'));
    await user.click(button(labels.input));
    await user.click(checkbox(labels.selectVisible));
    await user.click(button(labels.reference));
    expect(screen.getByText('已选 2')).toBeVisible();
    expect(checkbox(labels.selectVisible)).not.toBeChecked();
    await user.click(button(labels.exclusive));
    await user.click(button(labels.focus));
    const files = [
      expect.objectContaining({ id: 'cost', version: 'F2', origin: 'input' }),
      expect.objectContaining({ id: 'rates', version: 'F4', origin: 'input' }),
    ];
    expect(onUse.mock.calls).toEqual([
      [files, 'exclusive'],
      [files, 'focus'],
    ]);
    await user.click(checkbox(labels.selectVisible));
    expect(button(labels.exclusive)).toBeDisabled();
    expect(button('预览 删除')).toBeDisabled();
    await user.click(button('全部清除'));
    expect(screen.queryByText(labels.exclusive)).not.toBeInTheDocument();
    expect(onUse).toHaveBeenCalledTimes(2);
  });

  it('allows only operations shared by every pick, even for filtered-out folders', async () => {
    const user = userEvent.setup();
    const onPreview = jest.fn();
    const folder: Entry = {
      kind: 'folder',
      id: 'f',
      name: '已核验目录',
      operations: ['move'],
      onOpen: jest.fn(),
    };
    const panel: Directory = {
      ...directory,
      entries: [file, folder],
      management: { targets: [{ id: 'to', path: '目标' }], onPreview },
    };
    await mount(workspace({ ...personal, panel }));
    await user.click(checkbox(labels.selectVisible));
    await user.click(button(labels.input));
    await user.click(screen.getByRole('combobox', { name: labels.destination }));
    await user.click(await screen.findByRole('option', { name: '目标' }));
    expect(screen.getByText(labels.mixed)).toBeVisible();
    expect(button('预览 复制')).toBeDisabled();
    expect(button('预览 删除')).toBeDisabled();
    await user.click(button('预览 移动'));
    expect(onPreview.mock.calls).toEqual([
      [{ operation: 'move', target: 'to', entries: [file, folder] }],
    ]);
  });

  it('never infers directory permissions or a target from a partial list', async () => {
    const onPreview = jest.fn();
    const user = userEvent.setup();
    const panel: Directory = {
      ...directory,
      entries: [file, directory.entries[0]],
      onMore: jest.fn(),
      management: { targets: [], onPreview },
    };
    await mount(workspace({ ...personal, panel }));
    await user.click(checkbox(labels.selectVisible));
    expect(button('预览 删除')).toBeDisabled();
    await user.click(checkbox('选择 输入'));
    expect(button('预览 移动')).toBeDisabled();
    expect(button('预览 复制')).toBeDisabled();
    expect(onPreview).not.toHaveBeenCalled();
    await user.click(button('预览 删除'));
    expect(onPreview.mock.calls).toEqual([[{ operation: 'delete', entries: [file] }]]);
  });

  it('clears previews, searches and picks on same-name replacement, rights changes and archive', async () => {
    const user = userEvent.setup();
    const panel: Directory = { ...directory, entries: [file], onUse: jest.fn() };
    const { rerender } = await mount(workspace({ ...personal, panel }));
    for (const next of [
      { ...personal, panel: { ...panel, entries: [{ ...file, version: 'F3' }] } },
      { ...personal, panel: { ...panel, entries: [{ ...file, id: 'replacement' }] } },
      { ...personal, panel: { ...panel, entries: [{ ...file, origin: 'reference' as const }] } },
      { ...personal, panel: { ...panel, entries: [{ ...file, usable: false }] } },
      { ...personal, panel, archived: true },
      { ...personal, panel, head: 'R13' },
    ]) {
      await user.type(screen.getByRole('searchbox'), '原件');
      await user.click(checkbox('选择 原件.xlsx'));
      await user.click(button('预览'));
      expect(screen.getByText('受控内容')).toBeVisible();
      await rerender(workspace(next));
      expect(screen.getByRole('searchbox')).toHaveValue('');
      expect(screen.queryByText('受控内容')).not.toBeInTheDocument();
      expect(screen.queryByText(labels.exclusive)).not.toBeInTheDocument();
      await rerender(workspace({ ...personal, panel }));
      expect(checkbox('选择 原件.xlsx')).not.toBeChecked();
    }
  });

  it('supports escape at both preview controls and removes content before a delayed project switch', async () => {
    const user = userEvent.setup();
    const onSwitch = jest.fn();
    const { rerender } = await mount(
      workspace({ ...personal, onSwitch, panel: { ...directory, entries: [file] } }),
    );
    const trigger = button('预览');
    await user.click(trigger);
    await user.keyboard('{Escape}');
    expect(screen.queryByText('受控内容')).not.toBeInTheDocument();
    await user.click(trigger);
    await user.tab();
    expect(button('关闭')).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    await user.click(screen.getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: /审计复核/ }));
    expect(onSwitch).toHaveBeenCalledWith('Q');
    expect(document.body).not.toHaveTextContent(/受控内容|原件|财务月结/);
    await rerender(workspace({ state: 'revoked' }));
    await rerender(workspace(personal, 'Q:1'));
    expect(document.body).not.toHaveTextContent(/财务月结|成本/);
  });
});

describe('Complete review and history', () => {
  it('keeps risks and old paths searchable, then requires all 154 changes before confirming', async () => {
    const user = userEvent.setup();
    const onDecision = jest.fn();
    await mount(workspace({ ...personal, panel: { ...largeBatch, onDecision } }));
    expect(button(labels.approve)).toBeDisabled();
    await user.click(button(labels.risk));
    expect(screen.getByText('2 / 154')).toBeVisible();
    expect(screen.getByText('删除 1')).toBeVisible();
    expect(screen.getByText('涉及原始资料 1')).toBeVisible();
    await user.click(button('重置'));
    await user.type(screen.getByRole('searchbox'), '脚本/');
    expect(screen.getByText('分析/汇总.py')).toBeVisible();
    expect(button(labels.approve)).toBeDisabled();
    await user.type(screen.getByRole('searchbox'), 'missing');
    expect(screen.getByText('未找到结果')).toBeVisible();
    expect(button(labels.approve)).toBeDisabled();
    await user.click(button('重置'));
    await user.click(button('展开全部变更 (30 / 154)'));
    expect(screen.getByText('成果/汇总-149.txt')).toBeVisible();
    await user.click(button(labels.approve));
    expect(onDecision.mock.calls).toEqual([['large', 'approve']]);
  });

  it.each(['failed', 'conflict', 'expired', 'blocked', 'cancelled'] as const)(
    'retires the old preview on %s and rejects its late return',
    async (state) => {
      const view = { ...personal, panel: proposal };
      const { rerender } = await mount(workspace(view));
      await rerender(workspace({ ...personal, panel: { tab: 'review', state } }));
      expect(screen.getByText(labels[state])).toBeVisible();
      expect(document.body).not.toHaveTextContent(/合计|已发布/);
      await rerender(workspace(view));
      expect(document.body).not.toHaveTextContent(/合计|确认整批|已发布/);
    },
  );

  it('never displays partial diffs or a publication that does not match HEAD', async () => {
    const { rerender } = await mount(
      workspace({ ...personal, panel: { ...proposal, complete: false } }),
    );
    expect(document.body).not.toHaveTextContent(/合计|原始资料|删除|成果|调整/);
    expect(screen.getByRole('alert')).toHaveTextContent(labels.blocked);
    await rerender(
      workspace({ ...personal, panel: { tab: 'review', state: 'published', version: 'R99' } }),
    );
    expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
    expect(document.body).not.toHaveTextContent(/已发布|R99/);
  });

  it('keeps the same batch locked across tabs but permits a different project with the same batch label', async () => {
    const onDecision = jest.fn();
    const view = { ...personal, panel: { ...proposal, onDecision } };
    const { rerender } = await mount(workspace(view));
    fireEvent.click(button(labels.approve));
    await rerender(workspace(personal));
    await rerender(workspace(view));
    expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
    await rerender(
      workspace(
        { ...view, project: personal.alternatives[0], alternatives: [], revision: 'Q:1' },
        'Q:1',
      ),
    );
    fireEvent.click(button(labels.reject));
    expect(onDecision.mock.calls).toEqual([
      ['A', 'approve'],
      ['A', 'reject'],
    ]);
  });

  it('clears pending previews, selected paths and expanded popovers when access disappears', async () => {
    const user = userEvent.setup();
    const { rerender } = await mount(workspace({ ...personal, panel: proposal }));
    await user.type(screen.getByRole('searchbox'), '脚本');
    await user.click(screen.getByRole('combobox'));
    await rerender(workspace({ state: 'revoked' }));
    expect(document.body).not.toHaveTextContent(/脚本|成果|财务|核算助手/);
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    await rerender(workspace({ ...personal, panel: proposal }));
    expect(screen.queryByText(labels.approve)).not.toBeInTheDocument();
    await rerender(workspace({ ...personal, panel: { ...proposal, batch: 'new' } }));
    expect(screen.getByRole('searchbox')).toHaveValue('');
  });

  it('previews a batch, cancels without changing files, and never treats a new request as published', async () => {
    const user = userEvent.setup();
    await mount(<Example />);
    await user.click(button('输入'));
    await user.click(button(labels.input));
    await user.click(checkbox(labels.selectVisible));
    await user.click(screen.getByRole('combobox', { name: labels.destination }));
    await user.click(await screen.findByRole('option', { name: '分析' }));
    await user.click(button('预览 复制'));
    expect(screen.getByText('分析/成本.xlsx')).toBeVisible();
    expect(screen.getByText('分析/单价.csv')).toBeVisible();
    await user.click(button('取消'));
    expect(checkbox('选择 成本.xlsx')).not.toBeChecked();
    await user.click(checkbox('选择 成本.xlsx'));
    await user.click(button('预览 删除'));
    expect(screen.getByText('删除 1')).toBeVisible();
    await user.dblClick(button(labels.apply));
    expect(screen.getByText(labels.checking)).toBeVisible();
    await user.click(button(labels.archive));
    await user.click(button(labels.unarchive));
    await user.click(tab(labels.files));
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await user.click(tab(labels.review));
    expect(document.body).not.toHaveTextContent(/已发布|确认整批|成本.xlsx/);
    expect(screen.getByText(labels.checking)).toBeVisible();
  });

  it('returns to the original scope and checkpoint after navigating away from a restore preview', async () => {
    const user = userEvent.setup();
    await mount(<Example />);
    await user.click(button('输入'));
    await user.click(row('成本.xlsx').getByRole('button', { name: labels.history }));
    expect(screen.getByText(labels.current)).toBeVisible();
    expect(screen.getByText(labels.expiredVersion)).toBeVisible();
    await user.click(button('查看恢复影响 R11'));
    expect(screen.getAllByText('输入/成本.xlsx')).toHaveLength(2);
    expect(screen.queryByText('输入/单价.csv')).not.toBeInTheDocument();
    await user.click(tab(labels.files));
    await user.click(row('单价.csv').getByRole('button', { name: labels.history }));
    await user.click(tab(labels.review));
    await user.click(button(labels.cancel));
    expect(screen.getByText('输入/成本.xlsx')).toBeVisible();
    expect(screen.queryByText('输入/单价.csv')).not.toBeInTheDocument();
    expect(button('查看恢复影响 R11')).toHaveFocus();
  });
});

describe('Projection and restore boundaries', () => {
  it('ignores late error and empty actions without retiring the current preview on transient loading', async () => {
    const view = { ...personal, panel: proposal };
    const action = jest.fn();
    const { rerender } = await mount(workspace(view));
    for (const old of [
      { state: 'empty' as const, revision: 'old', onCreate: action },
      { state: 'error' as const, revision: 'old', onRetry: action },
      { ...view, revision: 'old' },
      { state: 'loading' as const },
    ]) {
      await rerender(workspace(old));
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(/合计|财务月结/);
      await rerender(workspace(view));
      expect(button(labels.approve)).toBeEnabled();
    }
    expect(action).not.toHaveBeenCalled();
  });

  it.each([
    { kind: 'deleted', path: '成果/越界.txt' },
    { kind: 'modified', path: '输入副本/越界.txt' },
    { kind: 'added', path: '输入/../越界.txt' },
    { kind: 'moved', from: '成果/越界.txt', path: '输入/报表.txt' },
    { kind: 'moved', from: '输入/报表.txt', path: '成果/越界.txt' },
  ] as const)('blocks all of a folder restore containing $kind $path', async (change) => {
    const onDecision = jest.fn();
    await mount(
      workspace({
        ...personal,
        panel: {
          ...proposal,
          kind: 'restore',
          source: 'R11',
          scope: { kind: 'folder', path: '输入' },
          changes: [proposal.changes[1], { ...change, id: 'z', comparison: '越界信息' }],
          onDecision,
        },
      }),
    );
    expect(screen.getByRole('alert')).toHaveTextContent(labels.blocked);
    expect(document.body).not.toHaveTextContent(/越界|报表|成本.xlsx|汇总|R11|确认恢复/);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it('blocks a sibling in a file restore and allows a move wholly inside a folder', async () => {
    const onDecision = jest.fn();
    const panel = {
      ...proposal,
      kind: 'restore' as const,
      source: 'R11',
      scope: history.scope,
      onDecision,
      changes: [
        proposal.changes[1],
        {
          kind: 'moved' as const,
          id: 'z',
          from: '输入/原件.txt',
          path: '输入/报表.txt',
          comparison: '移回',
        },
      ],
    };
    const { rerender } = await mount(workspace({ ...personal, panel }));
    expect(screen.getByRole('alert')).toHaveTextContent(labels.blocked);
    expect(document.body).not.toHaveTextContent(/原件|报表|成本.xlsx|确认恢复/);
    await rerender(
      workspace({
        ...personal,
        panel: { ...panel, batch: 'next', scope: { kind: 'folder', path: '输入' } },
      }),
    );
    expect(screen.getByText('输入/原件.txt')).toBeVisible();
    fireEvent.click(button(labels.restore));
    expect(onDecision.mock.calls).toEqual([['next', 'restore']]);
  });

  it('keeps a move that leaves a single-file scope in the fixture and blocks it', async () => {
    const user = userEvent.setup();
    await mount(<Example />);
    await user.click(button('成果'));
    await user.click(row('旧报表.txt').getByRole('button', { name: labels.history }));
    await user.click(button('查看恢复影响 R11'));
    expect(screen.getByRole('alert')).toHaveTextContent(labels.blocked);
    expect(document.body).not.toHaveTextContent(/旧报表|汇总.txt|确认恢复/);
  });
});

describe('Replacing a live workspace', () => {
  it('allows a fresh batch only after archive, HEAD conflict or reissue', async () => {
    const view = { ...personal, panel: proposal };
    const { rerender } = await mount(workspace(view));
    await rerender(workspace({ ...view, archived: true }));
    await rerender(workspace(view));
    expect(screen.getByRole('alert')).toHaveTextContent(labels.blocked);
    const next = { ...view, panel: { ...proposal, batch: 'B' } };
    await rerender(workspace(next));
    expect(button(labels.approve)).toBeEnabled();
    await rerender(workspace({ ...next, head: 'R13' }));
    expect(screen.getByRole('alert')).toHaveTextContent(labels.conflict);
    await rerender(workspace(next));
    expect(screen.getByRole('alert')).toHaveTextContent(labels.blocked);
    await rerender(workspace({ ...view, panel: { ...proposal, batch: 'C' } }));
    expect(button(labels.approve)).toBeEnabled();
    await rerender(workspace(view));
    expect(screen.getByRole('alert')).toHaveTextContent(labels.blocked);
  });

  it('restores directory and selection focus while letting external controls keep focus', async () => {
    const user = userEvent.setup();
    const outside = 'Outside';
    const adjacent = (view: WorkspaceView) => (
      <>
        {workspace(view)}
        <button type="button">{outside}</button>
      </>
    );
    const { rerender } = await mount(<Example />);
    await user.click(button('输入'));
    expect(screen.getByText('输入', { selector: 'strong bdi' }).parentElement).toHaveFocus();
    await user.click(checkbox('选择 成本.xlsx'));
    await user.click(button('全部清除'));
    expect(checkbox(labels.selectVisible)).toHaveFocus();
    await rerender(adjacent(personal));
    await user.click(button(outside));
    await rerender(adjacent({ state: 'revoked' }));
    expect(button(outside)).toHaveFocus();
  });

  it('respects independent history availability even when a callback is supplied', async () => {
    const onPreview = jest.fn();
    const checkpoints = [
      { ...history.checkpoints[0], version: 'R12', onPreview },
      { ...history.checkpoints[0], unavailable: 'blocked' as const, onPreview },
      {
        ...history.checkpoints[0],
        version: 'R10',
        unavailable: 'expiredVersion' as const,
        onPreview,
      },
    ];
    await mount(workspace({ ...personal, panel: { ...history, checkpoints } }));
    expect(screen.queryByRole('button', { name: /查看恢复影响/ })).not.toBeInTheDocument();
    expect(screen.getByText(labels.expiredVersion)).toBeVisible();
    expect(onPreview).not.toHaveBeenCalled();
  });
});

it('offers the expanded directory tree on the very next keyboard tab', async () => {
  const user = userEvent.setup();
  await mount(<Example />);
  const tree = screen.getByRole('navigation', { name: labels.tree });
  button(labels.tree).focus();
  await user.keyboard('{Enter}{Tab}');
  expect(within(tree).getByRole('button', { name: '输入' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByText('成本.xlsx')).toBeVisible();
});
