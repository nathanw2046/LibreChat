import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { changeLanguageSafely } from '~/locales/i18n';
import Personal from '../Personal';

type Props = ComponentProps<typeof Personal>;
const labels = {
  personal: '个人项目',
  archived: '已归档，只读',
  revoked: '无法访问项目',
  version: '版本',
  emptyFolder: '还没有资料',
  exclusive: '仅使用本次勾选资料',
  selected: '已选',
  noSelection: '未勾选资料，本次不会读取项目文件。',
  unavailable: '当前没有可用的选材范围，请重新核对。',
  add: '加入项目',
  confirmAdd: '确认加入项目',
  formats: '仅支持单个 UTF-8 文本文件（.txt）或 CSV（.csv）。',
  invalid: '请选择单个 .txt 或 .csv 文件。',
  remaining: '剩余空间',
  slots: '剩余文件数',
  limit: '单个文件上限',
  full: '可用额度不足，请核对文件大小与剩余空间。',
  duplicate: '已存在同名文件，请改名后重新选择。',
  checking: '正在核对保存结果',
  failed: '未能保存，请重新选择。',
};
const expected = { project: 'P', conversation: 'chat-1', revision: 'view-1' };
const button = (name: string) => screen.getByRole('button', { name });
const picker = () => screen.getByLabelText('选择文件');
const pick = (...files: File[]) => fireEvent.change(picker(), { target: { files } });
const csv = new File(['a,b'], '费用.csv');

function setup() {
  const onAdd = jest.fn();
  const onDownload = jest.fn();
  const original = { id: 'f1', name: '预算.txt', version: 'v7', size: '4 B', onDownload };
  const view = {
    state: 'ready' as const,
    revision: expected.revision,
    conversation: expected.conversation,
    archived: false,
    project: { mode: 'personal' as const, id: 'P', name: '月结' },
    quota: { remainingBytes: 100, remainingFiles: 4, fileLimit: 10 },
    files: [original],
    onAdd,
    saveRevision: 0,
  };
  const element = (value: Props['view'], scope = expected, turn?: Props['turn']) => (
    <Personal view={value} expected={scope} labels={labels} turn={turn} />
  );
  const result = render(element(view));
  return {
    ...result,
    onAdd,
    onDownload,
    view,
    original,
    show: (value: Props['view'], scope = expected, turn?: Props['turn']) =>
      result.rerender(element(value, scope, turn)),
  };
}

beforeAll(async () => {
  await changeLanguageSafely('zh-Hans');
});

describe('Personal project selection for one question', () => {
  const first = { id: 'f1', version: 'v7' };
  const second = { id: 'f2', version: 'v3' };
  const checkbox = (name: RegExp) => screen.getByRole('checkbox', { name });

  function materials() {
    const { view, original, show, onAdd, onDownload } = setup();
    const files = [
      { ...original, usable: true },
      { ...second, name: '排产.csv', size: '2 B', usable: true },
      { ...original, id: 'restricted', name: '受限.txt', usable: false },
      { ...original, id: 'unknown', name: '未知.txt' },
    ];
    const turn = { scope: expected, selected: [first], onChange: jest.fn() };
    return { view: { ...view, files }, turn, show, onAdd, onDownload };
  }

  it('requires both host and per-file permission, starting with no implicit material', () => {
    const { view, show, turn } = materials();
    show(view);
    expect(screen.queryByRole('checkbox')).toBeNull();
    show(view, expected, { ...turn, selected: [] });
    expect(screen.getByText(labels.noSelection)).toBeVisible();
    expect(screen.getByText(/仅使用本次勾选资料/)).toHaveTextContent('已选 0');
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    expect(screen.queryByRole('checkbox', { checked: true })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: /受限|未知/ })).toBeNull();
    expect(turn.onChange).not.toHaveBeenCalled();
  });

  it('only requests exact exclusive versions and waits for the host to reflect each change', async () => {
    const user = userEvent.setup();
    const { view, show, turn, onAdd, onDownload } = materials();
    show(view, expected, { ...turn, selected: [] });
    await user.click(checkbox(/预算.txt v7/));
    expect(checkbox(/预算.txt v7/)).not.toBeChecked();
    show(view, expected, turn);
    expect(checkbox(/预算.txt v7/)).toBeChecked();
    expect(screen.queryByText(labels.noSelection)).toBeNull();
    checkbox(/排产.csv v3/).focus();
    await user.keyboard('[Space]');
    show(view, expected, { ...turn, selected: [first, second] });
    expect(screen.getByText(/仅使用本次勾选资料/)).toHaveTextContent('已选 2');
    await user.click(checkbox(/预算.txt v7/));
    show(view, expected, { ...turn, selected: [second] });
    await user.click(checkbox(/排产.csv v3/));
    expect(turn.onChange.mock.calls).toEqual([
      [[first], 'exclusive'],
      [[first, second], 'exclusive'],
      [[second], 'exclusive'],
      [[], 'exclusive'],
    ]);
    expect(onAdd).not.toHaveBeenCalled();
    expect(onDownload).not.toHaveBeenCalled();
  });

  it.each([
    { version: 'v8' },
    { id: 'replacement' },
    { usable: false },
    { usable: undefined },
    { id: 'f2' },
  ])('withdraws the entire selection on a same-name replacement or access change %p', (change) => {
    const { view, show, turn } = materials();
    const both = { ...turn, selected: [first, second] };
    show(view, expected, both);
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(2);
    const [original, ...rest] = view.files;
    show({ ...view, files: [{ ...original, ...change }, ...rest] }, expected, both);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText(labels.unavailable)).toBeVisible();
    expect(turn.onChange).not.toHaveBeenCalled();
  });

  it('does not silently drop vanished or duplicate references or select archived material', () => {
    const { view, show, turn } = materials();
    show({ ...view, files: view.files.slice(1) }, expected, { ...turn, selected: [first, second] });
    expect(screen.queryByRole('checkbox')).toBeNull();
    show(view, expected, { ...turn, selected: [first, first] });
    expect(screen.queryByRole('checkbox')).toBeNull();
    show({ ...view, archived: true }, expected, turn);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(button('下载 预算.txt v7')).toBeVisible();
    show({ state: 'revoked' }, expected, turn);
    expect(document.body).not.toHaveTextContent(/预算|月结|排产|已选/);
    expect(turn.onChange).not.toHaveBeenCalled();
  });

  it.each([{ project: 'Q' }, { conversation: 'chat-2' }, { revision: 'next-question' }])(
    'blocks previous picks and late responses across %p even for identical files',
    (change) => {
      const { view, show, turn } = materials();
      const next = { ...expected, ...change };
      const updated = {
        ...view,
        project: { ...view.project, id: next.project },
        conversation: next.conversation,
        revision: next.revision,
      };
      show(view, expected, turn);
      expect(checkbox(/预算.txt v7/)).toBeChecked();
      show(updated, next, turn);
      expect(screen.queryByRole('checkbox')).toBeNull();
      show(view, next, turn);
      expect(document.body).not.toHaveTextContent(/预算|月结|排产|已选/);
      show(updated, next, { ...turn, scope: next, selected: [] });
      expect(screen.queryByRole('checkbox', { checked: true })).toBeNull();
      expect(screen.getByText(labels.noSelection)).toBeVisible();
      expect(turn.onChange).not.toHaveBeenCalled();
    },
  );
});

afterAll(async () => {
  await changeLanguageSafely('en');
});

describe('Personal project originals', () => {
  it('identifies the destination and limits before choosing, cancels and confirms the exact File once', async () => {
    const user = userEvent.setup();
    const { view, show, onAdd } = setup();
    expect(screen.getByRole('heading', { name: '月结' })).toBeVisible();
    expect(screen.getByText(labels.formats)).toBeVisible();
    expect(screen.getByText(/剩余空间/)).toHaveTextContent(
      '100 B · 剩余文件数 4 · 单个文件上限 10 B',
    );
    expect(picker()).not.toHaveAttribute('multiple');
    expect(picker()).toHaveAttribute('accept', '.txt,.csv');
    const open = jest.spyOn(picker(), 'click');
    await user.click(button(labels.add));
    expect(open).toHaveBeenCalledTimes(1);
    open.mockRestore();
    await user.upload(picker(), csv);
    expect(screen.getByRole('group', { name: labels.confirmAdd })).toHaveTextContent(
      '费用.csv · 3 B',
    );
    await user.click(button('取消'));
    expect(button(labels.add)).toHaveFocus();
    expect(screen.queryByText(csv.name)).toBeNull();
    await user.upload(picker(), csv);
    expect(onAdd).not.toHaveBeenCalled();
    const confirm = button(labels.confirmAdd);
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(onAdd.mock.calls[0][0]).toBe(csv);
    expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
    expect(screen.queryByText('保存成功！')).toBeNull();
    show({ ...view, save: 'saving' });
    expect(screen.getByRole('status')).toHaveTextContent('保存中');
    show({ ...view, saveRevision: 1, save: 'saved' });
    expect(screen.getByRole('status')).toHaveTextContent('保存成功');
  });

  it('cancels a selection by keyboard and restores focus to the picker button', async () => {
    const user = userEvent.setup();
    const { onAdd } = setup();
    pick(csv);
    button('取消').focus();
    await user.keyboard('{Escape}');
    expect(button(labels.add)).toHaveFocus();
    expect(screen.queryByText(csv.name)).toBeNull();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it.each([
    ['invalid', new File(['x'], '费用.csv.exe')],
    ['invalid', new File(['x'], '目录/费用.txt')],
    ['invalid', new File(['x'], '资料.pdf')],
    ['duplicate', new File(['x'], '预算.txt')],
    ['full', new File(['12345678901'], '记录.txt')],
  ] as const)('blocks %s before sending', (problem, file) => {
    const { onAdd } = setup();
    pick(file);
    expect(screen.getByText(labels[problem])).toBeVisible();
    expect(button(labels.confirmAdd)).toBeDisabled();
    fireEvent.click(button(labels.confirmAdd));
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('rejects multiple selections, canonical duplicates and a late collision', () => {
    const { original, view, show, onAdd } = setup();
    pick(csv, new File(['x'], 'note.txt'));
    expect(screen.getByText(labels.invalid)).toBeVisible();
    expect(screen.queryByText(labels.confirmAdd)).toBeNull();
    show({ ...view, files: [{ ...original, name: 'café.txt' }] });
    pick(new File(['x'], 'cafe\u0301.txt'));
    expect(screen.getByText(labels.duplicate)).toBeVisible();
    pick(csv);
    expect(button(labels.confirmAdd)).toBeEnabled();
    show({ ...view, files: [{ ...original, name: csv.name }] });
    expect(button(labels.confirmAdd)).toBeDisabled();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('rechecks remaining bytes and file slots without disabling access to the original', () => {
    const { view, show, onAdd, onDownload } = setup();
    pick(csv);
    show({ ...view, quota: { ...view.quota, remainingBytes: 2 } });
    expect(button(labels.confirmAdd)).toBeDisabled();
    show({ ...view, quota: { ...view.quota, remainingBytes: 3 } });
    expect(button(labels.confirmAdd)).toBeEnabled();
    show({ ...view, quota: { ...view.quota, remainingFiles: 0 } });
    expect(screen.queryByText(labels.add)).toBeNull();
    expect(screen.getByText(labels.full)).toBeVisible();
    fireEvent.click(button('下载 预算.txt v7'));
    expect(onDownload).toHaveBeenCalledWith('f1', 'v7');
    show(view);
    expect(screen.queryByText(csv.name)).toBeNull();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('shows the save receipt even when saving consumes the last slot', () => {
    const { view, show } = setup();
    pick(csv);
    fireEvent.click(button(labels.confirmAdd));
    show({ ...view, saveRevision: 1, save: 'saved', quota: { ...view.quota, remainingFiles: 0 } });
    expect(screen.getByRole('status')).toHaveTextContent('保存成功');
    expect(screen.getByText(labels.full)).toBeVisible();
    expect(screen.getByText(/剩余文件数 0/)).toBeVisible();
    expect(screen.queryByText(labels.add)).toBeNull();
  });

  it('requests the current exact version on every download and never offers missing rights', () => {
    const { view, original, show, onDownload } = setup();
    fireEvent.click(button('下载 预算.txt v7'));
    show({ ...view, archived: true, files: [{ ...original, version: 'v8' }] });
    expect(screen.queryByText(labels.add)).toBeNull();
    fireEvent.click(button('下载 预算.txt v8'));
    expect(onDownload.mock.calls).toEqual([
      ['f1', 'v7'],
      ['f1', 'v8'],
    ]);
    show({ ...view, onAdd: undefined, files: [{ ...original, onDownload: undefined }] });
    expect(screen.queryByRole('button')).toBeNull();
    show({ ...view, onAdd: undefined, files: [{ ...original, version: ' ' }] });
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('a')).toBeNull();
  });

  it.each([{ project: 'Q' }, { conversation: 'chat-2' }, { revision: 'new-grant' }])(
    'discards drafts and late results across %p',
    (change) => {
      const { view, show, onAdd } = setup();
      pick(csv);
      const next = { ...expected, ...change };
      show(
        {
          ...view,
          project: { ...view.project, id: next.project },
          conversation: next.conversation,
          revision: next.revision,
        },
        next,
      );
      expect(screen.queryByText(csv.name)).toBeNull();
      show({ ...view, saveRevision: 1, save: 'saved' }, next);
      expect(screen.getByRole('alert')).toHaveTextContent(labels.revoked);
      expect(document.body).not.toHaveTextContent(/预算|月结|费用|保存成功/);
      expect(onAdd).not.toHaveBeenCalled();
    },
  );

  it('drops in-flight results on revocation and ignores them after a new grant', () => {
    const { view, show } = setup();
    pick(csv);
    fireEvent.click(button(labels.confirmAdd));
    expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
    show({ state: 'revoked' });
    expect(document.body).not.toHaveTextContent(/预算|月结|费用|正在核对/);
    const next = { ...expected, revision: 'view-2' };
    show({ ...view, saveRevision: 1, save: 'saved' }, next);
    expect(document.body).not.toHaveTextContent(/预算|月结|费用|保存成功/);
    show({ ...view, revision: next.revision }, next);
    expect(button(labels.add)).toBeEnabled();
    expect(screen.queryByText(csv.name)).toBeNull();
  });

  it('withdraws an open confirmation on archive, loss of rights or a disabled project', () => {
    const { view, show, container } = setup();
    pick(csv);
    show({ ...view, archived: true });
    show(view);
    expect(screen.queryByText(csv.name)).toBeNull();
    pick(csv);
    show({ ...view, onAdd: undefined });
    show(view);
    expect(screen.queryByText(csv.name)).toBeNull();
    show({ state: 'revoked' });
    expect(document.body).not.toHaveTextContent(/预算|月结|费用/);
    show({ ...view, project: { ...view.project, mode: 'dedicated', employee: '员工' } });
    expect(screen.getByRole('alert')).toHaveTextContent(labels.revoked);
    show({ state: 'disabled' });
    expect(container).toBeEmptyDOMElement();
  });

  it.each(['failed', 'duplicate'] as const)(
    'releases the pending state only for a new receipt even on consecutive %s results',
    (save) => {
      const { view, show, onAdd } = setup();
      for (const saveRevision of [1, 2]) {
        pick(csv);
        fireEvent.click(button(labels.confirmAdd));
        if (saveRevision === 2) {
          show({ ...view, save, saveRevision: 1 });
        }
        expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
        show({ ...view, save, saveRevision });
        expect(screen.getByText(labels[save])).toBeVisible();
        expect(button(labels.add)).toBeEnabled();
      }
      expect(onAdd).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['loading', 'stale', 'archive', 'older receipt'] as const)(
    'keeps the submission locked after %s in the same scope',
    (transition) => {
      const { view, show, onAdd } = setup();
      const current = { ...view, saveRevision: 2 };
      show(current);
      pick(csv);
      fireEvent.click(button(labels.confirmAdd));
      if (transition === 'loading') {
        show({ state: 'loading' });
      } else if (transition === 'stale') {
        show({ ...current, revision: 'older-view', saveRevision: 3, save: 'saved' });
      } else if (transition === 'archive') {
        show({ ...current, archived: true });
      } else {
        show({ ...view, saveRevision: 1, save: 'failed' });
        expect(screen.queryByText(labels.add)).toBeNull();
      }
      show(current);
      expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
      expect(screen.queryByText(labels.add)).toBeNull();
      expect(onAdd).toHaveBeenCalledTimes(1);
      show({ ...current, saveRevision: 3, save: 'failed' });
      expect(button(labels.add)).toBeEnabled();
    },
  );

  it('keeps an unconfirmed submission locked across quota and action changes', () => {
    const { view, show, onAdd } = setup();
    pick(csv);
    fireEvent.click(button(labels.confirmAdd));
    show({ ...view, quota: { ...view.quota, remainingFiles: 0 } });
    show({ ...view, onAdd: undefined });
    show(view);
    expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
    expect(screen.queryByText(labels.add)).toBeNull();
    expect(onAdd).toHaveBeenCalledTimes(1);
    show({ ...view, saveRevision: 1, save: 'failed' });
    expect(button(labels.add)).toBeEnabled();
  });

  it('allows a new choice after a failed save and keeps unpublished files out of the list', () => {
    const { view, show, onAdd } = setup();
    show({ ...view, files: [] });
    expect(screen.getByText(labels.emptyFolder)).toBeVisible();
    const text = new File(['1234567890'], '原件.TXT');
    pick(text);
    fireEvent.click(button(labels.confirmAdd));
    expect(onAdd).toHaveBeenCalledWith(text);
    show({ ...view, saveRevision: 1, save: 'failed', files: [] });
    expect(screen.getByText(labels.failed)).toBeVisible();
    expect(button(labels.add)).toBeEnabled();
    expect(screen.queryByText(text.name)).toBeNull();
  });
});
