import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { send, sse, stubChat } from './fixtures';

/**
 * Deep research: + menu → armed pill → clarify card → start → report stream.
 * The chat and clarify endpoints are stubbed, so what is under test is the
 * composer wiring and the clarify-card interaction, not the research agent.
 */

/**
 * Seed one custom provider into the settings store before the app runs, so
 * `getModel()` has a model and doSend proceeds. (The chat specs' reliance on a
 * locally-discoverable inference server makes them environment-dependent; these
 * tests must not be.)
 */
async function seedModel(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const request = indexedDB.open('hlabs', 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('settings')) {
        db.createObjectStore('settings', { keyPath: 'key' });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('settings', 'readwrite');
      tx.objectStore('settings').put({
        key: 'modelSettings',
        updatedAt: Date.now(),
        value: {
          disabledModels: [],
          customProviders: [
            {
              id: 'e2e-provider',
              name: 'E2E Stub',
              baseUrl: 'https://e2e.stub/v1',
              apiKey: 'k',
              apiFormat: 'chat-completions',
              models: [{ id: 'e2e-model', displayName: 'E2E Model' }],
            },
          ],
        },
      });
      // The app opens the same database at v11; release this v1 connection so
      // its upgrade is never blocked.
      tx.oncomplete = () => db.close();
    };
  });
}

test.beforeEach(async ({ page }) => {
  await seedModel(page);
});
test('deep research arms from the + menu and runs the clarify phase', async ({ page }) => {
  // The clarify endpoint answers with two questions; the research turn itself
  // streams a report and carries the metadata the timeline replays.
  await page.route('**/api/research/clarify', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: ['研究目标是什么？', '时间范围？'] }),
    })
  );
  await page.route('**/api/chat', (route) => {
    const body = route.request().postDataJSON() as {
      deepResearch?: boolean;
      researchDepth?: string;
      clarifications?: { question: string; answer: string }[];
    };
    // The report turn must carry the research flags and the answers typed in
    // the card (question one answered, question two left blank).
    expect(body.deepResearch).toBe(true);
    expect(body.researchDepth).toBe('quick');
    expect(body.clarifications).toEqual([{ question: '研究目标是什么？', answer: '中国新能源市场' }]);
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body:
        sse('research_outline', { outline: ['概述', '结论'] }) +
        sse('delta', { token: '# 研究报告' }) +
        sse('done', {
          fullResponse: '# 研究报告',
          keySources: [{ title: '来源A', url: 'https://a.test/1' }],
          searchResultCount: 5,
          researchOutline: ['概述', '结论'],
          researchRounds: 2,
        }),
    });
  });

  await page.goto('/');

  // Arm deep research from the + menu; the armed pill must appear.
  await page.click('#tools-btn');
  await expect(page.locator('#tools-menu')).toBeVisible();
  await page.click('#tools-menu-research');
  await expect(page.locator('#research-mode-btn')).toBeVisible();

  await send(page, '研究一下新能源市场');

  // The clarify card replaces the typing indicator inside the assistant shell.
  const card = page.locator('.research-clarify-card');
  await expect(card).toBeVisible();
  await expect(card).toContainText('研究目标是什么？');
  await expect(card).toContainText('时间范围？');

  // Pick the quick preset and answer only the first question.
  await card.locator('.research-depth-seg button[data-preset="quick"]').click();
  await card.locator('textarea[data-clarify-index="0"]').fill('中国新能源市场');
  await card.locator('.research-start-btn').click();

  // The card collapses into the brief; the report streams into the same bubble.
  const brief = page.locator('.research-brief');
  await expect(brief).toBeVisible();
  await expect(brief).toContainText('中国新能源市场');
  await expect(page.locator('#messages .message-assistant').last()).toContainText('研究');

  // The armed pill was one-shot: consumed by the send.
  await expect(page.locator('#research-mode-btn')).toBeHidden();
});

test('skipping the clarify card sends without clarifications', async ({ page }) => {
  await page.route('**/api/research/clarify', (route) =>
    route.fulfill({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ questions: ['范围？'] }),
    })
  );
  await page.route('**/api/chat', (route) => {
    const body = route.request().postDataJSON() as {
      deepResearch?: boolean;
      clarifications?: unknown;
    };
    expect(body.deepResearch).toBe(true);
    expect(body.clarifications).toBeUndefined();
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: sse('delta', { token: '报告' }) + sse('done', { fullResponse: '报告' }),
    });
  });

  await page.goto('/');
  await page.click('#tools-btn');
  await page.click('#tools-menu-research');
  await send(page, '随便研究点什么');

  await expect(page.locator('.research-clarify-card')).toBeVisible();
  await page.click('.research-skip-btn');

  await expect(page.locator('.research-brief')).toBeVisible();
  await expect(page.locator('#messages .message-assistant').last()).toContainText('报告');
});

test('the + menu refuses deep research while web search is off', async ({ page }) => {
  await page.goto('/');
  // Turn the search toggle off; the menu item must refuse.
  await page.click('#search-toggle-btn');
  await page.click('#tools-btn');
  await expect(page.locator('#tools-menu-research')).toBeDisabled();
});
