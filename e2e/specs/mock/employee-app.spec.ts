import { test, expect } from '@playwright/test';
test('employee launcher, narrow-screen private conversation and revoked bookmark', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 400, height: 750 });
  const id = '00000000-0000-4000-8000-000000000001';
  const employee = { id, name: '总经理助理', username: 'ai-gm' };
  const turns: any[] = [];
  let deny = false;
  await page.route('**/api/models/lc-apps/**', async (route) => {
    const r = route.request();
    const path = new URL(r.url()).pathname;
    if (path.endsWith('/me')) return route.fulfill({ json: { apps: ['find-ai-employees'] } });
    if (path.endsWith('/employees'))
      return route.fulfill({ json: { items: [employee], total: 1 } });
    if (deny) return route.fulfill({ status: 404, json: { error: 'denied' } });
    if (r.method() === 'POST') {
      const data = r.postDataJSON();
      const row = {
        id: data.request_id,
        question: data.text,
        answer: '已收到会议安排',
        status: 'done',
      };
      turns.push(row);
      return route.fulfill({ json: row });
    }
    return route.fulfill({ json: { employee, items: turns } });
  });
  await page.goto(baseURL + '/c/new');
  await page.getByRole('button', { name: '找 AI 员工' }).click({ timeout: 20000 });
  await page.getByRole('button', { name: '总经理助理(ai-gm)' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: '总经理助理(ai-gm)' })).toBeVisible();
  const bookmark = page.url();
  expect(new URL(bookmark).searchParams.get('employee')).toBe(id);
  await dialog.getByRole('textbox').fill('确认会议安排');
  await dialog.locator('button[type=submit]').click();
  await expect(dialog.getByText('已收到会议安排')).toBeVisible();
  deny = true;
  await page.goto(bookmark);
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByRole('textbox')).toBeDisabled();
  await expect(page.getByText('已收到会议安排')).toHaveCount(0);
});
