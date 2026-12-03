/** @jest-environment @happy-dom/jest-environment */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { MemoryRouter } from 'react-router-dom';
import { LocalStorageKeys } from 'librechat-data-provider';
import { act, fireEvent, render } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AuthContextProvider, useAuthContext } from '../AuthContext';
import translation from '~/locales/en/translation.json';
import { clearLogoutIntent } from '~/utils/logout';

const mockNavigate = jest.fn();
const mockRefreshMutate = jest.fn();
let mockUserFailure: unknown;
let mockContext: ReturnType<typeof useAuthContext> | undefined;
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));
jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  setTokenHeader: jest.fn(),
}));
jest.mock('~/data-provider', () => ({
  useGetRole: jest.fn(() => ({ data: null })),
  useListRoles: jest.fn(() => ({ data: undefined })),
  useGetUserQuery: jest.fn(() => ({
    data: undefined,
    isError: !!mockUserFailure,
    error: mockUserFailure,
  })),
  useLoginUserMutation: jest.fn(() => ({ mutate: jest.fn() })),
  useLogoutUserMutation: jest.fn(() => ({ mutate: jest.fn() })),
  useRefreshTokenMutation: jest.fn(() => ({ mutate: mockRefreshMutate })),
  endPullRequestSession: jest.fn(),
  clearTitleGenerationState: jest.fn(),
  setPullRequestSessionOwner: jest.fn(),
}));

function Consumer() {
  mockContext = useAuthContext();
  return <div data-testid="auth-state" data-authenticated={mockContext.isAuthenticated} />;
}
function fixture() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={client}>
      <RecoilRoot>
        <MemoryRouter>
          <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
            <Consumer />
          </AuthContextProvider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>
  );
  const view = render(tree());
  return { ...view, update: () => view.rerender(tree()) };
}
function refreshResult() {
  return mockRefreshMutate.mock.calls.at(-1)![1] as {
    onSuccess: (body: unknown) => void;
    onError: (error: unknown) => void;
  };
}

describe('token fault wire responses at the browser component boundary', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    clearLogoutIntent();
    mockUserFailure = undefined;
    mockContext = undefined;
    window.history.replaceState({}, '', '/c/token-fault');
  });
  afterEach(() => {
    jest.useRealTimers();
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('offers manual sign-in for the legacy real invalid_grant 403 wire response', () => {
    const view = fixture();
    act(() =>
      refreshResult().onError({ response: { status: 403, data: 'Invalid OpenID refresh token' } }),
    );
    expect(view.getByRole('alert')).toHaveTextContent(translation.com_auth_error_recovery_reauth);
    expect(view.queryByTestId('auth-state')).not.toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(5000));
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    act(() => fireEvent.click(view.getByRole('button')));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith('/login?redirect=false&reauth=required', {
      replace: true,
    });
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      response: {
        status: 503,
        data: { error: { origin: 'openid_session', recovery: 'manual_retry' } },
      },
    },
    new Error('connection interrupted'),
  ])(
    'keeps real composer draft storage and the warm identity after a user endpoint failure (%p)',
    (failure) => {
      const view = fixture();
      act(() => refreshResult().onSuccess({ token: 'current-token', user: { id: 'same-user' } }));
      act(() => jest.advanceTimersByTime(100));
      const textKey = `${LocalStorageKeys.TEXT_DRAFT}token-fault-fixture`;
      const filesKey = `${LocalStorageKeys.FILES_DRAFT}token-fault-fixture`;
      localStorage.setItem(textKey, 'unfinished question');
      localStorage.setItem(filesKey, JSON.stringify([{ file_id: 'fixture-file' }]));
      mockNavigate.mockClear();
      mockUserFailure = failure;
      view.update();
      expect(view.getByRole('alert')).toHaveTextContent(
        translation.com_auth_error_recovery_unavailable,
      );
      expect(view.getByTestId('auth-state')).toHaveAttribute('data-authenticated', 'true');
      expect(mockContext?.user?.id).toBe('same-user');
      expect(mockContext?.token).toBe('current-token');
      expect(localStorage.getItem(textKey)).toBe('unfinished question');
      expect(localStorage.getItem(filesKey)).toBe(JSON.stringify([{ file_id: 'fixture-file' }]));
      act(() => jest.advanceTimersByTime(5000));
      expect(mockNavigate).not.toHaveBeenCalled();
      expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    },
  );
});
