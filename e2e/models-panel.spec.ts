import { expect, test } from '@playwright/test';

/**
 * The provider-settings panel: head actions (↻ fetch / + 添加供应商), the
 * auto-pull on save, the add-model modal with 智能配置, and the model-row
 * badges + per-model switch.
 *
 * These are DOM-glue paths — the vm-sandboxed unit suites never evaluate
 * app.js — so the defects that reach users (a dead button, a modal that never
 * opens, a switch that doesn't persist) only show up here.
 */

const MODELS_PANEL = '.settings-panel[data-panel="models"]';

async function openModelsPanel(page: import('@playwright/test').Page) {
  await page.goto('/');
  await page.locator('#settings-btn').click();
  await expect(page.locator('.settings-modal')).toHaveClass(/open/);
  // 导航按钮与面板 section 都带 data-panel，点的是导航里那个。
  await page.locator('.settings-nav-list [data-panel="models"]').click();
  await expect(page.locator(MODELS_PANEL)).toHaveClass(/active/);
}

test('saving a new provider pulls its model list and renders the badges', async ({ page }) => {
  let fetchCalls = 0;
  await page.route('**/api/providers/models', (route) => {
    fetchCalls += 1;
    // The server's parsed shape: ids plus the metadata the gateway published.
    return route.fulfill({
      json: {
        success: true,
        models: [
          { id: 'gateway-basic', displayName: 'gateway-basic' },
          {
            id: 'gateway-vision',
            displayName: 'gateway-vision',
            contextLength: '1M',
            inputTypes: ['text', 'image'],
          },
        ],
      },
    });
  });

  await openModelsPanel(page);

  // 顶栏「+ 添加供应商」
  await page.locator(`${MODELS_PANEL} .models-head-actions [data-action="add-provider"]`).click();
  const detail = page.locator('#provider-detail');
  await expect(detail.locator('[data-field="baseUrl"]')).toBeVisible();

  await detail.locator('[data-field="baseUrl"]').fill('https://api.example.com/v1');
  await detail.locator('[data-action="save-provider"]').click();

  // 保存即拉取：两个模型行出现，元数据徽标按参考样式渲染（1M / 视觉）。
  const rows = detail.locator('.model-list-item');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('gateway-basic');
  await expect(rows.nth(1)).toContainText('gateway-vision');
  await expect(rows.nth(1).locator('.model-list-item-badge').first()).toHaveText('1M');
  await expect(rows.nth(1).locator('.model-list-item-badge.is-vision')).toHaveCount(1);
  expect(fetchCalls).toBe(1);
});

test('the head ↻ button re-pulls on demand and is disabled without a Base URL', async ({
  page,
}) => {
  let fetchCalls = 0;
  await page.route('**/api/providers/models', (route) => {
    fetchCalls += 1;
    return route.fulfill({ json: { success: true, models: [{ id: 'm1' }] } });
  });

  await openModelsPanel(page);

  // 新供应商还没填 URL：↻ 禁用（点击一个必然失败的按钮没有意义）。
  await page.locator(`${MODELS_PANEL} .models-head-actions [data-action="add-provider"]`).click();
  await expect(page.locator('#models-fetch-btn')).toBeDisabled();

  const detail = page.locator('#provider-detail');
  await detail.locator('[data-field="baseUrl"]').fill('https://api.example.com/v1');
  await detail.locator('[data-action="save-provider"]').click();
  await expect(detail.locator('.model-list-item')).toHaveCount(1);
  expect(fetchCalls).toBe(1);

  await expect(page.locator('#models-fetch-btn')).toBeEnabled();
  await page.locator('#models-fetch-btn').click();
  await expect.poll(() => fetchCalls).toBe(2);
  // 重拉是幂等合并：不会出现第二行。
  await expect(detail.locator('.model-list-item')).toHaveCount(1);
});

test('the add-model modal fills itself from 智能配置 and saves the model', async ({ page }) => {
  await page.route('**/api/providers/model-meta**', (route) =>
    route.fulfill({
      json: {
        id: 'smart-model',
        meta: { contextLength: '1M', maxOutputTokens: '8192', inputTypes: ['text', 'image'] },
      },
    })
  );

  await openModelsPanel(page);
  await page.locator(`${MODELS_PANEL} .models-head-actions [data-action="add-provider"]`).click();
  const detail = page.locator('#provider-detail');
  await detail.locator('[data-field="baseUrl"]').fill('https://api.example.com/v1');
  await detail.locator('[data-action="save-provider"]').click();

  await detail.locator('[data-action="add-model"]').click();
  const modal = page.locator('#add-model-modal');
  await expect(modal).toBeVisible();

  // 智能配置默认开启；填 ID 后失焦，目录元数据补进空缺字段。
  await expect(modal.locator('#mm-smart')).toBeChecked();
  await modal.locator('#mm-id').fill('smart-model');
  await modal.locator('#mm-ctx').click(); // 移动焦点即失焦
  await expect(modal.locator('#mm-ctx')).toHaveValue('1M');
  await expect(modal.locator('#mm-maxout')).toHaveValue('8192');
  await expect(modal.locator('#mm-image')).toBeChecked();

  await modal.locator('[data-mm="save"]').click();
  await expect(modal).toHaveCount(0);

  const row = detail.locator('.model-list-item', { hasText: 'smart-model' });
  await expect(row).toHaveCount(1);
  await expect(row.locator('.model-list-item-badge').first()).toHaveText('1M');
  await expect(row.locator('.model-list-item-badge.is-vision')).toHaveCount(1);
});

test('the add-model modal validates and can be dismissed without saving', async ({ page }) => {
  await openModelsPanel(page);
  await page.locator(`${MODELS_PANEL} .models-head-actions [data-action="add-provider"]`).click();
  const detail = page.locator('#provider-detail');
  await detail.locator('[data-field="baseUrl"]').fill('https://api.example.com/v1');
  await detail.locator('[data-action="save-provider"]').click();

  await detail.locator('[data-action="add-model"]').click();
  const modal = page.locator('#add-model-modal');

  // 空 ID 不让保存。
  await modal.locator('[data-mm="save"]').click();
  await expect(modal).toBeVisible();

  // 重置表单清空字段。
  await modal.locator('#mm-id').fill('temp');
  await modal.locator('[data-mm="reset"]').click();
  await expect(modal.locator('#mm-id')).toHaveValue('');

  // 取消/遮罩关闭都不落库（× 与「取消」同效，点页脚那个）。
  await modal.locator('.model-modal-foot [data-mm="close"]').click();
  await expect(modal).toHaveCount(0);
  await expect(detail.locator('.model-list-item')).toHaveCount(0);
});

test('the per-model switch disables a model and survives a re-render', async ({ page }) => {
  await page.route('**/api/providers/models', (route) =>
    route.fulfill({ json: { success: true, models: [{ id: 'toggle-me' }] } })
  );

  await openModelsPanel(page);
  await page.locator(`${MODELS_PANEL} .models-head-actions [data-action="add-provider"]`).click();
  const detail = page.locator('#provider-detail');
  await detail.locator('[data-field="baseUrl"]').fill('https://api.example.com/v1');
  await detail.locator('[data-action="save-provider"]').click();

  const row = detail.locator('.model-list-item', { hasText: 'toggle-me' });
  const toggle = row.locator('.switch.model-switch input');
  await expect(toggle).toBeChecked();

  await row.locator('.switch.model-switch').click();
  await expect(toggle).not.toBeChecked();

  // 重新打开设置：开关状态来自持久化的 disabledModels，不是 DOM 残留。
  await page.locator('.settings-close').click();
  await page.locator('#settings-btn').click();
  await page.locator('.settings-nav-list [data-panel="models"]').click();
  await expect(
    page
      .locator('#provider-detail .model-list-item', { hasText: 'toggle-me' })
      .locator('.switch.model-switch input')
  ).not.toBeChecked();
});
