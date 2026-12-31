import { expect, test } from '@playwright/test';
import type { TMessage } from 'librechat-data-provider';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  messagesView,
  replyPrompt,
  replyText,
  selectMockEndpoint,
  sendMessageAndWaitForCompletion,
} from './helpers';

test.describe('generation finalization invariant', () => {
  test('rejects a persisted assistant error after successful generation admission', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const label = `completion-error-${Date.now()}`;
    const providerError = `E2E forced stream error ${label}`;

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    await expect(
      sendMessageAndWaitForCompletion(page, `E2E_FORCED_ERROR:${label}`),
    ).rejects.toThrow('Persisted assistant response contains an unexpected error');
    await expect(
      messagesView(page).getByText('The model provider could not complete this request.'),
    ).toBeVisible();
    /** No content policy is configured here, so the provider's own words reach the reader. */
    await expect(messagesView(page).getByText(providerError)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Stop generating' })).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeEnabled();

    // A stored failure must remain visible without poisoning the next turn.
    await page.reload();
    await expect(messagesView(page).getByText(providerError)).toBeVisible();
    const followUp = `after-error-${Date.now()}`;
    await sendMessageAndWaitForCompletion(page, replyPrompt(followUp));
    await expect(messagesView(page).getByText(replyText(followUp))).toBeVisible();
  });

  for (const unfinished of [true, false]) {
    test(`rejects a stored error with unfinished=${unfinished}`, async ({ page }) => {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
      // Vary only the completion flag. Keep the real admission, IDs and provider error.
      await page.route(/\/api\/messages\/[^/?]+$/, async (route) => {
        if (route.request().method() !== 'GET') {
          return route.fallback();
        }
        const response = await route.fetch();
        const messages: TMessage[] = await response.json();
        const json = messages.map((message) =>
          message.isCreatedByUser === false ? { ...message, unfinished } : message,
        );
        await route.fulfill({ response, json });
      });
      await expect(
        sendMessageAndWaitForCompletion(
          page,
          `E2E_FORCED_ERROR:unfinished-${unfinished}-${Date.now()}`,
        ),
      ).rejects.toThrow(
        new RegExp(
          `Persisted assistant response contains an unexpected error:[\\s\\S]*"unfinished": ${unfinished}`,
        ),
      );
    });
  }
});
