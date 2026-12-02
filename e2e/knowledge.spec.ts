import { expect, test } from '@playwright/test';

test('uploading a document lands in the knowledge base', async ({ page }) => {
  await page.goto('/');
  await page.click('#kb-trigger');

  await page.locator('#kb-upload-input').setInputFiles({
    name: 'e2e-note.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('HLabs 端到端测试用的文档。\n\n第二段用于确认分块。'),
  });

  const list = page.locator('#kb-doc-list');
  await expect(list).toContainText('e2e-note');
});
