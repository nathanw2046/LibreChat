import userEvent from '@testing-library/user-event';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { OwnerProps } from '../Owner';
import { changeLanguageSafely } from '~/locales/i18n';
import Owner from '../Owner';

type Ready = Extract<OwnerProps['view'], { state: 'ready' }>;
const labels: OwnerProps['labels'] = {
  personal: 'Personal project',
  archived: 'Archived',
  revoked: 'Access unavailable',
  error: 'Unable to complete the request',
  version: 'Version',
  emptyFolder: 'No files yet',
  exclusive: 'Use only selected files',
  selected: 'Selected',
  noSelection: 'No files selected',
  unavailable: 'Selection unavailable',
  add: 'Add a file',
  confirmAdd: 'Confirm file',
  formats: 'UTF-8 text or CSV',
  invalid: 'Unsupported format',
  remaining: 'Available space',
  slots: 'Available files',
  limit: 'File limit',
  full: 'Out of space',
  duplicate: 'Duplicate file',
  checking: 'Checking the receipt',
  failed: 'Upload failed',
};
const scope = { project: 'p', conversation: 'chat-p', revision: 'scope-p' };
const expected = { revision: 'owner-1', current: scope };
const projects = [
  { id: 'p', name: 'Closing' },
  { id: 'q', name: 'Audit' },
];
const button = (name: string) => screen.getByRole('button', { name });
const input = () => screen.getByRole('textbox', { name: 'Project name' });
const open = () => screen.getByRole('combobox');
const file = { id: 'entry', name: 'Expenses.csv', version: 'V7', size: '12 B', usable: true };

function project(): NonNullable<Ready['current']> {
  return {
    state: 'ready',
    project: { ...projects[0], mode: 'personal' },
    conversation: scope.conversation,
    revision: scope.revision,
    archived: false,
    files: [file],
    quota: { remainingBytes: 100, remainingFiles: 2, fileLimit: 100 },
    saveRevision: 0,
  };
}

async function setup(view: OwnerProps['view'], initial: OwnerProps['expected'] = expected) {
  const element = (next: OwnerProps['view'], target: OwnerProps['expected']) => (
    <Owner expected={target} view={next} labels={labels} />
  );
  const root = await act(async () => render(element(view, initial)));
  return {
    user: userEvent.setup(),
    show: (next: OwnerProps['view'], target = initial) =>
      act(async () => root.rerender(element(next, target))),
  };
}

beforeAll(async () => {
  await changeLanguageSafely('en');
});

describe('Personal project entry', () => {
  const ready: Ready = {
    state: 'ready',
    revision: expected.revision,
    projects,
    current: project(),
  };

  it('offers no implicit choice and opens exactly the selected project', async () => {
    const onOpen = jest.fn();
    const view = {
      ...ready,
      current: undefined,
      projects: [{ id: 'p', name: 'Audit' }, projects[1]],
      onOpen,
    };
    const { user } = await setup(view, { revision: view.revision });
    expect(open()).toHaveAccessibleName('Open project');
    expect(onOpen).not.toHaveBeenCalled();
    await user.click(open());
    await user.click(await screen.findByRole('option', { name: 'Audit · 2' }));
    expect(onOpen.mock.calls).toEqual([['q']]);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('status')).toBeVisible();
  });

  it('requires explicit creation, supports Escape and does not submit blanks or double clicks', async () => {
    const onCreate = jest.fn();
    const view = { ...ready, current: undefined, projects: [], onCreate };
    const { user, show } = await setup(view, { revision: view.revision });
    const start = button('New project');
    expect(screen.getByText('No projects yet')).toBeVisible();
    await user.click(start);
    expect(input()).toHaveFocus();
    await user.type(input(), 'Discard{Escape}');
    expect(start).toHaveFocus();
    await user.click(start);
    expect(input()).toHaveValue('');
    await user.type(input(), '  {Enter}');
    expect(button('Create project')).toBeDisabled();
    expect(onCreate).not.toHaveBeenCalled();
    await user.type(input(), ' 月结 ');
    const confirm = button('Create project');
    act(() => {
      confirm.click();
      confirm.click();
    });
    expect(onCreate.mock.calls).toEqual([['月结']]);
    await show({ state: 'loading' });
    await show({ ...view, revision: 'stale' });
    await show(view);
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.body).not.toHaveTextContent(/月结|Closing|Expenses/);
    const completed = { ...expected, revision: 'owner-2' };
    await show({ ...ready, revision: completed.revision }, completed);
    expect(screen.getByText(file.name)).toBeVisible();
  });

  it('counts NFC code points after trimming and never truncates a long name', async () => {
    const onCreate = jest.fn();
    const { user } = await setup({ ...ready, onCreate });
    await user.click(button('New project'));
    const field = input();
    const submit = button('Create project');
    const exact = '💡'.repeat(254) + 'e\u0301';
    fireEvent.change(field, { target: { value: exact + 'a' } });
    expect(field).toHaveAccessibleDescription(/255 characters or fewer.*256 \/ 255/);
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(submit).toBeDisabled();
    fireEvent.submit(field.closest('form')!);
    expect(onCreate).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: '  ' + exact + '  ' } });
    expect(field).toHaveAccessibleDescription('255 / 255');
    expect(field).toHaveAttribute('aria-invalid', 'false');
    await user.click(submit);
    expect(onCreate.mock.calls).toEqual([['💡'.repeat(254) + 'é']]);
  });

  it.each([
    ['\u0000', 'U+0000'],
    ['\u0009', 'U+0009'],
    ['\u200D', 'U+200D'],
    ['\uD800', 'U+D800'],
    ['\uE000', 'U+E000'],
    ['\u0378', 'U+0378'],
  ])('blocks Unicode category C characters in project names %#', async (character, code) => {
    const onCreate = jest.fn();
    const { user } = await setup({ ...ready, onCreate });
    await user.click(button('New project'));
    const field = input();
    fireEvent.change(field, { target: { value: 'Q' + character + '1' } });
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Remove ' + code);
    expect(button('Create project')).toBeDisabled();
    fireEvent.submit(field.closest('form')!);
    expect(onCreate).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: ' 月 ' } });
    await user.click(button('Create project'));
    expect(onCreate.mock.calls).toEqual([['月']]);
  });

  it('retries only the original action once per new authorized error response', async () => {
    const onRetry = jest.fn();
    const onCreate = jest.fn();
    const { user, show } = await setup({ ...ready, onCreate });
    await user.click(button('New project'));
    await user.type(input(), 'New{Enter}');
    for (const revision of ['error-1', 'error-2']) {
      const failure = { state: 'error' as const, revision, onRetry };
      await show(failure, { revision });
      const retry = button('Retry');
      expect(screen.getByRole('alert')).toHaveTextContent(labels.error);
      act(() => {
        retry.click();
        retry.click();
      });
      await show({ state: 'loading' }, { revision });
      await show(failure, { revision });
      expect(screen.queryByRole('button')).toBeNull();
    }
    expect(onRetry.mock.calls).toEqual([[], []]);
    expect(onCreate.mock.calls).toEqual([['New']]);
  });

  it('removes pending file and selection controls before awaiting a switch and rejects late content', async () => {
    const onOpen = jest.fn();
    const onAdd = jest.fn();
    const onChange = jest.fn();
    const onDownload = jest.fn();
    const current = { ...project(), onAdd, files: [{ ...file, onDownload }] };
    const view = { ...ready, current, onOpen, turn: { scope, selected: [file], onChange } };
    const { user, show } = await setup(view);
    expect(screen.getByRole('checkbox')).toBeChecked();
    await user.click(button('Download Expenses.csv V7'));
    expect(onDownload.mock.calls).toEqual([['entry', 'V7']]);
    await user.upload(screen.getByLabelText('Select a file'), new File(['abc'], 'Draft.txt'));
    expect(button(labels.confirmAdd)).toBeEnabled();
    await user.click(open());
    await user.click(await screen.findByRole('option', { name: 'Audit' }));
    expect(onOpen.mock.calls).toEqual([['q']]);
    expect(document.body).not.toHaveTextContent(/Closing|Expenses|Draft|Audit/);
    expect(screen.queryByRole('checkbox')).toBeNull();
    await show(view);
    expect(screen.queryByRole('button')).toBeNull();
    const next = {
      revision: 'owner-2',
      current: { project: 'q', conversation: 'chat-q', revision: 'scope-q' },
    };
    await show(view, next);
    expect(document.body).not.toHaveTextContent(/Closing|Expenses|Draft/);
    await show(
      {
        ...ready,
        revision: next.revision,
        current: {
          ...project(),
          project: { ...projects[1], mode: 'personal' },
          conversation: 'chat-q',
          revision: 'scope-q',
          files: [],
        },
      },
      next,
    );
    expect(screen.getByRole('heading', { name: 'Audit' })).toBeVisible();
    expect(document.body).not.toHaveTextContent(/Closing|Expenses|Draft/);
    expect(onAdd).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('drops an unsubmitted project name when the active conversation changes within the list', async () => {
    const onCreate = jest.fn();
    const { user, show } = await setup({ ...ready, onCreate });
    await user.click(button('New project'));
    await user.type(input(), 'Draft');
    const next = { ...scope, conversation: 'chat-p-2' };
    await show(
      { ...ready, onCreate, current: { ...project(), conversation: next.conversation } },
      { ...expected, current: next },
    );
    expect(screen.queryByRole('textbox')).toBeNull();
    await user.click(button('New project'));
    expect(input()).toHaveValue('');
    expect(onCreate).not.toHaveBeenCalled();
  });

  it('keeps a file submission pending during a transient owner refresh', async () => {
    const onAdd = jest.fn();
    const current = { ...project(), onAdd };
    const view = { ...ready, current };
    const { show } = await setup(view);
    fireEvent.change(screen.getByLabelText('Select a file'), {
      target: { files: [new File(['a'], 'test.txt')] },
    });
    fireEvent.click(button(labels.confirmAdd));
    await show({ state: 'loading' });
    await show({ ...view, revision: 'late' });
    await show(view);
    expect(screen.getByRole('status')).toHaveTextContent(labels.checking);
    expect(screen.queryByText(labels.add)).toBeNull();
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it('does not expose an unsupported new chat action or reopen the current project', async () => {
    const { show } = await setup(ready);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    const onOpen = jest.fn();
    await show({ ...ready, onOpen, current: { ...project(), archived: true } });
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
    await show({ ...ready, onOpen });
    expect(screen.queryByRole('button', { name: 'New chat' })).toBeNull();
    expect(open()).toHaveAccessibleName('Change project');
    expect(onOpen).not.toHaveBeenCalled();
    expect(screen.getByText(file.name)).toBeVisible();
  });

  it('removes open menus and private drafts on revocation, and rejects stale errors', async () => {
    const action = jest.fn();
    const { user, show } = await setup({ ...ready, onOpen: action, onCreate: action });
    await user.click(button('New project'));
    await user.type(input(), 'Draft');
    await user.click(open());
    expect(await screen.findByRole('option', { name: /Audit/ })).toBeVisible();
    await show({ state: 'revoked' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.body).not.toHaveTextContent(/Closing|Audit|Expenses/);
    await show({ state: 'error', revision: 'late', onRetry: action });
    expect(screen.queryByRole('button')).toBeNull();
    await show({ state: 'disabled' });
    expect(document.body).not.toHaveTextContent(/Closing|Audit|Expenses|unavailable/);
    expect(action).not.toHaveBeenCalled();
  });

  it.each([
    { projects: projects.slice(1) },
    { projects: [projects[0], projects[0]] },
    { current: undefined },
    { current: { ...project(), revision: 'old' } },
    { current: { ...project(), conversation: 'different' } },
    { current: { ...project(), project: { ...projects[0], mode: 'ownerOnly' } } },
    { current: { ...project(), project: { ...projects[0], mode: 'dedicated', employee: 'Test' } } },
  ] as const)(
    'withholds the whole list and actions for an invalid personal view %#',
    async (change) => {
      await setup({ ...ready, ...change, onOpen: jest.fn(), onCreate: jest.fn() });
      expect(screen.getByRole('alert')).toHaveTextContent(labels.revoked);
      expect(document.body).not.toHaveTextContent(/Closing|Audit|Expenses/);
      expect(screen.queryByRole('button')).toBeNull();
    },
  );
});
