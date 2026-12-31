import { NEW_CHAT_PATH } from '../helpers';
import { expect, test } from '../fixtures';

/**
 * A token refresh that never answers must not freeze the app: the deadline published in the
 * startup config (`clientLimits.refreshMs`, kept from the previous load) expires, and a
 * manual retry must recover the current session without forcing a new sign-in.
 */
test('a hung token refresh offers manual retry after the configured deadline @scenario:client-refresh-timeout', async ({
  page,
}) => {
  await page.route(
    (url) => url.pathname === '/api/config',
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      await route.fulfill({ response, json: { ...body, clientLimits: { refreshMs: 1500 } } });
    },
  );
  /** The first load publishes the deadline; the next load's refresh starts with it already known. */
  await page.goto(NEW_CHAT_PATH, { timeout: 15000 });
  await page.waitForFunction(() => localStorage.getItem('librechat:clientLimits') != null, null, {
    timeout: 15000,
  });
  let attempts = 0;
  await page.route(
    (url) => url.pathname === '/api/auth/refresh',
    (route) => (++attempts === 1 ? new Promise<void>(() => undefined) : route.continue()),
  );
  await page.goto(NEW_CHAT_PATH, { timeout: 15000, waitUntil: 'commit' });

  const alert = page
    .getByRole('alert')
    .filter({ hasText: 'The authentication service is temporarily unavailable.' });
  await expect(alert).toBeVisible({ timeout: 15000 });
  await expect(page).toHaveURL(NEW_CHAT_PATH);
  await expect(page.getByTestId('login-button')).toHaveCount(0);
  await expect(page.getByTestId('nav-user')).toHaveCount(0);
  expect(attempts).toBe(1);

  await alert.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByRole('textbox', { name: 'Message input' })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(page).toHaveURL(NEW_CHAT_PATH);
  expect(attempts).toBe(2);
});
