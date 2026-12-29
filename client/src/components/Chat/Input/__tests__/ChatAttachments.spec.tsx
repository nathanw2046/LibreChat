import { getDefaultStore } from 'jotai';
import { uploadAttachment } from 'librechat-data-provider';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { chatAttachments } from '~/store/chatAttachments';
import ChatAttachments from '../ChatAttachments';

let mockViewer = 'owner';
jest.mock('~/hooks/AuthContext', () => ({ useAuthContext: () => ({ user: { id: mockViewer } }) }));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  uploadAttachment: jest.fn(),
}));
const send = jest.mocked(uploadAttachment);
const current = () => getDefaultStore().get(chatAttachments);
const files = [new File(['original'], '明细.xlsx'), new File(['other'], 'scan.pdf')];
function choose() {
  fireEvent.change(screen.getByTestId('mt-chat-files'), { target: { files } });
}
beforeEach(() => {
  mockViewer = 'owner';
  send.mockReset();
  localStorage.clear();
});

it('keeps stable retry keys, ordered receipts and removes failed uploads without exposing any ids', async () => {
  send
    .mockRejectedValueOnce(new Error('private'))
    .mockResolvedValueOnce('id2')
    .mockResolvedValueOnce('id1');
  const { container, unmount } = render(<ChatAttachments conversation="new" limit={2} />);
  choose();
  await screen.findByTestId('mt-chat-file-error');
  await screen.findByTestId('mt-chat-file-ready');
  expect(send).toHaveBeenCalledTimes(2);
  const key = send.mock.calls[0][1];
  expect(send.mock.calls[0][0]).toBe(files[0]);
  expect(current()?.add(files)).toBe(false);
  fireEvent.click(screen.getByTestId('mt-chat-file-retry'));
  await waitFor(() => expect(current()?.items.map((i) => i.id)).toEqual(['id1', 'id2']));
  expect(send.mock.calls[2][1]).toBe(key);
  expect(container.innerHTML).not.toContain(key);
  expect(container.innerHTML).not.toMatch(/id1|id2|private<\/span>/);
  fireEvent.click(screen.getAllByTestId('mt-chat-file-remove')[0]);
  expect(current()?.items.map((i) => i.id)).toEqual(['id2']);
  expect(JSON.stringify(localStorage)).not.toMatch(/scan|明细|id1|id2/);
  unmount();
  expect(current()).toBeNull();
});

it.each(['route', 'viewer'])(
  'discards queued originals and late results when %s changes',
  async (change) => {
    let finish: (id: string) => void = () => {};
    send.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { rerender } = render(<ChatAttachments conversation="new" limit={2} />);
    choose();
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('mt-chat-files')).toBeDisabled();
    if (change === 'viewer') mockViewer = 'second';
    rerender(<ChatAttachments conversation={change === 'route' ? 'other' : 'new'} limit={2} />);
    expect(send.mock.calls[0][2].aborted).toBe(true);
    await act(async () => {
      finish('stale');
    });
    expect(current()?.items).toEqual([]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('scan.pdf')).toBeNull();
  },
);
