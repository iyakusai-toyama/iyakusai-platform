import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 口座 › 銀行の明細 (A-3, 2026-12-12, 見直し_v1 §5.3 (a)): on a PC, a statement imported from a CSV (the shape of GMO's
// 入出金明細: 日付・摘要・入金金額・出金金額・残高・メモ, YYYYMMDD), a line tied in one press to the transaction its
// candidate names, a line registered from the form with its day, amount and account fixed, 対象外 and back, several
// set aside together, 解除, a line someone else dealt with meanwhile (409: read again, with the reason), and やること's
// 未処理の明細. On a phone the list is read only and fits. The single-entry book (版 '2'), 明細から記帳 (statements)
// switched on for this file and off again after it. The books are not reset between tests, so the lines are this run's
// own (RUN). Every name and number is synthetic.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function switchStatements(ctx: APIRequestContext, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'statements')?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'statements', enabled } })).ok()).toBe(true);
  }
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await switchStatements(ctx, true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await switchStatements(ctx, false);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

/** A statement in the shape GMO gives it (UTF-8 here; the vitest of the import reads the same shape in cp932). */
function csv(rows: [date: string, description: string, deposit: string, withdrawal: string, balance: string][]): Buffer {
  const quote = (s: string) => `"${s}"`;
  return Buffer.from([['日付', '摘要', '入金金額', '出金金額', '残高', 'メモ'], ...rows.map((r) => [...r, ''])].map((r) => r.map(quote).join(',')).join('\r\n') + '\r\n');
}

const row = (page: Page, text: string): Locator => page.getByTestId('stmt-row').filter({ hasText: text });

async function noSidewaysScroll(page: Page) {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
}

test('PC: import, 照合 in one press, 登録 from the form, 対象外 and back, together, 解除, a line dealt with meanwhile', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const settings = await (await editor.get('/api/books/settings')).json();
  const idOf = (name: string) => (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === name && a.sub === '')!.id;
  const bank = idOf('普通預金');
  // A transaction put in by hand (as from 弥生): the statement's line of the same amount the next day is tied to it.
  const made = await editor.post('/api/books/ledger/tx', {
    data: {
      clientToken: `stmt-e2e-${RUN}-000001`,
      tx: { kind: 'expense', date: '2026-11-04', accrualDate: null, amountYen: 1_234, accountId: bank, toAccountId: null, categoryId: idOf('消耗品費'), toCategoryId: null, counterparty: `合成商店${RUN}`, memo: '養生テープ', department: '' },
    },
  });
  expect(made.status()).toBe(201);

  await page.setViewportSize({ width: 1280, height: 900 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-accounts').click();
  await expect(page.getByTestId('stmt')).toBeVisible();
  await expect(page.getByTestId('books-section-accounts')).toContainText('未処理');

  // 取り込み: the file, the guessed columns, the preview, then 取り込む.
  await page.getByTestId('stmt-import-open').click();
  await page.getByTestId('stmt-import-file').setInputFiles({
    name: `statement-${RUN}.csv`,
    mimeType: 'text/csv',
    buffer: csv([
      ['20261101', `ﾌﾘｺﾐ ｺﾞｳｾｲ${RUN}`, '5000', '', '905000'],
      ['20261102', `ﾃｽｳﾘｮｳ${RUN}`, '', '440', '904560'],
      ['20261103', `ﾘｿｸ${RUN}`, '3', '', '904563'],
      ['20261105', `ｶｲﾓﾉ${RUN}`, '', '1234', '903329'],
    ]),
  });
  await expect(page.getByTestId('stmt-map-withdrawal')).toHaveValue('3');
  await page.getByTestId('stmt-import-check').click();
  await expect(page.getByTestId('stmt-plan-counts')).toContainText('新しい行 4 件（入金 2・出金 2）');
  await page.screenshot({ path: `${SHOTS}/a3-e2e-pc-1-import.png`, fullPage: true });
  await page.getByTestId('stmt-import-commit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('明細を 4 行取り込みました');
  await expect(row(page, RUN)).toHaveCount(4);
  await page.screenshot({ path: `${SHOTS}/a3-e2e-pc-2-open.png`, fullPage: true });

  // 照合 in one press: the candidate (照合) is the transaction put in by hand, a day off.
  const shopping = row(page, `カイモノ${RUN}`);
  await expect(shopping).toContainText('照合');
  await expect(shopping).toContainText('1 日違い');
  await shopping.getByTestId('stmt-row-match').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('照合しました');
  await expect(row(page, `カイモノ${RUN}`)).toHaveCount(0);

  // 登録 from the form: the line opens at the right; the day, the amount and the account stay as the line has them.
  await row(page, `テスウリョウ${RUN}`).click();
  const pane = page.getByTestId('stmt-pane');
  await expect(pane).toContainText('出金 440円');
  await expect(pane.getByTestId('tx-date')).toBeDisabled();
  await expect(pane.getByTestId('tx-amount')).toHaveValue('440');
  await expect(pane.getByTestId('tx-amount')).toBeDisabled();
  await expect(pane.getByTestId('tx-account')).toBeDisabled();
  await expect(pane.getByTestId('tx-kind-income')).toHaveCount(0);
  await pane.getByTestId('tx-category').selectOption({ label: '支払手数料' });
  await pane.getByTestId('tx-counterparty').fill(`合成銀行${RUN}`);
  await page.screenshot({ path: `${SHOTS}/a3-e2e-pc-3-form.png`, fullPage: true });
  await pane.getByTestId('tx-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('を登録しました（440円）');
  await expect(row(page, `テスウリョウ${RUN}`)).toHaveCount(0);

  // 対象外, from the row, and back to 未処理 from its tab.
  await row(page, `リソク${RUN}`).getByTestId('stmt-row-exclude').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('対象外にしました');
  await page.getByTestId('stmt-tab-excluded').click();
  await row(page, `リソク${RUN}`).click();
  await page.getByTestId('stmt-restore').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('未処理に戻しました');
  await page.getByTestId('stmt-tab-open').click();

  // Together: two lines checked, set aside at once (and put back).
  await row(page, `リソク${RUN}`).getByTestId('stmt-check').check();
  await row(page, `フリコミ ゴウセイ${RUN}`).getByTestId('stmt-check').check();
  await expect(page.getByTestId('stmt-bulk')).toContainText('2 件を選択中');
  await page.getByTestId('stmt-bulk-exclude').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('2 件を対象外にしました');
  await expect(row(page, RUN)).toHaveCount(0);
  await page.getByTestId('stmt-tab-excluded').click();
  await expect(row(page, RUN)).toHaveCount(2);

  // 解除 of the registration: its transaction is withdrawn and the line is 未処理 again.
  await page.getByTestId('stmt-tab-booked').click();
  await row(page, `テスウリョウ${RUN}`).click();
  await page.getByTestId('stmt-unlink-reason').fill('科目の選び間違い（合成）');
  await page.getByTestId('stmt-unlink').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('登録した取引 1 件を取り消しました');
  await page.getByTestId('stmt-tab-open').click();
  await expect(row(page, `テスウリョウ${RUN}`)).toHaveCount(1);

  // Dealt with meanwhile by someone else: the press is refused, the list is read again and says why.
  await row(page, `テスウリョウ${RUN}`).click();
  const lines = await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=open`)).json();
  const fee = (lines.lines as { id: string; version: number; description: string }[]).find((l) => l.description === `テスウリョウ${RUN}`)!;
  expect((await editor.post('/api/books/ledger/statements/exclude', { data: { lines: [{ id: fee.id, expectedVersion: fee.version }], note: 'ほかの人が先に' } })).ok()).toBe(true);
  await page.getByTestId('stmt-mark-yayoi').click();
  await expect(page.getByTestId('stmt-error')).toContainText('最新の内容を読み込みました');
  await expect(row(page, `テスウリョウ${RUN}`)).toHaveCount(0);

  // やること: 未処理の明細, and its link opens 口座 at the statement.
  await page.getByTestId('books-section-todo').click();
  const todo = page.getByTestId('books-todo-statements');
  await expect(todo).toContainText('未処理の明細');
  await todo.click();
  await expect(page.getByTestId('stmt')).toBeVisible();
  await noSidewaysScroll(page);
  await editor.dispose();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the statement is read only, fits the width, and its tabs and rows are large enough to tap', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.getByTestId('books-section-accounts').click();
    await expect(page.getByTestId('stmt')).toBeVisible();
    await expect(page.getByTestId('stmt-row').first()).toBeVisible();
    // Dealt with on a PC: no import, no checkboxes, no buttons on the rows.
    await expect(page.getByTestId('stmt-import-open')).toBeHidden();
    await expect(page.getByTestId('stmt-row-exclude').first()).toBeHidden();
    await expect(page.getByTestId('stmt-check').first()).toBeHidden();
    for (const t of ['open', 'booked', 'excluded', 'all']) expect((await page.getByTestId(`stmt-tab-${t}`).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await page.getByTestId('stmt-row').first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSidewaysScroll(page);
    await page.screenshot({ path: `${SHOTS}/a3-e2e-phone-1-list.png`, fullPage: true });
    // A line opens alone, with a way back, and says where it is dealt with.
    await page.getByTestId('stmt-row').first().click();
    await expect(page.getByTestId('stmt-pane')).toBeVisible();
    await expect(page.getByTestId('tx-form')).toBeHidden();
    await noSidewaysScroll(page);
    await page.screenshot({ path: `${SHOTS}/a3-e2e-phone-2-line.png`, fullPage: true });
  });
});
