import { atom } from 'jotai';

export type AuthIssue = 'unavailable' | 'denied' | 'reauth';
export const authIssueKeys = {
  unavailable: 'com_auth_error_recovery_unavailable',
  denied: 'com_auth_error_recovery_denied',
  reauth: 'com_auth_error_recovery_reauth',
} as const;
export const LOGOUT_INTENT_KEY = 'lc:auth:logout-intent';
const LOGOUT_CHANNEL = 'lc:auth:logout';
// BroadcastChannel excludes the sending object, not other listeners in the same tab.
let channel: BroadcastChannel | undefined;
let subscriptions = 0;
const OAUTH_LOGIN_MARKER_COOKIE = 'lc_oauth_login_at';
const OAUTH_LOGIN_CLOCK_SKEW_MS = 5000;

function readCookie(name: string): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  const prefix = `${name}=`;
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return decodeURIComponent(trimmed.slice(prefix.length));
    }
  }
  return null;
}

function clearCookie(name: string) {
  if (typeof document === 'undefined') return;
  document.cookie = `${name}=; Max-Age=0; path=/; SameSite=Lax`;
}

function consumeFreshOAuthLoginMarker(logoutAtRaw: string | null): boolean {
  const markerRaw = readCookie(OAUTH_LOGIN_MARKER_COOKIE);
  if (!markerRaw) return false;
  clearCookie(OAUTH_LOGIN_MARKER_COOKIE);
  const markerTs = Number(markerRaw);
  if (!Number.isFinite(markerTs) || markerTs <= 0) return false;
  const logoutTs = logoutAtRaw != null ? Number(logoutAtRaw) : NaN;
  if (Number.isFinite(logoutTs) && markerTs + OAUTH_LOGIN_CLOCK_SKEW_MS < logoutTs) {
    return false;
  }
  clearLogoutIntent();
  return true;
}

export function isLogoutSuppressed() {
  if (readLogoutIntent() != null) return true;
  try {
    const logoutAtRaw = localStorage.getItem(LOGOUT_INTENT_KEY);
    if (logoutAtRaw == null) return false;
    if (consumeFreshOAuthLoginMarker(logoutAtRaw)) return false;
    return true;
  } catch {
    return false;
  }
}

/** No credentials or account data cross tabs. This is a browser UX stop, not authorization. */
export function publishLogoutIntent() {
  // A previous OAuth redirect must never override a later explicit exit within the clock skew.
  try {
    clearCookie(OAUTH_LOGIN_MARKER_COOKIE);
  } catch {
    /* Cookie access and local storage can be blocked independently. */
  }
  try {
    localStorage.setItem(LOGOUT_INTENT_KEY, String(Date.now()));
  } catch {
    /* Storage may be disabled. */
  }
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const sender = channel ?? new BroadcastChannel(LOGOUT_CHANNEL);
      sender.postMessage('logout');
      if (!channel) sender.close();
    }
  } catch {
    /* The local stop still applies when cross-tab APIs are blocked. */
  }
}

/** Only explicit sign-in or an accepted full-auth response may clear this marker. */
export function clearLogoutIntent() {
  try {
    localStorage.removeItem(LOGOUT_INTENT_KEY);
  } catch {
    /* Storage may be disabled. */
  }
}

export function subscribeLogoutIntent(stop: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.key === LOGOUT_INTENT_KEY && event.newValue != null) stop();
  };
  window.addEventListener('storage', onStorage);
  const onMessage = (event: MessageEvent<unknown>) => {
    if (event.data === 'logout') stop();
  };
  subscriptions++;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel ??= new BroadcastChannel(LOGOUT_CHANNEL);
      channel.addEventListener('message', onMessage);
    }
  } catch {
    /* Storage events remain available independently. */
  }
  return () => {
    window.removeEventListener('storage', onStorage);
    channel?.removeEventListener('message', onMessage);
    if (--subscriptions === 0) {
      channel?.close();
      channel = undefined;
    }
  };
}

export const logoutUnconfirmedKey = 'com_auth_logout_unconfirmed' as const;

export function readLogoutIntent(
  search = typeof window === 'undefined' ? '' : window.location.search,
) {
  const params = new URLSearchParams(search);
  if (params.get('reauth') === 'required') return 'reauth';
  const value = params.get('logout');
  return value === 'unconfirmed' || value === 'complete' ? value : null;
}

/** One atom per AuthProvider; this is UI coordination, never proof of server retirement. */
export function createAuthLifecycle() {
  const stopped = isLogoutSuppressed();
  return atom({
    epoch: 0,
    stopped,
    strict: stopped,
    issue: null as AuthIssue | null,
    pending: false,
  });
}

export function isAuthIssueKey(value?: string): boolean {
  return (
    Object.values(authIssueKeys).some((key) => key === value) || value === logoutUnconfirmedKey
  );
}

/** This boundary has just called our own refresh/user endpoint; provider messages are not inspected. */
export function classifyAuthIssue(failure: unknown): AuthIssue {
  if (!failure || typeof failure !== 'object' || !('response' in failure)) return 'unavailable';
  const response = failure.response;
  if (!response || typeof response !== 'object' || !('status' in response)) return 'unavailable';
  const payload = 'data' in response ? response.data : undefined;
  const detail =
    payload && typeof payload === 'object' && 'error' in payload ? payload.error : null;
  if (detail && typeof detail === 'object') {
    const origin = 'origin' in detail ? detail.origin : undefined;
    const recovery = 'recovery' in detail ? detail.recovery : undefined;
    if (origin === 'openid_session' && recovery === 'reauthenticate') return 'reauth';
    if ((origin === 'mt_admission' || origin === 'openid') && recovery === 'none') return 'denied';
    if (
      ['openid', 'openid_session', 'mt_admission'].includes(String(origin)) &&
      recovery === 'manual_retry' &&
      response.status === 503
    )
      return 'unavailable';
  }
  if (response.status === 401) return 'reauth';
  if (response.status === 403) {
    // Legacy invalid_grant replies are plain 403; structured permission/CSRF replies are denials.
    return payload == null || typeof payload === 'string' ? 'reauth' : 'denied';
  }
  return 'unavailable';
}

function principal(token?: string): string | null {
  if (!token || typeof window === 'undefined') return null;
  try {
    const part = token.split('.')[1]?.replace(/-/g, '+').replace(/_/g, '/');
    if (!part) return null;
    const claims: unknown = JSON.parse(
      window.atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')),
    );
    if (!claims || typeof claims !== 'object') return null;
    let subject: unknown;
    if ('sub' in claims) subject = claims.sub;
    else if ('id' in claims) subject = claims.id;
    const issuer = 'iss' in claims ? claims.iss : 'lc';
    return typeof subject === 'string' && typeof issuer === 'string'
      ? `${issuer}\u001f${subject}`
      : null;
  } catch {
    return null;
  }
}

/** Ownership filtering only: token signature and application-family authorization stay server-side. */
export function acceptsTokenUpdate(current: string | undefined, incoming: string, strict: boolean) {
  if (current === incoming) return true;
  const before = principal(current);
  const after = principal(incoming);
  if (before && after) return before === after;
  return !strict;
}
