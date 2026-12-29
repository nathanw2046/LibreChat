import { QueryKeys } from 'librechat-data-provider';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { fetchConversationMessages } from '~/data-provider/Messages/queries';
import ProjectHistory from '../History';

jest.mock('~/data-provider/Messages/queries', () => ({ fetchConversationMessages: jest.fn() }));
jest.mock('~/hooks/useLocalize', () => () => (key: string) => key);

it.each([403, 503])(
  'hides a recent project answer through check, denial (%s), retry and remount',
  async (status) => {
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 60000 } },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
    const content = 'protected';
    const read = jest.mocked(fetchConversationMessages);
    const key = [QueryKeys.messages, 'bound'];
    const streamKey = ['streamStatus', 'bound'];
    client.setQueryData(streamKey, { resumeState: 'sensitive' });
    client.setQueryData(key, [{ text: 'sensitive' }]);
    let reject!: (reason: unknown) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    );
    const mount = () =>
      render(
        <QueryClientProvider client={client}>
          <ProjectHistory conversationId="bound">
            <div>{content}</div>
          </ProjectHistory>
        </QueryClientProvider>,
      );
    const { unmount } = mount();
    expect(screen.queryByText('protected')).toBeNull();
    await act(async () => reject({ response: { status } }));
    await screen.findByRole('alert');
    expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueryData(streamKey)).toBeUndefined();
    expect(screen.queryByText('protected')).toBeNull();
    let finish!: () => void;
    read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve([]);
        }),
    );
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(finish).toBeDefined());
    expect(screen.queryByText('protected')).toBeNull();
    await act(async () => finish());
    await screen.findByText('protected');
    unmount();
    expect(client.getQueryData(key)).toBeUndefined();
    read.mockRejectedValueOnce({ response: { status } });
    mount();
    await screen.findByRole('alert');
    expect(client.getQueryData(key)).toBeUndefined();
    expect(client.getQueryData(streamKey)).toBeUndefined();
    expect(screen.queryByText('protected')).toBeNull();
  },
);
