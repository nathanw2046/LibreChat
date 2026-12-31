import { expect, test } from '@playwright/test';
import type { Page, Response } from '@playwright/test';
import {
  selectEphemeralMCP,
  NEW_CHAT_PATH,
  isAgentsStream,
  mockReply,
  selectMockEndpoint,
  sendMessage,
} from './helpers';

/** Non-spec endpoints from e2e/config/librechat.e2e.yaml — switching between
 *  them exercises the no-spec `applyModelSpecEffects` path that previously
 *  wiped the ephemeral agent (MCP selection) for the active conversation. */
const PROVIDER_C = { label: 'Mock Provider C', model: 'mock-model-c' };
const PROVIDER_D = { label: 'Mock Provider D', model: 'mock-model-d' };

const MCP_SERVER_NAME = 'e2e-memory';
const MCP_SERVER_TITLE = 'E2E Memory';

const uniqueText = (prefix: string) => `${prefix} ${Date.now()}-${Math.floor(Math.random() * 1e4)}`;

const mcpBadge = (page: Page) =>
  page.getByRole('listitem', { name: MCP_SERVER_TITLE, exact: true });

/** The `ephemeralAgent.mcp` array sent with a chat request. */
function requestMCP(response: Response): string[] | undefined {
  const body = response.request().postDataJSON() as { ephemeralAgent?: { mcp?: string[] } };
  return body.ephemeralAgent?.mcp;
}

test.describe('ephemeral MCP selection persistence', () => {
  test('keyboard selection survives turning automatic MCP on and off', async ({ page }) => {
    await page.goto(NEW_CHAT_PATH);
    await selectMockEndpoint(page, PROVIDER_C);
    const input = page.getByRole('textbox', { name: 'Message input' });
    await input.focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Attach and tools' })).toBeFocused();
    await page.keyboard.press('Enter');

    const palette = page.getByRole('dialog', { name: 'Attach and tools' });
    const search = palette.getByRole('combobox', { name: 'Search tools, skills and servers' });
    const server = palette.getByRole('button', { name: /^E2E Memory\b/ });
    const automatic = palette.getByRole('button', { name: /^Automatically select MCP\b/ });
    await expect(search).toBeFocused();
    // Navigate the unfiltered virtual grid as well as the search results.
    await expect(palette.getByRole('columnheader', { name: 'MCP Servers' })).toBeVisible({
      timeout: 20000,
    });
    const grid = palette.getByRole('grid', { name: 'Attach and tools' });
    const rowCount = Number(await grid.getAttribute('aria-rowcount'));
    expect(rowCount).toBeGreaterThan(0);
    const cell = palette
      .getByRole('gridcell', { selected: true })
      .filter({ has: page.getByRole('button', { name: /^E2E Memory\b/ }) });
    for (let i = 0; i < rowCount && !(await cell.count()); i++) {
      await page.keyboard.press('ArrowDown');
    }
    await expect(cell).toBeInViewport();
    await expect(cell).toHaveAttribute('id', /.+/);
    await expect(search).toHaveValue('');
    await expect(search).toHaveAttribute(
      'aria-activedescendant',
      (await cell.getAttribute('id')) ?? '',
    );
    await page.keyboard.type(MCP_SERVER_TITLE);
    await expect(server).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('Enter');
    await expect(server).toHaveAttribute('aria-pressed', 'true');
    await expect(mcpBadge(page)).toBeVisible();

    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type('Automatically select MCP');
    await expect(automatic).toHaveAttribute('aria-pressed', 'false');
    await page.keyboard.press('Enter');
    await expect(automatic).toHaveAttribute('aria-pressed', 'true');
    await expect(mcpBadge(page)).toHaveCount(0);
    await page.keyboard.press('Enter');
    await expect(automatic).toHaveAttribute('aria-pressed', 'false');
    await expect(mcpBadge(page)).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(palette).toBeHidden();
    await expect(input).toBeFocused();
  });

  test('keeps the MCP selection when switching models on a new chat', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });

    await selectMockEndpoint(page, PROVIDER_C);
    await selectEphemeralMCP(page);

    await selectMockEndpoint(page, PROVIDER_D);
    await expect(mcpBadge(page)).toBeVisible();

    const response = await sendMessage(page, uniqueText('mcp new chat switch'));
    expect(response.ok()).toBeTruthy();
    expect(requestMCP(response)).toContain(MCP_SERVER_NAME);

    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
  });

  test('keeps the MCP selection when regenerating after a model switch', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });

    await selectMockEndpoint(page, PROVIDER_C);
    await selectEphemeralMCP(page);

    const first = await sendMessage(page, uniqueText('mcp regenerate switch'));
    expect(first.ok()).toBeTruthy();
    expect(requestMCP(first)).toContain(MCP_SERVER_NAME);
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });

    await selectMockEndpoint(page, PROVIDER_D);
    await expect(mcpBadge(page)).toBeVisible();

    const [regenerated] = await Promise.all([
      page.waitForResponse(isAgentsStream, { timeout: 30000 }),
      page.getByRole('button', { name: 'Regenerate', exact: true }).click(),
    ]);
    expect(regenerated.ok()).toBeTruthy();
    expect(requestMCP(regenerated)).toContain(MCP_SERVER_NAME);

    await expect(mockReply(page).first()).toBeVisible({ timeout: 20000 });
  });
});
