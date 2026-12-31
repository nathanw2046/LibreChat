/**
 * @jest-environment @happy-dom/jest-environment
 */
import React from 'react';
import { RecoilRoot } from 'recoil';
import { getDefaultStore } from 'jotai';
import { MemoryRouter } from 'react-router-dom';
import { render, act, waitFor, fireEvent } from '@testing-library/react';
import { useQuery, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  FileSources,
  roleDefaults,
  SystemRoles,
  QueryKeys,
  dataService,
  readTwoFactorSetupToken,
  clearTwoFactorSetupToken,
  persistTwoFactorSetupToken,
} from 'librechat-data-provider';
import type { TRole, TUser } from 'librechat-data-provider';
import type { TAuthConfig } from '~/common';
import {
  SESSION_KEY,
  getCachedTTSAudio,
  setCachedTTSAudio,
  retainFileDeletion,
  getTTSCacheGeneration,
  clearRetainedFileDeletions,
  takeRetainedFileDeletions,
} from '~/utils';
import {
  chatFilterStatusAtom,
  chatFilterTagsAtom,
  chatSortAtom,
  resetChatFilterSessionAtom,
} from '~/components/Conversations/chatFilters';
import { clearLogoutIntent, isLogoutSuppressed, publishLogoutIntent } from '~/utils/logout';
import { mcpConnectResultsAtom, mcpServerInitStatesAtom } from '~/store/mcp';
import { AuthContextProvider, useAuthContext } from '../AuthContext';
import { useGetRole as useRoleQuery } from '~/data-provider/roles';
import store from '~/store';

beforeEach(() => {
  clearLogoutIntent();
  mockLoginAttempts.length = 0;
  mockLogoutAttempts.length = 0;
});

const mockNavigate = jest.fn();
jest.mock('react-router-dom', () => ({
  ...jest.requireActual('react-router-dom'),
  useNavigate: () => mockNavigate,
}));

const mockApiBaseUrl = jest.fn(() => '');

jest.mock('librechat-data-provider', () => ({
  ...jest.requireActual('librechat-data-provider'),
  setTokenHeader: jest.fn(),
  dataService: {
    ...jest.requireActual('librechat-data-provider').dataService,
    getRole: jest.fn(),
  },
  apiBaseUrl: () => mockApiBaseUrl(),
}));

let mockCapturedLoginOptions: {
  onSuccess: (...args: unknown[]) => void;
  onError: (...args: unknown[]) => void;
};

let mockCapturedLogoutOptions: {
  onSuccess: (...args: unknown[]) => void;
  onError: (...args: unknown[]) => void;
};

const mockEndPullRequestSession = jest.fn();
const mockClearTitleGenerationState = jest.fn();
const mockRefreshMutate = jest.fn();
const mockLoginMutate = jest.fn();
const mockLogoutMutate = jest.fn();
let mockCapturedAuthContext: ReturnType<typeof useAuthContext> | undefined;
type AttemptResult = { onSuccess: (data: unknown) => void; onError: (error: unknown) => void };
const mockLoginAttempts: AttemptResult[] = [];
const mockLogoutAttempts: AttemptResult[] = [];

jest.mock('~/data-provider', () => ({
  useLoginUserMutation: jest.fn((options) => {
    mockLoginMutate.mockImplementation((variables) => {
      const context = options.onMutate?.(variables);
      mockLoginAttempts.push({
        onSuccess: (data) => options.onSuccess(data, variables, context),
        onError: (error) => options.onError(error, variables, context),
      });
    });
    // Existing handler tests create a real invocation before delivering its result.
    mockCapturedLoginOptions = {
      onSuccess: (data) => {
        mockCapturedAuthContext?.login({ email: 'fixture@example.com', password: 'fixture' });
        mockLoginAttempts.at(-1)?.onSuccess(data);
      },
      onError: (error) => {
        mockCapturedAuthContext?.login({ email: 'fixture@example.com', password: 'fixture' });
        mockLoginAttempts.at(-1)?.onError(error);
      },
    };
    return { mutate: mockLoginMutate };
  }),
  useLogoutUserMutation: jest.fn((options) => {
    mockLogoutMutate.mockImplementation((variables) => {
      const context = options.onMutate?.(variables);
      mockLogoutAttempts.push({
        onSuccess: (data) => options.onSuccess(data, variables, context),
        onError: (error) => options.onError(error, variables, context),
      });
    });
    mockCapturedLogoutOptions = {
      onSuccess: (data) => {
        mockCapturedAuthContext?.logout();
        mockLogoutAttempts.at(-1)?.onSuccess(data);
      },
      onError: (error) => {
        mockCapturedAuthContext?.logout();
        mockLogoutAttempts.at(-1)?.onError(error);
      },
    };
    return { mutate: mockLogoutMutate };
  }),
  useRefreshTokenMutation: jest.fn(() => ({ mutate: mockRefreshMutate })),
  useGetUserQuery: jest.fn(() => ({
    data: undefined,
    isError: false,
    error: null,
  })),
  useGetRole: jest.fn(() => ({ data: null })),
  endPullRequestSession: jest.fn(() => mockEndPullRequestSession()),
  clearTitleGenerationState: jest.fn(() => mockClearTitleGenerationState()),
  setPullRequestSessionOwner: jest.fn(),
  useListRoles: jest.fn(() => ({ data: undefined })),
}));

const authConfig: TAuthConfig = { loginRedirect: '/login', test: true };

function TestConsumer() {
  const ctx = useAuthContext();
  mockCapturedAuthContext = ctx;
  return (
    <div
      data-testid="consumer"
      data-authenticated={ctx.isAuthenticated}
      data-auth-ready={ctx.isAuthReady}
      data-error={ctx.error ?? ''}
      data-roles={JSON.stringify(ctx.roles ?? {})}
    />
  );
}

function renderProvider() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <MemoryRouter>
          <AuthContextProvider authConfig={authConfig}>
            <TestConsumer />
          </AuthContextProvider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>
  );
  const result = render(tree());
  return { ...result, rerenderProvider: () => result.rerender(tree()) };
}

/** Renders without test:true so silentRefresh actually runs */
function renderProviderLive() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <MemoryRouter>
          <AuthContextProvider authConfig={{ loginRedirect: '/login' }}>
            <TestConsumer />
          </AuthContextProvider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

function renderOptionalProvider() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <RecoilRoot>
        <MemoryRouter>
          <AuthContextProvider authConfig={{ loginRedirect: '/login', optional: true }}>
            <TestConsumer />
          </AuthContextProvider>
        </MemoryRouter>
      </RecoilRoot>
    </QueryClientProvider>,
  );
}

describe('AuthContextProvider: test mode', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('is ready without starting silent refresh', () => {
    const { getByTestId } = renderProvider();

    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'true');
    expect(mockRefreshMutate).not.toHaveBeenCalled();
  });

  it('preserves auth context when mutation result objects change without an auth change', () => {
    const { rerenderProvider } = renderProvider();
    const previousContext = mockCapturedAuthContext;

    rerenderProvider();

    expect(mockCapturedAuthContext?.login).toBe(previousContext?.login);
    expect(mockCapturedAuthContext?.logout).toBe(previousContext?.logout);
    expect(mockCapturedAuthContext).toBe(previousContext);
  });
});

describe('AuthContextProvider two-factor login handoff', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockCapturedAuthContext = undefined;
    window.history.replaceState({}, '', '/login');
  });

  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('routes unenrolled users to required setup', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'setup-token',
      });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login/2fa/setup', { replace: true });
    /** The credential is handed over out of band, never through the address bar. */
    expect(readTwoFactorSetupToken()).toBe('setup-token');
  });

  it('retains a non-default destination through setup reload and consumes it after completion', () => {
    window.history.replaceState(
      {},
      '',
      '/login?redirect_to=%2Fc%2Fredirect-lifecycle-proof%3Fmodel%3Dtest',
    );
    const firstRender = renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'setup-token',
      });
    });

    expect(sessionStorage.getItem(SESSION_KEY)).toBe('/c/redirect-lifecycle-proof?model=test');
    firstRender.unmount();
    window.history.replaceState({}, '', '/login/2fa/setup');
    renderProvider();

    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });

    expect(mockNavigate).toHaveBeenLastCalledWith('/c/redirect-lifecycle-proof?model=test', {
      replace: true,
    });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();

    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    expect(mockNavigate).toHaveBeenLastCalledWith('/c/new', { replace: true });
  });

  it('keeps enrolled users on the existing verification route', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        tempToken: 'challenge-token',
      });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login/2fa?tempToken=challenge-token', {
      replace: true,
    });
  });

  /**
   * An abandoned setup token outlives the screen that staged it, so a later sign-in in the same tab
   * must not leave the previous user's enrollment credential available to finish.
   */
  it('drops an abandoned setup token when the next sign-in succeeds', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'abandoned-token',
      });
    });
    expect(readTwoFactorSetupToken()).toBe('abandoned-token');

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        token: 'other-user-token',
        user: { id: 'user-2' },
      });
    });

    expect(readTwoFactorSetupToken()).toBe('');
  });

  it('drops an abandoned setup token when the next sign-in is challenged', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'abandoned-token',
      });
    });

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        tempToken: 'challenge-token',
      });
    });

    expect(readTwoFactorSetupToken()).toBe('');
  });

  it('drops an abandoned setup token when the next sign-in fails', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'abandoned-token',
      });
    });

    act(() => {
      mockCapturedLoginOptions.onError({ response: { status: 401 } });
    });

    expect(readTwoFactorSetupToken()).toBe('');
  });

  it('still hands the fresh credential to a setup that follows another sign-in', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'first-token',
      });
    });

    act(() => {
      mockCapturedLoginOptions.onSuccess({
        twoFAPending: true,
        twoFASetupRequired: true,
        tempToken: 'second-token',
      });
    });

    expect(readTwoFactorSetupToken()).toBe('second-token');
  });
});

describe('AuthContextProvider: login onError redirect handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/login');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('preserves a valid redirect_to param across login failure', () => {
    window.history.replaceState({}, '', '/login?redirect_to=%2Fc%2Fabc123');

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login?redirect_to=%2Fc%2Fabc123', {
      replace: true,
    });
  });

  it('drops redirect_to when it contains an absolute URL (open-redirect prevention)', () => {
    window.history.replaceState({}, '', '/login?redirect_to=https%3A%2F%2Fevil.com');

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login', { replace: true });
  });

  it('drops redirect_to when it points to /login (recursive redirect prevention)', () => {
    window.history.replaceState({}, '', '/login?redirect_to=%2Flogin');

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login', { replace: true });
  });

  it('navigates to plain /login when no redirect_to param exists', () => {
    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Server error' });
    });

    expect(mockNavigate).toHaveBeenCalledWith('/login', { replace: true });
  });

  it.each(['auth_cross_origin', 'TWO_FACTOR_FEDERATED_LOGIN_BLOCKED'])(
    'surfaces the recognized %s rejection code instead of the HTTP status message',
    (code) => {
      jest.useFakeTimers();
      const { getByTestId } = renderProvider();

      act(() => {
        mockCapturedLoginOptions.onError({
          message: 'Request failed with status code 403',
          response: { data: { code } },
        });
        jest.advanceTimersByTime(400);
      });

      expect(getByTestId('consumer')).toHaveAttribute('data-error', code);
      jest.useRealTimers();
    },
  );

  it('keeps the HTTP status message for other rejections that carry a code', () => {
    jest.useFakeTimers();
    const { getByTestId } = renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({
        message: 'Request failed with status code 429',
        response: { data: { message: 'Too many login attempts', code: 'something_else' } },
      });
      jest.advanceTimersByTime(400);
    });

    expect(getByTestId('consumer')).toHaveAttribute(
      'data-error',
      'Request failed with status code 429',
    );
    jest.useRealTimers();
  });

  it('preserves redirect_to with query params and hash', () => {
    const target = '/c/abc123?model=gpt-4#section';
    window.history.replaceState({}, '', `/login?redirect_to=${encodeURIComponent(target)}`);

    renderProvider();

    act(() => {
      mockCapturedLoginOptions.onError({ message: 'Invalid credentials' });
    });

    const navigatedUrl = mockNavigate.mock.calls[0][0] as string;
    const params = new URLSearchParams(navigatedUrl.split('?')[1]);
    expect(decodeURIComponent(params.get('redirect_to')!)).toBe(target);
  });
});

describe('AuthContextProvider — logout onSuccess/onError handling', () => {
  const mockSetTokenHeader = jest.requireMock('librechat-data-provider').setTokenHeader;

  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/c/some-chat');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('calls window.location.replace and setTokenHeader(undefined) when redirect is present', () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});

    renderProvider();

    act(() => {
      mockCapturedLogoutOptions.onSuccess({
        message: 'Logout successful',
        redirect: 'https://idp.example.com/logout?id_token_hint=abc',
      });
    });

    expect(replaceSpy).toHaveBeenCalledWith('https://idp.example.com/logout?id_token_hint=abc');
    expect(mockSetTokenHeader).toHaveBeenCalledWith(undefined);
  });
  it('resets account-scoped chat filters at the logout session boundary', () => {
    const jotaiStore = getDefaultStore();
    jotaiStore.set(chatFilterStatusAtom, 'archived');
    jotaiStore.set(chatFilterTagsAtom, ['legacy-bookmark']);
    jotaiStore.set(chatSortAtom, { field: 'title', direction: 'asc' });

    renderProvider();

    act(() => {
      mockCapturedLogoutOptions.onSuccess({ message: 'Logout successful' });
    });

    expect(jotaiStore.get(chatFilterStatusAtom)).toBe('active');
    expect(jotaiStore.get(chatFilterTagsAtom)).toEqual([]);
    expect(jotaiStore.get(chatSortAtom)).toEqual({ field: 'title', direction: 'asc' });
    jotaiStore.set(resetChatFilterSessionAtom);
  });

  it('clears MCP connection results and pending OAuth at logout', () => {
    const session = getDefaultStore();
    session.set(mcpConnectResultsAtom, {
      server: { id: 'attempt', configKey: 'user-config', state: 'connected' },
    });
    session.set(mcpServerInitStatesAtom, {
      server: {
        isInitializing: true,
        isCancellable: true,
        oauthUrl: 'https://auth.example.test',
        oauthStartTime: Date.now(),
        connectionDeferred: false,
      },
    });
    renderProvider();
    act(() => {
      mockCapturedLogoutOptions.onSuccess({ message: 'Logout successful' });
    });
    expect(session.get(mcpConnectResultsAtom)).toEqual({});
    expect(session.get(mcpServerInitStatesAtom)).toEqual({});
  });

  it('ends the sidebar pull request queue at the logout session boundary', () => {
    mockEndPullRequestSession.mockClear();
    renderProvider();

    act(() => {
      mockCapturedLogoutOptions.onSuccess({ message: 'Logout successful' });
    });

    expect(mockEndPullRequestSession).toHaveBeenCalled();
  });

  it('clears module-level title generation state at the logout session boundary', () => {
    mockClearTitleGenerationState.mockClear();
    renderProvider();

    act(() => {
      mockCapturedLogoutOptions.onSuccess({ message: 'Logout successful' });
    });

    expect(mockClearTitleGenerationState).toHaveBeenCalled();
  });

  it('does not end the sidebar pull request queue while a session is being established', () => {
    mockEndPullRequestSession.mockClear();
    renderProvider();

    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });

    expect(mockEndPullRequestSession).not.toHaveBeenCalled();
  });

  it('does not call window.location.replace when redirect is absent', async () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});

    renderProvider();

    act(() => {
      mockCapturedLogoutOptions.onSuccess({ message: 'Logout successful' });
    });

    expect(replaceSpy).not.toHaveBeenCalled();
  });

  it('does not trigger silentRefresh after OIDC redirect', () => {
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});

    renderProviderLive();
    mockRefreshMutate.mockClear();

    act(() => {
      mockCapturedLogoutOptions.onSuccess({
        message: 'Logout successful',
        redirect: 'https://idp.example.com/logout?id_token_hint=abc',
      });
    });

    expect(replaceSpy).toHaveBeenCalled();
    expect(mockRefreshMutate).not.toHaveBeenCalled();
  });
});

describe('AuthContextProvider — silentRefresh post-login redirect', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('navigates to stored sessionStorage redirect after successful token refresh', () => {
    jest.useFakeTimers();
    sessionStorage.setItem(SESSION_KEY, '/c/new?endpoint=bedrock&model=claude-sonnet-4-6');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/new?endpoint=bedrock&model=claude-sonnet-4-6', {
      replace: true,
    });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
    jest.useRealTimers();
  });

  /**
   * A federated sign-in lands here rather than through the login mutation, so the previous user's
   * abandoned enrollment credential has to be dropped on this path too.
   */
  it('drops an abandoned setup token when a refresh sign-in is accepted', () => {
    jest.useFakeTimers();
    persistTwoFactorSetupToken('abandoned-token');

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(readTwoFactorSetupToken()).toBe('');
    jest.useRealTimers();
  });

  it('routes an unenrolled refresh session to setup and preserves the requested destination', () => {
    window.history.replaceState({}, '', '/c/requested?model=test#latest');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ twoFASetupRequired: true, tempToken: 'setup token' });
    });

    expect(sessionStorage.getItem(SESSION_KEY)).toBe('/c/requested?model=test#latest');
    expect(mockNavigate).toHaveBeenCalledWith('/login/2fa/setup', { replace: true });
    /** Carried verbatim rather than URL-encoded, because it never enters a URL. */
    expect(readTwoFactorSetupToken()).toBe('setup token');
  });

  it('navigates to current URL when no stored redirect exists', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/c/new');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/new', { replace: true });
    jest.useRealTimers();
  });

  it('keeps the enforcement destination when refresh lands on the setup route', () => {
    window.history.replaceState({}, '', '/login/2fa/setup?redirect_to=%2Fc%2Frequested');
    persistTwoFactorSetupToken('setup-token');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ twoFASetupRequired: true, tempToken: 'refreshed token' });
    });

    /** Replacing the route again would drop the query holding the only copy of the destination. */
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?redirect_to=%2Fc%2Frequested');
    /** The setup route is not a safe redirect, so it must never be banked as one either. */
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
    expect(readTwoFactorSetupToken()).toBe('refreshed token');
  });

  it('keeps a required setup route mounted when refresh fails after reload', () => {
    window.history.replaceState({}, '', '/login/2fa/setup');
    persistTwoFactorSetupToken('setup-token');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: Error) => void },
    ];

    act(() => refreshOptions.onError(new Error('No refresh session')));

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/login/2fa/setup');
  });

  it('keeps a required setup route mounted when refresh returns no token after reload', () => {
    window.history.replaceState({}, '', '/login/2fa/setup');
    persistTwoFactorSetupToken('setup-token');
    renderProviderLive();
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => refreshOptions.onSuccess({}));

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe('/login/2fa/setup');
  });

  it('does not re-trigger silentRefresh after successful redirect', () => {
    jest.useFakeTimers();
    sessionStorage.setItem(SESSION_KEY, '/c/abc?endpoint=bedrock');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];
    mockRefreshMutate.mockClear();

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenCalledWith('/c/abc?endpoint=bedrock', { replace: true });
    expect(mockRefreshMutate).not.toHaveBeenCalled();
    jest.useRealTimers();
  });

  it('falls back to current URL for unsafe stored redirect', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/c/new');
    sessionStorage.setItem(SESSION_KEY, 'https://evil.com/steal');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/new', { replace: true });
    expect(mockNavigate).not.toHaveBeenCalledWith('https://evil.com/steal', expect.anything());
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — optional authentication', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/share/share-1');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('keeps a public route visible when no refresh token exists', () => {
    renderOptionalProvider();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];
    act(() => {
      refreshOptions.onSuccess(undefined);
    });

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="consumer"]')).toHaveAttribute(
      'data-auth-ready',
      'true',
    );
  });

  it('keeps a public route visible when session refresh fails', () => {
    renderOptionalProvider();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onError: (error: unknown) => void },
    ];
    act(() => {
      refreshOptions.onError(new Error('No session'));
    });

    expect(mockNavigate).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="consumer"]')).toHaveAttribute(
      'data-auth-ready',
      'true',
    );
  });
});

describe('AuthContextProvider — prerendered page', () => {
  const setPrerendering = (value: boolean) =>
    Object.defineProperty(document, 'prerendering', { configurable: true, value });

  beforeEach(() => {
    jest.clearAllMocks();
    setPrerendering(true);
  });

  afterEach(() => {
    delete (document as Document & { prerendering?: boolean }).prerendering;
  });

  it('defers the silent refresh until the prerendered page is shown', () => {
    renderProviderLive();

    expect(mockRefreshMutate).not.toHaveBeenCalled();

    setPrerendering(false);
    act(() => {
      document.dispatchEvent(new Event('prerenderingchange'));
    });

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });
});

describe('AuthContextProvider — silentRefresh subdirectory deployment', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockApiBaseUrl.mockReturnValue('/chat');
  });

  afterEach(() => {
    mockApiBaseUrl.mockReturnValue('');
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('strips base path from window.location.pathname before navigating (prevents /chat/chat doubling)', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/chat/c/abc123?model=gpt-4');

    renderProviderLive();

    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/c/abc123?model=gpt-4', { replace: true });
    expect(mockNavigate).not.toHaveBeenCalledWith(
      expect.stringContaining('/chat/c/'),
      expect.anything(),
    );
    jest.useRealTimers();
  });

  it('falls back to root when window.location.pathname equals the base path', () => {
    jest.useFakeTimers();
    window.history.replaceState({}, '', '/chat');

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'new-token' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(mockNavigate).toHaveBeenCalledWith('/', { replace: true });
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — logout error handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, '', '/c/some-chat');
  });

  afterEach(() => {
    window.history.replaceState({}, '', '/');
  });

  it('clears auth state on logout error without external redirect', () => {
    jest.useFakeTimers();
    const replaceSpy = jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    const { getByTestId } = renderProvider();

    act(() => {
      mockCapturedLogoutOptions.onError(new Error('Logout failed'));
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(getByTestId('consumer').getAttribute('data-authenticated')).toBe('false');
    jest.useRealTimers();
  });
});

describe('AuthContextProvider — custom role detection and fetching', () => {
  const mockUseGetRole = jest.requireMock('~/data-provider').useGetRole;
  const staffPermissions = {
    name: 'STAFF',
    permissions: { PROMPTS: { USE: true, CREATE: false, SHARE: false, SHARE_PUBLIC: false } },
  };

  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it('calls useGetRole with the custom role name and enabled: true for custom role users', () => {
    jest.useFakeTimers();

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'STAFF' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const staffCalls = mockUseGetRole.mock.calls.filter(([name]: [string]) => name === 'STAFF');
    expect(staffCalls.length).toBeGreaterThan(0);
    const lastStaffCall = staffCalls[staffCalls.length - 1];
    expect(lastStaffCall[1]).toEqual(expect.objectContaining({ enabled: true }));

    jest.useRealTimers();
  });

  it('calls useGetRole with enabled: false for USER role users', () => {
    jest.useFakeTimers();

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'USER' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const sentinelCalls = mockUseGetRole.mock.calls.filter(([name]: [string]) => name === '_');
    expect(sentinelCalls.length).toBeGreaterThan(0);
    for (const call of sentinelCalls) {
      expect(call[1]).toEqual(expect.objectContaining({ enabled: false }));
    }

    jest.useRealTimers();
  });

  it('calls useGetRole with enabled: false for ADMIN role users', () => {
    jest.useFakeTimers();

    renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'ADMIN' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const sentinelCalls = mockUseGetRole.mock.calls.filter(([name]: [string]) => name === '_');
    expect(sentinelCalls.length).toBeGreaterThan(0);
    for (const call of sentinelCalls) {
      expect(call[1]).toEqual(expect.objectContaining({ enabled: false }));
    }

    jest.useRealTimers();
  });

  it('includes custom role data in the roles context map when loaded', () => {
    jest.useFakeTimers();
    mockUseGetRole.mockImplementation((name: string, opts?: { enabled?: boolean }) => {
      if (name === 'STAFF' && opts?.enabled) {
        return { data: staffPermissions };
      }
      return { data: null };
    });

    const { getByTestId } = renderProviderLive();

    const [, refreshOptions] = mockRefreshMutate.mock.calls[0] as [
      unknown,
      { onSuccess: (data: unknown) => void },
    ];

    act(() => {
      refreshOptions.onSuccess({ user: { id: '1', role: 'STAFF' }, token: 'tok' });
    });
    act(() => {
      jest.advanceTimersByTime(100);
    });

    const rolesAttr = getByTestId('consumer').getAttribute('data-roles') ?? '{}';
    const roles = JSON.parse(rolesAttr);
    expect(roles).toHaveProperty('STAFF');
    expect(roles.STAFF).toEqual(staffPermissions);

    mockUseGetRole.mockReturnValue({ data: null });
    jest.useRealTimers();
  });
});

describe('AuthContextProvider: enrollment hand-off that keeps the document', () => {
  const mockUseGetUserQuery = jest.requireMock('~/data-provider').useGetUserQuery;

  const dispatchHandoff = (inDocument: boolean) =>
    act(() => {
      window.dispatchEvent(
        new CustomEvent('authRedirectStarted', {
          detail: { href: '/login/2fa/setup', inDocument },
        }),
      );
    });

  const lastUserQueryConfig = () => {
    const calls = mockUseGetUserQuery.mock.calls;
    return calls[calls.length - 1][0];
  };

  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    mockCapturedAuthContext = undefined;
    window.history.replaceState({}, '', '/c/some-chat');
  });

  afterEach(() => {
    clearRetainedFileDeletions();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    window.history.replaceState({}, '', '/');
  });

  it('finishes enrollment with a ready session that can retain its own failed deletions', () => {
    clearRetainedFileDeletions();
    const { getByTestId } = renderProviderLive();
    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'false');

    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    const deletion = {
      file_id: 'enrolled-user-file',
      embedded: false,
      filepath: '/uploads/user-1/file.txt',
      source: FileSources.local,
    };
    retainFileDeletion(deletion);

    expect(getByTestId('consumer')).toHaveAttribute('data-auth-ready', 'true');
    expect(takeRetainedFileDeletions()).toEqual([deletion]);

    dispatchHandoff(true);
    expect(takeRetainedFileDeletions()).toEqual([]);
    retainFileDeletion(deletion);
    expect(takeRetainedFileDeletions()).toEqual([]);
  });

  /**
   * Where session storage is blocked the hand-off routes in place instead of replacing the
   * document, so this provider stays mounted and the session it redirects away from would live on.
   * An enabled user query leaves for the login page as soon as it fails, which would pull the user
   * off the enrollment the server is demanding.
   */
  it('releases the replaced session so its user query cannot navigate away', () => {
    const jotaiStore = getDefaultStore();
    jotaiStore.set(chatFilterStatusAtom, 'archived');
    jotaiStore.set(chatFilterTagsAtom, ['previous-session']);
    const { getByTestId } = renderProvider();

    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    expect(getByTestId('consumer').getAttribute('data-authenticated')).toBe('true');
    expect(lastUserQueryConfig()).toEqual(expect.objectContaining({ enabled: true }));

    dispatchHandoff(true);

    expect(getByTestId('consumer').getAttribute('data-authenticated')).toBe('false');
    expect(lastUserQueryConfig()).toEqual(expect.objectContaining({ enabled: false }));
    expect(jotaiStore.get(chatFilterStatusAtom)).toBe('active');
    expect(jotaiStore.get(chatFilterTagsAtom)).toEqual([]);
  });

  /** A replaced document discards the session on its own, so nothing is released early here. */
  it('leaves the session alone when the hand-off replaces the document', () => {
    const { getByTestId } = renderProvider();

    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });

    dispatchHandoff(false);

    expect(getByTestId('consumer').getAttribute('data-authenticated')).toBe('true');
    expect(lastUserQueryConfig()).toEqual(expect.objectContaining({ enabled: true }));
  });

  /** With storage blocked the in-memory mirror is the only copy the setup screen can read. */
  it('keeps the setup credential the surviving document is holding', () => {
    renderProvider();

    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', { id: 'user-1' } as never);
    });
    persistTwoFactorSetupToken('setup-token');

    dispatchHandoff(true);

    expect(readTwoFactorSetupToken()).toBe('setup-token');
  });
});

describe('AuthContextProvider: read-aloud cache at every session end', () => {
  const mockUseGetUserQuery = jest.requireMock('~/data-provider').useGetUserQuery;
  const cacheAudio = () =>
    setCachedTTSAudio('departing', new Blob(['audio']), getTTSCacheGeneration());
  const refreshOptions = () =>
    mockRefreshMutate.mock.calls[0][1] as {
      onSuccess: (data: unknown) => void;
      onError: (error: unknown) => void;
    };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(window.location, 'replace').mockImplementation(() => {});
    cacheAudio();
  });

  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState({}, '', '/');
  });

  it('empties on logout', () => {
    renderProvider();
    act(() => mockCapturedLogoutOptions.onSuccess({ message: 'Logout successful' }));
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties on an IdP logout redirect', () => {
    renderProvider();
    act(() =>
      mockCapturedLogoutOptions.onSuccess({
        message: 'Logout successful',
        redirect: 'https://idp.example.com/logout',
      }),
    );
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties when the logout request fails', () => {
    renderProvider();
    act(() => mockCapturedLogoutOptions.onError(new Error('network')));
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties when the refresh token is rejected', () => {
    renderProviderLive();
    act(() => refreshOptions().onError({ response: { status: 401 } }));
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties when a refresh returns no session', () => {
    renderProviderLive();
    act(() => refreshOptions().onSuccess({}));
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('empties when the user query fails', () => {
    mockUseGetUserQuery.mockReturnValue({
      data: undefined,
      isError: true,
      error: { response: { status: 401 } },
    });
    renderProvider();
    expect(getCachedTTSAudio('departing')).toBeUndefined();
    mockUseGetUserQuery.mockReturnValue({ data: undefined, isError: false, error: null });
  });

  it('empties when a different account signs in without a logout', () => {
    jest.useFakeTimers();
    renderProviderLive();
    act(() => {
      refreshOptions().onSuccess({ user: { id: 'first', role: 'USER' }, token: 'first-token' });
      jest.advanceTimersByTime(100);
    });
    cacheAudio();
    act(() => {
      mockCapturedAuthContext?.completeAuthentication('second-token', { id: 'second' } as never);
    });
    expect(getCachedTTSAudio('departing')).toBeUndefined();
  });

  it('keeps the cache when the same account signs in again', () => {
    renderProvider();
    act(() => {
      mockCapturedAuthContext?.completeAuthentication('token', { id: 'same' } as never);
    });
    cacheAudio();
    act(() => {
      mockCapturedAuthContext?.completeAuthentication('token-2', { id: 'same' } as never);
    });
    expect(getCachedTTSAudio('departing')).toBeDefined();
  });
});

describe('AuthContextProvider: browser setup destination', () => {
  const destination = '/code/setup/browser-attempt';
  const authenticated = { token: 'auth-token', user: { id: 'setup-user', role: 'USER' } };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    mockCapturedAuthContext = undefined;
    window.history.replaceState({}, '', `/login?redirect_to=${encodeURIComponent(destination)}`);
  });

  afterEach(() => {
    jest.useRealTimers();
    sessionStorage.clear();
    clearTwoFactorSetupToken();
    mockApiBaseUrl.mockReturnValue('');
    window.history.replaceState({}, '', '/');
  });

  it('returns password sign-in to the setup without approving it', () => {
    renderProvider();
    act(() => mockCapturedLoginOptions.onSuccess(authenticated));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it('retains the destination through the normal 2FA challenge', () => {
    renderProvider();
    act(() => mockCapturedLoginOptions.onSuccess({ twoFAPending: true, tempToken: 'challenge' }));
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
    window.history.replaceState({}, '', '/login/2fa?tempToken=challenge');
    act(() =>
      mockCapturedAuthContext?.completeAuthentication(
        authenticated.token,
        authenticated.user as never,
      ),
    );
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it('retains the destination through mandatory 2FA enrollment and reload', () => {
    const first = renderProvider();
    act(() =>
      mockCapturedLoginOptions.onSuccess({ twoFASetupRequired: true, tempToken: 'enrollment' }),
    );
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
    first.unmount();
    window.history.replaceState({}, '', '/login/2fa/setup');
    renderProvider();
    act(() =>
      mockCapturedAuthContext?.completeAuthentication(
        authenticated.token,
        authenticated.user as never,
      ),
    );
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
  });

  it.each(['OAuth', 'OIDC'])('returns %s silent refresh to the stored setup destination', () => {
    sessionStorage.setItem(SESSION_KEY, destination);
    window.history.replaceState({}, '', '/');
    renderProviderLive();
    const options = mockRefreshMutate.mock.calls[0][1] as { onSuccess: (data: unknown) => void };
    act(() => options.onSuccess(authenticated));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
    expect(sessionStorage.getItem(SESSION_KEY)).toBeNull();
  });

  it('keeps the exact setup destination when refreshing under a basename', () => {
    mockApiBaseUrl.mockReturnValue('/librechat');
    window.history.replaceState({}, '', `/librechat${destination}`);
    renderProviderLive();
    const options = mockRefreshMutate.mock.calls[0][1] as { onSuccess: (data: unknown) => void };
    act(() => options.onSuccess(authenticated));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith(destination, { replace: true });
  });

  it('preserves the setup destination through refresh-enforced enrollment under a basename', () => {
    mockApiBaseUrl.mockReturnValue('/librechat');
    window.history.replaceState({}, '', `/librechat${destination}`);
    renderProviderLive();
    const options = mockRefreshMutate.mock.calls[0][1] as { onSuccess: (data: unknown) => void };
    act(() => options.onSuccess({ twoFASetupRequired: true, tempToken: 'enrollment' }));
    expect(sessionStorage.getItem(SESSION_KEY)).toBe(destination);
    expect(mockNavigate).toHaveBeenLastCalledWith('/login/2fa/setup', { replace: true });
  });
});

describe('AuthContextProvider: role request priority', () => {
  const mockUseGetRole = jest.requireMock('~/data-provider').useGetRole;
  let queryClient: QueryClient;
  let requests: string[];
  let resolveRoles: Map<string, (role: TRole) => void>;

  const roleData = (name: string): TRole => ({
    name,
    permissions: {
      ...roleDefaults[SystemRoles.USER].permissions,
      PROMPTS: { USE: true, CREATE: false, SHARE: false, SHARE_PUBLIC: false },
    },
  });

  function Discovery() {
    const { isAuthenticated } = useAuthContext();
    useQuery(
      ['auth-priority-discovery'],
      async () => {
        requests.push('discovery');
        return [];
      },
      { enabled: isAuthenticated },
    );
    return <TestConsumer />;
  }

  function renderPriorityProvider() {
    return render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot>
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <Discovery />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
  }

  function authenticate(role: string) {
    act(() => {
      mockCapturedAuthContext?.completeAuthentication('auth-token', {
        id: 'priority-user',
        role,
      } as TUser);
    });
  }

  beforeEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
    sessionStorage.clear();
    mockCapturedAuthContext = undefined;
    requests = [];
    resolveRoles = new Map();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 3, retryDelay: 0 }, mutations: { retry: false } },
      logger: { log: console.log, warn: console.warn, error: jest.fn() },
    });
    mockUseGetRole.mockImplementation(useRoleQuery);
    jest
      .mocked(dataService.getRole)
      .mockReset()
      .mockImplementation((name) => {
        requests.push(name);
        return new Promise<TRole>((resolve) => resolveRoles.set(name, resolve));
      });
  });

  afterEach(() => {
    queryClient.clear();
    mockUseGetRole.mockReturnValue({ data: null });
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  it.each([
    ['USER', ['USER']],
    ['ADMIN', ['USER', 'ADMIN']],
    ['STAFF', ['USER', 'STAFF']],
  ])('starts %s permissions once before descendant discovery', async (role, expectedRoles) => {
    const { getByTestId } = renderPriorityProvider();
    authenticate(role);

    expect(requests).toEqual([...expectedRoles, 'discovery']);
    expect(dataService.getRole).toHaveBeenCalledTimes(expectedRoles.length);
    expect(JSON.parse(getByTestId('consumer').getAttribute('data-roles') ?? '{}')).toEqual({
      USER: null,
      ADMIN: null,
    });

    await act(async () => {
      for (const name of expectedRoles) {
        resolveRoles.get(name)?.(roleData(name));
      }
    });
    await waitFor(() => {
      expect(JSON.parse(getByTestId('consumer').getAttribute('data-roles') ?? '{}')).toEqual({
        USER: roleData('USER'),
        ADMIN: role === 'ADMIN' ? roleData('ADMIN') : null,
        ...(role === 'STAFF' ? { STAFF: roleData('STAFF') } : {}),
      });
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(expectedRoles.length);
    expect(queryClient.getQueryData([QueryKeys.roles, '_'])).toBeUndefined();
  });

  it('does not fetch roles for an unauthenticated stored user or a user without a role', () => {
    const { unmount } = renderPriorityProvider();
    expect(requests).toEqual([]);
    unmount();

    render(
      <QueryClientProvider client={queryClient}>
        <RecoilRoot
          initializeState={({ set }) => set(store.user, { id: 'stored', role: 'ADMIN' } as TUser)}
        >
          <MemoryRouter>
            <AuthContextProvider authConfig={authConfig}>
              <Discovery />
            </AuthContextProvider>
          </MemoryRouter>
        </RecoilRoot>
      </QueryClientProvider>,
    );
    expect(requests).toEqual([]);
    authenticate('');
    expect(requests).toEqual(['discovery']);
    expect(dataService.getRole).not.toHaveBeenCalled();
  });

  it('keeps failures permissionless and preserves remount retry and invalidation', async () => {
    const failure = new Error('role unavailable');
    jest
      .mocked(dataService.getRole)
      .mockRejectedValueOnce(failure)
      .mockResolvedValue(roleData('USER'));
    const { getByTestId, rerender } = renderPriorityProvider();
    authenticate('USER');

    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.roles, 'USER'])?.status).toBe('error');
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState([QueryKeys.roles, 'USER'])?.fetchFailureCount).toBe(1);
    expect(JSON.parse(getByTestId('consumer').getAttribute('data-roles') ?? '{}')).toEqual({
      USER: null,
      ADMIN: null,
    });

    function AnotherRoleObserver() {
      useRoleQuery('USER');
      return null;
    }
    rerender(
      <QueryClientProvider client={queryClient}>
        <AnotherRoleObserver />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(queryClient.getQueryState([QueryKeys.roles, 'USER'])?.status).toBe('success');
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(2);
    await act(async () => {
      await queryClient.invalidateQueries([QueryKeys.roles, 'USER']);
    });
    expect(dataService.getRole).toHaveBeenCalledTimes(3);
    expect(queryClient.getQueryData([QueryKeys.roles, 'USER'])).toEqual(roleData('USER'));
  });
});

describe('AuthContextProvider: bounded recovery and explicit exit', () => {
  const userResult = jest.requireMock('~/data-provider').useGetUserQuery;
  const tokenHeader = jest.requireMock('librechat-data-provider').setTokenHeader;
  const response = (status: number, data?: unknown) => ({ response: { status, data } });
  const refreshOptions = () =>
    mockRefreshMutate.mock.calls.at(-1)?.[1] as {
      onSuccess: (data: unknown) => void;
      onError: (error: unknown) => void;
    };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    sessionStorage.clear();
    userResult.mockReturnValue({ data: undefined, isError: false, error: null });
    window.history.replaceState({}, '', '/c/recovery');
  });
  afterEach(() => {
    jest.useRealTimers();
    clearLogoutIntent();
    sessionStorage.clear();
    userResult.mockReturnValue({ data: undefined, isError: false, error: null });
    window.history.replaceState({}, '', '/');
  });

  it.each([
    response(503, { error: { origin: 'openid_session', recovery: 'manual_retry' } }),
    new Error('network'),
  ])(
    'keeps a cold transient refresh failure on a retry screen without navigation or automatic retries (%p)',
    (failure) => {
      const view = renderProviderLive();
      act(() => refreshOptions().onError(failure));
      expect(view.getByRole('alert')).toBeInTheDocument();
      expect(view.queryByTestId('consumer')).not.toBeInTheDocument();
      expect(mockNavigate).not.toHaveBeenCalled();
      act(() => jest.advanceTimersByTime(5000));
      expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
      act(() => fireEvent.click(view.getByRole('button')));
      expect(mockRefreshMutate).toHaveBeenCalledTimes(2);
      act(() => refreshOptions().onSuccess({ token: 'recovered', user: { id: 'same' } }));
      act(() => jest.advanceTimersByTime(100));
      expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
      expect(view.queryByRole('alert')).not.toBeInTheDocument();
    },
  );

  it('preserves a warm session and retained client data on transient user-query failure', () => {
    const view = renderProvider();
    act(() => mockCapturedAuthContext?.completeAuthentication('existing', { id: 'same' } as never));
    sessionStorage.setItem('recovery-proof', 'keep');
    mockEndPullRequestSession.mockClear();
    userResult.mockReturnValue({ data: undefined, isError: true, error: response(503) });
    mockNavigate.mockClear();
    view.rerenderProvider();
    expect(view.getByRole('alert')).toBeInTheDocument();
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
    expect(mockCapturedAuthContext?.token).toBe('existing');
    expect(sessionStorage.getItem('recovery-proof')).toBe('keep');
    expect(mockEndPullRequestSession).not.toHaveBeenCalled();
    expect(mockNavigate).not.toHaveBeenCalled();
  });

  it.each([
    response(503, {
      error: { origin: 'openid_session', credential_target: 'lc', recovery: 'reauthenticate' },
    }),
    response(401, { code: 'OPENID_SESSION_MISSING' }),
  ])('offers manual sign-in for unrecoverable state without auto SSO (%p)', (failure) => {
    const view = renderProviderLive();
    act(() => refreshOptions().onError(failure));
    expect(view.getByRole('alert')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    act(() => fireEvent.click(view.getByRole('button')));
    act(() => jest.advanceTimersByTime(100));
    expect(mockNavigate).toHaveBeenLastCalledWith('/login?redirect=false&reauth=required', {
      replace: true,
    });
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });

  it('rejects a retry response that would replace the accepted user with another account', () => {
    const view = renderProviderLive();
    act(() => refreshOptions().onSuccess({ token: 'token-a', user: { id: 'a' } }));
    act(() => jest.advanceTimersByTime(100));
    userResult.mockReturnValue({ data: undefined, isError: true, error: response(503) });
    act(() => mockCapturedAuthContext?.setError('rerender'));
    act(() => fireEvent.click(view.getByRole('button')));
    const retried = refreshOptions();
    tokenHeader.mockClear();
    act(() => retried.onSuccess({ token: 'token-b', user: { id: 'b' } }));
    act(() => jest.advanceTimersByTime(100));
    expect(view.getByRole('alert')).toBeInTheDocument();
    expect(view.queryByTestId('consumer')).not.toBeInTheDocument();
    expect(tokenHeader).not.toHaveBeenCalledWith('token-b');
    expect(tokenHeader).toHaveBeenLastCalledWith(undefined);
  });

  it('does not replace a denied admission with a login loop', () => {
    const view = renderProviderLive();
    act(() =>
      refreshOptions().onError(
        response(403, { error: { origin: 'mt_admission', recovery: 'none' } }),
      ),
    );
    expect(view.getByRole('alert')).toBeInTheDocument();
    expect(mockNavigate).not.toHaveBeenCalled();
    act(() => jest.advanceTimersByTime(5000));
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });

  it('clears the request header on local logout success before debounced navigation', () => {
    const view = renderProviderLive();
    act(() => refreshOptions().onSuccess({ token: 'current', user: { id: 'same' } }));
    act(() => jest.advanceTimersByTime(100));
    expect(tokenHeader).toHaveBeenLastCalledWith('current');
    act(() => mockCapturedAuthContext?.logout());
    tokenHeader.mockClear();
    act(() => mockLogoutAttempts.at(-1)?.onSuccess({ message: 'Signed out' }));
    // A late 401 must see no authenticated request to recover, even in this tick.
    expect(tokenHeader).toHaveBeenLastCalledWith(undefined);
    act(() => window.dispatchEvent(new CustomEvent('tokenUpdated', { detail: 'late' })));
    act(() => jest.advanceTimersByTime(100));
    expect(tokenHeader).not.toHaveBeenCalledWith('late');
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
    expect(mockNavigate).toHaveBeenLastCalledWith('/login?redirect=false&logout=complete', {
      replace: true,
    });
  });

  it('rejects late refresh/login/token events after failed logout and accepts a new explicit sign-in', () => {
    const view = renderProviderLive();
    const late = refreshOptions();
    act(() => mockCapturedAuthContext?.login({ email: 'a@example.com', password: 'example' }));
    const staleLogin = mockLoginAttempts.at(-1)!;
    act(() => mockCapturedAuthContext?.logout());
    act(() => mockLogoutAttempts.at(-1)?.onError(response(503)));
    act(() => late.onSuccess({ token: 'stale-refresh', user: { id: 'old' } }));
    act(() => staleLogin.onSuccess({ token: 'stale-login', user: { id: 'old' } }));
    act(() => window.dispatchEvent(new CustomEvent('tokenUpdated', { detail: 'stale-event' })));
    act(() => jest.advanceTimersByTime(100));
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
    expect(view.getByTestId('consumer')).toHaveAttribute(
      'data-error',
      'com_auth_logout_unconfirmed',
    );
    expect(tokenHeader).toHaveBeenLastCalledWith(undefined);
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
    expect(mockNavigate).toHaveBeenLastCalledWith('/login?redirect=false&logout=unconfirmed', {
      replace: true,
    });
    act(() => mockCapturedAuthContext?.login({ email: 'new@example.com', password: 'example' }));
    act(() => mockLoginAttempts.at(-1)?.onSuccess({ token: 'fresh-login', user: { id: 'new' } }));
    act(() => jest.advanceTimersByTime(100));
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
    expect(mockCapturedAuthContext?.token).toBe('fresh-login');
  });

  it('receives another tab logout intent and ignores its own in-flight refresh response', () => {
    const view = renderProviderLive();
    const late = refreshOptions();
    const passkey = mockCapturedAuthContext!.beginPasskeySignIn('manual')!;
    act(() =>
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'lc:auth:logout-intent', newValue: 'exit-event' }),
      ),
    );
    expect(passkey.isCurrent()).toBe(false);
    expect(passkey.accept()).toBe(false);
    act(() => late.onSuccess({ token: 'late', user: { id: 'old' } }));
    act(() =>
      mockCapturedAuthContext?.completeAuthentication('stale-completion', { id: 'old' } as never),
    );
    act(() => jest.advanceTimersByTime(100));
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
    expect(tokenHeader).toHaveBeenLastCalledWith(undefined);
    expect(mockLogoutMutate).not.toHaveBeenCalled();
    expect(mockRefreshMutate).toHaveBeenCalledTimes(1);
  });

  it('binds results to each attempt across logout and a newer pending or successful login', () => {
    const view = renderProvider();
    const oldComplete = mockCapturedAuthContext!.completeAuthentication;
    act(() => mockCapturedAuthContext?.login({ email: 'a@example.com', password: 'example' }));
    const loginA = mockLoginAttempts.at(-1)!;
    act(() => mockCapturedAuthContext?.logout());
    const logoutA = mockLogoutAttempts.at(-1)!;
    act(() => mockCapturedAuthContext?.login({ email: 'b@example.com', password: 'example' }));
    const loginB = mockLoginAttempts.at(-1)!;
    act(() => loginA.onSuccess({ token: 'token-a', user: { id: 'a' } }));
    act(() => loginA.onError(response(401)));
    act(() => jest.advanceTimersByTime(100));
    expect(tokenHeader).not.toHaveBeenCalledWith('token-a');
    expect(mockNavigate).not.toHaveBeenCalled();
    act(() => loginB.onSuccess({ token: 'token-b', user: { id: 'b' } }));
    act(() => jest.advanceTimersByTime(100));
    const afterFreshLogin = mockNavigate.mock.calls.length;
    act(() => logoutA.onSuccess({ message: 'Signed out' }));
    act(() => logoutA.onError(response(503)));
    act(() => oldComplete('old-completion', { id: 'a' } as never));
    act(() => jest.advanceTimersByTime(100));
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
    expect(mockCapturedAuthContext?.token).toBe('token-b');
    expect(mockNavigate).toHaveBeenCalledTimes(afterFreshLogin);
    expect(tokenHeader).not.toHaveBeenCalledWith('old-completion');
  });

  it('allows the current passkey login to continue through a second factor after logout', () => {
    publishLogoutIntent();
    const view = renderProviderLive();
    const passkey = mockCapturedAuthContext!.beginPasskeySignIn('manual')!;
    expect(isLogoutSuppressed()).toBe(true);
    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(passkey.isCurrent()).toBe(true);
    expect(passkey.accept()).toBe(true);
    expect(passkey.isCurrent()).toBe(false);
    expect(passkey.accept()).toBe(false);
    expect(isLogoutSuppressed()).toBe(false);
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'false');
    act(() => mockCapturedAuthContext!.completeAuthentication('fresh', { id: 'new' } as TUser));
    expect(mockCapturedAuthContext?.user?.id).toBe('new');
    expect(view.getByTestId('consumer')).toHaveAttribute('data-authenticated', 'true');
  });

  it('rejects passkey results overtaken by another login or a later logout', () => {
    renderProvider();
    const earlier = mockCapturedAuthContext!.beginPasskeySignIn('autofill')!;
    act(() => mockCapturedAuthContext?.login({ email: 'second@example.com', password: 'example' }));
    expect(earlier.isCurrent()).toBe(false);
    expect(earlier.accept()).toBe(false);
    const next = mockCapturedAuthContext!.beginPasskeySignIn('manual')!;
    act(() => mockCapturedAuthContext?.logout());
    expect(next.isCurrent()).toBe(false);
    expect(next.accept()).toBe(false);
    expect(isLogoutSuppressed()).toBe(true);
    expect(mockCapturedAuthContext?.isAuthenticated).toBe(false);
  });

  it('keeps a password challenge current when passkey autofill mounts or returns late', () => {
    renderProvider();
    const old = mockCapturedAuthContext!.beginPasskeySignIn('autofill')!;
    act(() => mockCapturedAuthContext?.login({ email: 'new@example.com', password: 'example' }));
    expect(mockCapturedAuthContext!.beginPasskeySignIn('autofill')).toBeNull();
    expect(old.isCurrent()).toBe(false);
    const password = mockLoginAttempts.at(-1)!;
    act(() => password.onSuccess({ twoFAPending: true, tempToken: 'challenge' }));
    expect(old.accept()).toBe(false);
    expect(mockNavigate).toHaveBeenLastCalledWith('/login/2fa?tempToken=challenge', {
      replace: true,
    });
  });

  it.each([
    { setup: false, path: '/login/2fa?tempToken=challenge' },
    { setup: true, path: '/login/2fa/setup' },
  ])('allows fresh autofill when returning from $path', ({ setup, path }) => {
    const view = renderProvider();
    act(() => mockCapturedAuthContext?.login({ email: 'new@example.com', password: 'example' }));
    const password = mockLoginAttempts.at(-1)!;
    expect(mockCapturedAuthContext!.beginPasskeySignIn('autofill')).toBeNull();
    act(() =>
      password.onSuccess({ twoFAPending: true, twoFASetupRequired: setup, tempToken: 'challenge' }),
    );
    expect(mockNavigate).toHaveBeenCalledWith(path, { replace: true });
    if (setup) expect(readTwoFactorSetupToken()).toBe('challenge');

    // Cancelling returns to the login form under the same AuthContextProvider.
    clearTwoFactorSetupToken();
    window.history.replaceState({}, '', '/login');
    view.rerenderProvider();
    const fresh = mockCapturedAuthContext!.beginPasskeySignIn('autofill');
    expect(fresh?.isCurrent()).toBe(true);
    act(() => password.onSuccess({ twoFASetupRequired: true, tempToken: 'stale' }));
    act(() => password.onError(response(401)));
    expect(readTwoFactorSetupToken()).toBeFalsy();
    expect(mockNavigate).toHaveBeenCalledTimes(1);
    expect(fresh?.accept()).toBe(true);
    expect(mockRefreshMutate).not.toHaveBeenCalled();
  });

  it('does not bootstrap authentication after reload of a failed exit', () => {
    window.history.replaceState({}, '', '/login?logout=unconfirmed');
    const view = renderProviderLive();
    expect(mockRefreshMutate).not.toHaveBeenCalled();
    expect(view.getByTestId('consumer')).toHaveAttribute(
      'data-error',
      'com_auth_logout_unconfirmed',
    );
  });
});
