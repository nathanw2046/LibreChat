import { createContext } from 'react';

// Outside an employee reply, leave all existing Markdown and graph URLs untouched.
export const EmployeePortal = createContext<string | null | undefined>(undefined);

const prefix = '/api/v1/knowledge/citations/';
const citation =
  /^\/api\/v1\/knowledge\/citations\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/[1-9]\d{0,8}(?:\/source|\/pages\/[1-9]\d{0,8}(?:\?figure=[1-9]\d{0,8})?)?$/;

export function employeePortalOrigin(startupUrl?: string): string | null {
  if (!startupUrl) return null;
  try {
    const url = new URL(startupUrl);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) return null;
    // This setting is the portal login URL, never an API base or a model-provided link.
    return startupUrl === url.origin + '/api/v1/portal-auth/login?entry=portal_skills'
      ? url.origin
      : null;
  } catch {
    return null;
  }
}

export function employeeCitationHref(href: string, origin?: string | null): string | undefined {
  if (origin === undefined || !href.includes(prefix)) return href;
  if (!origin) return undefined;
  const path = href.startsWith(origin + prefix) ? href.slice(origin.length) : href;
  if (!citation.test(path) || /\s/.test(path)) return undefined;
  return origin + path;
}
