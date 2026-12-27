const { Readable } = require('node:stream');

const mockGetFiles = jest.fn();
const mockGetStrategyFunctions = jest.fn();
jest.mock('~/models', () => ({ getFiles: mockGetFiles }));
jest.mock('~/server/services/Files/strategies', () => ({
  getStrategyFunctions: mockGetStrategyFunctions,
}));

const {
  resolveEmployeeAttachments,
  MAX_EMPLOYEE_IMAGE_BYTES,
  MAX_EMPLOYEE_TEXT_BYTES,
  EMPLOYEE_WIRE_BUDGET_BYTES,
} = require('./employeeAttachments');

const id1 = '10000000-0000-0000-0000-000000000001';
const id2 = '10000000-0000-0000-0000-000000000002';
const id3 = '10000000-0000-0000-0000-000000000003';
const histId = '20000000-0000-0000-0000-000000000001';

const request = (fields) => ({ user: { id: 'owner', tenantId: 'tenant' }, body: fields });
const response = () => ({ locals: {}, status: jest.fn().mockReturnThis(), json: jest.fn() });

beforeEach(() => {
  jest.clearAllMocks();
});

test('exposes aligned 8 MiB image, 1 MiB text, and 12 MiB wire budget constants', () => {
  expect(MAX_EMPLOYEE_IMAGE_BYTES).toBe(8 * 1024 * 1024);
  expect(MAX_EMPLOYEE_TEXT_BYTES).toBe(1024 * 1024);
  expect(EMPLOYEE_WIRE_BUDGET_BYTES).toBe(12 * 1024 * 1024);
});

test('only resolves an owned in-tenant message attachment and uses its stored text', async () => {
  mockGetFiles.mockResolvedValueOnce([
    {
      filename: 'sales.xlsx',
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      llmDeliveryPath: 'text',
      text: 'East,135',
    },
  ]);
  const res = response(),
    next = jest.fn();
  await resolveEmployeeAttachments(
    request({ file_id: id1, attachment: { content: 'forged' } }),
    res,
    next,
  );
  expect(mockGetFiles.mock.calls[0][0]).toMatchObject({
    user: 'owner',
    tenantId: 'tenant',
    file_id: id1,
    context: 'message_attachment',
  });
  expect(mockGetFiles.mock.calls[0][0].$and).toEqual([
    { $or: [{ expiresAt: null }, { expiresAt: { $gt: expect.any(Date) } }] },
    { $or: [{ expiredAt: null }, { expiredAt: { $gt: expect.any(Date) } }] },
  ]);
  expect(res.locals.employeeAttachments.attachment.content).toBe('East,135');
  expect(res.locals.employeeAttachments.attachments).toEqual([
    { id: id1, name: 'sales.xlsx', kind: 'text', content: 'East,135' },
  ]);
  expect(next).toHaveBeenCalled();
});

test('includes raw_base64 and mime_type for stored binary Office/PDF attachments so sandbox openpyxl/Poppler receives authentic bytes', async () => {
  const xlsxZipStub = Buffer.from('PK\x03\x04fake-xlsx-binary');
  mockGetFiles.mockResolvedValueOnce([
    {
      filename: 'q4_production_batches.xlsx',
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      source: 'local',
      filepath: '/uploads/owner/q4_production_batches.xlsx',
      bytes: xlsxZipStub.length,
      llmDeliveryPath: 'text',
      text: '| batch | qty |\n| B01 | 120 |',
    },
  ]);
  mockGetStrategyFunctions.mockReturnValue({
    getDownloadStream: jest.fn(async () => Readable.from([xlsxZipStub])),
  });

  const res = response();
  const next = jest.fn();
  await resolveEmployeeAttachments(request({ file_id: id1 }), res, next);

  expect(next).toHaveBeenCalledTimes(1);
  expect(res.locals.employeeAttachments.attachment).toEqual({
    id: id1,
    name: 'q4_production_batches.xlsx',
    kind: 'text',
    content: '| batch | qty |\n| B01 | 120 |',
    raw_base64: xlsxZipStub.toString('base64'),
    mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
});

test('denies inaccessible current files; omits inaccessible historical files', async () => {
  mockGetFiles.mockResolvedValue([]);
  const res = response(),
    next = jest.fn();
  await resolveEmployeeAttachments(request({ file_id: id1 }), res, next);
  expect(res.status).toHaveBeenCalledWith(422);
  expect(next).not.toHaveBeenCalled();
  await resolveEmployeeAttachments(request({ history_file_ids: [histId] }), res, next);
  expect(next).toHaveBeenCalledTimes(1);
});

test.each([
  ['photo.jpg', 'image/jpeg', 'image/jpeg', 'data:image/jpeg;base64,'],
  ['camera.jpeg', 'image/jpg', 'image/webp', 'data:image/webp;base64,'],
  ['diagram.webp', 'image/webp', 'image/webp', 'data:image/webp;base64,'],
  ['indicator.gif', 'image/gif', 'image/gif', 'data:image/gif;base64,'],
  ['screen.png', 'image/png', 'image/png', 'data:image/png;base64,'],
])(
  'resolves %s (%s -> %s) inline image attachments',
  async (filename, routingMimeType, storedType, expectedPrefix) => {
    const rawBytes = Buffer.from('fake-image-payload');
    mockGetFiles.mockResolvedValueOnce([
      {
        filename,
        type: storedType,
        metadata: { routingMimeType },
        source: 'local',
        filepath: `/images/owner/${filename}`,
        bytes: rawBytes.length,
        llmDeliveryPath: 'provider',
      },
    ]);
    mockGetStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([rawBytes])),
    });

    const res = response();
    const next = jest.fn();
    await resolveEmployeeAttachments(request({ file_id: id1 }), res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.locals.employeeAttachments.attachment).toEqual({
      id: id1,
      name: filename,
      kind: 'image',
      content: expectedPrefix + rawBytes.toString('base64'),
    });
  },
);

test('supports multi-attachment file_ids combining multiple images and CSV/Markdown/DOC documents', async () => {
  const jpgBytes = Buffer.from('site-photo-1');
  const webpBytes = Buffer.from('site-photo-2');
  const filesById = {
    [id1]: {
      filename: 'defect-before.jpg',
      type: 'image/jpeg',
      source: 'local',
      filepath: '/images/owner/defect-before.jpg',
      bytes: jpgBytes.length,
      llmDeliveryPath: 'provider',
    },
    [id2]: {
      filename: 'defect-after.webp',
      type: 'image/webp',
      source: 'local',
      filepath: '/images/owner/defect-after.webp',
      bytes: webpBytes.length,
      llmDeliveryPath: 'provider',
    },
    [id3]: {
      filename: 'metrics.csv',
      type: 'text/csv',
      llmDeliveryPath: 'text',
      text: 'batch,yield\nA01,99.4%',
    },
    [histId]: {
      filename: 'sop.md',
      type: 'text/markdown',
      llmDeliveryPath: 'text',
      text: '# SOP\nCheck torque = 42.5 N·m',
    },
  };

  mockGetFiles.mockImplementation(async (filter) => {
    const match = filesById[filter.file_id];
    return match ? [match] : [];
  });
  mockGetStrategyFunctions.mockReturnValue({
    getDownloadStream: jest.fn(async (_req, downloadPath) =>
      Readable.from([downloadPath.includes('before') ? jpgBytes : webpBytes]),
    ),
  });

  const res = response();
  const next = jest.fn();
  await resolveEmployeeAttachments(
    request({
      file_ids: [id1, id2, id3],
      history_file_ids: [id2, histId], // id2 deduplicated because it is already in current turn
    }),
    res,
    next,
  );

  expect(next).toHaveBeenCalledTimes(1);
  expect(res.locals.employeeAttachments.attachments).toHaveLength(3);
  expect(res.locals.employeeAttachments.attachments.map((a) => a.name)).toEqual([
    'defect-before.jpg',
    'defect-after.webp',
    'metrics.csv',
  ]);
  expect(res.locals.employeeAttachments.attachment.id).toBe(id1);
  expect(res.locals.employeeAttachments.history_attachments).toEqual([
    {
      id: histId,
      name: 'sop.md',
      kind: 'text',
      content: '# SOP\nCheck torque = 42.5 N·m',
    },
  ]);
});

test('accepts up to 1 MiB document text and rejects > 1 MiB text or > 8 MiB image with 413', async () => {
  // 900 KiB text (> old 512 KiB limit, <= new 1 MiB limit) succeeds
  const text900k = 'A'.repeat(900 * 1024);
  mockGetFiles.mockResolvedValueOnce([
    {
      filename: 'handbook.pdf',
      type: 'application/pdf',
      llmDeliveryPath: 'text',
      text: text900k,
    },
  ]);
  const resOk = response();
  const nextOk = jest.fn();
  await resolveEmployeeAttachments(request({ file_id: id1 }), resOk, nextOk);
  expect(nextOk).toHaveBeenCalledTimes(1);
  expect(resOk.locals.employeeAttachments.attachment.content.length).toBe(900 * 1024);

  // > 1 MiB text rejected with 413
  mockGetFiles.mockResolvedValueOnce([
    {
      filename: 'huge.pdf',
      type: 'application/pdf',
      llmDeliveryPath: 'text',
      text: 'B'.repeat(1024 * 1024 + 10),
    },
  ]);
  const resBigText = response();
  const nextBigText = jest.fn();
  await resolveEmployeeAttachments(request({ file_id: id1 }), resBigText, nextBigText);
  expect(resBigText.status).toHaveBeenCalledWith(413);
  expect(nextBigText).not.toHaveBeenCalled();

  // > 8 MiB image rejected with 413
  mockGetFiles.mockResolvedValueOnce([
    {
      filename: 'huge.jpg',
      type: 'image/jpeg',
      source: 'local',
      filepath: '/images/owner/huge.jpg',
      bytes: 8 * 1024 * 1024 + 1,
      llmDeliveryPath: 'provider',
    },
  ]);
  const resBigImg = response();
  const nextBigImg = jest.fn();
  await resolveEmployeeAttachments(request({ file_id: id1 }), resBigImg, nextBigImg);
  expect(resBigImg.status).toHaveBeenCalledWith(413);
  expect(nextBigImg).not.toHaveBeenCalled();
});
