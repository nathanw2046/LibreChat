import { randomUUID } from 'node:crypto';
import {
  AttachmentError,
  uploadAttachment,
  exchangeAttachment,
  attachmentCommand,
  recoverAttachments,
  sendAttachment,
} from './chatAttachments';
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

const upload = {
  action: 'upload',
  operation_id: operation,
  file: new File([contents], 'a.pdf'),
} as const;
const lookup = { action: 'lookup', operation_id: operation } as const;
const remove = { action: 'remove', operation_id: operation, confirmed: true } as const;
function rejected(status: number, code: string) {
  return Response.json({ code, generationProtocolVersion: 2 }, { status });
}

it.each([upload, lookup, remove])('sends a single, exact $action packet', async (action) => {
  const send = jest.fn(async (body: Blob) => {
    if (action.action === 'upload') {
      expect(body.type).toBe('application/octet-stream');
      expect(Buffer.from(await body.arrayBuffer())).toEqual(
        Buffer.concat([
          Buffer.from(JSON.stringify({ name: 'a.pdf', operation_id: operation }) + '\n'),
          contents,
        ]),
      );
    } else {
      expect(body.type).toBe('application/json');
      expect(await body.text()).toBe(JSON.stringify(action));
    }
    return Response.json({ file_id: fileId });
  });
  const result = exchangeAttachment(send, action, signal);
  if (action.action === 'remove')
    await expect(result).rejects.toMatchObject({ reason: 'unconfirmed' });
  else await expect(result).resolves.toBe(fileId);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each([
  { ...lookup, confirmed: false },
  { ...remove, confirmed: 1 },
  { ...remove, confirmed: false },
  { ...lookup, operation_id: operation.toUpperCase() },
  { ...lookup, file_id: fileId },
])('rejects invalid receipt commands %#', (input) => {
  expect(attachmentCommand.safeParse(input).success).toBe(false);
});

it.each([
  [413, 'CHAT_STORAGE_LIMIT', 'storage'],
  [413, 'CHAT_SIZE_LIMIT', 'size'],
  [422, 'CHAT_INPUT_UNAVAILABLE', 'type'],
  [400, 'INVALID_CHAT_UPLOAD', 'type'],
  [403, 'CHAT_ACCESS_DENIED', 'denied'],
  [404, 'CHAT_ACCESS_DENIED', 'denied'],
  [503, 'CHAT_UNAVAILABLE', 'unavailable'],
  [503, 'CHAT_UPLOAD_UNCONFIRMED', 'unconfirmed'],
  [409, 'CHAT_UPLOAD_CONFLICT', 'conflict'],
  [429, 'CHAT_REQUEST_LIMIT', 'limited'],
  [408, 'CHAT_UPLOAD_UNCONFIRMED', 'unconfirmed'],
  [422, 'CHAT_STORAGE_LIMIT', 'unconfirmed'],
  [413, 'CHAT_STORAGE_LIMIT ', 'unconfirmed'],
  [413, 'CHAT_FILE_UNAVAILABLE', 'unconfirmed'],
] as const)('matches portal status %i with %s only', async (status, code, reason) => {
  await expect(
    exchangeAttachment(async () => rejected(status, code), upload, signal),
  ).rejects.toMatchObject({ reason, message: 'ATTACHMENT_UNAVAILABLE' });
});

it.each([lookup, remove])('never reports a quota failure for $action', async (command) => {
  await expect(
    exchangeAttachment(async () => rejected(413, 'CHAT_STORAGE_LIMIT'), command, signal),
  ).rejects.toMatchObject({ reason: 'unconfirmed' });
});

it.each([
  () => Response.json({ file_id: fileId, extra: 'private' }),
  () => Response.json({ file_id: fileId }, { status: 202 }),
  () => Response.json({ file_id: 'private' }),
  () =>
    Response.json({ code: 'CHAT_STORAGE_LIMIT', generationProtocolVersion: 1 }, { status: 413 }),
  () =>
    Response.json(
      { code: 'CHAT_STORAGE_LIMIT', generationProtocolVersion: 2, message: 'private' },
      { status: 413 },
    ),
  () => Response.json({ error: { code: '413', message: 'CHAT_STORAGE_LIMIT' } }, { status: 413 }),
  () =>
    new Response('{"file_id":"' + fileId + '","file_id":"' + fileId + '"}', {
      headers: { 'content-type': 'application/json' },
    }),
  () =>
    new Response(' '.repeat(1024) + JSON.stringify({ file_id: fileId }), {
      headers: { 'content-type': 'application/json' },
    }),
  () => new Response('private', { status: 413 }),
  () => {
    throw new Error('private');
  },
])('preserves unknown outcomes without fallback or disclosure %#', async (reply) => {
  const send = jest.fn(async () => reply());
  await expect(exchangeAttachment(send, upload, signal)).rejects.toMatchObject({
    reason: 'unconfirmed',
    message: 'ATTACHMENT_UNAVAILABLE',
  });
  expect(send).toHaveBeenCalledTimes(1);
});

it('discards an unrelated failure without opening its diagnostic stream', async () => {
  const result = Response.json({ message: 'diagnostic' }, { status: 500 });
  const read = jest.spyOn(result.body!, 'getReader');
  const cancel = jest.spyOn(result.body!, 'cancel');
  await expect(exchangeAttachment(async () => result, upload, signal)).rejects.toMatchObject({
    reason: 'unconfirmed',
  });
  expect(read).not.toHaveBeenCalled();
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('recovers the original operations into a scoped, same-origin exchange', async () => {
  const revision = 'a'.repeat(32);
  const data = { revision, recovered: [{ key: operation, removing: true }] };
  const send = jest
    .spyOn(request, 'authenticatedFetch')
    .mockResolvedValueOnce(Response.json(data))
    .mockResolvedValueOnce(Response.json({ file_id: fileId }));
  const result = await recoverAttachments('owner', signal);
  expect(result).toEqual(data);
  expect(send.mock.calls[0][1]).toMatchObject({
    cache: 'no-store',
    mode: 'same-origin',
    redirect: 'error',
  });
  expect(JSON.parse(await (send.mock.calls[0][1]?.body as Blob).text())).toEqual({
    action: 'recover',
    viewer: 'owner',
  });
  await exchangeAttachment(
    sendAttachment(result.revision),
    { action: 'lookup', operation_id: operation },
    signal,
  );
  expect(send.mock.calls[1][1]?.headers).toMatchObject({
    'X-LibreChat-Attachment-Scope': revision,
  });
});

it.each([
  { revision: 'x', recovered: [] },
  { revision: 'a'.repeat(32), recovered: [{ key: operation, removing: true, id: fileId }] },
  {
    revision: 'a'.repeat(32),
    recovered: [
      { key: operation, removing: true },
      { key: operation, removing: false },
    ],
  },
  { revision: 'a'.repeat(32), recovered: [], extra: 'diagnostic' },
])('never replaces a bad recovery packet with an empty scope %#', async (packet) => {
  jest.spyOn(request, 'authenticatedFetch').mockResolvedValueOnce(Response.json(packet));
  await expect(recoverAttachments('owner', signal)).rejects.toMatchObject({
    reason: 'unavailable',
  });
});

it('does not read an unavailable recovery service diagnostic', async () => {
  const response = Response.json({ diagnostic: 'private' }, { status: 503 });
  const read = jest.spyOn(response.body!, 'getReader');
  jest.spyOn(request, 'authenticatedFetch').mockResolvedValueOnce(response);
  await expect(recoverAttachments('owner', signal)).rejects.toMatchObject({
    reason: 'unavailable',
  });
  expect(read).not.toHaveBeenCalled();
});

const removed = '{"removed":true}';
const removalHeaders = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'private, no-store',
  'X-LibreChat-Attachment-Protocol': '2',
};

it('accepts a private receipt only for a paired removal', async () => {
  const send = async () => new Response(removed, { headers: removalHeaders });
  await expect(exchangeAttachment(send, remove, signal, true)).resolves.toBe(true);
  await expect(exchangeAttachment(send, remove, signal)).rejects.toMatchObject({
    reason: 'unconfirmed',
  });
  for (const action of [lookup, upload]) {
    await expect(exchangeAttachment(send, action, signal, true)).rejects.toMatchObject({
      reason: 'unconfirmed',
    });
  }
});
it.each([
  [201, removed, {}],
  [200, removed, { 'Cache-Control': 'no-store' }],
  [200, removed, { 'Cache-Control': 'private' }],
  [200, removed, { 'Cache-Control': 'public, private, no-store' }],
  [200, removed, { 'X-LibreChat-Attachment-Protocol': '1' }],
  [200, removed, { 'Content-Type': 'text/plain' }],
  [200, removed, { 'Content-Type': 'application/json; x=1' }],
  [200, '{"removed":false}', {}],
  [200, '{"removed":1}', {}],
  [200, '{"removed":"true"}', {}],
  [200, '{"removed":true,"removed":true}', {}],
  [200, '{"removed":true,"diagnostic":true}', {}],
  [200, JSON.stringify({ file_id: fileId }), {}],
] as const)('leaves a nonconforming removal response pending %#', async (status, text, headers) => {
  const send = async () =>
    new Response(text, { status, headers: { ...removalHeaders, ...headers } });
  await expect(exchangeAttachment(send, remove, signal, true)).rejects.toMatchObject({
    reason: 'unconfirmed',
  });
});
