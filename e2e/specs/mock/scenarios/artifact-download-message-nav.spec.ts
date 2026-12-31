import { expect, test } from '@playwright/test';

const NO_PARENT = '00000000-0000-0000-0000-000000000000';

test.use({ viewport: { width: 1280, height: 800 } });

test('artifact downloads stay clickable beneath the message navigation rail across preview states and chat widths @scenario:artifact-download-clears-message-nav', async ({
  page,
}) => {
  const requests: string[] = [];
  await page.route('**/api/files/code/download/test-session/**', (route) => {
    requests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 200, body: 'workbook bytes' });
  });
  const expected: string[] = [];
  await page.goto('/');
  // Keep all three preview states in the same thread. Only changing the chat width
  // needs a fresh load, because the layout preference is read at startup.
  const statuses = ['ready', 'pending', 'failed'] as const;
  for (const fullWidth of [false, true]) {
    await page.evaluate((value) => {
      localStorage.setItem('maximizeChatSpace', JSON.stringify(value));
    }, fullWidth);
    const conversationId = `artifact-nav-${Date.now()}-${fullWidth}`;
    const files = statuses.map((status) => ({
      status,
      filename: `workbook-${status}-${'x'.repeat(100)}.xlsx`,
      fileId: `${conversationId}-file-${status}`,
      toolCallId: `${conversationId}-tool-${status}`,
    }));
    const now = new Date(0).toISOString();
    const base = { conversationId, createdAt: now, updatedAt: now };
    const messages = [
      {
        ...base,
        messageId: `${conversationId}-user-1`,
        parentMessageId: NO_PARENT,
        isCreatedByUser: true,
        sender: 'User',
        text: 'Create a workbook.',
      },
      {
        ...base,
        messageId: `${conversationId}-assistant-1`,
        parentMessageId: `${conversationId}-user-1`,
        isCreatedByUser: false,
        sender: 'Assistant',
        endpoint: 'Mock Provider A',
        model: 'mock-model-a',
        text: 'I will prepare it.',
      },
      ...files.flatMap(({ status, filename, fileId, toolCallId }, index) => [
        {
          ...base,
          messageId: `${conversationId}-user-${index + 2}`,
          parentMessageId: `${conversationId}-assistant-${index + 1}`,
          isCreatedByUser: true,
          sender: 'User',
          text: 'Finish the spreadsheet.',
        },
        {
          ...base,
          messageId: `${conversationId}-assistant-${index + 2}`,
          parentMessageId: `${conversationId}-user-${index + 2}`,
          isCreatedByUser: false,
          sender: 'Assistant',
          endpoint: 'Mock Provider A',
          model: 'mock-model-a',
          text: '',
          content: [
            {
              type: 'tool_call',
              tool_call: {
                id: toolCallId,
                name: 'execute_code',
                args: '{}',
                output: 'done',
                progress: 1,
              },
            },
            {
              type: 'text',
              text: Array.from({ length: 80 }, (_, i) => `Analysis line ${i + 1}.`).join('\n\n'),
            },
          ],
          attachments: [
            {
              file_id: fileId,
              filename,
              filepath: `/api/files/code/download/test-session/${fileId}`,
              type: 'execute_code',
              source: 'local',
              bytes: 2048,
              messageId: `${conversationId}-assistant-${index + 2}`,
              conversationId,
              toolCallId,
              status,
              text: status === 'ready' ? '<table><tr><td>ready</td></tr></table>' : undefined,
              textFormat: status === 'ready' ? 'html' : undefined,
            },
          ],
        },
      ]),
    ];
    const conversation = {
      ...base,
      title: 'Artifact navigation overlap',
      endpoint: 'Mock Provider A',
      endpointType: 'custom',
      model: 'mock-model-a',
    };
    await page.route(`**/api/convos/${conversationId}*`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(conversation),
      }),
    );
    await page.route(`**/api/messages/${conversationId}*`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(messages),
      }),
    );
    await page.goto(`/c/${conversationId}`);
    for (const { fileId, filename } of files) {
      const download = page.getByRole('button', { name: `Download ${filename}` });
      await expect(download).toBeVisible();
      const nav = page.locator('nav[aria-keyshortcuts="Shift+Alt+M"]');
      await expect(nav).toBeVisible();
      const row = page.locator('.message-render').filter({ has: download });
      if (fullWidth) {
        await expect(row).toHaveClass(/max-w-full/);
      } else {
        await expect(row).not.toHaveClass(/max-w-full/);
      }
      await download.scrollIntoViewIfNeeded();
      await download.evaluate((el) => {
        const rail = document.querySelector('nav[aria-keyshortcuts="Shift+Alt+M"]');
        if (!rail) {
          throw new Error('Message navigation rail is missing');
        }
        const railBox = rail.getBoundingClientRect();
        const targetY = railBox.top + railBox.height / 2;
        let scroller = el.parentElement;
        while (
          scroller &&
          !(
            scroller.scrollHeight > scroller.clientHeight + 10 &&
            /auto|scroll/.test(getComputedStyle(scroller).overflowY)
          )
        ) {
          scroller = scroller.parentElement;
        }
        if (!scroller) {
          throw new Error('Message scroller is missing');
        }
        const box = el.getBoundingClientRect();
        scroller.scrollTop += box.top + box.height / 2 - targetY;
      });

      const box = await download.boundingBox();
      const railBox = await nav.boundingBox();
      expect(box).not.toBeNull();
      expect(railBox).not.toBeNull();
      const center = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
      expect(center.y).toBeGreaterThan(railBox!.y);
      expect(center.y).toBeLessThan(railBox!.y + railBox!.height);
      expect(box!.x + box!.width).toBeLessThanOrEqual(railBox!.x - 7);
      await page.mouse.click(center.x, center.y);
      expected.push(`/api/files/code/download/test-session/${fileId}`);
      await expect.poll(() => requests).toEqual(expected);
    }
  }
});
