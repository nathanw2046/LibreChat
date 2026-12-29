import Projects from '..';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { personalProjects, ProjectRequestError } from 'librechat-data-provider';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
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

function setup() {
  const client = new QueryClient({ logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } });
  const root = () => (
    <QueryClientProvider client={client}>
      <Projects />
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
