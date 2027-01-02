import { v4 } from 'uuid';
import { getDefaultStore } from 'jotai';
import { exchangeAttachment, AttachmentError } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReceiptScope } from '~/store/chatAttachments';
import { chatAttachments } from '~/store/chatAttachments';
import ChatAttachments from '../ChatAttachments';

let mockViewer = 'owner';
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: mockViewer } }) }));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  exchangeAttachment: jest.fn(),
}));

const request = jest.mocked(exchangeAttachment);
const batch = () => getDefaultStore().get(chatAttachments);
const file = new File(['test'], 'a.pdf');
const choose = (files = [file]) =>
  fireEvent.change(screen.getByTestId('mt-chat-files'), { target: { files } });
const click = (action: string) => fireEvent.click(screen.getByTestId('mt-chat-file-' + action));

function portal(): ReceiptScope {
  return {
    viewer: mockViewer,
    conversation: 'new',
    current: () => true,
    revision: 'a'.repeat(32),
    recovered: [],
  };
}

function composer(input: ReceiptScope) {
  return <ChatAttachments scope={input} conversation="new" limit={2} />;
}

beforeEach(() => {
  mockViewer = 'owner';
  request.mockReset();
});

it.each([
  ['storage', 'Your employee storage is full. Free up space or contact your administrator.'],
  ['size', 'The file is too large. Choose a smaller file.'],
  ['type', 'This file type or content is not supported.'],
  ['conflict', 'The upload status changed. Check the original upload.'],
  ['unavailable', 'Upload service unavailable. Check the result later.'],
  ['limited', 'Too many requests. Check the upload again later.'],
  ['denied', 'This upload is no longer accessible.'],
] as const)('shows only the safe %s outcome without a new upload', async (reason, text) => {
  request.mockRejectedValueOnce(new AttachmentError(413, reason));
  render(composer(portal()));
  choose();
  await screen.findByText(text);
  expect(batch()?.items.some((item) => item.id)).toBe(false);
  expect(screen.queryByTestId('mt-chat-file-retry')).toBeNull();
  if (reason === 'denied') expect(screen.queryByText(file.name)).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});

it('looks up the original key after a lost receipt, never replacing or staging an id', async () => {
  const id = v4();
  request
    .mockRejectedValueOnce(new Error('diagnostic-must-not-escape'))
    .mockResolvedValueOnce(id)
    .mockResolvedValueOnce(v4());
  const { container } = render(composer(portal()));
  choose();
  await screen.findByText('Upload not confirmed. Do not upload it again.');
  const key = request.mock.calls[0][1].operation_id;
  act(() => batch()?.retry(key));
  expect(batch()?.add([file])).toBe(false);
  click('lookup');
  await screen.findByText('Upload accepted.');
  expect(request.mock.calls[1][1]).toEqual({ action: 'lookup', operation_id: key });
  expect(batch()?.items).toEqual([]);
  click('lookup');
  await screen.findByText('The upload status changed. Check the original upload.');
  expect(container.innerHTML).not.toContain(id);
  expect(container.innerHTML).not.toContain(key);
  expect(container.innerHTML).not.toContain('diagnostic-must-not-escape');
  expect(JSON.stringify([localStorage, sessionStorage])).not.toContain(key);
});

it('does not convert cancellation, queued removal or normal clearing into a withdrawal', async () => {
  let finish: (value: string) => void = () => {};
  request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(composer(portal()));
  choose([file, new File(['other'], 'second.pdf')]);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getAllByTestId('mt-chat-file-remove')[1]);
  click('remove');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await act(async () => finish(v4()));
  expect(batch()?.items).toHaveLength(1);
  act(() => batch()?.clear());
  expect(batch()?.items).toEqual([]);
  expect(request).toHaveBeenCalledTimes(1);
});

it('fences a late upload and a later successful lookup after explicit confirmation', async () => {
  let finish: (value: string) => void = () => {};
  const id = v4();
  request
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockRejectedValueOnce(new AttachmentError(503, 'unconfirmed'))
    .mockResolvedValueOnce(id);
  render(composer(portal()));
  choose();
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  const [, command, signal] = request.mock.calls[0];
  click('remove');
  expect(request).toHaveBeenCalledTimes(1);
  click('confirm');
  await screen.findByText('Removal not confirmed. Upload not confirmed. Do not upload it again.');
  expect(request.mock.calls[1][1]).toEqual({
    action: 'remove',
    operation_id: command.operation_id,
    confirmed: true,
  });
  expect(signal.aborted).toBe(true);
  await act(async () => finish(id));
  click('lookup');
  await screen.findByText('Removal not confirmed. Upload not confirmed. Do not upload it again.');
  expect(batch()?.items).toEqual([]);
  expect(screen.queryByText('Upload accepted.')).toBeNull();
});

it.each(['account', 'login', 'conversation', 'revoked'])(
  'discards a late lookup after %s changes',
  async (change) => {
    const context = portal();
    const key = v4();
    context.recovered = [{ key, removing: false }];
    let finish: (value: string) => void = () => {};
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { rerender } = render(composer(context));
    expect(request).not.toHaveBeenCalled();
    const old = batch();
    click('lookup');
    if (change === 'account') mockViewer = 'other';
    if (change === 'revoked') context.current = () => false;
    else if (change === 'conversation')
      rerender(<ChatAttachments scope={context} conversation="other" limit={2} />);
    else rerender(composer(portal()));
    await act(async () => finish(v4()));
    old?.receipts?.confirmRemoval(key);
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Upload accepted.')).toBeNull();
    expect(screen.queryByTestId('mt-chat-file-review')).toBeNull();
  },
);

it('keeps an earlier removal pending across remount and never automatically resends it', async () => {
  const context = portal();
  const key = v4();
  context.recovered = [{ key, removing: true }];
  request.mockResolvedValueOnce(v4());
  render(composer(context));
  expect(request).not.toHaveBeenCalled();
  click('lookup');
  await screen.findByText('Removal not confirmed. Upload not confirmed. Do not upload it again.');
  expect(request.mock.calls[0][1]).toEqual({ action: 'lookup', operation_id: key });
  expect(batch()?.items).toEqual([]);
  expect(screen.queryByTestId('mt-chat-file-remove')).toBeNull();
});

it('only rechecks a pending removal after the viewer confirms the same intent again', async () => {
  const context = portal();
  context.removalReceipts = true;
  const key = v4();
  context.recovered = [{ key, removing: true }];
  request.mockRejectedValueOnce(new AttachmentError(409, 'conflict')).mockResolvedValueOnce(true);
  render(composer(context));
  expect(request).not.toHaveBeenCalled();
  expect(screen.queryByTestId('mt-chat-file-lookup')).toBeNull();
  click('recheck');
  fireEvent.click(screen.getByText('Cancel'));
  expect(request).not.toHaveBeenCalled();
  click('recheck');
  click('confirm');
  await screen.findByText(/Removal not confirmed.*status changed/);
  click('recheck');
  expect(request).toHaveBeenCalledTimes(1);
  click('confirm');
  await screen.findByText('This file has been removed.');
  expect(request).toHaveBeenCalledTimes(2);
  for (const call of request.mock.calls)
    expect(call[1]).toEqual({ action: 'remove', operation_id: key, confirmed: true });
  expect(screen.queryByTestId('mt-chat-file-recheck')).toBeNull();
  expect(batch()?.items).toEqual([]);
});

it.each(['account', 'login', 'conversation', 'clear'])(
  'drops late removal confirmation after %s',
  async (change) => {
    const context = portal();
    context.removalReceipts = true;
    const key = v4();
    context.recovered = [{ key, removing: true }];
    let complete: () => void = () => {};
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          complete = () => resolve(true);
        }),
    );
    const { rerender } = render(composer(context));
    click('recheck');
    click('confirm');
    if (change === 'account') mockViewer = 'other';
    if (change === 'clear') act(() => batch()?.clear());
    else if (change === 'conversation')
      rerender(<ChatAttachments conversation="other" limit={2} scope={context} />);
    else rerender(composer(portal()));
    await act(async () => complete());
    expect(screen.queryByText('This file has been removed.')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
  },
);
