import { test, expect } from '@playwright/test';
test('employee launcher, narrow-screen private conversation and revoked bookmark', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 400, height: 750 });
  const id = '00000000-0000-4000-8000-000000000001';
  const employee = { id, name: '总经理助理', username: 'ai-gm' };
  const turns: { id: string; question: string; answer: string; status: string }[] = [];
  let deny = false;
  await page.route('**/api/models/lc-apps/**', async (route) => {
    const r = route.request();
    const path = new URL(r.url()).pathname;
    if (path.endsWith('/me')) return route.fulfill({ json: { apps: ['find-ai-employees'] } });
    if (path.endsWith('/employees'))
      return route.fulfill({ json: { items: [employee], total: 1 } });
    if (path.endsWith('/inbox')) return route.fulfill({ json: { items: [], unread: 0 } });
    if (deny) return route.fulfill({ status: 404, json: { error: 'denied' } });
    if (path.endsWith('/schedule-draft')) return route.fulfill({ json: { intent: 'chat' } });
    if (!path.endsWith('/messages')) return route.fulfill({ json: { items: [] } });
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
  await page.getByRole('button', { name: 'Open sidebar' }).click();
  await page.getByRole('link', { name: '找 AI 员工' }).click();
  await page.getByRole('link', { name: '总经理助理(ai-gm)' }).click();
  await expect(page).toHaveURL(new RegExp('/employees/' + id + '$'));
  await expect(page.getByRole('heading', { name: '总经理助理(ai-gm)' })).toBeVisible();
  const bookmark = page.url();
  const input = page.getByRole('textbox', { name: 'Message input' });
  await input.click();
  await input.fill('确认会议安排');
  await expect(input).toHaveValue('确认会议安排');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('已收到会议安排')).toBeVisible();
  deny = true;
  await page.goto(bookmark);
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(input).toBeDisabled();
  await expect(page.getByText('已收到会议安排')).toHaveCount(0);
});
