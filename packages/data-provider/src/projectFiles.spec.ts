import { personalProjects, projectFiles, ProjectRequestError } from './projectFiles';
import request from './request';

const meta = { project: 'person_1', revision: 'r-3', operation_id: 'save-1', name: '清单.csv' };
const original = new File([Buffer.from('\uFEFFday,量\r\n01,3\r\n')], meta.name);
const input = { project: meta.project, entry: 'A', version: 'r_4' };
const signal = new AbortController().signal;

it('binds the complete exact upload to one action and never exposes a query URL', async () => {
  const api = jest
    .spyOn(request, 'authenticatedFetch')
    .mockResolvedValue(Response.json({ id: input.entry, version: input.version }));
  expect(await personalProjects.add(meta, original, signal)).toEqual({
    id: input.entry,
    version: input.version,
  });
  expect(api).toHaveBeenCalledTimes(1);
  const [path, options] = api.mock.calls[0];
  expect(path).toBe('/api/agents/projects/add');
  expect(options).toMatchObject({
    method: 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  const body = options?.body;
  if (!(body instanceof Blob)) throw new Error('missing original');
  const packet = Buffer.from(await body.arrayBuffer());
  const line = packet.indexOf(10);
  expect(JSON.parse(packet.subarray(0, line).toString())).toEqual(meta);
  expect(packet.subarray(line + 1)).toEqual(Buffer.from(await original.arrayBuffer()));
});

it('rejects a malformed scope, noncanonical paths, leaked fields and duplicate identifiers', () => {
  expect(projectFiles.request.add.safeParse({ ...meta, owner: 'bob' }).success).toBe(false);
  expect(projectFiles.request.add.safeParse({ ...meta, name: '/other.txt' }).success).toBe(false);
  expect(projectFiles.request.add.safeParse({ ...meta, name: 'e\u0301.txt' }).success).toBe(false);
  expect(projectFiles.request.add.safeParse({ ...meta, name: 'a:b.csv' }).success).toBe(false);
  expect(projectFiles.request.add.safeParse({ ...meta, name: 'a\u202Eb.csv' }).success).toBe(false);
  expect(projectFiles.request.download.safeParse({ ...input, version: '' }).success).toBe(false);
  const project = { id: 'p', name: 'Plan' };
  const response = { enabled: true, projects: [project], fileLimit: 10 };
  expect(projectFiles.response.list.safeParse({ ...response, path: '/private' }).success).toBe(
    false,
  );
  expect(
    projectFiles.response.list.safeParse({ ...response, projects: [project, project] }).success,
  ).toBe(false);
  expect(projectFiles.response.list.safeParse({ ...response, fileLimit: 0 }).success).toBe(true);
});

it('delivers only a successful binary response of exactly the selected size', async () => {
  const api = jest.spyOn(request, 'authenticatedFetch');
  api.mockResolvedValueOnce(Response.json({ secret: 'never shown' }, { status: 403 }));
  await expect(personalProjects.download(input, 13, signal)).rejects.toEqual(
    new ProjectRequestError(403),
  );
  api.mockResolvedValueOnce(Response.json({ secret: 'private' }));
  await expect(personalProjects.download(input, 13, signal)).rejects.toEqual(
    new ProjectRequestError(503),
  );
  const csv = () =>
    new Response(original, { headers: { 'Content-Type': 'application/octet-stream' } });
  api.mockResolvedValueOnce(csv()).mockResolvedValueOnce(csv());
  await expect(personalProjects.download(input, 999, signal)).rejects.toEqual(
    new ProjectRequestError(503),
  );
  const result = await personalProjects.download(input, original.size, signal);
  expect(await result.arrayBuffer()).toEqual(await original.arrayBuffer());
});

it('requires exact confirmation before posting and accepts only the minimal result', async () => {
  const api = jest
    .spyOn(request, 'authenticatedFetch')
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ ok: true, private: 'unexpected' }));
  const command = {
    ...input,
    revision: meta.revision,
    operation_id: 'delete-1',
    confirmed: true as const,
  };
  for (const extra of [
    { confirmed: 'true' },
    { confirmed: false },
    { operation_id: '' },
    { owner: 'bob' },
    { project: '/' },
    { revision: '' },
  ]) {
    expect(projectFiles.request.delete.safeParse({ ...command, ...extra }).success).toBe(false);
  }
  expect(api).not.toHaveBeenCalled();
  await expect(personalProjects.delete(command, signal)).resolves.toEqual({ ok: true });
  const [path, options] = api.mock.calls[0];
  expect(path).toBe('/api/agents/projects/delete');
  expect(options).toMatchObject({
    method: 'POST',
    mode: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  });
  expect(JSON.parse(String(options?.body))).toEqual(command);
  await expect(personalProjects.delete(command, signal)).rejects.toThrow();
});
