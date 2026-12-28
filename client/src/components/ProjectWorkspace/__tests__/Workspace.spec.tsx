import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { WorkspaceView } from '../types';
import { directory, history, labels, personal, proposal } from '../examples';
import { changeLanguageSafely } from '~/locales/i18n';
import Workspace from '../Workspace';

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
    await rerender(workspace({ state: 'error', onRetry }));
    fireEvent.click(button('重试'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await rerender(workspace({ state: 'empty', onCreate }));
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
          panel: { ...proposal, kind: 'restore', source: 'R11', scope, onDecision },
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
