import { employeeCitationHref, employeePortalOrigin } from '../employeeCitations';

const origin = 'https://console.example.test:8443';
const login = '/api/v1/portal-auth/login?entry=portal_skills';
const prefix = '/api/v1/knowledge/citations/';
const path = prefix + 'doc-A/snap_1/8';

describe('employee portal configuration', () => {
  it.each([origin, 'http://localhost:5180', 'http://127.0.0.1:5180', 'http://[::1]:5180'])(
    'takes only the origin from the configured portal login at %s',
    (base) => {
      expect(employeePortalOrigin(base + login)).toBe(base);
    },
  );

  it.each([
    undefined,
    '',
    login,
    origin,
    origin + path,
    '//console.example.test' + login,
    'http://console.example.test' + login,
    'http://localhost.example.test' + login,
    'https://user@console.example.test' + login,
    'javascript:alert(1)',
    origin + '/other/..' + login,
    origin + login + '&next=/',
    origin + login + '#other',
    origin + login + '\n',
  ])('does not infer an origin from %p', (url) => {
    expect(employeePortalOrigin(url)).toBeNull();
  });
});

describe('employee citation URLs', () => {
  it.each(['', '/source', '/pages/1', '/pages/100', '/pages/200?figure=500'])(
    'retains the exact source path and optional figure for %p',
    (suffix) => {
      const url = origin + path + suffix;
      expect(employeeCitationHref(path + suffix, origin)).toBe(url);
      expect(employeeCitationHref(url, origin)).toBe(url);
      expect(employeeCitationHref(path + suffix, null)).toBeUndefined();
      expect(employeeCitationHref(url, null)).toBeUndefined();
    },
  );

  it.each([
    'https://chat.example.test' + path,
    'https://console.example.test' + path,
    'http://console.example.test:8443' + path,
    origin + '@other.example.test' + path,
    '//other.example.test' + path,
    'https://other.example.test/?next=' + path,
    prefix + 'doc/snapshot/0',
    prefix + 'doc/snapshot/03',
    prefix + 'doc/snapshot/1000000000',
    prefix + 'a'.repeat(65) + '/snapshot/1',
    prefix + 'doc//1',
    prefix + 'doc/snap%2Fshot/1',
    path + '/..',
    path + '\n',
    path + '/source?next=/',
    path + '/pages/0',
    path + '/pages/1?figure=0',
    path + '/pages/1?figure=1&figure=2',
    path + '/pages/1?figure=2&uid=other&exp=1&sig=invalid',
    path + '#section',
  ])('disables the untrusted or malformed citation %p', (href) => {
    expect(employeeCitationHref(href, origin)).toBeUndefined();
  });

  it.each(['', '#section', '/c/new', 'https://docs.example.test/manual'])(
    'does not rewrite other links %p',
    (href) => {
      expect(employeeCitationHref(href, origin)).toBe(href);
      expect(employeeCitationHref(href, null)).toBe(href);
    },
  );

  it('does not apply the employee policy outside employee answers', () => {
    const ordinary = 'https://chat.example.test' + path;
    expect(employeeCitationHref(path)).toBe(path);
    expect(employeeCitationHref(ordinary)).toBe(ordinary);
  });
});
