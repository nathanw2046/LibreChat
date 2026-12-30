import Projects from '..';
import { getDefaultStore } from 'jotai';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { personalProjects, ProjectRequestError } from 'librechat-data-provider';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { personalProjectChoice } from '~/store/personalProject';
import { changeLanguageSafely } from '~/locales/i18n';

let mockActor: string | null;
let mockTemporary: boolean;
jest.mock('~/hooks/AuthContext', () => ({
  useAuthContext: () => ({ user: mockActor && { id: mockActor } }),
}));
jest.mock('~/hooks/Conversations/useTemporaryChat', () => () => ({
  show: true,
  isTemporary: mockTemporary,
}));

const project = { id: 'P1', name: 'Monthly' };
const csv = new File(['a,b'], '预算.csv');
const original = { id: 'item', version: 'V3', size: csv.size, name: csv.name };
const view = {
  ...project,
  revision: 'H3',
  files: [original],
  fileLimit: 100,
  remainingBytes: 300,
  remainingFiles: 3,
};
const button = (name: string | RegExp) => screen.findByRole('button', { name });

function setup(canSelect = false, conversation?: string) {
  const client = new QueryClient({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  const root = () => (
    <QueryClientProvider client={client}>
      <Projects canSelect={canSelect} conversation={conversation} />
    </QueryClientProvider>
  );
  const { rerender } = render(root());
  return () => rerender(root());
}

async function create() {
  const user = userEvent.setup();
  await user.click(await screen.findByTestId('project-open'));
  await user.click(await button('New project'));
  await user.type(screen.getByRole('textbox'), project.name);
  await user.click(await button('Create project'));
  return user;
}

beforeEach(async () => {
  await changeLanguageSafely('en');
  mockActor = 'alice';
  mockTemporary = false;
  jest
    .spyOn(personalProjects, 'list')
    .mockResolvedValue({ enabled: true, projects: [project], fileLimit: 100 });
  jest.spyOn(personalProjects, 'view').mockResolvedValue(view);
  jest.spyOn(personalProjects, 'create').mockResolvedValue(project);
});

it('does not query in temporary mode and hides the entry when the published switch is denied', async () => {
  mockTemporary = true;
  const refresh = setup();
  expect(personalProjects.list).not.toHaveBeenCalled();
  mockTemporary = false;
  jest.mocked(personalProjects.list).mockRejectedValue(new ProjectRequestError(403));
  refresh();
  await waitFor(() => expect(personalProjects.list).toHaveBeenCalledTimes(1));
  expect(screen.queryByTestId('project-open')).not.toBeInTheDocument();
});

it('requires explicit confirmation, reads the new head and downloads exactly the selected version', async () => {
  jest.mocked(personalProjects.view).mockResolvedValueOnce({ ...view, revision: 'H2', files: [] });
  const add = jest.spyOn(personalProjects, 'add').mockResolvedValue(original);
  const download = jest.spyOn(personalProjects, 'download').mockResolvedValue(csv);
  const click = jest
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => undefined);
  const createObjectURL = jest.fn().mockReturnValue('blob:test');
  Object.assign(URL, { createObjectURL, revokeObjectURL: jest.fn() });
  setup();
  const user = await create();
  await user.upload(await screen.findByLabelText('Select a file'), csv);
  expect(add).not.toHaveBeenCalled();
  await user.click(await button('Confirm adding to project'));
  expect((await screen.findByText(csv.name)).closest('[data-private-projects]')).not.toBeNull();
  expect(add).toHaveBeenCalledWith(
    { project: project.id, revision: 'H2', operation_id: expect.any(String), name: csv.name },
    csv,
    expect.any(AbortSignal),
  );
  expect(add).toHaveBeenCalledTimes(1);
  await user.click(await button(/Download.*预算.csv V3/));
  await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
  expect(download).toHaveBeenCalledWith(
    { project: project.id, entry: original.id, version: original.version },
    csv.size,
    expect.any(AbortSignal),
  );
  expect(createObjectURL).toHaveBeenCalledWith(csv);
});

it('reconciles a lost create response using the original operation ID only on explicit retry', async () => {
  const createProject = jest
    .mocked(personalProjects.create)
    .mockRejectedValueOnce(new Error('private'));
  setup();
  const user = await create();
  await button('Retry');
  expect(screen.queryByText('private')).not.toBeInTheDocument();
  expect(createProject).toHaveBeenCalledTimes(1);
  await user.click(await button('Retry'));
  await screen.findByText(csv.name);
  expect(createProject).toHaveBeenCalledTimes(2);
  expect(createProject.mock.calls[0][1]).toBe(createProject.mock.calls[1][1]);
});

it('drops an outstanding download and all prior names on account change', async () => {
  let resolve!: (blob: Blob) => void;
  const download = jest.spyOn(personalProjects, 'download').mockImplementation(
    () =>
      new Promise<Blob>((done) => {
        resolve = done;
      }),
  );
  const click = jest
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => undefined);
  const refresh = setup();
  const user = await create();
  await user.click(await button(/Download.*预算.csv V3/));
  await waitFor(() => expect(download).toHaveBeenCalledTimes(1));
  mockActor = 'bob';
  refresh();
  await act(async () => resolve(csv));
  expect(download.mock.calls[0][2].aborted).toBe(true);
  expect(click).not.toHaveBeenCalled();
  expect(screen.queryByText(csv.name)).not.toBeInTheDocument();
});

it('retries only the confirmed bytes under the original key and head after a lost add response', async () => {
  jest
    .mocked(personalProjects.view)
    .mockResolvedValueOnce({ ...view, revision: 'initial', files: [] });
  const add = jest
    .spyOn(personalProjects, 'add')
    .mockRejectedValueOnce(new ProjectRequestError(503))
    .mockRejectedValueOnce(new ProjectRequestError(503))
    .mockResolvedValueOnce(original);
  setup();
  const user = await create();
  await user.upload(await screen.findByLabelText('Select a file'), csv);
  await user.click(await button('Confirm adding to project'));
  await user.click(await button('Retry'));
  await user.click(await button('Retry'));
  await screen.findByText(csv.name);
  expect(add).toHaveBeenCalledTimes(3);
  for (const [meta, originalFile] of add.mock.calls) {
    expect(meta).toEqual(add.mock.calls[0][0]);
    expect(meta.revision).toBe('initial');
    expect(originalFile).toBe(csv);
  }
});

it('rechecks a conflict without resubmitting the stale add action', async () => {
  jest
    .mocked(personalProjects.view)
    .mockResolvedValueOnce({ ...view, revision: 'initial', files: [] });
  const add = jest
    .spyOn(personalProjects, 'add')
    .mockRejectedValueOnce(new ProjectRequestError(409));
  setup();
  const user = await create();
  await user.upload(await screen.findByLabelText('Select a file'), csv);
  await user.click(await button('Confirm adding to project'));
  await user.click(await button('Retry'));
  await screen.findByText(csv.name);
  expect(add).toHaveBeenCalledTimes(1);
});

it('retains a local draft across a real focus recheck only for an unchanged authorized head', async () => {
  const current = { ...view, files: [] };
  const read = jest.mocked(personalProjects.view).mockResolvedValue(current);
  const add = jest.spyOn(personalProjects, 'add');
  setup();
  const user = await create();
  await user.upload(await screen.findByLabelText('Select a file'), csv);
  const confirm = 'Confirm adding to project';
  expect(await button(confirm)).toBeEnabled();
  let complete!: (state: typeof current) => void;
  read.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  fireEvent.focus(window);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('button', { name: confirm })).toBeNull());
  await act(async () => complete(current));
  expect(await button(confirm)).toBeEnabled();
  read.mockResolvedValueOnce({ ...current, revision: 'H4' });
  fireEvent.focus(window);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(screen.queryByText(csv.name)).toBeNull());
  await user.upload(await screen.findByLabelText('Select a file'), csv);
  expect(await button(confirm)).toBeEnabled();
  read.mockRejectedValueOnce(new ProjectRequestError(403));
  fireEvent.focus(window);
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.queryByText(csv.name)).toBeNull();
  expect(add).not.toHaveBeenCalled();
});

it('limits follow-up selection to the existing MT binding and never lists other projects', async () => {
  const conversation = '12345678-1234-1234-1234-123456789abc';
  const bound = jest.spyOn(personalProjects, 'bound').mockResolvedValue(view);
  const user = userEvent.setup();
  setup(true, conversation);
  await user.click(await screen.findByTestId('project-open'));
  expect(await screen.findByText(/64 KiB/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'New project' })).toBeNull();
  expect(screen.queryByLabelText('Select a file')).toBeNull();
  expect(personalProjects.list).not.toHaveBeenCalled();
  expect(personalProjects.view).not.toHaveBeenCalled();
  expect(bound).toHaveBeenCalledWith(conversation, expect.anything());
  await user.click(await screen.findByRole('checkbox'));
  await user.click(await button('Use selected files for this question'));
  expect(getDefaultStore().get(personalProjectChoice)).toEqual({
    conversation,
    viewer: 'alice',
    request: { id: 'P1', files: [{ id: 'item', version: 'V3' }] },
  });
});

it('stages only an explicit exact version for this owner and clears it on account change', async () => {
  const refresh = setup(true);
  const user = await create();
  const confirm = await button('Use selected files for this question');
  const store = getDefaultStore();
  expect(confirm).toBeDisabled();
  expect(store.get(personalProjectChoice)).toBeNull();
  await user.click(await screen.findByRole('checkbox'));
  expect(store.get(personalProjectChoice)).toBeNull();
  await user.click(confirm);
  expect(store.get(personalProjectChoice)).toEqual({
    viewer: 'alice',
    request: { id: 'P1', files: [{ id: 'item', version: 'V3' }] },
  });
  expect(await button('Clear project selection')).toBeVisible();
  mockActor = 'bob';
  refresh();
  expect(store.get(personalProjectChoice)).toBeNull();
  expect(screen.queryByText(csv.name)).toBeNull();
});

it.each([
  [10, 65536],
  [11, 1],
  [1, 65537],
])('requires the complete %i-file selection to fit, first item %i bytes', async (count, size) => {
  jest.mocked(personalProjects.view).mockResolvedValue({
    ...view,
    files: Array.from({ length: count }, (_, i) => ({
      ...original,
      name: 'data-' + i + '.txt',
      id: 'file_' + i,
      size: i ? 0 : size,
    })),
  });
  setup(true);
  const user = await create();
  for (const file of await screen.findAllByRole('checkbox')) await user.click(file);
  const confirm = await button('Use selected files for this question');
  if (count <= 10 && size <= 65536) {
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(getDefaultStore().get(personalProjectChoice)?.request.files).toHaveLength(count);
    await user.click(await button('Clear project selection'));
  } else {
    expect(confirm).toBeDisabled();
    expect(screen.getByText(/10 files totaling 64 KiB.*No files have been attached/)).toBeVisible();
    await user.click(confirm);
  }
  expect(getDefaultStore().get(personalProjectChoice)).toBeNull();
});

it('keeps selection out of a portal opened only to manage personal files', async () => {
  setup();
  await create();
  await screen.findByText(csv.name);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Use selected files for this question' })).toBeNull();
});

it('confirms one exact version, retires staged selections and rechecks capacity after a lost reply', async () => {
  jest.mocked(personalProjects.view).mockResolvedValue({ ...view, canDelete: true });
  const remove = jest
    .spyOn(personalProjects, 'delete')
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValue({ ok: true });
  setup(true);
  const user = await create();
  await user.click(await screen.findByRole('checkbox'));
  await user.click(await button('Use selected files for this question'));
  expect(getDefaultStore().get(personalProjectChoice)).not.toBeNull();
  await user.click(await screen.findByTestId('project-open'));
  await user.click(await button(/Delete.*预算.csv V3/));
  await user.click(await button('Cancel'));
  expect(remove).not.toHaveBeenCalled();
  await user.click(await button(/Delete.*预算.csv V3/));
  await user.click(await button('Confirm deletion'));
  await button('Retry');
  expect(getDefaultStore().get(personalProjectChoice)).toBeNull();
  expect(remove).toHaveBeenCalledWith(
    {
      project: project.id,
      revision: 'H3',
      entry: 'item',
      version: 'V3',
      confirmed: true,
      operation_id: expect.any(String),
    },
    expect.any(AbortSignal),
  );
  jest.mocked(personalProjects.view).mockResolvedValue({
    ...view,
    files: [],
    remainingBytes: 303,
    remainingFiles: 4,
    revision: 'H4',
  });
  await user.click(await button('Retry'));
  await screen.findByText('No project files yet');
  expect(screen.getByText(/Remaining space.*303/)).toBeInTheDocument();
  expect(remove).toHaveBeenCalledTimes(2);
  expect(remove.mock.calls[0][0]).toEqual(remove.mock.calls[1][0]);
  expect(screen.queryByText(/recycle|trash|restore/i)).not.toBeInTheDocument();
});

it('never offers a file deletion in a bound conversation or without the capability', async () => {
  jest.spyOn(personalProjects, 'bound').mockResolvedValue({ ...view, canDelete: true });
  setup(true, 'conversation');
  await userEvent.click(await screen.findByTestId('project-open'));
  await screen.findByText(csv.name);
  expect(screen.queryByRole('button', { name: /Delete.*预算.csv/ })).not.toBeInTheDocument();
});
