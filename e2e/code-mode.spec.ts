import { expect, test } from '@playwright/test';

test('the Code entry is usable while the server enables it', async ({ page }) => {
  await page.goto('/');
  const entry = page.locator('#mode-capsule [data-mode="code"]');
  await expect(entry).toBeVisible();
  await expect(entry).not.toHaveClass(/is-disabled/);
});

test('a server that disables Code mode greys the entry and blocks the jump', async ({ page }) => {
  // The entry reads the flag from /api/health; stubbing it is how the disabled
  // deployment is reproduced without a second server.
  await page.route('**/api/health', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, codeModeEnabled: false }),
    })
  );

  await page.goto('/');
  const entry = page.locator('#mode-capsule [data-mode="code"]');
  await expect(entry).toHaveClass(/is-disabled/);

  // Navigating anyway used to land on a page that reloads itself every 1.5s
  // with no way back.
  await entry.click();
  await expect(page).not.toHaveURL(/\/harness/);
});
