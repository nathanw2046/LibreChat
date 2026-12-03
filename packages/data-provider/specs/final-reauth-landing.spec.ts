/** @jest-environment @happy-dom/jest-environment */
import axios from 'axios';
import { setTokenHeader } from '../src/headers-helpers';

const mockAdapter = jest.fn();
const wire = {
  error: {
    code: 'OPENID_FAMILY_GRANT_INVALID',
    origin: 'openid_session',
    credential_target: 'lc',
    recovery: 'reauthenticate',
    operation_state: 'unknown',
  },
};
let request: typeof import('../src/request').default;
let originalAdapter: typeof axios.defaults.adapter;
let originalLocation: Location;
let hrefWrites: string[];

beforeAll(async () => {
  originalAdapter = axios.defaults.adapter;
  axios.defaults.adapter = mockAdapter;
  request = (await import('../src/request')).default;
});
beforeEach(() => {
  mockAdapter.mockReset();
  originalLocation = window.location;
  hrefWrites = [];
  let href = 'http://localhost/c/catalog?model=deepseek';
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: {
      origin: 'http://localhost',
      pathname: '/c/catalog',
      search: '?model=deepseek',
      hash: '',
      get href() {
        return href;
      },
      set href(value: string) {
        hrefWrites.push(value);
        href = value;
      },
    },
  });
  setTokenHeader('fixture-current-token');
});
afterEach(() => {
  jest.restoreAllMocks();
  setTokenHeader(undefined);
  localStorage.clear();
  delete (window as Window & { __librechatAuthRecovery?: unknown }).__librechatAuthRecovery;
  Object.defineProperty(window, 'location', {
    configurable: true,
    writable: true,
    value: originalLocation,
  });
});
afterAll(() => {
  axios.defaults.adapter = originalAdapter;
});

function expectManualLanding() {
  expect(hrefWrites).toHaveLength(1);
  const landing = new URL(hrefWrites[0], 'http://localhost');
  expect(landing.pathname).toBe('/login');
  expect(landing.searchParams.get('redirect')).toBe('false');
  expect(landing.searchParams.get('reauth')).toBe('required');
  expect(landing.searchParams.get('redirect_to')).toBe('/c/catalog?model=deepseek');
}

it.each(['get', 'post'])(
  'routes final typed401 Axios %s to manual sign-in without a refresh or replay',
  async (method) => {
    mockAdapter.mockImplementation((config) =>
      Promise.reject({ config, response: { status: 401, data: wire } }),
    );
    await expect(axios.request({ url: '/api/agents/chat', method })).rejects.toMatchObject({
      response: { status: 401, data: wire },
    });
    expect(mockAdapter).toHaveBeenCalledTimes(1);
    expectManualLanding();
  },
);

it.each(['GET', 'POST'])(
  'routes final typed401 fetch %s to manual sign-in without a refresh or replay',
  async (method) => {
    const sent = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(wire), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const response = await request.authenticatedFetch('/api/mcp/servers', { method });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual(wire);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(mockAdapter).not.toHaveBeenCalled();
    expectManualLanding();
  },
);

it.each([403, 503])(
  'keeps ordinary Axios %i permission/dependency failures off the login path',
  async (status) => {
    const data = {
      error: {
        origin: 'mt_admission',
        credential_target: 'mt',
        recovery: status === 403 ? 'none' : 'manual_retry',
      },
    };
    mockAdapter.mockImplementation((config) =>
      Promise.reject({ config, response: { status, data } }),
    );
    await expect(axios.post('/api/agents/chat', {})).rejects.toMatchObject({
      response: { status, data },
    });
    expect(mockAdapter).toHaveBeenCalledTimes(1);
    expect(hrefWrites).toEqual([]);
  },
);

it.each([403, 503])(
  'keeps ordinary fetch %i permission/dependency failures off the login path',
  async (status) => {
    const data = {
      error: {
        origin: 'mt_admission',
        credential_target: 'mt',
        recovery: status === 403 ? 'none' : 'manual_retry',
      },
    };
    const sent = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const response = await request.authenticatedFetch('/api/mcp/servers', { method: 'POST' });
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual(data);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(mockAdapter).not.toHaveBeenCalled();
    expect(hrefWrites).toEqual([]);
  },
);
