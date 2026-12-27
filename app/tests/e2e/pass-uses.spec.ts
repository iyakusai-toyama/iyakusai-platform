import { readFile } from 'node:fs/promises';
import type { Page } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { jstDate } from '../../src/shared/calendar.js';
import { monthLabel, shiftMonth } from '../../src/shared/pass-uses.js';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// 白パス (2026-12-28, docs/pass-uses.md): a member reports a use, and the month's reports go on the university's form. The
// demo's server keeps the reports, with a few synthetic ones; it has no forms, so those are answered here
// (print-forms.spec.ts).

test.use({ channel: 'chromium' });

const TODAY = jstDate(new Date());
const THIS_MONTH = TODAY.slice(0, 7);
/** The tests share the server: each writes in a month of its own (the demo's reports are of this month and the one before). */
const month = (back: number) => shiftMonth(THIS_MONTH, -back);

const LINES = { label: '使った記録', note: null, page: 1, top: 100, row: 30, rows: 4, reiwa: [400, 10, 20, 14], month: [430, 10, 20, 14], date: [50, 30], weekday: [80, 20], start: [100, 40], end: [150, 40], person: [200, 130], reason: [340, 100], count: [450, 30], total: [450, 40, 30, 14] };
const FORMS = [
  { id: 'white-pass', title: '見本の申請書', note: null, sides: 'long', fill: { fields: [{ id: 'org', label: '団体名', type: 'text', page: 1, box: [100, 30, 200, 14], align: 'left', multiline: false, unit: null, initial: '見本の会' }, { id: 'purpose', label: '使用目的', type: 'text', page: 1, box: [100, 60, 200, 14], align: 'left', multiline: false, unit: null, initial: null }], days: null, lines: null } },
  { id: 'white-pass-report', title: '見本の使用報告書', note: null, sides: 'single', fill: { fields: [{ id: 'org', label: '団体名', type: 'text', page: 1, box: [100, 30, 200, 14], align: 'left', multiline: false, unit: null, initial: '見本の会' }], days: null, lines: LINES } },
];
const MEMBERS = [
  { name: '合成 一郎', studentId: '10000001', departments: ['総務部'] },
  { name: '合成 未登録', studentId: null, departments: ['内務部'] },
];

async function start(page: Page, forms: unknown[] = FORMS) {
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  const doc = await PDFDocument.create();
  doc.addPage([595, 842]);
  const body = Buffer.from(await doc.save());
  await page.route('**/api/print-forms', (route) => route.fulfill({ json: { forms, broken: false } }));
  await page.route('**/api/print-forms/members', (route) => route.fulfill({ json: { members: MEMBERS } }));
  await page.route(/\/api\/print-forms\/white-pass(-report)?\/file$/, (route) => route.fulfill({ body, contentType: 'application/pdf' }));
}

async function wordsOf(file: string): Promise<string> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = getDocument({ data: new Uint8Array(await readFile(file)), useSystemFonts: false });
  const doc = await task.promise;
  const words = (await (await doc.getPage(1)).getTextContent()).items.map((item) => ('str' in item ? item.str : '')).filter((word) => word.trim() !== '');
  await task.destroy();
  return words.join(' ');
}

const newForm = (page: Page) => page.getByTestId('pass-use-new');
const rows = (page: Page) => page.getByTestId('pass-use');

/** A report by the member chosen, or by the person signed in (whose student ID the demo does not have). */
async function report(page: Page, use: { date: string; start?: string; end?: string; purpose: string; who?: string; number?: string }) {
  const form = newForm(page);
  await form.getByLabel('使用日').fill(use.date);
  await form.getByLabel('開始時刻').fill(use.start ?? '09:00');
  await form.getByLabel('終了時刻').fill(use.end ?? '12:30');
  await form.getByLabel('使用理由').fill(use.purpose);
  if (use.who) await form.getByLabel('使用者').selectOption({ label: use.who });
  if (use.number) await form.getByLabel(/学籍番号/).fill(use.number);
  await form.getByTestId('pass-use-submit').click();
  await expect(form.getByTestId('pass-use-saved')).toContainText('報告しました');
  // The list goes to the month of the report.
  await expect(page.getByRole('heading', { name: `${monthLabel(use.date.slice(0, 7))}の使用報告` })).toBeVisible();
  await expect(rows(page).filter({ hasText: use.purpose })).toHaveCount(1);
}

test('a use is reported from the tab 事務, by the person themselves, and is in the list of its month', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page);
  await page.goto('/#/home');
  await page.getByTestId('nav-office').click();
  await page.getByTestId('office-pass').click();
  await expect(page).toHaveURL(/#\/pass$/);
  await expect(page.getByRole('heading', { name: `${monthLabel(THIS_MONTH)}の使用報告` })).toBeVisible();
  // The heading comes before the list is read.
  await expect(rows(page).first()).toBeVisible();
  const before = await rows(page).count();

  const form = newForm(page);
  await expect(form.getByLabel('使用日')).toHaveValue(TODAY);
  await expect(form.getByLabel('枚数')).toHaveValue('1');
  await expect(form.getByLabel('使用者').locator('option:checked')).toHaveText('編集担当A（自分）');
  // Nothing typed: the first entry that is missing says so and has the focus; nothing is sent.
  await form.getByTestId('pass-use-submit').click();
  await expect(form.getByTestId('pass-use-problem')).toHaveText('開始時刻を入力してください。');
  await expect(form.getByLabel('開始時刻')).toBeFocused();
  await form.getByLabel('開始時刻').fill('09:00');
  await expect(form.getByTestId('pass-use-problem')).toHaveText('終了時刻を入力してください。');
  await report(page, { date: TODAY, purpose: '看板の搬入', number: '10000099' });
  await expect(rows(page)).toHaveCount(before + 1);
  const mine = rows(page).filter({ hasText: '看板の搬入' });
  await expect(mine).toContainText('9:00～12:30');
  await expect(mine).toContainText('編集担当A 10000099');
  await expect(mine).toContainText('1 枚');
  // Written by the user: not said twice.
  await expect(mine).not.toContainText('報告：');
  // The form is empty again, for the next one, and its button kept the focus.
  await expect(form.getByLabel('使用理由')).toHaveValue('');
  await expect(form.getByTestId('pass-use-problem')).toHaveCount(0);
  await expect(form.getByTestId('pass-use-submit')).toBeFocused();
  // The reason can be chosen the next time.
  await expect(form.locator('datalist option[value="看板の搬入"]')).toHaveCount(1);
});

test('another member and someone else can be the user; a report of another month shows that month', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page);
  const back = month(3);
  await page.goto(`/#/pass`);
  await report(page, { date: `${back}-10`, purpose: '下見', who: '合成 一郎' });
  await expect(page).toHaveURL(new RegExp(`#/pass/${back}$`));
  await expect(page.getByRole('heading', { name: `${monthLabel(back)}の使用報告` })).toBeVisible();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('合成 一郎 10000001');
  await expect(rows(page)).toContainText('報告：編集担当A');

  const form = newForm(page);
  await expect(form.getByLabel('使用者').locator('option:checked')).toHaveText('編集担当A（自分）');
  await form.getByLabel('使用者').selectOption('other');
  await form.getByLabel('氏名').fill('合成 一郎');
  await expect(form.getByLabel('所属')).toBeVisible();
  await form.getByLabel('氏名').fill('合成 太郎');
  await form.getByLabel('使用日').fill(`${back}-11`);
  await form.getByLabel('開始時刻').fill('13:00');
  await form.getByLabel('終了時刻').fill('12:00');
  await form.getByLabel('使用理由').fill('音響の下見');
  await form.getByTestId('pass-use-submit').click();
  await expect(form.getByTestId('pass-use-problem')).toHaveText('終了時刻が開始時刻より前になっています。');
  await form.getByLabel('終了時刻').fill('15:00');
  await expect(form.getByTestId('pass-use-problem')).toContainText('学籍番号を入力してください');
  await form.getByLabel('所属').fill('見本音響');
  await form.getByTestId('pass-use-submit').click();
  await expect(rows(page)).toHaveCount(2);
  // The newest first.
  await expect(rows(page).first()).toContainText('合成 太郎 見本音響');
  await expect(page.getByTestId('pass-total')).toHaveText('2 件・合計 2 枚');

  await page.getByTestId('pass-month-before').click();
  await expect(page).toHaveURL(new RegExp(`#/pass/${month(4)}$`));
  await expect(page.getByTestId('pass-list')).toContainText('使用報告はまだありません');
  await page.goto('/#/pass');
  await expect(page.getByTestId('pass-month-after')).toBeDisabled();
});

test('a report is corrected in its place, taken away and put back; one half corrected is there to go on with', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page);
  const back = month(5);
  await page.goto('/#/pass');
  await report(page, { date: `${back}-10`, purpose: '下見', who: '合成 一郎' });
  await rows(page).getByRole('button', { name: /の使用報告を編集$/ }).click();
  const edit = page.getByTestId('pass-use-edit');
  await expect(edit.getByLabel('使用者').locator('option:checked')).toHaveText('合成 一郎');
  await edit.getByLabel('枚数').fill('2');

  // Left half way: said above the list, and the way back to it.
  await page.getByTestId('office-print').click();
  await page.getByTestId('office-pass').click();
  await expect(page.getByTestId('held-left')).toContainText('書きかけの使用報告があります');
  await page.getByTestId('held-left').getByRole('button', { name: '続きを書く' }).click();
  await expect(page).toHaveURL(new RegExp(`#/pass/${back}$`));
  await expect(edit.getByLabel('枚数')).toHaveValue('2');
  await edit.getByRole('button', { name: '変更を保存' }).click();
  await expect(rows(page)).toContainText('下見・2 枚（報告：編集担当A・編集：編集担当A）');
  await expect(page.getByTestId('held-left')).toHaveCount(0);
  await expect(rows(page).getByRole('button', { name: /の使用報告を編集$/ })).toBeFocused();

  await rows(page).getByRole('button', { name: /の使用報告を削除$/ }).click();
  await expect(rows(page)).toHaveCount(0);
  await page.getByTestId('pass-notice').getByRole('button', { name: '元に戻す' }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(page.getByTestId('pass-notice')).toContainText('元に戻しました');

  // Someone else changed it meanwhile: nothing is written over.
  await rows(page).getByRole('button', { name: /の使用報告を編集$/ }).click();
  await edit.getByLabel('枚数').fill('3');
  await page.route('**/api/pass-uses/pu_*', (route) => route.fulfill({ status: 409, json: { error: 'conflict', message: 'ほかの人が先に変更しました。' } }));
  await edit.getByRole('button', { name: '変更を保存' }).click();
  await expect(edit.getByTestId('pass-use-failed')).toContainText('ほかの人が先に変更しました');
  await edit.getByRole('button', { name: /再読み込み/ }).click();
  await expect(edit).toHaveCount(0);
  await expect(rows(page)).toContainText('2 枚');
});

test("the month's reports are on the form already; what is added goes on the form only, and what is reported since can be added", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page);
  const back = month(6);
  const label = Number(back.slice(5));
  await page.goto('/#/pass');
  await report(page, { date: `${back}-10`, purpose: '下見', who: '合成 一郎' });
  await report(page, { date: `${back}-03`, purpose: '搬入', who: '合成 一郎' });
  await page.getByTestId('pass-report-open').click();
  await expect(page).toHaveURL(new RegExp(`#/pass/${back}/report$`));
  const lines = page.getByTestId('print-fill-row');
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0).getByLabel('使用日')).toHaveValue(`${back}-03`);
  await expect(page.getByTestId('print-fill-reported')).toContainText('使用報告 2 件を読み込みました');

  await page.getByTestId('print-fill-add-row').click();
  await lines.nth(2).getByLabel('使用日').fill(`${back}-20`);
  await lines.nth(2).getByLabel('氏名').fill('合成 太郎');
  await lines.nth(2).getByLabel('所属（委員以外のとき）').fill('見本音響');
  await expect(page.getByTestId('print-fill-total')).toContainText('合計 3 枚');
  const waiting = page.waitForEvent('download');
  await page.getByTestId('print-fill-save').click();
  const words = await wordsOf((await (await waiting).path())!);
  expect(words).toMatch(new RegExp(`${label}/3 .*搬入.*${label}/10 .*下見.*${label}/20 .*合成 太郎.*見本音響`));

  // Back: the reports are as they were. One more is reported, and is offered on the form that was left half way.
  await lines.nth(2).getByLabel('使用理由').fill('音響の下見');
  await page.getByTestId('print-fill-back').click();
  await expect(rows(page)).toHaveCount(2);
  await expect(page.getByTestId('held-left')).toContainText('見本の使用報告書');
  await report(page, { date: `${back}-15`, purpose: '返却', who: '合成 一郎' });
  await page.getByTestId('held-left').getByRole('button', { name: '続きを書く' }).click();
  await expect(page).toHaveURL(new RegExp(`#/pass/${back}/report$`));
  await expect(lines).toHaveCount(3);
  await expect(page.getByTestId('print-fill-reported')).toContainText('1 件は、まだこの表にありません');
  await page.getByTestId('print-fill-reported-add').click();
  await expect(lines).toHaveCount(4);
  await expect(lines.nth(2).getByLabel('使用理由')).toHaveValue('返却');
  await expect(lines.nth(3).getByLabel('使用理由')).toHaveValue('音響の下見');
  await page.getByTestId('print-fill-done').getByRole('button', { name: '元に戻す' }).click();
  await expect(lines).toHaveCount(3);

  // The same form on another month: its lines are not mixed.
  await page.goto(`/#/pass/${THIS_MONTH}/report`);
  await expect(page.getByTestId('print-fill-reported')).toContainText(`入力済みの行は ${label} 月分です`);
  await expect(page.getByTestId('print-fill-reported-add')).toHaveCount(0);
});

test('both forms are here, and not in 印刷: the application typed in and left, the blank ones, and the addresses of before', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page, [...FORMS, { id: 'other', title: '見本のほかの用紙', note: null, sides: 'single', fill: null }]);
  await page.goto('/#/print');
  await expect(page.getByTestId('print-form')).toHaveCount(1);
  await expect(page.getByTestId('print-form')).toContainText('見本のほかの用紙');
  await page.getByTestId('print-forms-pass').getByRole('link', { name: '白パス' }).click();
  await expect(page).toHaveURL(/#\/pass$/);

  // The application: from the head of the screen, back to it, and what was typed is offered there and not in 印刷.
  await page.getByTestId('pass-application-open').click();
  await expect(page).toHaveURL(/#\/pass\/application$/);
  await page.getByLabel('使用目的').fill('合成の搬入');
  const [saved] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'PDFを保存' }).click()]);
  expect(await wordsOf(await saved.path())).toContain('合成の搬入');
  // Saved is done with: what is typed after it is what is left.
  await page.getByLabel('使用目的').fill('合成の搬出');
  await page.getByTestId('print-fill-back').click();
  await expect(page).toHaveURL(/#\/pass$/);
  await expect(page.getByTestId('held-left')).toHaveCount(1);
  await page.getByTestId('office-print').click();
  await expect(page.getByTestId('print-form')).toHaveCount(1);
  await expect(page.getByTestId('held-left')).toHaveCount(0);
  await page.getByTestId('office-pass').click();
  await page.getByTestId('held-left').getByRole('button', { name: '続きを書く' }).click();
  await expect(page.getByLabel('使用目的')).toHaveValue('合成の搬出');

  // The blank forms: printed or saved, and nothing that opens them for typing beside the two buttons above.
  await page.goto('/#/pass');
  const blank = page.getByTestId('pass-blank');
  await expect(blank.getByTestId('print-form')).toHaveCount(2);
  await expect(blank.getByRole('button', { name: /白紙を印刷/ })).toHaveCount(2);
  await expect(blank.getByRole('link', { name: /白紙のPDFを保存/ }).first()).toHaveAttribute('href', '/api/print-forms/white-pass/file');
  await expect(blank.getByRole('button', { name: /入力して印刷/ })).toHaveCount(0);

  await page.goto('/#/print/white-pass');
  await expect(page.getByLabel('使用目的')).toBeVisible();
  await expect(page.getByTestId('office-pass')).toHaveAttribute('aria-current', 'page');
  await page.goto('/#/print/white-pass-report');
  await expect(newForm(page)).toBeVisible();
});

test('without the form on the server the reports are kept all the same; a failure to load can be tried again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await start(page, []);
  await page.route('**/api/pass-uses', (route) => route.fulfill({ status: 500, json: { error: 'internal', message: '失敗' } }), { times: 1 });
  await page.goto('/#/pass');
  await page.getByRole('button', { name: '再試行' }).click();
  await expect(newForm(page)).toBeVisible();
  await expect(page.getByTestId('pass-report-none')).toBeVisible();
  await expect(page.getByTestId('pass-report-open')).toHaveCount(0);
  await expect(page.getByTestId('pass-application-open')).toHaveCount(0);
  await expect(page.getByTestId('pass-blank')).toHaveCount(0);
  await page.goto(`/#/pass/${THIS_MONTH}/report`);
  await expect(page.getByTestId('print-fill-none')).toContainText('白パスに戻ってください');
});

for (const width of [375, 320]) {
  test.describe(`on a phone ${width}px wide`, () => {
    test.use({ hasTouch: true, isMobile: true, viewport: { width, height: 800 } });
    test('the form comes first, everything fits, and is large enough for a finger', async ({ page }) => {
      await start(page);
      await page.goto('/#/pass');
      const form = newForm(page);
      await expect(form).toBeVisible();
      await expect(rows(page).first()).toBeVisible();
      expect((await form.boundingBox())!.y).toBeLessThan((await page.getByTestId('pass-list').boundingBox())!.y);
      await form.getByLabel('使用者').selectOption('other');
      const small = await page.locator('.pass-main button, .pass-main input, .pass-main select, .pass-main a.button').evaluateAll((els) => els.map((el) => [el.outerHTML.slice(0, 80), el.getBoundingClientRect().height] as const).filter(([, height]) => height < 44));
      expect(small).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await rows(page).first().getByRole('button', { name: /の使用報告を編集$/ }).tap();
      await expect(page.getByTestId('pass-use-edit')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  });
}
