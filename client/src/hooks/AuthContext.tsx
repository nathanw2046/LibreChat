import {
  useRef,
  useMemo,
  useState,
  useEffect,
  useContext,
  useCallback,
  createContext,
} from 'react';
import debounce from 'lodash/debounce';
import { Button } from '@librechat/client';
import { useNavigate } from 'react-router-dom';
import { useRecoilState, useSetRecoilState } from 'recoil';
import { getDefaultStore, useStore, useAtomValue } from 'jotai';
import {
  apiBaseUrl,
  ErrorTypes,
  SystemRoles,
  setTokenHeader,
  isSystemRoleName,
  buildLoginRedirectUrl,
  clearTwoFactorSetupToken,
  persistTwoFactorSetupToken,
  TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE,
} from 'librechat-data-provider';
import type * as t from 'librechat-data-provider';
import type { ReactNode } from 'react';
import {
  clearTTSCache,
  isSafeRedirect,
  setTTSCacheOwner,
  getPostLoginRedirect,
  clearPostLoginRedirect,
  persistRedirectToSession,
  clearComposerDraftStorage,
  clearRetainedFileDeletions,
  openFileDeletionRetention,
  isRequiredTwoFactorSetupRoute,
} from '~/utils';
import {
  createAuthLifecycle,
  classifyAuthIssue,
  authIssueKeys,
  isAuthIssueKey,
  readLogoutIntent,
  logoutUnconfirmedKey,
  acceptsTokenUpdate,
  publishLogoutIntent,
  subscribeLogoutIntent,
  clearLogoutIntent,
  isLogoutSuppressed,
} from '~/utils/logout';
import {
  useGetRole,
  useGetUserQuery,
  endPullRequestSession,
  useLoginUserMutation,
  clearTitleGenerationState,
  setPullRequestSessionOwner,
  useLogoutUserMutation,
  useRefreshTokenMutation,
} from '~/data-provider';
import { resetChatFilterSessionAtom } from '~/components/Conversations/chatFilters';
import { TAuthConfig, TUserContext, TAuthContext, TResError } from '~/common';
import { resetFacetsAtom } from '~/components/Conversations/facets';
import { resetMCPStateAtom } from '~/store/mcp';
import useLocalize from './useLocalize';
import useTimeout from './useTimeout';
import store from '~/store';

const AuthContext = (import.meta.hot?.data?.__AuthContext ??
  createContext<TAuthContext | undefined>(undefined)) as React.Context<TAuthContext | undefined>;
if (import.meta.hot) {
  import.meta.hot.data.__AuthContext = AuthContext;
}

/** Client state belonging to the session that is ending. Drafts go out with the retained
 * deletions rather than being left to the next sign-in: a social sign-in returns through the
 * silent refresh and never passes the login mutation that clears them, and the browser tab keeps
 * its identity across an in-app account switch, so the account on the way out is the only place
 * that reliably sees the transition. Both are cleared together so neither can be added to an exit
 * path the other was wired into. */
const endSessionClientState = (): void => {
  getDefaultStore().set(resetChatFilterSessionAtom);
  getDefaultStore().set(resetMCPStateAtom);
  getDefaultStore().set(resetFacetsAtom);
  clearRetainedFileDeletions();
  clearComposerDraftStorage();
  endPullRequestSession();
  clearTitleGenerationState();
  void clearTTSCache();
};
/** `document.prerendering` is not yet part of TypeScript's DOM types. */
const isPrerendering = (): boolean =>
  (document as Document & { prerendering?: boolean }).prerendering === true;
/**
 * Only recognized codes override the HTTP status used by the login error translation.
 */
const getLoginErrorText = (error: TResError): string | undefined => {
  const code = error?.response?.data?.code;
  return code === ErrorTypes.AUTH_CROSS_ORIGIN || code === TWO_FACTOR_FEDERATED_LOGIN_BLOCKED_CODE
    ? code
    : error?.message;
};

const useAuthRoles = (isAuthenticated: boolean, userRoleName: string) => {
  const isCustomRole = isAuthenticated && !!userRoleName && !isSystemRoleName(userRoleName);
  const { data: userRole = null } = useGetRole(SystemRoles.USER, {
    enabled: !!(isAuthenticated && userRoleName),
  });
  const { data: adminRole = null } = useGetRole(SystemRoles.ADMIN, {
    enabled: isAuthenticated && userRoleName === SystemRoles.ADMIN,
  });
  const { data: customRole = null } = useGetRole(isCustomRole ? userRoleName : '_', {
    enabled: isCustomRole,
  });
  return { userRole, adminRole, customRole, isCustomRole };
};

const RoleQueryPriority = ({
  isAuthenticated,
  userRoleName,
}: {
  isAuthenticated: boolean;
  userRoleName: string;
}) => {
  useAuthRoles(isAuthenticated, userRoleName);
  return null;
};

const AuthContextProvider = ({
  authConfig,
  children,
}: {
  authConfig?: TAuthConfig;
  children: ReactNode;
}) => {
  const localize = useLocalize();
  const lifecycleStore = useStore();
  const lifecycle = useMemo(createAuthLifecycle, []);
  const boundary = useAtomValue(lifecycle);
  const attempts = useRef(new WeakMap<object, { epoch: number }>());
  const activeAttempt = useRef<{ epoch: number } | undefined>(undefined);
  const explicitExitRef = useRef(isLogoutSuppressed());
  const acceptedUserRef = useRef<t.TUser | undefined>(undefined);
  const acceptedTokenRef = useRef<string | undefined>(undefined);
  const isExternalRedirectRef = useRef(false);
  const prerenderRefreshDeferredRef = useRef(false);
  const [user, setUser] = useRecoilState(store.user);
  const logoutRedirectRef = useRef<string | undefined>(undefined);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(() => {
    const intent = readLogoutIntent();
    if (intent === 'unconfirmed') return logoutUnconfirmedKey;
    if (intent === 'reauth') return authIssueKeys.reauth;
    return undefined;
  });
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(false);
  const [isAuthReady, setIsAuthReady] = useState<boolean>(
    authConfig?.test === true || isLogoutSuppressed(),
  );
  const setQueriesEnabled = useSetRecoilState<boolean>(store.queriesEnabled);

  const userRoleName = user?.role ?? '';
  const { userRole, adminRole, customRole, isCustomRole } = useAuthRoles(
    isAuthenticated,
    userRoleName,
  );

  const navigate = useNavigate();

  const setUserContext = useMemo(() => {
    const update = debounce((userContext: TUserContext, epoch: number) => {
      const current = lifecycleStore.get(lifecycle);
      if (current.epoch !== epoch || (current.stopped && userContext.isAuthenticated)) return;
      const { token, isAuthenticated, user, redirect } = userContext;
      acceptedTokenRef.current = token;
      acceptedUserRef.current = user;
      setUser(user);
      setToken(token);
      setTokenHeader(token);
      setIsAuthenticated(isAuthenticated);
      setIsAuthReady(true);
      if (isAuthenticated) {
        setQueriesEnabled(true);
        /** A different account signing in without a logout must not inherit cached audio. */
        setTTSCacheOwner(user?.id);
        setPullRequestSessionOwner(user?.id);
        /**
         * Any accepted full-auth response supersedes a staged enrollment, whichever path minted
         * it. The setup endpoints trust the stored bearer independently of the session, so a
         * token left behind here would let this user finish the previous one's enrollment.
         */
        clearTwoFactorSetupToken();
        /** The clear on the way out latches retention shut so a DELETE that settles afterwards
         * cannot write the departing account's payload back in. This is the only place that
         * knows a new session exists to reopen it for. */
        openFileDeletionRetention();
      } else {
        /** Cleanup still queued from a failed delete belongs to the account that uploaded
         * those files, and losing the session passes through here every way it can happen: the
         * explicit logout, a silent refresh that comes back empty, and a failed user query.
         * Carrying the queue across would retry it under whoever signs in next, which the
         * ownership check rejects forever instead of cleaning anything up. */
        endSessionClientState();
      }

      const logoutRedirect = logoutRedirectRef.current;
      logoutRedirectRef.current = undefined;

      /** Callers resolve the post-login destination, so it is consumed exactly once per sign-in. */
      const finalRedirect =
        logoutRedirect ??
        (redirect &&
        (isSafeRedirect(redirect) ||
          [
            '/login?redirect=false&logout=complete',
            '/login?redirect=false&logout=unconfirmed',
            '/login?redirect=false&reauth=required',
          ].includes(redirect))
          ? redirect
          : null);

      if (finalRedirect == null) {
        return;
      }

      navigate(finalRedirect, { replace: true });
    }, 50);
    return Object.assign(
      (context: TUserContext) => update(context, lifecycleStore.get(lifecycle).epoch),
      {
        cancel: () => update.cancel(),
      },
    );
  }, [navigate, setUser, setQueriesEnabled, lifecycleStore, lifecycle]);
  const stopAuthentication = useCallback(
    (explicitExit = false) => {
      if (explicitExit) explicitExitRef.current = true;
      const current = lifecycleStore.get(lifecycle);
      lifecycleStore.set(lifecycle, {
        ...current,
        epoch: current.epoch + 1,
        stopped: true,
        strict: true,
        issue: null,
        pending: false,
      });
      setUserContext.cancel();
      setQueriesEnabled(false);
    },
    [lifecycleStore, lifecycle, setUserContext, setQueriesEnabled],
  );
  const resumeAuthentication = useCallback(
    (freshToken: string) => {
      const current = lifecycleStore.get(lifecycle);
      lifecycleStore.set(lifecycle, {
        ...current,
        epoch: current.epoch + 1,
        stopped: false,
        issue: null,
        pending: false,
      });
      clearLogoutIntent();
      explicitExitRef.current = false;
      acceptedTokenRef.current = freshToken;
      isExternalRedirectRef.current = false;
      setUserContext.cancel();
      setError(undefined);
    },
    [lifecycleStore, lifecycle, setUserContext],
  );
  const showRecoveryFailure = useCallback(
    (failure: unknown, epoch: number) => {
      const current = lifecycleStore.get(lifecycle);
      if (current.epoch !== epoch || current.stopped) return;
      const issue = classifyAuthIssue(failure);
      if (authConfig?.optional === true && !acceptedTokenRef.current) {
        lifecycleStore.set(lifecycle, { ...current, pending: false });
        setIsAuthReady(true);
        return;
      }
      if (issue === 'reauth') {
        setUserContext.cancel();
        acceptedTokenRef.current = undefined;
        acceptedUserRef.current = undefined;
        setTokenHeader(undefined);
        endSessionClientState();
        setUser(undefined);
        setToken(undefined);
        setIsAuthenticated(false);
      }
      lifecycleStore.set(lifecycle, { ...current, issue, pending: false });
      setError(authIssueKeys[issue]);
      setQueriesEnabled(false);
      setIsAuthReady(true);
    },
    [lifecycleStore, lifecycle, authConfig?.optional, setQueriesEnabled, setUser, setUserContext],
  );
  const beginAttempt = useCallback(
    (variables?: object) => {
      const attempt = { epoch: lifecycleStore.get(lifecycle).epoch };
      activeAttempt.current = attempt;
      if (variables) attempts.current.set(variables, attempt);
      return attempt;
    },
    [lifecycleStore, lifecycle],
  );
  const getAttempt = useCallback((variables: object) => attempts.current.get(variables), []);
  const isCurrentAttempt = useCallback(
    (context: unknown) => {
      return (
        context != null &&
        context === activeAttempt.current &&
        activeAttempt.current.epoch === lifecycleStore.get(lifecycle).epoch
      );
    },
    [lifecycleStore, lifecycle],
  );

  /** The WebAuthn ceremony runs outside the login mutation. Only a verified
   * result from the current attempt can hand off to 2FA or boot a new session. */
  const beginPasskeySignIn = useCallback<TAuthContext['beginPasskeySignIn']>(
    (mode) => {
      // Passive discovery on mount cannot supersede an explicit sign-in.
      if (mode === 'autofill' && activeAttempt.current) return null;
      const attempt = beginAttempt();
      const isCurrent = () => isCurrentAttempt(attempt);
      return {
        isCurrent,
        accept() {
          if (!isCurrent()) return false;
          activeAttempt.current = undefined;
          explicitExitRef.current = false;
          clearLogoutIntent();
          return true;
        },
      };
    },
    [beginAttempt, isCurrentAttempt],
  );

  const setErrorAfterTimeout = useCallback(
    (error: string | number | boolean | null) => setError(error as string | undefined),
    [],
  );
  const doSetError = useTimeout({ callback: setErrorAfterTimeout });

  const { mutate: loginMutate } = useLoginUserMutation({
    onMutate: getAttempt,
    shouldHandleResult: isCurrentAttempt,
    onSuccess: (data: t.TLoginResponse, _variables, context) => {
      if (!isCurrentAttempt(context)) return;
      const { user, token, twoFAPending, twoFASetupRequired, tempToken } = data;
      /**
       * A sign-in supersedes whatever enrollment the tab was holding. An abandoned setup token
       * outlives the screen that staged it, so leaving it here would let the next visitor to the
       * setup route finish the previous user's enrollment and take the tab as them.
       */
      clearTwoFactorSetupToken();
      if (twoFASetupRequired || twoFAPending) {
        // The password request is complete. Returning from 2FA can start fresh autofill.
        activeAttempt.current = undefined;
        explicitExitRef.current = false;
        const redirectTo = new URLSearchParams(window.location.search).get('redirect_to');
        if (redirectTo) {
          persistRedirectToSession(redirectTo);
        }
      }
      if (twoFASetupRequired) {
        persistTwoFactorSetupToken(tempToken ?? '');
        navigate('/login/2fa/setup', { replace: true });
        return;
      }
      if (twoFAPending) {
        navigate(`/login/2fa?tempToken=${tempToken}`, { replace: true });
        return;
      }
      resumeAuthentication(token ?? '');
      const redirect =
        getPostLoginRedirect(new URLSearchParams(window.location.search)) ?? '/c/new';
      setUserContext({ token, isAuthenticated: true, user, redirect });
    },
    onError: (error: TResError | unknown, _variables, context) => {
      if (!isCurrentAttempt(context)) return;
      clearTwoFactorSetupToken();
      doSetError(getLoginErrorText(error as TResError));
      // Preserve a valid redirect_to across login failures so the deep link survives retries.
      // Cannot use buildLoginRedirectUrl() here: it reads the current pathname (already /login)
      // and would return plain /login, dropping the redirect_to destination.
      const redirectTo = new URLSearchParams(window.location.search).get('redirect_to');
      const loginPath =
        redirectTo && isSafeRedirect(redirectTo)
          ? `/login?redirect_to=${encodeURIComponent(redirectTo)}`
          : '/login';
      navigate(loginPath, { replace: true });
    },
  });
  const { mutate: logoutMutate } = useLogoutUserMutation<object>({
    onMutate: getAttempt,
    shouldHandleResult: isCurrentAttempt,
    onSuccess: (data, _variables, context) => {
      if (!isCurrentAttempt(context)) return;
      stopAuthentication(true);
      publishLogoutIntent();
      // Late 401s must not start recovery during the debounced UI transition.
      acceptedTokenRef.current = undefined;
      setTokenHeader(undefined);
      if (data.redirect) {
        // The server supplies the IdP's absolute end-session URL.
        isExternalRedirectRef.current = true;
        endSessionClientState();
        window.location.replace(data.redirect);
        return;
      }
      endSessionClientState();
      setUserContext({
        token: undefined,
        isAuthenticated: false,
        user: undefined,
        redirect: '/login?redirect=false&logout=complete',
      });
    },
    onError: (_error, _variables, context) => {
      if (!isCurrentAttempt(context)) return;
      stopAuthentication(true);
      publishLogoutIntent();
      acceptedTokenRef.current = undefined;
      setTokenHeader(undefined);
      logoutRedirectRef.current = undefined;
      endSessionClientState();
      setError(logoutUnconfirmedKey);
      setUserContext({
        token: undefined,
        isAuthenticated: false,
        user: undefined,
        redirect: '/login?redirect=false&logout=unconfirmed',
      });
    },
  });
  const refreshToken = useRefreshTokenMutation();

  const logout = useCallback(
    (redirect?: string) => {
      stopAuthentication(true);
      publishLogoutIntent();
      clearPostLoginRedirect();
      clearTwoFactorSetupToken();
      if (redirect) {
        logoutRedirectRef.current = redirect;
      }
      const variables = {};
      beginAttempt(variables);
      logoutMutate(variables);
    },
    [logoutMutate, stopAuthentication, beginAttempt],
  );

  const completeAuthentication = useCallback(
    (authenticatedToken: string, authenticatedUser: t.TUser) => {
      if (explicitExitRef.current || lifecycleStore.get(lifecycle).epoch !== boundary.epoch) return;
      resumeAuthentication(authenticatedToken);
      const redirect =
        getPostLoginRedirect(new URLSearchParams(window.location.search)) ?? '/c/new';
      /** The enrollment credential has done its job; do not leave it live in the tab. */
      clearTwoFactorSetupToken();
      acceptedUserRef.current = authenticatedUser;
      setUser(authenticatedUser);
      setToken(authenticatedToken);
      setTokenHeader(authenticatedToken);
      setIsAuthenticated(true);
      setIsAuthReady(true);
      setQueriesEnabled(true);
      openFileDeletionRetention();
      setTTSCacheOwner(authenticatedUser.id);
      setPullRequestSessionOwner(authenticatedUser.id);
      navigate(redirect, { replace: true });
    },
    [
      navigate,
      setQueriesEnabled,
      setUser,
      resumeAuthentication,
      lifecycleStore,
      lifecycle,
      boundary.epoch,
    ],
  );

  /**
   * The enrollment hand-off normally replaces the document, which discards the session it is
   * redirecting away from. Where session storage is blocked it has to keep the document instead,
   * so this provider stays mounted and that session survives: the user query stays enabled and
   * navigates to the login page the moment it fails, taking the user off the very screen the
   * server is demanding they complete. Land on the state a replaced document would have left, and
   * leave the setup token alone, since the in-memory mirror is then its only copy.
   */
  const clearAuthenticationForRedirect = useCallback(() => {
    stopAuthentication();
    acceptedTokenRef.current = undefined;
    endSessionClientState();
    setUser(undefined);
    setToken(undefined);
    setIsAuthenticated(false);
  }, [setUser, stopAuthentication]);

  const userQuery = useGetUserQuery({ enabled: !!(token ?? '') });

  const login = useCallback(
    (data: t.TLoginUser) => {
      clearLogoutIntent();
      const variables = { ...data };
      beginAttempt(variables);
      loginMutate(variables);
    },
    [loginMutate, beginAttempt],
  );

  const silentRefresh = useCallback((manual = false) => {
    const current = lifecycleStore.get(lifecycle);
    if (
      current.stopped ||
      current.pending ||
      (!manual && (current.issue || acceptedTokenRef.current))
    )
      return;
    const epoch = current.epoch;
    if (authConfig?.test === true) {
      return;
    }
    if (isExternalRedirectRef.current) {
      return;
    }
    /** A prerendered page can be discarded without ever being shown. Refreshing from it rotates
     * the session for a page the user never sees, and the browser aborts the request mid-flight. */
    if (isPrerendering()) {
      if (!prerenderRefreshDeferredRef.current) {
        prerenderRefreshDeferredRef.current = true;
        document.addEventListener('prerenderingchange', () => silentRefresh(), { once: true });
      }
      return;
    }
    lifecycleStore.set(lifecycle, { ...current, pending: true });
    refreshToken.mutate(undefined, {
      onSuccess: (data: t.TRefreshTokenResponse | undefined) => {
        const latest = lifecycleStore.get(lifecycle);
        if (latest.epoch !== epoch || latest.stopped || isExternalRedirectRef.current) {
          return;
        }
        lifecycleStore.set(lifecycle, { ...latest, pending: false });
        const { user, token = '', twoFASetupRequired, tempToken } = data ?? {};
        if (twoFASetupRequired && tempToken) {
          persistTwoFactorSetupToken(tempToken);
          /**
           * Already on the setup route, reached by an enforcement redirect that parked the
           * destination in the query. Replacing the route again would drop that query, and the
           * route itself is not a safe redirect to bank, so enrollment would end at `/c/new`.
           */
          if (isRequiredTwoFactorSetupRoute()) {
            return;
          }
          const baseUrl = apiBaseUrl();
          const rawPath = window.location.pathname;
          const strippedPath =
            baseUrl && (rawPath === baseUrl || rawPath.startsWith(baseUrl + '/'))
              ? rawPath.slice(baseUrl.length) || '/'
              : rawPath;
          const currentUrl = `${strippedPath}${window.location.search}${window.location.hash}`;
          persistRedirectToSession(currentUrl);
          navigate('/login/2fa/setup', { replace: true });
          return;
        }
        if (token) {
          if (acceptedUserRef.current?.id && acceptedUserRef.current.id !== user?.id) {
            showRecoveryFailure(
              {
                response: {
                  status: 401,
                  data: {
                    error: {
                      origin: 'openid_session',
                      recovery: 'reauthenticate',
                    },
                  },
                },
              },
              epoch,
            );
            return;
          }
          resumeAuthentication(token);
          const baseUrl = apiBaseUrl();
          const rawPath = window.location.pathname;
          const strippedPath =
            baseUrl && (rawPath === baseUrl || rawPath.startsWith(baseUrl + '/'))
              ? rawPath.slice(baseUrl.length) || '/'
              : rawPath;
          const currentUrl = `${strippedPath}${window.location.search}`;
          const fallbackRedirect = isSafeRedirect(currentUrl) ? currentUrl : '/c/new';
          const redirect =
            getPostLoginRedirect(new URLSearchParams(window.location.search)) ?? fallbackRedirect;
          setUserContext({ user, token, isAuthenticated: true, redirect });
          return;
        }
        console.log('Token is not present. User is not authenticated.');
        endSessionClientState();
        setIsAuthReady(true);
        if (authConfig?.test === true) {
          return;
        }
        if (isRequiredTwoFactorSetupRoute()) {
          return;
        }
        if (authConfig?.optional !== true) {
          navigate(buildLoginRedirectUrl());
        }
      },
      onError: (error) => {
        if (isExternalRedirectRef.current || isRequiredTwoFactorSetupRoute()) return;
        showRecoveryFailure(error, epoch);
      },
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- deps are stable at mount; adding refreshToken causes infinite re-fire
  }, []);

  useEffect(() => {
    const current = lifecycleStore.get(lifecycle);
    if (isExternalRedirectRef.current || current.stopped || current.issue) return;
    if (userQuery.data) {
      setUser(userQuery.data);
    } else if (userQuery.isError) {
      showRecoveryFailure(userQuery.error, current.epoch);
      return;
    }
    if (error != null && error && isAuthenticated && !isAuthIssueKey(error)) {
      doSetError(undefined);
    }
    if (token == null || !token || !isAuthenticated) {
      silentRefresh();
    }
    /** `doSetError` is `useTimeout`'s inner closure, rebuilt every render, and this effect calls
     * `silentRefresh`: depending on it would re-fire the refresh mutation on every render. */
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    token,
    isAuthenticated,
    userQuery.data,
    userQuery.isError,
    userQuery.error,
    error,
    setUser,
    navigate,
    silentRefresh,
    setUserContext,
    doSetError,
  ]);

  useEffect(
    () =>
      subscribeLogoutIntent(() => {
        stopAuthentication(true);
        acceptedTokenRef.current = undefined;
        setTokenHeader(undefined);
        logoutRedirectRef.current = undefined;
        endSessionClientState();
        setError(logoutUnconfirmedKey);
        setUserContext({
          token: undefined,
          user: undefined,
          isAuthenticated: false,
          redirect: '/login?redirect=false&logout=unconfirmed',
        });
      }),
    [stopAuthentication, setUserContext],
  );

  useEffect(() => {
    const handleTokenUpdate = (event: CustomEvent<string>) => {
      const current = lifecycleStore.get(lifecycle);
      if (current.stopped || current.issue) {
        setTokenHeader(current.stopped ? undefined : acceptedTokenRef.current);
        return;
      }
      if (!acceptsTokenUpdate(acceptedTokenRef.current, event.detail, current.strict)) {
        setTokenHeader(acceptedTokenRef.current);
        return;
      }
      setUserContext({
        token: event.detail,
        isAuthenticated: true,
        user: user,
      });
    };

    window.addEventListener('tokenUpdated', handleTokenUpdate as EventListener);

    return () => {
      window.removeEventListener('tokenUpdated', handleTokenUpdate as EventListener);
    };
  }, [setUserContext, user, lifecycleStore, lifecycle]);

  useEffect(() => {
    const handleAuthRedirect = (event: CustomEvent<{ inDocument?: boolean }>) => {
      if (event.detail?.inDocument !== true) {
        return;
      }
      clearAuthenticationForRedirect();
    };

    window.addEventListener('authRedirectStarted', handleAuthRedirect as EventListener);

    return () => {
      window.removeEventListener('authRedirectStarted', handleAuthRedirect as EventListener);
    };
  }, [clearAuthenticationForRedirect]);

  const memoedValue = useMemo(
    () => ({
      user,
      token,
      error,
      login,
      beginPasskeySignIn,
      logout,
      completeAuthentication,
      setError,
      roles: {
        [SystemRoles.USER]: userRole,
        [SystemRoles.ADMIN]: adminRole,
        ...(isCustomRole && customRole ? { [userRoleName]: customRole } : {}),
      },
      isAuthenticated,
      isAuthReady,
    }),

    [
      user,
      error,
      isAuthenticated,
      isAuthReady,
      token,
      userRole,
      adminRole,
      isCustomRole,
      userRoleName,
      customRole,
      login,
      beginPasskeySignIn,
      logout,
      completeAuthentication,
    ],
  );

  const requestSignIn = () => {
    stopAuthentication(true);
    acceptedTokenRef.current = undefined;
    setTokenHeader(undefined);
    logoutRedirectRef.current = undefined;
    setUserContext({
      token: undefined,
      user: undefined,
      isAuthenticated: false,
      redirect: '/login?redirect=false&reauth=required',
    });
  };
  const recovery = boundary.issue ? (
    <div
      role="alert"
      className="border-border-light bg-surface-primary text-text-primary m-4 rounded-lg border p-4"
    >
      <p>{localize(authIssueKeys[boundary.issue])}</p>
      <div className="mt-3 flex gap-2">
        {boundary.issue !== 'reauth' && (
          <Button
            variant="outline"
            disabled={boundary.pending}
            aria-busy={boundary.pending}
            onClick={() => silentRefresh(true)}
          >
            {localize('com_ui_retry')}
          </Button>
        )}
        {boundary.issue === 'reauth' && (
          <Button variant="outline" onClick={requestSignIn}>
            {localize('com_auth_login')}
          </Button>
        )}
      </div>
    </div>
  ) : null;
  const block = boundary.issue && (!isAuthenticated || boundary.issue !== 'unavailable');
  return (
    <AuthContext.Provider value={memoedValue}>
      {/* Query subscriptions commit child-first; enqueue permissions before descendant discovery. */}
      <RoleQueryPriority
        isAuthenticated={isAuthenticated && !boundary.issue}
        userRoleName={userRoleName}
      />
      {recovery}
      {!block && children}
    </AuthContext.Provider>
  );
};

const useAuthContext = () => {
  const context = useContext(AuthContext);

  if (context === undefined) {
    throw new Error('useAuthContext should be used inside AuthProvider');
  }

  return context;
};

export { AuthContextProvider, useAuthContext, AuthContext };
