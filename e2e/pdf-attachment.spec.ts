import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * PDF (and DOCX) attachments in the chat composer: the file is parsed
 * client-side (the KB's vendored pdf.js) and its text rides the regular
 * attachments path to the model. The scan of a text-less PDF must refuse with
 * the 扫描版 hint instead of attaching an empty payload.
 */

/** Seed one custom provider so `getModel()` has a model and doSend proceeds. */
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
      tx.oncomplete = () => db.close();
    };
  });
}

/**
 * A minimal single-page PDF with a real text layer, built in-memory. Objects
 * and xref offsets are computed here so the fixture stays self-contained; the
 * content stream uses a single ASCII `Tj` that pdf.js extracts verbatim.
 */
function buildMinimalPdf(text: string, withTextLayer = true): Buffer {
  const stream = withTextLayer ? `BT /F1 24 Tf 72 720 Td (${text}) Tj ET` : 'BT ET';
  const objects = [
    '<</Type /Catalog /Pages 2 0 R>>',
    '<</Type /Pages /Kids [3 0 R] /Count 1>>',
    '<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources <</Font <</F1 5 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    '<</Type /Font /Subtype /Type1 /BaseFont /Helvetica>>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${obj}\nendobj\n`;
  });
  const xrefStart = body.length;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) xref += `${String(off).padStart(10, '0')} 00000 n \n`;
  body +=
    xref + `trailer\n<</Size ${objects.length + 1} /Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}

test.beforeEach(async ({ page }) => {
  await seedModel(page);
});

test('a PDF attachment is parsed client-side and sent as text to the model', async ({ page }) => {
  let chatBody: any = null;
  await page.route('**/api/chat', async (route) => {
    chatBody = route.request().postDataJSON();
    return route.fulfill({
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body:
        `event: delta\ndata: ${JSON.stringify({ token: '已读附件' })}\n\n` +
        `event: done\ndata: ${JSON.stringify({ fullResponse: '已读附件' })}\n\n`,
    });
  });

  await page.goto('/');
  await page.locator('#file-input').setInputFiles({
    name: 'sample.pdf',
    mimeType: 'application/pdf',
    buffer: buildMinimalPdf('HLabs PDF attachment OK'),
  });

  // The placeholder resolves once pdf.js finished extracting (no 解析中 left).
  // Assert against the stable #attachment-preview container: an entry-scoped
  // not.toContainText can false-pass on the momentary zero-element frame while
  // renderAttachments rebuilds the row.
  const preview = page.locator('#attachment-preview');
  await expect(preview).toContainText('sample.pdf');
  // 占位文案是「正在解析…」——断言「正在解析」这个子串，等它被解析结果替换。
  await expect(preview).not.toContainText('正在解析');

  await page.locator('#input-content').fill('总结这个 PDF');
  await page.locator('#send-btn').click();

  await expect(page.locator('#messages .message-assistant').last()).toContainText('已读附件');
  const attachment = chatBody?.attachments?.[0];
  expect(attachment, 'the request must carry the parsed PDF text').toBeTruthy();
  expect(attachment.mimeType).toBe('application/pdf');
  expect(attachment.content).toContain('HLabs PDF attachment OK');
  expect(attachment.truncated).toBe(false);
});

test('a text-less (scanned) PDF is refused with the scan hint', async ({ page }) => {
  await page.goto('/');
  await page.locator('#file-input').setInputFiles({
    name: 'scanned.pdf',
    mimeType: 'application/pdf',
    buffer: buildMinimalPdf('', false),
  });

  // The placeholder is removed and the KB scan-hint toast explains why.
  await expect(page.locator('.attachment-file', { hasText: 'scanned.pdf' })).toHaveCount(0);
  await expect(page.locator('.toast')).toContainText('扫描版');
  // Nothing to send: the composer stays empty.
  await expect(page.locator('#send-btn')).toBeDisabled();
});
