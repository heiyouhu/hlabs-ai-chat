import type { Page } from '@playwright/test';

/**
 * One SSE frame, byte-for-byte the shape `src/utils/sse.ts` writes:
 * an `event:` line, a `data:` line, a blank line. The client dispatches on the
 * event name, so stubbing a turn means composing these.
 */
export function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Answers every chat turn with the given frames, without an upstream call. */
export async function stubChat(page: Page, frames: string): Promise<void> {
  await page.route('**/api/chat', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: frames,
    })
  );
}

/** The composer is a contenteditable div, not an input. */
export async function send(page: Page, text: string): Promise<void> {
  const composer = page.locator('#input-content');
  await composer.click();
  await composer.fill(text);
  await page.locator('#send-btn').click();
}
