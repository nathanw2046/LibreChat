import { randomUUID } from 'node:crypto';
import { AttachmentError, uploadAttachment } from './chatAttachments';
import request from './request';

const operation = randomUUID();
const fileId = randomUUID();
const contents = Buffer.from([10, 12, 0, 0xff, 0x8b, 10]);
const signal = new AbortController().signal;

afterEach(() => jest.restoreAllMocks());

it.each([
  ['PDF', 'application/pdf'],
  ['xls', 'application/vnd.ms-excel'],
  ['XLSX', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['png', ''],
  ['pdf', 'application/octet-stream'],
])('sends original %s without conversion or exposing filenames in the URL', async (ext, type) => {
  const file = new File([contents], '扫描页1.' + ext, { type });
  const send = jest
    .spyOn(request, 'authenticatedFetch')
    .mockResolvedValueOnce(Response.json({ file_id: fileId }));
  expect(await uploadAttachment(file, operation, signal)).toEqual(fileId);
  const [url, options] = send.mock.calls[0];
  expect(url).toBe('/api/agents/chat/upload');
  expect(options).toMatchObject({
    method: 'POST',
    cache: 'no-store',
    redirect: 'error',
    mode: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  const body = options?.body;
  if (!(body instanceof Blob)) throw new Error('missing uploaded data');
  const packet = Buffer.from(await body.arrayBuffer());
  expect(packet).toEqual(
    Buffer.concat([
      Buffer.from(JSON.stringify({ name: file.name, operation_id: operation }) + '\n'),
      contents,
    ]),
  );
});

it.each([
  new File(['data'], '../doc.pdf'),
  new File(['data'], 'C:\\fakepath\\private.pdf'),
  new File(['data'], 'e\u0301.pdf'),
  new File(['data'], 'x.svg'),
  new File(['data'], 'x.png', { type: 'image/jpeg' }),
  new File([], 'empty.pdf'),
  new File(['data'], '幅'.repeat(84) + '.pdf'),
  new File(['data'], 'x\u0000.pdf'),
])('rejects malformed files without network or fallback %#', async (file) => {
  const send = jest.spyOn(request, 'authenticatedFetch');
  await expect(uploadAttachment(file, operation, signal)).rejects.toEqual(new AttachmentError(400));
  expect(send).not.toHaveBeenCalled();
});

it('rejects unapproved or expanded results without disclosing private fields', async () => {
  const file = new File([contents], 'local.pdf');
  jest
    .spyOn(request, 'authenticatedFetch')
    .mockResolvedValueOnce(Response.json({ file_id: fileId, path: 'private' }))
    .mockResolvedValueOnce(Response.json({ file_id: fileId }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ details: 'unauthorized' }, { status: 403 }));
  for (const code of [503, 202, 403])
    await expect(uploadAttachment(file, operation, signal)).rejects.toEqual(
      new AttachmentError(code),
    );
});
