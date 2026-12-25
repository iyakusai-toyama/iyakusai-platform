import type { Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// 印刷 › 申請用紙 (2026-12-25): a blank form printed with one press. The demo's server has no forms, so the list and the
// PDF are answered here (the server's side: tests/api/print-forms-http.test.ts). As in print.spec.ts, print() is counted.

test.use({ channel: 'chromium' });

const FORMS = [
  { id: 'sample', title: '見本の申請書', note: '表と裏があります。', sides: 'long' },
  { id: 'other', title: '片面の届け出', note: null, sides: 'single' },
];

async function start(page: Page, forms: unknown[] | null) {
  await page.addInitScript(() => {
    if (location.protocol === 'blob:') {
      window.print = () => {
        const top = window.top as Window & { __prints?: number };
        top.__prints = (top.__prints ?? 0) + 1;
      };
    }
  });
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  if (!forms) return;
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  doc.addPage([595, 842]);
  const body = Buffer.from(await doc.save());
  await page.route('**/api/print-forms', (route) => route.fulfill({ json: { forms, broken: false } }));
  await page.route('**/api/print-forms/sample/file', (route) => route.fulfill({ body, contentType: 'application/pdf', headers: { 'content-disposition': 'attachment; filename="form.pdf"' } }));
  await page.route('**/api/print-forms/other/file', (route) => route.fulfill({ status: 404, json: { error: 'not_found', message: '用紙が見つかりません。' } }));
}

test('a form is printed with one press, can be saved, and a failure is said beside it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const violations: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error' && /Content Security Policy/.test(m.text())) violations.push(m.text());
  });
  await start(page, FORMS);
  await page.goto('/#/print');
  const rows = page.getByTestId('print-form');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('両面印刷（長辺とじ）');
  await expect(rows.nth(1)).toContainText('片面');

  await page.getByRole('button', { name: '見本の申請書を印刷' }).click();
  await expect.poll(() => page.evaluate(() => (window as Window & { __prints?: number }).__prints), { timeout: 20_000 }).toBe(1);
  await expect(page.getByTestId('print-form-sample')).toHaveText('印刷');
  await expect(page.getByTestId('print-form-sample')).toBeFocused();
  await expect(page.getByTestId('print-form-error')).toHaveCount(0);

  // The saving itself goes past the routes above (a download is not theirs to answer): the link and its name.
  const save = page.getByRole('link', { name: '見本の申請書のPDFを保存' });
  await expect(save).toHaveAttribute('href', '/api/print-forms/sample/file');
  await expect(save).toHaveAttribute('download', '見本の申請書.pdf');

  await page.getByRole('button', { name: '片面の届け出を印刷' }).click();
  await expect(rows.nth(1).getByTestId('print-form-error')).toContainText('用紙を読み込めませんでした');
  expect(violations).toEqual([]);
});

test('nothing about forms without any; on a phone the row fits and its buttons are 44px high', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await start(page, null);
  await page.goto('/#/print');
  await expect(page.getByTestId('print-file')).toBeVisible();
  await expect(page.getByTestId('print-forms')).toHaveCount(0);

  await page.route('**/api/print-forms', (route) => route.fulfill({ json: { forms: FORMS, broken: true } }));
  await page.reload();
  await expect(page.getByTestId('print-form')).toHaveCount(2);
  await expect(page.getByTestId('print-forms-broken')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  const heights = await page.locator('.print-form-actions > *').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().height));
  expect(heights).toHaveLength(4);
  for (const height of heights) expect(height).toBeGreaterThanOrEqual(44);
});
