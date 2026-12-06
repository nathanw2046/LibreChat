const mockGetFiles = jest.fn();
jest.mock('~/models', () => ({ getFiles: mockGetFiles }));
jest.mock('~/server/services/Files/strategies', () => ({ getStrategyFunctions: jest.fn() }));
const { resolveEmployeeAttachments } = require('./employeeAttachments');
const id = '10000000-0000-0000-0000-000000000000';
const request = (fields) => ({ user: { id: 'owner', tenantId: 'tenant' }, body: fields });
const response = () => ({ locals: {}, status: jest.fn().mockReturnThis(), json: jest.fn() });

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
    request({ file_id: id, attachment: { content: 'forged' } }),
    res,
    next,
  );
  expect(mockGetFiles.mock.calls[0][0]).toMatchObject({
    user: 'owner',
    tenantId: 'tenant',
    file_id: id,
    context: 'message_attachment',
  });
  expect(mockGetFiles.mock.calls[0][0].$and).toEqual([
    { $or: [{ expiresAt: null }, { expiresAt: { $gt: expect.any(Date) } }] },
    { $or: [{ expiredAt: null }, { expiredAt: { $gt: expect.any(Date) } }] },
  ]);
  expect(res.locals.employeeAttachments.attachment.content).toBe('East,135');
  expect(next).toHaveBeenCalled();
});

test('denies inaccessible current files; omits inaccessible historical files', async () => {
  mockGetFiles.mockResolvedValue([]);
  const res = response(),
    next = jest.fn();
  await resolveEmployeeAttachments(request({ file_id: id }), res, next);
  expect(res.status).toHaveBeenCalledWith(422);
  expect(next).not.toHaveBeenCalled();
  await resolveEmployeeAttachments(request({ history_file_ids: [id] }), res, next);
  expect(next).toHaveBeenCalledTimes(1);
});
