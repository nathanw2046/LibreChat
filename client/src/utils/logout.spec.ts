import { createStore } from 'jotai';
import { BroadcastChannel as TestChannel } from 'node:worker_threads';
import {
  acceptsTokenUpdate,
  authIssueKeys,
  classifyAuthIssue,
  clearLogoutIntent,
  createAuthLifecycle,
  isAuthIssueKey,
  isLogoutSuppressed,
  LOGOUT_INTENT_KEY,
  publishLogoutIntent,
  readLogoutIntent,
  subscribeLogoutIntent,
} from './logout';

afterEach(() => {
  clearLogoutIntent();
  window.history.replaceState({}, '', '/');
});

describe('authentication UI failure classification', () => {
  it.each([
    [undefined, 'unavailable'],
    [new Error('401 invalid_grant'), 'unavailable'],
    [{ response: { status: 503 } }, 'unavailable'],
    [{ response: { status: 401 } }, 'reauth'],
    [{ response: { status: 403, data: 'Invalid OpenID refresh token' } }, 'reauth'],
    [{ response: { status: 403, data: { code: 'auth_cross_origin' } } }, 'denied'],
    [
      { response: { status: 403, data: { error: { origin: 'mt_admission', recovery: 'none' } } } },
      'denied',
    ],
    [
      {
        response: {
          status: 503,
          data: {
            error: {
              origin: 'openid_session',
              credential_target: 'lc',
              recovery: 'reauthenticate',
            },
          },
        },
      },
      'reauth',
    ],
    [
      {
        response: {
          status: 503,
          data: { error: { origin: 'openid_session', recovery: 'manual_retry' } },
        },
      },
      'unavailable',
    ],
    [
      {
        response: {
          status: 401,
          data: { error: { origin: 'remote_mcp', recovery: 'manual_retry' } },
        },
      },
      'reauth',
    ],
  ])('classifies %p as %p without matching error messages', (failure, expected) => {
    expect(classifyAuthIssue(failure)).toBe(expected);
  });
  it('only accepts fixed local translation keys', () => {
    expect(isAuthIssueKey(authIssueKeys.unavailable)).toBe(true);
    expect(isAuthIssueKey('com_auth_logout_unconfirmed')).toBe(true);
    expect(isAuthIssueKey('constructor')).toBe(false);
  });
});

describe('browser logout coordination', () => {
  it('broadcasts to peers without replacing the sender’s own logout result', async () => {
    const previous = Object.getOwnPropertyDescriptor(window, 'BroadcastChannel');
    Object.defineProperty(window, 'BroadcastChannel', { configurable: true, value: TestChannel });
    const stopped = jest.fn();
    const dispose = subscribeLogoutIntent(stopped);
    const peer = new TestChannel('lc:auth:logout');
    try {
      const received = new Promise<unknown>((resolve) => {
        peer.onmessage = (event) => resolve(event.data);
      });
      publishLogoutIntent();
      expect(await received).toBe('logout');
      expect(stopped).not.toHaveBeenCalled();

      const remote = new Promise<void>((resolve) => stopped.mockImplementationOnce(resolve));
      peer.postMessage('logout');
      await remote;
      expect(stopped).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      peer.close();
      if (previous) Object.defineProperty(window, 'BroadcastChannel', previous);
      else Reflect.deleteProperty(window, 'BroadcastChannel');
    }
  });

  it('keeps a new logout immediately after OAuth login', () => {
    document.cookie = `lc_oauth_login_at=${Date.now()}; path=/`;
    expect(isLogoutSuppressed()).toBe(false);
    publishLogoutIntent();
    expect(isLogoutSuppressed()).toBe(true);
  });

  it('allows a fresh OAuth login after logout', () => {
    publishLogoutIntent();
    document.cookie = `lc_oauth_login_at=${Date.now()}; path=/`;
    expect(isLogoutSuppressed()).toBe(false);
    expect(localStorage.getItem(LOGOUT_INTENT_KEY)).toBeNull();
  });

  it('persists only an opaque stop marker for new or resumed tabs', () => {
    publishLogoutIntent();
    expect(localStorage.getItem(LOGOUT_INTENT_KEY)).not.toBeNull();
    expect(isLogoutSuppressed()).toBe(true);
    const lifecycle = createAuthLifecycle();
    expect(createStore().get(lifecycle).stopped).toBe(true);
    clearLogoutIntent();
    expect(isLogoutSuppressed()).toBe(false);
  });
  it('accepts only the logout key with a nonempty incoming value and does not resume on removal', () => {
    const stopped = jest.fn();
    const dispose = subscribeLogoutIntent(stopped);
    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: 'value' }));
    window.dispatchEvent(new StorageEvent('storage', { key: LOGOUT_INTENT_KEY, newValue: null }));
    expect(stopped).not.toHaveBeenCalled();
    window.dispatchEvent(
      new StorageEvent('storage', { key: LOGOUT_INTENT_KEY, newValue: 'opaque' }),
    );
    expect(stopped).toHaveBeenCalledTimes(1);
    dispose();
    window.dispatchEvent(new StorageEvent('storage', { key: LOGOUT_INTENT_KEY, newValue: 'next' }));
    expect(stopped).toHaveBeenCalledTimes(1);
  });
  it.each(['?logout=complete', '?logout=unconfirmed', '?reauth=required'])(
    'keeps the explicit %s stop after the one-shot redirect flag is consumed',
    (search) => {
      window.history.replaceState({}, '', `/login${search}`);
      expect(readLogoutIntent()).not.toBeNull();
      expect(isLogoutSuppressed()).toBe(true);
    },
  );
  it('never trusts opaque late updates after an exit, but permits the accepted token', () => {
    expect(acceptsTokenUpdate('fresh', 'old', true)).toBe(false);
    expect(acceptsTokenUpdate('fresh', 'fresh', true)).toBe(true);
  });
});
