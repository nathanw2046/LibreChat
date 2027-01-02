import { randomUUID } from 'node:crypto';
import { parseAttachmentReceipt } from './attachmentReceipts';
import { PortalError } from './contract';

const unavailable = 'CHAT_FILE_UNAVAILABLE';
const quota = 'CHAT_STORAGE_LIMIT';

function fault(status: number, message: string, code: string | number = String(status)) {
  return JSON.stringify({ error: { code, message, request_id: 'ignored:request' } });
}

function rejection(
  status: number,
  text: string,
  action: 'upload' | 'remove' | 'lookup' = 'upload',
) {
  try {
    parseAttachmentReceipt(status, action, text);
  } catch (error) {
    if (!(error instanceof PortalError)) throw error;
    expect(JSON.stringify(error)).not.toMatch(/ignored|diagnostic/);
    return [error.status, error.code];
  }
  throw new Error('Expected rejection');
}

it.each([
  [413, quota, 'CHAT_STORAGE_LIMIT'],
  [413, unavailable, 'CHAT_SIZE_LIMIT'],
  [400, unavailable, 'INVALID_CHAT_UPLOAD'],
  [422, unavailable, 'CHAT_INPUT_UNAVAILABLE'],
  [503, unavailable, 'CHAT_UNAVAILABLE'],
  [503, 'CHAT_UPLOAD_UNCONFIRMED', 'CHAT_UPLOAD_UNCONFIRMED'],
  [403, unavailable, 'CHAT_ACCESS_DENIED'],
  [404, unavailable, 'CHAT_ACCESS_DENIED'],
  [409, unavailable, 'CHAT_UPLOAD_CONFLICT'],
  [429, unavailable, 'CHAT_REQUEST_LIMIT'],
] as const)('only exposes an approved code for %i and %s', (status, message, code) => {
  expect(rejection(status, fault(status, message))).toEqual([status, code]);
});

it.each([
  [413, fault(413, quota, 413)],
  [413, fault(413, quota, '422')],
  [422, fault(413, quota)],
  [413, fault(413, quota + ' diagnostic')],
  [413, fault(413, quota).replace('{', '{"diagnostic":1,')],
  [413, fault(413, quota).replace('"code":', '"code":"403","code":')],
  [503, 'diagnostic'],
  [408, fault(408, unavailable)],
  [200, JSON.stringify({ file_id: randomUUID(), extra: 'diagnostic' })],
  [200, '{"file_id":"diagnostic","file_id":"' + randomUUID() + '"}'],
  [201, JSON.stringify({ file_id: randomUUID() })],
] as const)('retains an ambiguous operation %#', (status, text) => {
  expect(rejection(status, text)).toEqual([503, 'CHAT_UPLOAD_UNCONFIRMED']);
});

it('accepts an exact upload or lookup only and never infers removal or quota from controls', () => {
  const receipt = { file_id: randomUUID() };
  for (const action of ['upload', 'lookup'] as const) {
    expect(parseAttachmentReceipt(200, action, JSON.stringify(receipt))).toEqual(receipt);
  }
  for (const action of ['lookup', 'remove'] as const) {
    expect(rejection(413, fault(413, quota), action)).toEqual([503, 'CHAT_UPLOAD_UNCONFIRMED']);
  }
  expect(rejection(200, JSON.stringify(receipt), 'remove')).toEqual([
    503,
    'CHAT_UPLOAD_UNCONFIRMED',
  ]);
});

it('requires both the paired contract and an explicit removal for success', () => {
  const text = '{"removed":true}';
  expect(parseAttachmentReceipt(200, 'remove', text, true)).toEqual({ removed: true });
  expect(rejection(200, text, 'remove')).toEqual([503, 'CHAT_UPLOAD_UNCONFIRMED']);
  for (const command of ['upload', 'lookup'] as const)
    expect(() => parseAttachmentReceipt(200, command, text, true)).toThrow(
      'CHAT_UPLOAD_UNCONFIRMED',
    );
});

it.each([
  '{}',
  '{"removed":false}',
  '{"removed":1}',
  '{"removed":"true"}',
  '{"removed":true,"extra":1}',
  '{"removed":false,"removed":true}',
  JSON.stringify({ file_id: randomUUID() }),
])('does not accept an ambiguous removal %#', (text) => {
  expect(() => parseAttachmentReceipt(200, 'remove', text, true)).toThrow(
    'CHAT_UPLOAD_UNCONFIRMED',
  );
});
