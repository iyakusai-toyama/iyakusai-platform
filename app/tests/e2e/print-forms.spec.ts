import type { Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// 印刷 › 申請用紙 (2026-12-25): a blank form printed with one press. The demo's server has no forms, so the list and the
// PDF are answered here (the server's side: tests/api/print-forms-http.test.ts). As in print.spec.ts, print() is counted.

test.use({ channel: 'chromium' });

const FORMS = [
  { id: 'sample', title: '見本の申請書', note: '表と裏があります。', sides: 'long', fill: null },
  { id: 'other', title: '片面の届け出', note: null, sides: 'single', fill: null },
];

// 入力して印刷 (2026-12-27): a form with entries, as the server gives them (tests/unit/print-form-fill.test.ts).
const text = (id: string, label: string, top: number, more: object = {}) => ({ id, label, type: 'text', page: 1, box: [100, top, 200, 14], align: 'left', multiline: false, unit: null, initial: null, ...more });
const date = (id: string, label: string, top: number, more: object = {}) => ({ id, label, type: 'date', page: 1, at: { month: [100, top, 20, 14], day: [130, top, 20, 14], hour: [160, top, 20, 14] }, today: false, after: null, ...more });
const FILLED = [
  {
    ...FORMS[0],
    fill: {
      fields: [text('org', '団体名', 30, { initial: '見本の会' }), date('from', '開始', 50), date('until', '終了', 70, { after: 'from' }), text('purpose', '目的', 90, { multiline: true }), text('person', '担当者', 160, { initial: 'me' })],
      days: { label: '裏面', note: null, page: 2, top: 100, row: 20, month: [50, 80, 20, 14], weekday: [70, 30], time: [100, 90], purpose: [190, 200], count: [390, 60], total: [390, 720, 60, 14] },
    },
  },
];
const prints = (page: Page) => page.evaluate(() => (window as Window & { __prints?: number }).__prints ?? 0);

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

test('what is typed is seen on the form, saved and printed; a mistake is said at its entry and nothing is printed', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent: string[] = [];
  page.on('request', (r) => {
    if (r.method() !== 'GET') sent.push(r.url());
  });
  await start(page, FILLED);
  await page.goto('/#/print');
  await expect(page.getByRole('button', { name: '見本の申請書の白紙を印刷' })).toBeVisible();
  sent.length = 0;
  await page.getByRole('button', { name: '見本の申請書に入力して印刷' }).click();
  await expect(page).toHaveURL(/#\/print\/sample$/);
  await expect(page.getByLabel('団体名')).toHaveValue('見本の会');
  await expect(page.getByLabel('担当者')).toHaveValue('編集担当A');
  const preview = page.getByTestId('print-fill-preview');
  await expect(preview.getByRole('img')).toHaveAttribute('alt', '1 ページ目のプレビュー', { timeout: 30_000 });
  await expect(preview).toHaveAttribute('data-drawn', 'true');
  const first = await preview.getByRole('img').getAttribute('src');

  await page.getByLabel('開始', { exact: true }).fill('2027-10-23');
  await expect(page.getByLabel('終了', { exact: true })).toHaveValue('2027-10-23');
  await page.getByLabel('目的', { exact: true }).fill('機材の搬入');
  await expect(preview).toHaveAttribute('data-drawn', 'true', { timeout: 30_000 });
  expect(await preview.getByRole('img').getAttribute('src')).not.toBe(first);

  // The table on the back: the next line is the next day with the same words, and its page is the one shown.
  const add = page.getByTestId('print-fill-add-day');
  await add.click();
  const rows = page.getByTestId('print-fill-day');
  await rows.nth(0).getByLabel(/使用時間/).fill('13:00～17:00');
  await rows.nth(0).getByLabel('台数').fill('2');
  await add.click();
  await expect(rows.nth(1).getByLabel('使用日')).toHaveValue('2027-10-24');
  await expect(page.getByTestId('print-fill-total')).toHaveText('合計 4 台');
  await expect(preview.getByRole('img')).toHaveAttribute('alt', '2 ページ目のプレビュー');

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('print-fill-save').click()]);
  expect(download.suggestedFilename()).toBe('見本の申請書_記入済み.pdf');
  await page.getByTestId('print-fill-print').click();
  await expect.poll(() => prints(page), { timeout: 20_000 }).toBe(1);
  await expect(page.getByTestId('print-fill-print')).toBeFocused();

  await page.getByLabel('終了', { exact: true }).fill('2027-10-22');
  await page.getByLabel('担当者').fill('合成😀');
  await page.getByTestId('print-fill-print').click();
  await expect(page.getByTestId('print-fill-error')).toBeVisible();
  await expect(page.getByTestId('print-fill-until-error')).toContainText('「開始」より前');
  await expect(page.getByTestId('print-fill-person-error')).toContainText('印刷できない文字');
  await expect(page.getByLabel('終了', { exact: true })).toBeFocused();
  expect(await prints(page)).toBe(1);
  // Removing the last lines leaves the focus on the button that is always there.
  await page.getByRole('button', { name: '2 行目を削除' }).click();
  await expect(add).toBeFocused();
  await expect(rows).toHaveCount(1);
  expect(sent, 'nothing typed goes to the server').toEqual([]);
});

test('a form left half typed is there to go on with; a form without entries, or no form, says so', async ({ page }) => {
  await start(page, FILLED);
  await page.goto('/#/print/sample');
  await page.getByLabel('目的', { exact: true }).fill('講師の駐車');
  await page.getByTestId('print-fill-back').click();
  await expect(page).toHaveURL(/#\/print$/);
  await page.getByTestId('held-left').getByRole('button', { name: '続きを書く' }).click();
  await expect(page.getByLabel('目的', { exact: true })).toHaveValue('講師の駐車');
  await page.getByRole('button', { name: '書きかけを破棄' }).click();
  await expect(page.getByLabel('目的', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: '元に戻す' }).click();
  await expect(page.getByLabel('目的', { exact: true })).toHaveValue('講師の駐車');
  await page.getByRole('button', { name: '書きかけを破棄' }).click();

  await page.goto('/#/print/no-such');
  await expect(page.getByTestId('print-fill-none')).toBeVisible();
  await page.getByTestId('print-fill-back').click();
  await expect(page.getByTestId('print-forms')).toBeVisible();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true });

  test('the entries and the form are one under the other, fit the width, and are large enough for a finger', async ({ page }) => {
    await start(page, FILLED);
    await page.goto('/#/print/sample');
    await page.getByTestId('print-fill-add-day').click();
    await expect(page.getByTestId('print-fill-preview').getByRole('img')).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    const low = await page.locator('main button, main input, main textarea').evaluateAll((els) => els.map((el) => ({ what: el.id || el.textContent, height: el.getBoundingClientRect().height, font: parseFloat(getComputedStyle(el).fontSize) })).filter((x) => x.height < 44));
    expect(low).toEqual([]);
    const small = await page.locator('main input, main textarea').evaluateAll((els) => els.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.id));
    expect(small).toEqual([]);
    const [entries, print] = [await page.locator('.print-fill-entries').boundingBox(), await page.getByTestId('print-fill-print').boundingBox()];
    expect(print!.y).toBeGreaterThan(entries!.y + entries!.height - 1);
  });
});
