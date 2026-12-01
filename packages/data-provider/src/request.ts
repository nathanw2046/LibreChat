/* eslint-disable @typescript-eslint/no-explicit-any */
import axios, { AxiosHeaders } from 'axios';
import type { AxiosRequestConfig, AxiosResponse } from 'axios';
import type * as t from './types';
import { TWO_FACTOR_ENROLLMENT_REQUIRED_CODE } from './config';
import { persistTwoFactorSetupToken } from './twoFactor';
import { setTokenHeader } from './headers-helpers';
import { getClientLimit } from './clientLimits';
import * as endpoints from './api-endpoints';

async function _get<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  const response = await axios.get(url, { ...options });
  return response.data;
}

async function _getResponse<T = unknown>(
  url: string,
  options?: AxiosRequestConfig,
): Promise<AxiosResponse<T>> {
  return await axios.get<T>(url, { ...options });
}

async function _post(url: string, data?: any, options?: AxiosRequestConfig) {
  const response = await axios.post(url, JSON.stringify(data), {
    ...options,
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _postMultiPart(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
}

async function _postTTS(url: string, formData: FormData, options?: AxiosRequestConfig) {
  const response = await axios.post(url, formData, {
    ...options,
    headers: { 'Content-Type': 'multipart/form-data' },
    responseType: 'arraybuffer',
  });
  return response.data;
}

async function _put(url: string, data?: any) {
  const response = await axios.put(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

async function _delete<T>(url: string): Promise<T> {
  const response = await axios.delete(url);
  return response.data;
}

async function _deleteWithOptions<T>(url: string, options?: AxiosRequestConfig): Promise<T> {
  const response = await axios.delete(url, { ...options });
  return response.data;
}

async function _patch(url: string, data?: any) {
  const response = await axios.patch(url, JSON.stringify(data), {
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

const AUTH_RECOVERY_EVENT = 'authRecovery';
const AUTH_REDIRECT_EVENT = 'authRedirectStarted';
const AUTH_REDIRECT_STORAGE_KEY = 'librechat.auth.redirect.startedAt';
const AUTH_REDIRECT_DEDUPE_MS = 15_000;
const TOKEN_REFRESH_BUFFER_MS = 2 * 60 * 1000;

type RecoveryBudget = {
  deadline: number;
  refreshed: boolean;
  replayed: boolean;
};

type RetryableAxiosRequestConfig = AxiosRequestConfig & {
  _retry?: boolean;
  _authRecovery?: RecoveryBudget;
};

type AuthRecoveryState = {
  lastRedirectStartedAt: number;
  refreshPromise: Promise<string | null> | null;
};

type AuthRecoveryWindow = Window & {
  __librechatAuthRecovery?: AuthRecoveryState;
};

/** A hung refresh gates every API call through the deduped recovery promise, so it must reject. */
const refreshToken = (retry?: boolean): Promise<t.TRefreshTokenResponse | undefined> =>
  _post(endpoints.refreshToken(retry), undefined, { timeout: getClientLimit('refreshMs') });

const SHARE_PAGE_PATH_REGEX = /^\/share\/[^/]+\/?$/;
const SHARED_MESSAGES_PATH_REGEX = /^\/api\/share\/[^/]+$/;
const SHARE_FORK_PATH_REGEX = /^\/api\/share\/[^/]+\/fork$/;

const normalizePathname = (pathname: string) =>
  pathname.startsWith('/') ? pathname : `/${pathname}`;

const stripBasePath = (pathname: string) => {
  const normalizedPathname = normalizePathname(pathname);
  const baseUrl = endpoints.apiBaseUrl();
  if (!baseUrl) {
    return normalizedPathname;
  }

  const normalizedBaseUrl = normalizePathname(baseUrl);
  if (
    normalizedPathname === normalizedBaseUrl ||
    normalizedPathname.startsWith(`${normalizedBaseUrl}/`)
  ) {
    return normalizedPathname.slice(normalizedBaseUrl.length) || '/';
  }
  return normalizedPathname;
};

const isSharePage = () => SHARE_PAGE_PATH_REGEX.test(stripBasePath(window.location.pathname));

const getRequestPathname = (url?: string) => {
  if (typeof url !== 'string') {
    return '';
  }
  try {
    return new URL(url, window.location.origin).pathname;
  } catch {
    return url.split(/[?#]/)[0] ?? '';
  }
};

const isSharedMessagesRequest = (url?: string, method?: string) =>
  method?.toLowerCase() === 'get' &&
  SHARED_MESSAGES_PATH_REGEX.test(stripBasePath(getRequestPathname(url)));

/** The "continue this chat" fork is a deliberate authenticated action initiated
 *  from a share page, so it must reach auth recovery/redirect like the shared
 *  data request — otherwise a logged-out (or cold-loaded) viewer's 401 is
 *  rejected silently instead of routing them through login. */
const isShareForkRequest = (url?: string, method?: string) =>
  method?.toLowerCase() === 'post' &&
  SHARE_FORK_PATH_REGEX.test(stripBasePath(getRequestPathname(url)));

const dispatchTokenUpdatedEvent = (token: string) => {
  setTokenHeader(token);
  clearAuthRedirectStartedAt();
  window.dispatchEvent(new CustomEvent('tokenUpdated', { detail: token }));
};

const getAuthRecoveryState = (): AuthRecoveryState => {
  const browserWindow = window as AuthRecoveryWindow;
  browserWindow.__librechatAuthRecovery ??= {
    lastRedirectStartedAt: 0,
    refreshPromise: null,
  };
  return browserWindow.__librechatAuthRecovery;
};

const getAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  try {
    const startedAt = window.localStorage.getItem(AUTH_REDIRECT_STORAGE_KEY);
    const storedStartedAt = startedAt != null ? Number(startedAt) : 0;
    const finiteStartedAt = Number.isFinite(storedStartedAt) ? storedStartedAt : 0;
    return Math.max(finiteStartedAt, state.lastRedirectStartedAt);
  } catch {
    return state.lastRedirectStartedAt;
  }
};

const setAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  state.lastRedirectStartedAt = Date.now();
  try {
    window.localStorage.setItem(AUTH_REDIRECT_STORAGE_KEY, String(state.lastRedirectStartedAt));
  } catch {
    // localStorage can be blocked in embedded/private contexts.
  }
};

const clearAuthRedirectStartedAt = () => {
  const state = getAuthRecoveryState();
  state.lastRedirectStartedAt = 0;
  try {
    window.localStorage.removeItem(AUTH_REDIRECT_STORAGE_KEY);
  } catch {
    // Ignore unavailable storage.
  }
};

const isAuthRedirectInProgress = () => {
  const startedAt = getAuthRedirectStartedAt();
  return (
    Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt < AUTH_REDIRECT_DEDUPE_MS
  );
};

/** Stream transports surface the body as text, while axios and fetch have already parsed it. */
const parseSetupPayload = (payload: unknown): unknown => {
  if (typeof payload !== 'string') {
    return payload;
  }

  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
};

const getTwoFactorSetupToken = (payload: unknown): string | null => {
  if (typeof payload !== 'object' || payload == null) {
    return null;
  }

  const response = payload as {
    code?: unknown;
    twoFASetupRequired?: unknown;
    tempToken?: unknown;
  };
  if (
    response.code !== TWO_FACTOR_ENROLLMENT_REQUIRED_CODE ||
    response.twoFASetupRequired !== true ||
    typeof response.tempToken !== 'string' ||
    !response.tempToken.trim()
  ) {
    return null;
  }

  return response.tempToken.trim();
};

/**
 * The setup token and the bearer it replaces are both tab-scoped, so a hand-off another tab
 * started does nothing for this one: once the bearer is dropped, 401s skip recovery and the tab
 * would stay on the app until reloaded. Only this tab's own navigation dedupes the hand-off.
 */
const isTabRedirectInProgress = () => {
  const startedAt = getAuthRecoveryState().lastRedirectStartedAt;
  return startedAt > 0 && Date.now() - startedAt < AUTH_REDIRECT_DEDUPE_MS;
};

const redirectToTwoFactorSetupOnce = (tempToken: string) => {
  const isDurable = persistTwoFactorSetupToken(tempToken);
  setTokenHeader(undefined);
  if (isTabRedirectInProgress()) {
    return;
  }

  const loginRedirect = endpoints.buildLoginRedirectUrl();
  const redirectTo = new URL(loginRedirect, window.location.origin).searchParams.get('redirect_to');
  const searchParams = new URLSearchParams();
  if (redirectTo) {
    searchParams.set('redirect_to', redirectTo);
  }
  const query = searchParams.toString();

  const href = `${endpoints.apiBaseUrl()}/login/2fa/setup${query ? `?${query}` : ''}`;
  setAuthRedirectStartedAt();
  window.dispatchEvent(
    new CustomEvent(AUTH_REDIRECT_EVENT, { detail: { href, inDocument: !isDurable } }),
  );
  if (isDurable) {
    window.location.href = href;
    return;
  }

  /**
   * Session storage refused the token, so only the in-memory mirror holds it and replacing the
   * document would throw it away, stranding the setup screen on its expired state. Move the router
   * instead: the history entry is the same one the hard navigation would have produced, and the
   * router picks it up either from this event or, if it has yet to mount, from the location.
   *
   * The document surviving is also why the event above reports the hand-off as in-document: the
   * session this redirect replaces would otherwise live on in whatever state the app already
   * holds, which a replaced document would have discarded.
   */
  window.history.pushState(null, '', href);
  window.dispatchEvent(new PopStateEvent('popstate'));
};

const dispatchAuthRecoveryEvent = (state: 'started' | 'finished') => {
  window.dispatchEvent(new CustomEvent(AUTH_RECOVERY_EVENT, { detail: { state } }));
};

const setRequestAuthorizationHeader = (config: AxiosRequestConfig, token: string) => {
  const headers = (config.headers ?? {}) as Record<string, string>;
  headers['Authorization'] = `Bearer ${token}`;
  config.headers = headers;
};

const isAuthRecoveryEndpoint = (url?: string) =>
  url?.includes('/api/auth/2fa') === true ||
  url?.includes('/api/auth/logout') === true ||
  url?.includes('/api/auth/refresh') === true;

const startAuthRecovery = (retryRefresh?: boolean) => {
  const state = getAuthRecoveryState();
  if (state.refreshPromise) {
    return state.refreshPromise;
  }

  dispatchAuthRecoveryEvent('started');
  state.refreshPromise = refreshToken(retryRefresh)
    .then((response) => {
      const setupToken = getTwoFactorSetupToken(response);
      if (setupToken) {
        redirectToTwoFactorSetupOnce(setupToken);
        return null;
      }
      const token = response?.token ?? '';
      if (!token) {
        return null;
      }
      dispatchTokenUpdatedEvent(token);
      return token;
    })
    .finally(() => {
      state.refreshPromise = null;
      dispatchAuthRecoveryEvent('finished');
    });

  return state.refreshPromise;
};

const redirectToLoginOnce = () => {
  if (isAuthRedirectInProgress()) {
    return;
  }

  const [path, query] = (endpoints.apiBaseUrl() + endpoints.buildLoginRedirectUrl()).split('?');
  const params = new URLSearchParams(query);
  params.set('redirect', 'false');
  params.set('reauth', 'required');
  const href = `${path}?${params.toString()}`;
  setAuthRedirectStartedAt();
  window.dispatchEvent(
    new CustomEvent(AUTH_REDIRECT_EVENT, { detail: { href, inDocument: false } }),
  );
  window.location.href = href;
};

const parseBearerToken = (authorization: unknown) => {
  if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) {
    return null;
  }
  return authorization.slice('Bearer '.length);
};

const getBearerToken = () => parseBearerToken(axios.defaults.headers.common['Authorization']);

const getRequestBearerToken = ({ headers }: AxiosRequestConfig) =>
  parseBearerToken(
    headers instanceof AxiosHeaders ? headers.get('Authorization') : headers?.['Authorization'],
  );

/**
 * A request dispatched before a refresh settled can be answered after it. That 401 describes the
 * bearer the request carried, not the one now in use, so the request is replayed with the current
 * bearer instead of starting a second refresh for a session that has already recovered.
 */
const getSupersedingToken = (sentToken: string | null) => {
  if (!sentToken || getAuthRecoveryState().refreshPromise) {
    return null;
  }
  const currentToken = getBearerToken();
  return currentToken && currentToken !== sentToken ? currentToken : null;
};

const getJwtExpiryMs = (token: string) => {
  const payload = token.split('.')[1];
  if (!payload) {
    return null;
  }

  try {
    const normalizedPayload = payload.replace(/-/g, '+').replace(/_/g, '/');
    const paddedPayload = normalizedPayload.padEnd(
      normalizedPayload.length + ((4 - (normalizedPayload.length % 4)) % 4),
      '=',
    );
    const decodedPayload = JSON.parse(window.atob(paddedPayload)) as { exp?: number };
    return typeof decodedPayload.exp === 'number' ? decodedPayload.exp * 1000 : null;
  } catch {
    return null;
  }
};

const shouldRefreshBeforeRequest = (url?: string) => {
  if (isAuthRecoveryEndpoint(url) || isAuthRedirectInProgress()) {
    return false;
  }

  const token = getBearerToken();
  if (!token) {
    return false;
  }

  const expiresAt = getJwtExpiryMs(token);
  if (expiresAt == null) {
    return false;
  }

  const timeUntilExpiry = expiresAt - Date.now();
  return timeUntilExpiry > 0 && timeUntilExpiry <= TOKEN_REFRESH_BUFFER_MS;
};

const isApplicationRequest = (url?: string, baseURL?: string): boolean => {
  if (!url) return false;
  try {
    const base = new URL(baseURL || window.location.origin, window.location.origin);
    return new URL(url, base).origin === window.location.origin;
  } catch {
    return false;
  }
};

const canReplay = (method = 'get') => ['get', 'head', 'options'].includes(method.toLowerCase());

const getRecoveryBudget = (config: RetryableAxiosRequestConfig): RecoveryBudget => {
  config._authRecovery ??= {
    deadline: Date.now() + getClientLimit('refreshMs'),
    refreshed: false,
    replayed: config._retry === true,
  };
  return config._authRecovery;
};

const withinRecoveryDeadline = async <T>(
  start: () => Promise<T>,
  budget: RecoveryBudget,
): Promise<T> => {
  const remaining = budget.deadline - Date.now();
  if (remaining <= 0) throw new Error('Authentication recovery timed out');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      start(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Authentication recovery timed out')), remaining);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** The caller has just awaited our own refresh endpoint, not an arbitrary upstream request. */
const readRefreshResponse = (error: unknown) => {
  if (!error || typeof error !== 'object' || !('response' in error)) return null;
  const response = error.response;
  if (!response || typeof response !== 'object' || !('status' in response)) return null;
  if (typeof response.status !== 'number') return null;
  return { status: response.status, data: 'data' in response ? response.data : undefined };
};

const isTerminalRefreshFailure = (error: unknown): boolean => {
  const response = readRefreshResponse(error);
  if (!response || (response.status !== 401 && response.status !== 403)) return false;
  return getRecoveryAction(response.data) !== 'none';
};

/** Typed downstream failures cannot ask the global interceptor to refresh CD credentials. */
const getRecoveryAction = (payload: unknown): 'refresh' | 'reauthenticate' | 'none' => {
  if (!payload || typeof payload !== 'object' || !('error' in payload)) return 'refresh';
  const error = payload.error;
  if (!error || typeof error !== 'object') return 'refresh';
  if (
    !('origin' in error) ||
    (error.origin !== 'openid' &&
      error.origin !== 'mt_admission' &&
      error.origin !== 'openid_session')
  )
    return 'none';
  if ('recovery' in error) {
    if (error.recovery === 'reauthenticate') return 'reauthenticate';
    if (error.recovery !== 'refresh') return 'none';
  }
  return 'refresh';
};

const publicRecoveryCodes = new Set([
  'AUTH_ACCESS_TOKEN_REQUIRED',
  'AUTH_ACCESS_DENIED',
  'AUTH_DEPENDENCY_UNAVAILABLE',
  'OPENID_FAMILY_REAUTH_REQUIRED',
  'OPENID_FAMILY_REVOKED',
  'OPENID_FAMILY_UNAVAILABLE',
  'OPENID_FAMILY_IDENTITY_MISMATCH',
  'AUTH_REFRESH_OUTCOME_UNKNOWN',
]);

/** Copy only the approved contract from our refresh endpoint, never raw provider diagnostics. */
const refreshFailureResponse = (failure: unknown): Response => {
  const response = readRefreshResponse(failure);
  const status = response?.status === 403 ? 403 : 503;
  const fallback = {
    code: status === 403 ? 'AUTH_ACCESS_DENIED' : 'AUTH_DEPENDENCY_UNAVAILABLE',
    origin: 'openid',
    credential_target: 'cd',
    recovery: status === 403 ? 'none' : 'manual_retry',
    operation_state: 'unknown',
  };
  const payload = response?.data;
  let body = fallback;
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const error = payload.error;
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      typeof error.code === 'string' &&
      publicRecoveryCodes.has(error.code) &&
      'origin' in error &&
      typeof error.origin === 'string' &&
      ['openid', 'mt_admission', 'openid_session'].includes(error.origin) &&
      'credential_target' in error &&
      typeof error.credential_target === 'string' &&
      ['cd', 'mt', 'lc'].includes(error.credential_target) &&
      'recovery' in error &&
      typeof error.recovery === 'string' &&
      ['refresh', 'none', 'manual_retry', 'reauthenticate'].includes(error.recovery)
    ) {
      body = {
        code: error.code,
        origin: error.origin,
        credential_target: error.credential_target,
        recovery: error.recovery,
        operation_state: 'unknown',
      };
    }
  }
  return new Response(JSON.stringify({ error: body }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
};

const refreshBeforeRequest = async (
  config: RetryableAxiosRequestConfig,
): Promise<string | null> => {
  if (
    !isApplicationRequest(config.url, config.baseURL) ||
    isAuthRecoveryEndpoint(config.url) ||
    config._retry
  )
    return null;

  const active = getAuthRecoveryState().refreshPromise;
  if (!active && !shouldRefreshBeforeRequest(config.url)) return null;
  const budget = getRecoveryBudget(config);
  if (budget.refreshed) return null;
  budget.refreshed = true;
  try {
    return await withinRecoveryDeadline(() => active ?? startAuthRecovery(false), budget);
  } catch (error) {
    if (isTerminalRefreshFailure(error)) redirectToLoginOnce();
    throw error;
  }
};

const withAuthorization = (options: RequestInit | undefined, token: string | null): RequestInit => {
  const headers = new Headers(options?.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return { ...options, headers };
};

/**
 * Enforcement reaches the SSE hooks as an error event rather than a `Response`, because the stream
 * transport is a raw `XMLHttpRequest` with neither the axios interceptor nor `_authenticatedFetch`
 * in front of it. They hand the event body here so an enrollment 403 opens setup instead of being
 * reported as a generic transport failure and retried against a condition that cannot clear.
 */
const redirectIfTwoFactorSetupPayload = (payload: unknown): boolean => {
  const setupToken = getTwoFactorSetupToken(parseSetupPayload(payload));
  if (!setupToken) {
    return false;
  }

  redirectToTwoFactorSetupOnce(setupToken);
  return true;
};

const redirectIfTwoFactorSetupRequired = async (response: Response): Promise<boolean> => {
  if (response.status !== 403) {
    return false;
  }

  return redirectIfTwoFactorSetupPayload(
    await response
      .clone()
      .json()
      .catch(() => null),
  );
};

const needsAuthRecovery = (response: Response, url: string) =>
  response.status === 401 &&
  !isAuthRecoveryEndpoint(url) &&
  !isAuthRedirectInProgress() &&
  getBearerToken() != null;

async function _authenticatedFetch(url: string, options?: RequestInit): Promise<Response> {
  if (typeof window === 'undefined' || !isApplicationRequest(url)) {
    return fetch(url, options);
  }

  const config: RetryableAxiosRequestConfig = { url, method: options?.method ?? 'get' };
  const token = (await refreshBeforeRequest(config)) ?? getBearerToken();
  const response = await fetch(url, withAuthorization(options, token));
  if ((await redirectIfTwoFactorSetupRequired(response)) || !needsAuthRecovery(response, url)) {
    return response;
  }
  const action = getRecoveryAction(
    await response
      .clone()
      .json()
      .catch(() => null),
  );
  if (action === 'reauthenticate') redirectToLoginOnce();
  if (action !== 'refresh') return response;

  const budget = getRecoveryBudget(config);
  if (budget.replayed || budget.deadline <= Date.now()) return response;
  let recovered = getSupersedingToken(token);
  if (!recovered && !budget.refreshed) {
    budget.refreshed = true;
    try {
      recovered = await withinRecoveryDeadline(() => startAuthRecovery(false), budget);
    } catch (error) {
      if (isTerminalRefreshFailure(error)) {
        redirectToLoginOnce();
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      return refreshFailureResponse(error);
    }
    if (!recovered) redirectToLoginOnce();
  }

  // An already-sent mutation needs a receipt/idempotency contract, not a generic auth replay.
  if (!recovered || !canReplay(config.method) || budget.deadline <= Date.now()) return response;
  budget.replayed = true;
  await response.body?.cancel().catch(() => undefined);
  const retried = await fetch(url, withAuthorization(options, recovered));
  await redirectIfTwoFactorSetupRequired(retried);
  return retried;
}

if (typeof window !== 'undefined') {
  /** Auth is a bearer token and no route reads an XSRF header. Axios 1.21+ otherwise awaits
   *  `cookieStore.get` before every same-origin send, and a browser whose cookie store never
   *  answers then strands every request behind it. */
  axios.defaults.withXSRFToken = false;

  axios.interceptors.request.use(async (config) => {
    const token = await refreshBeforeRequest(config as RetryableAxiosRequestConfig);
    if (token) {
      setRequestAuthorizationHeader(config, token);
    }
    return config;
  });

  axios.interceptors.response.use(
    (response) => response,
    async (error) => {
      const originalRequest = error.config as RetryableAxiosRequestConfig | undefined;
      if (!error.response) {
        return Promise.reject(error);
      }
      if (!originalRequest) {
        return Promise.reject(error);
      }

      if (error.response.status === 403) {
        const setupToken = getTwoFactorSetupToken(error.response.data);
        if (setupToken) {
          redirectToTwoFactorSetupOnce(setupToken);
          return Promise.reject(error);
        }
      }

      if (
        !isApplicationRequest(originalRequest.url, originalRequest.baseURL) ||
        isAuthRecoveryEndpoint(originalRequest.url)
      ) {
        return Promise.reject(error);
      }

      /** Shared/private share reads can recover a cold session without a bearer. */
      if (
        !axios.defaults.headers.common['Authorization'] &&
        !(
          isSharePage() &&
          (isSharedMessagesRequest(originalRequest.url, originalRequest.method) ||
            isShareForkRequest(originalRequest.url, originalRequest.method))
        )
      )
        return Promise.reject(error);

      if (isAuthRedirectInProgress() || error.response.status !== 401) {
        return Promise.reject(error);
      }
      const action = getRecoveryAction(error.response.data);
      if (action === 'reauthenticate') redirectToLoginOnce();
      if (action !== 'refresh') return Promise.reject(error);

      const budget = getRecoveryBudget(originalRequest);
      if (originalRequest._retry || budget.replayed || budget.deadline <= Date.now()) {
        return Promise.reject(error);
      }
      // Charge before every branch, including a token another request just refreshed.
      originalRequest._retry = true;
      let token = getSupersedingToken(getRequestBearerToken(originalRequest));
      if (!token && !budget.refreshed) {
        budget.refreshed = true;
        try {
          token = await withinRecoveryDeadline(() => startAuthRecovery(false), budget);
        } catch (failure) {
          if (isTerminalRefreshFailure(failure)) redirectToLoginOnce();
          return Promise.reject(failure);
        }
        if (!token) redirectToLoginOnce();
      }

      if (!token || !canReplay(originalRequest.method) || budget.deadline <= Date.now()) {
        return Promise.reject(error);
      }
      budget.replayed = true;
      setRequestAuthorizationHeader(originalRequest, token);
      return axios(originalRequest);
    },
  );
}

export default {
  get: _get,
  getResponse: _getResponse,
  post: _post,
  postMultiPart: _postMultiPart,
  postTTS: _postTTS,
  put: _put,
  delete: _delete,
  deleteWithOptions: _deleteWithOptions,
  patch: _patch,
  authenticatedFetch: _authenticatedFetch,
  refreshToken,
  dispatchTokenUpdatedEvent,
  redirectIfTwoFactorSetupPayload,
};
