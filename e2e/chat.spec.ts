import { expect, test } from '@playwright/test';
import { send, sse, stubChat } from './fixtures';

test('a turn streams into the assistant bubble and finishes', async ({ page }) => {
  await stubChat(
    page,
    sse('delta', { token: '你好' }) +
      sse('delta', { token: '，世界' }) +
      sse('done', { fullResponse: '你好，世界' })
  );
  await page.goto('/');
  await send(page, '打个招呼');

  await expect(page.locator('#messages .message-user').last()).toContainText('打个招呼');
  await expect(page.locator('#messages .message-assistant').last()).toContainText('你好，世界');
});

test('an upstream failure shows the reason and leaves retry wired', async ({ page }) => {
  let calls = 0;
  await page.route('**/api/chat', (route) => {
    calls += 1;
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: sse('error', { message: 'e2e-upstream-failure' }) + sse('done', { error: true }),
    });
  });
  await page.goto('/');
  await send(page, '会失败的请求');

  const assistant = page.locator('#messages .message-assistant').last();
  await expect(assistant).toContainText('e2e-upstream-failure');

  // The regression this guards: the actions were rendered but their handlers
  // were bound after an early return, so retry was a visible, inert button.
  const retry = assistant.locator('.retry-btn');
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect.poll(() => calls).toBe(2);
});

test('switching conversations swaps the transcript and the URL', async ({ page }) => {
  // Echo the question back so the two transcripts are distinguishable.
  await page.route('**/api/chat', async (route) => {
    const body = route.request().postDataJSON() as {
      messages?: { role: string; content: string }[];
    };
    const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user');
    const answer = `回答：${lastUser?.content ?? ''}`;
    await route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: sse('delta', { token: answer }) + sse('done', { fullResponse: answer }),
    });
  });

  await page.goto('/');
  await send(page, '第一个问题');
  await expect(page.locator('#messages')).toContainText('回答：第一个问题');

  await page.click('#new-chat-btn');
  await send(page, '第二个问题');
  await expect(page.locator('#messages')).toContainText('回答：第二个问题');

  // Back to the older conversation: its transcript, not the newest one.
  const rows = page.locator('.history-item');
  await expect(rows).toHaveCount(2);
  await rows.last().locator('.history-title').click();
  await expect(page.locator('#messages')).toContainText('回答：第一个问题');
  await expect(page).toHaveURL(/\/c\//);
});
