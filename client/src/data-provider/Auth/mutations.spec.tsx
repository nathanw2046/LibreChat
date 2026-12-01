import React from 'react';
import { RecoilRoot, useRecoilValue } from 'recoil';
import { dataService } from 'librechat-data-provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useLoginUserMutation, useLogoutUserMutation } from './mutations';
import store from '~/store';

const mockClearStates = jest.fn();
jest.mock('~/hooks/Config/useClearStates', () => ({
  __esModule: true,
  default: () => mockClearStates,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    login: jest.fn(),
    logout: jest.fn(),
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('authentication mutation result ownership', () => {
  let client: QueryClient;
  beforeEach(() => {
    jest.clearAllMocks();
    client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
      logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    });
  });
  afterEach(() => client.clear());
  function wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <RecoilRoot>{children}</RecoilRoot>
      </QueryClientProvider>
    );
  }

  it('does not enable queries or run the error consumer for an older login attempt', async () => {
    const first = {};
    let active = first;
    const pending = deferred<never>();
    jest.mocked(dataService.login).mockReturnValue(pending.promise);
    const onError = jest.fn();
    const { result } = renderHook(
      () => ({
        enabled: useRecoilValue(store.queriesEnabled),
        mutation: useLoginUserMutation({
          onMutate: () => first,
          shouldHandleResult: (context) => context === active,
          onError,
        }),
      }),
      { wrapper },
    );
    let settled: Promise<unknown>;
    act(() => {
      settled = result.current.mutation
        .mutateAsync({ email: 'a@example.com', password: 'example' })
        .catch(() => undefined);
    });
    await waitFor(() => expect(dataService.login).toHaveBeenCalledTimes(1));
    expect(result.current.enabled).toBe(false);
    active = {};
    await act(async () => {
      pending.reject(new Error('old failure'));
      await settled;
    });
    expect(result.current.enabled).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not clear a newer session cache or run consumers for a stale logout response', async () => {
    const first = {};
    let active = first;
    const pending = deferred<{ message: string }>();
    jest.mocked(dataService.logout).mockReturnValue(pending.promise);
    const onSuccess = jest.fn();
    const { result } = renderHook(
      () =>
        useLogoutUserMutation<object>({
          onMutate: () => first,
          shouldHandleResult: (context) => context === active,
          onSuccess,
        }),
      { wrapper },
    );
    let settled: Promise<unknown>;
    act(() => {
      settled = result.current.mutateAsync({});
    });
    await waitFor(() => expect(dataService.logout).toHaveBeenCalledTimes(1));
    active = {};
    client.setQueryData(['new-session-proof'], 'keep');
    await act(async () => {
      pending.resolve({ message: 'old logout' });
      await settled;
    });
    expect(client.getQueryData(['new-session-proof'])).toBe('keep');
    expect(mockClearStates).not.toHaveBeenCalled();
    expect(onSuccess).not.toHaveBeenCalled();
  });
});
