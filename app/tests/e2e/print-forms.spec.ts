import { readFile } from 'node:fs/promises';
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
const number = (id: string, label: string, top: number, unit: string) => text(id, label, top, { type: 'number', box: [300, top, 40, 14], unit });
const FILLED = [
  {
    ...FORMS[0],
    fill: {
      fields: [text('org', '団体名', 30, { initial: '見本の会' }), date('from', '開始', 50), date('until', '終了', 70, { after: 'from' }), text('purpose', '目的', 90, { multiline: true }), text('person', '担当者', 160, { initial: 'me' }), number('cars', '予定台数', 180, '台')],
      days: { label: '裏面', note: null, page: 2, top: 100, row: 20, month: [50, 80, 20, 14], weekday: [70, 30], time: [100, 90], purpose: [190, 200], count: [390, 60], total: [390, 720, 60, 14], into: { first: 'from', last: 'until', count: 'cars' } },
      lines: null,
    },
  },
  {
    ...FORMS[0],
    id: 'list',
    title: '見本の報告書',
    sides: 'single',
    fill: {
      fields: [text('org', '団体名', 30, { page: 2, initial: '見本の会', everySheet: true }), number('back', '返却数', 50, '枚')],
      days: null,
      lines: { label: '使った記録', note: null, page: 2, top: 100, row: 30, rows: 4, reiwa: [400, 10, 20, 14], month: [430, 10, 20, 14], date: [50, 30], weekday: [80, 20], start: [100, 40], end: [150, 40], person: [200, 130], reason: [340, 100], count: [450, 30], total: [450, 40, 30, 14] },
    },
  },
];
const MEMBERS = [
  { name: '合成 一郎', studentId: '10000001', departments: ['総務部', 'システム課'] },
  { name: '合成 花子', studentId: '100A0003', departments: ['内務部'] },
  { name: '合成 未登録', studentId: null, departments: [] },
];
/** The words of a PDF by its pages, read with the app's own viewer library. */
async function wordsOf(file: string): Promise<string[]> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(await readFile(file)), useSystemFonts: false });
  const doc = await task.promise;
  const pages: string[] = [];
  for (let n = 1; n <= doc.numPages; n += 1) pages.push((await (await doc.getPage(n)).getTextContent()).items.map((item) => ('str' in item ? item.str : '')).filter((word) => word.trim() !== '').join(' '));
  await task.destroy();
  return pages;
}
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
  await page.route('**/api/print-forms/members', (route) => route.fulfill({ json: { members: MEMBERS } }));
  await page.route(/\/api\/print-forms\/(sample|list)\/file$/, (route) => route.fulfill({ body, contentType: 'application/pdf', headers: { 'content-disposition': 'attachment; filename="form.pdf"' } }));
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
  const add = page.getByTestId('print-fill-add-row');
  await add.click();
  const rows = page.getByTestId('print-fill-row');
  await rows.nth(0).getByLabel(/使用時間/).fill('13:00～17:00');
  await rows.nth(0).getByLabel('台数').fill('2');
  await add.click();
  await expect(rows.nth(1).getByLabel('使用日')).toHaveValue('2027-10-24');
  // Two days in the table: the use on the front, one day until now, is the whole month.
  await expect(page.getByLabel('開始', { exact: true })).toHaveValue('2027-10-01');
  await expect(page.getByLabel('終了', { exact: true })).toHaveValue('2027-10-31');
  await expect(page.getByTestId('print-fill-total')).toHaveText('合計 4 台');
  await expect(preview.getByRole('img')).toHaveAttribute('alt', '2 ページ目のプレビュー');

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('print-fill-save').click()]);
  expect(download.suggestedFilename()).toBe('見本の申請書_記入済み.pdf');
  await page.getByTestId('print-fill-print').click();
  await expect.poll(() => prints(page), { timeout: 20_000 }).toBe(1);
  await expect(page.getByTestId('print-fill-print')).toBeFocused();

  await page.getByLabel('終了', { exact: true }).fill('2027-09-30');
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

test('a use that comes every week is added at once, the front follows, and it can be taken back', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page, FILLED);
  await page.goto('/#/print/sample');
  const rows = page.getByTestId('print-fill-row');
  const opener = page.getByTestId('print-fill-repeat');
  const panel = page.getByTestId('print-fill-repeat-panel');
  const day = (name: string) => panel.getByRole('button', { name: `${name}曜日` });

  await opener.click();
  await expect(panel.getByTestId('print-fill-repeat-problem')).toHaveText('曜日を選んでください。');
  await panel.getByTestId('print-fill-repeat-add').click();
  await expect(panel.getByRole('alert')).toHaveText('曜日を選んでください。');
  await expect(rows).toHaveCount(0);

  await day('木').click();
  await panel.getByLabel('開始日').fill('2027-10-01');
  await expect(panel.getByLabel('終了日')).toHaveValue('2027-10-31');
  await panel.getByLabel(/使用時間/).fill('18:00～21:00');
  await panel.getByLabel('台数').fill('3');
  await panel.getByLabel('使用目的').fill('定例の集まり');
  await expect(panel.getByTestId('print-fill-repeat-days')).toHaveText('10月7日・14日・21日・28日の 4 行を追加します。');
  await panel.getByRole('button', { name: '4 行を追加' }).click();
  await expect(rows).toHaveCount(4);
  await expect(panel).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect(rows.nth(3).getByLabel('使用日')).toHaveValue('2027-10-28');
  await expect(rows.nth(3).getByLabel('使用目的')).toHaveValue('定例の集まり');
  await expect(page.getByTestId('print-fill-total')).toHaveText('合計 12 台');
  await expect(page.getByLabel('開始', { exact: true })).toHaveValue('2027-10-01');
  await expect(page.getByLabel('終了', { exact: true })).toHaveValue('2027-10-31');
  await expect(page.getByLabel('予定台数')).toHaveValue('12');

  // Another day of the week with what was typed before; a day that has a line is left as it is.
  await opener.click();
  await expect(day('木')).toHaveAttribute('aria-pressed', 'true');
  await day('金').click();
  await expect(panel.getByTestId('print-fill-repeat-days')).toContainText('10月1日・8日・15日・22日・29日の 5 行を追加します。10月7日・14日・21日・28日は、すでに行があるので追加しません。');
  await panel.getByTestId('print-fill-repeat-add').click();
  await expect(rows).toHaveCount(9);
  await expect(rows.nth(0).getByLabel('使用日')).toHaveValue('2027-10-01');
  const done = page.getByTestId('print-fill-done');
  await done.getByRole('button', { name: '元に戻す' }).click();
  await expect(rows).toHaveCount(4);
  await expect(page.getByLabel('予定台数')).toHaveValue('12');
  await expect(done).toHaveCount(0);

  await page.getByTestId('print-fill-clear').click();
  await expect(rows).toHaveCount(0);
  await expect(done).toContainText('4 行を削除しました。');
  await done.getByRole('button', { name: '元に戻す' }).click();
  await expect(rows).toHaveCount(4);
  // Once a line is changed, taking back would lose the change: it is no longer offered.
  await page.getByTestId('print-fill-clear').click();
  await page.getByTestId('print-fill-add-row').click();
  await expect(done).toHaveCount(0);
});

test('a list goes on to more sheets, in the order of the days, with its total on the first', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page, FILLED);
  await page.goto('/#/print/list');
  const rows = page.getByTestId('print-fill-row');
  await page.getByTestId('print-fill-add-row').click();
  const first = rows.nth(0);
  await first.getByLabel('使用日').fill('2027-10-07');
  await first.getByLabel('開始時刻').fill('18:00');
  await first.getByLabel('終了時刻').fill('21:00');
  await first.getByLabel('枚数').fill('1');
  await first.getByLabel('学籍番号').fill('10000001');
  await first.getByLabel('氏名').fill('合成 一郎');
  await first.getByLabel('所属').fill('見本部');
  await first.getByLabel('使用理由').fill('定例の集まり');
  // The same person every week from here: two presses.
  await page.getByTestId('print-fill-repeat').click();
  await expect(page.getByTestId('print-fill-repeat-days')).toHaveText('10月14日・21日・28日の 3 行を追加します。');
  await page.getByTestId('print-fill-repeat-add').click();
  // Another person on the last day; typed at the end, and earlier in the day.
  await page.getByTestId('print-fill-add-row').click();
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(4).getByLabel('使用日')).toHaveValue('2027-10-28');
  await expect(rows.nth(4).getByLabel('氏名')).toHaveValue('');
  await rows.nth(4).getByLabel('開始時刻').fill('17:30');
  await rows.nth(4).getByLabel('氏名').fill('合成 二郎');
  await expect(page.getByTestId('print-fill-total')).toHaveText('合計 5 枚');

  // The last in the order of the days is the first person's: it is on the next sheet, and that is the one shown.
  const preview = page.getByTestId('print-fill-preview');
  await rows.nth(3).getByLabel('氏名').focus();
  await expect(preview.getByRole('img')).toHaveAttribute('alt', '3 ページ目のプレビュー', { timeout: 30_000 });
  await expect(preview).toHaveAttribute('data-drawn', 'true', { timeout: 30_000 });
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('print-fill-save').click()]);
  expect(download.suggestedFilename()).toBe('見本の報告書_記入済み.pdf');
  const words = await wordsOf(await download.path());
  expect(words).toHaveLength(3);
  expect(words[1]).toBe('見本の会 9 10 10/7 木 18:00 21:00 10000001 合成 一郎 見本部 定例の集まり 1 10/14 木 18:00 21:00 10000001 合成 一郎 見本部 定例の集まり 1 10/21 木 18:00 21:00 10000001 合成 一郎 見本部 定例の集まり 1 10/28 木 17:30 21:00 合成 二郎 定例の集まり 1 5');
  expect(words[2]).toBe('見本の会 9 10 10/28 木 18:00 21:00 10000001 合成 一郎 見本部 定例の集まり 1');

  // Shorter again: the sheet that is no longer needed goes from the preview too.
  await page.getByRole('button', { name: '5 行目を削除' }).click();
  await expect(preview.getByRole('button', { name: '3 ページ目' })).toHaveCount(0, { timeout: 30_000 });
});

test('the user of a line can be chosen from the members, for one line and for every week', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page, FILLED);
  await page.goto('/#/print/list');
  const rows = page.getByTestId('print-fill-row');
  const add = page.getByTestId('print-fill-add-row');
  await add.click();
  const first = rows.nth(0);
  const choice = first.getByLabel('委員から選択');
  await expect(choice.locator('option:checked')).toHaveText('選択してください');
  expect(await choice.locator('optgroup').evaluateAll((els) => els.map((el) => (el as HTMLOptGroupElement).label))).toEqual(['総務部', 'システム課', '内務部', '部署なし']);
  await first.getByLabel('使用日').fill('2027-10-07');
  await first.getByLabel('所属').fill('（外部業者）');
  await choice.selectOption({ label: '合成 花子' });
  await expect(first.getByLabel('学籍番号')).toHaveValue('100A0003');
  await expect(first.getByLabel('氏名')).toHaveValue('合成 花子');
  await expect(first.getByLabel('所属')).toHaveValue('');
  await expect(choice.locator('optgroup').first()).toHaveAttribute('label', 'この用紙に入力済み');

  // Someone of another group on the next line is typed by hand.
  await add.click();
  const second = rows.nth(1);
  await expect(second.getByLabel('委員から選択').locator('option:checked')).toHaveText('選択してください');
  await second.getByLabel('氏名').fill('見本レンタル');
  await second.getByLabel('所属').fill('（外部業者）');
  await expect(second.getByLabel('委員から選択').locator('option:checked')).toHaveText('委員以外（直接入力）');
  // Not a member after all: what the choice filled in goes.
  await choice.selectOption({ label: '委員以外（直接入力）' });
  await expect(first.getByLabel('氏名')).toHaveValue('');
  await expect(second.getByLabel('氏名')).toHaveValue('見本レンタル');

  await page.getByTestId('print-fill-repeat').click();
  const panel = page.getByTestId('print-fill-repeat-panel');
  await panel.getByLabel('委員から選択').selectOption({ label: '合成 一郎' });
  await panel.getByTestId('print-fill-repeat-add').click();
  await expect(rows).toHaveCount(5);
  await expect(rows.nth(4).getByLabel('学籍番号')).toHaveValue('10000001');
  await expect(rows.nth(4).getByLabel('所属')).toHaveValue('');
});

test('without the list of members the user is typed by hand, and the list can be asked for again', async ({ page }) => {
  await start(page, FILLED);
  await page.route('**/api/print-forms/members', (route) => route.fulfill({ status: 500, json: { error: 'internal', message: '失敗' } }));
  await page.goto('/#/print/list');
  await page.getByTestId('print-fill-add-row').click();
  const failed = page.getByTestId('print-fill-members-error');
  await expect(failed).toContainText('直接入力できます');
  await expect(page.getByLabel('委員から選択')).toHaveCount(0);
  await expect(page.getByLabel('学籍番号')).toBeVisible();
  await page.route('**/api/print-forms/members', (route) => route.fulfill({ json: { members: MEMBERS } }));
  await failed.getByRole('button', { name: '再試行' }).click();
  await expect(page.getByLabel('委員から選択')).toBeVisible();
  await expect(failed).toHaveCount(0);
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
    await page.getByTestId('print-fill-add-row').click();
    await page.getByTestId('print-fill-repeat').click();
    await expect(page.getByTestId('print-fill-preview').getByRole('img')).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    const low = await page.locator('main button, main input, main textarea').evaluateAll((els) => els.map((el) => ({ what: el.id || el.textContent, height: el.getBoundingClientRect().height, font: parseFloat(getComputedStyle(el).fontSize) })).filter((x) => x.height < 44));
    expect(low).toEqual([]);
    const small = await page.locator('main input, main textarea').evaluateAll((els) => els.filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16).map((el) => el.id));
    expect(small).toEqual([]);
    const [entries, print] = [await page.locator('.print-fill-entries').boundingBox(), await page.getByTestId('print-fill-print').boundingBox()];
    expect(print!.y).toBeGreaterThan(entries!.y + entries!.height - 1);

    await page.goto('/#/print/list');
    await page.getByTestId('print-fill-add-row').click();
    const choice = page.getByLabel('委員から選択');
    await expect(choice).toBeVisible();
    expect((await choice.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});

const FONT = '**/envelope/fonts/ZenKakuGothicNew-Regular.ttf';

test('pressed while the letters are still coming, it goes on by itself, and coming back does not start them over', async ({ page }) => {
  await start(page, FILLED);
  let asked = 0;
  let come = () => {};
  const held = new Promise<void>((resolve) => (come = resolve));
  await page.route(FONT, async (route) => {
    asked += 1;
    await held;
    await route.continue();
  });
  await page.goto('/#/print/sample');
  await expect(page.getByTestId('print-fill-preview')).toContainText('用紙と文字のデータを読み込み中… 0%');
  await page.getByLabel('目的', { exact: true }).fill('機材の搬入');
  await page.getByTestId('print-fill-back').click();
  await page.getByRole('button', { name: '見本の申請書に入力して印刷' }).click();
  await expect(page.getByLabel('目的', { exact: true })).toHaveValue('機材の搬入');
  const save = page.getByTestId('print-fill-save');
  await save.click();
  await expect(save).toHaveText('準備中…');
  await expect(page.getByTestId('print-fill-error')).toHaveCount(0);
  const download = page.waitForEvent('download');
  come();
  expect((await wordsOf(await (await download).path())).join(' ')).toContain('機材の搬入');
  await expect(save).toHaveText('PDFを保存');
  await expect(page.getByTestId('print-fill-preview').getByRole('img')).toBeVisible({ timeout: 30_000 });
  expect(asked).toBe(1);
});

test('letters that do not come are said to have failed, and pressing again tries again', async ({ page }) => {
  await page.clock.install();
  await start(page, FILLED);
  let stuck = true;
  await page.route(FONT, (route) => (stuck ? undefined : route.continue()));
  await page.goto('/#/print/sample');
  const save = page.getByTestId('print-fill-save');
  await save.click();
  await expect(save).toHaveText('準備中…');
  await page.clock.runFor(21_000);
  await expect(page.getByRole('alert')).toContainText('用紙か文字のデータを読み込めませんでした。');
  await expect(save).toHaveText('PDFを保存');
  stuck = false;
  const download = page.waitForEvent('download');
  await save.click();
  expect((await download).suggestedFilename()).toBe('見本の申請書_記入済み.pdf');
  await expect(page.getByRole('alert')).toHaveCount(0);
});
