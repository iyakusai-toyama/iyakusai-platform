import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';
import { bookYear, daysOf } from './books-year.js';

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

/** The days of this run's lines, in the books' year (books-year.ts): set before the tests. */
let { day, compact } = daysOf(2026);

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
  ({ day, compact } = daysOf(await bookYear(ctx)));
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
/** This run's line of a day (the fees share their 摘要). */
const on = (page: Page, date: string): Locator => row(page, RUN).filter({ hasText: date });

async function noSidewaysScroll(page: Page) {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
}

test('PC: import, 照合 and 登録 in one press, 登録 from the form, まとめて, 対象外 and back, 解除, a line dealt with meanwhile', async ({ page, playwright, baseURL }) => {
  test.setTimeout(180_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const settings = await (await editor.get('/api/books/settings')).json();
  const idOf = (name: string) => (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === name && a.sub === '')!.id;
  const bank = idOf('普通預金');
  // Transactions put in by hand (as from 弥生): the statement's lines of the same amounts, a day off, are tied to them.
  for (const [i, date, amountYen, category] of [
    [1, day('11-04'), 1_234, '消耗品費'],
    [2, day('11-08'), 550, '支払手数料'],
  ] as const) {
    const made = await editor.post('/api/books/ledger/tx', {
      data: {
        clientToken: `stmt-e2e-${RUN}-00000${i}`,
        tx: { kind: 'expense', date, accrualDate: null, amountYen, accountId: bank, toAccountId: null, categoryId: idOf(category), toCategoryId: null, counterparty: `合成商店${RUN}`, memo: '手入力', department: '' },
      },
    });
    expect(made.status()).toBe(201);
  }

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
      [compact('11-01'), `ﾌﾘｺﾐ ｺﾞｳｾｲ${RUN}`, '5000', '', '905000'],
      [compact('11-02'), `ﾃｽｳﾘｮｳ${RUN}`, '', '440', '904560'],
      [compact('11-03'), `ﾘｿｸ${RUN}`, '3', '', '904563'],
      [compact('11-05'), `ｶｲﾓﾉ${RUN}`, '', '1234', '903329'],
      [compact('11-06'), `ﾃｽｳﾘｮｳ${RUN}`, '', '440', '902889'],
      [compact('11-07'), `ﾃｽｳﾘｮｳ${RUN}`, '', '440', '902449'],
      [compact('11-08'), `ﾃｽｳﾘｮｳ${RUN}`, '', '550', '901899'],
      [compact('11-09'), `ﾃｽｳﾘｮｳ${RUN}`, '', '440', '901459'],
    ]),
  });
  // Read as soon as it is chosen (2026-12-28): the columns are folded under 列の対応, and nothing is to be pressed.
  await expect(page.getByTestId('stmt-map-withdrawal')).toHaveValue('3');
  await expect(page.getByTestId('stmt-plan-counts')).toContainText('新しい行 8 件（入金 2・出金 6）');
  await page.screenshot({ path: `${SHOTS}/a3-e2e-pc-1-import.png`, fullPage: true });
  await page.getByTestId('stmt-import-commit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('明細を 8 行取り込みました');
  await expect(row(page, RUN)).toHaveCount(8);

  // 照合 in one press: the candidate (照合) is the transaction put in by hand, a day off.
  const shopping = row(page, `カイモノ${RUN}`);
  await expect(shopping).toContainText('結び付け先');
  await expect(shopping).toContainText('1 日違い');
  await shopping.getByTestId('stmt-row-match').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('と結び付けました');
  await expect(row(page, `カイモノ${RUN}`)).toHaveCount(0);

  // 登録 from the form: the line opens at the right; the day, the amount and the account stay as the line has them.
  await on(page, day('11-02')).click();
  const pane = page.getByTestId('stmt-pane');
  await expect(pane).toContainText('出金 440円');
  await expect(pane.getByTestId('tx-date')).toBeDisabled();
  await expect(pane.getByTestId('tx-amount')).toHaveValue('440');
  await expect(pane.getByTestId('tx-amount')).toBeDisabled();
  await expect(pane.getByTestId('tx-account')).toBeDisabled();
  await expect(pane.getByTestId('tx-kind-income')).toHaveCount(0);
  await pane.getByTestId('tx-category').selectOption({ label: '支払手数料' });
  await pane.getByTestId('tx-counterparty').fill(`合成銀行${RUN}`);
  await pane.getByTestId('tx-department').fill('会計課');
  await page.screenshot({ path: `${SHOTS}/a3-e2e-pc-3-form.png`, fullPage: true });
  await pane.getByTestId('tx-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('を登録しました（440円）');
  await expect(on(page, day('11-02'))).toHaveCount(0);
  await page.screenshot({ path: `${SHOTS}/a3-e2e-pc-2-open.png`, fullPage: true });

  // 前例: the next line of the same 摘要 starts from its 科目 only (N4, 2026-12-20: its 相手先・部局 are on the candidate).
  // フォームに入力 puts it only into the fields that are empty.
  await on(page, day('11-06')).click();
  await expect(pane.getByTestId('tx-category')).toHaveValue(idOf('支払手数料'));
  await expect(pane.getByTestId('tx-counterparty')).toHaveValue('');
  await pane.getByTestId('tx-category').selectOption({ label: '消耗品費' });
  await pane.getByTestId('stmt-pane-tab-match').click();
  await pane.getByTestId('stmt-cands').getByTestId('stmt-cand').filter({ hasText: '前例' }).getByTestId('stmt-cand-fill').click();
  // The 前例's 相手先 (and its 部局, now that the form starts without them: N4) go into the empty fields.
  await expect(pane.getByTestId('tx-offered')).toContainText('前例から相手先');
  await expect(pane.getByTestId('tx-counterparty')).toHaveValue(`合成銀行${RUN}`);
  await expect(pane.getByTestId('tx-category')).toHaveValue(idOf('消耗品費'));
  // A move without the other account is stopped before it is sent. Since 2026-12-20 the other side starts at the one
  // cash account (books-statements-month.spec.ts): emptied here by hand.
  await pane.getByTestId('tx-kind-move').check();
  await pane.getByTestId('tx-to-account').selectOption('');
  await pane.getByTestId('tx-submit').click();
  await expect(pane).toContainText('移す先の口座を選んでください。');
  await pane.getByTestId('tx-kind-expense').check();
  await pane.getByTestId('tx-category').selectOption({ label: '支払手数料' });
  await pane.getByTestId('tx-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('を登録しました（440円）');

  // 登録 in one press: the row says what it writes (the 前例's 科目) before it is pressed. The next line opened at the
  // right; closed, the list has its checks and row buttons again (H2, 2026-12-20).
  await expect(pane).toContainText(day('11-07'));
  await pane.getByTestId('stmt-pane-close').click();
  const seventh = on(page, day('11-07'));
  await expect(seventh.getByTestId('stmt-row-register-what')).toHaveText('登録：支払手数料');
  await seventh.getByTestId('stmt-row-register').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('1 件を登録しました');
  await expect(on(page, day('11-07'))).toHaveCount(0);

  // まとめて登録 takes only rows whose button is 登録: a row with a 照合 candidate (and a 前例) stops it, nothing written.
  await expect(on(page, day('11-08')).getByTestId('stmt-row-match')).toBeVisible();
  await on(page, day('11-08')).getByTestId('stmt-check').check();
  await on(page, day('11-09')).getByTestId('stmt-check').check();
  await page.getByTestId('stmt-bulk-register').click();
  await expect(page.getByTestId('stmt-error')).toContainText('1 件は結び付ける帳簿の記録の候補がある行です');
  await expect(on(page, day('11-08'))).toHaveCount(1);
  await expect(on(page, day('11-09'))).toHaveCount(1);
  await on(page, day('11-08')).getByTestId('stmt-check').uncheck();
  await page.getByTestId('stmt-bulk-register').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('1 件を登録しました');
  await expect(on(page, day('11-09'))).toHaveCount(0);
  await on(page, day('11-08')).getByTestId('stmt-row-match').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('と結び付けました');

  // 対象外, from the row, and back to 未処理 from its tab.
  await row(page, `リソク${RUN}`).getByTestId('stmt-row-exclude').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('帳簿に入れない行にしました');
  await page.getByTestId('stmt-tab-excluded').click();
  await row(page, `リソク${RUN}`).click();
  await page.getByTestId('stmt-restore').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('未処理に戻しました');
  await page.getByTestId('stmt-tab-open').click();

  // Together: two lines checked, set aside at once.
  await row(page, `リソク${RUN}`).getByTestId('stmt-check').check();
  await row(page, `フリコミ ゴウセイ${RUN}`).getByTestId('stmt-check').check();
  await expect(page.getByTestId('stmt-bulk')).toContainText('2 件を選択中');
  await page.getByTestId('stmt-bulk-exclude').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('2 件を帳簿に入れない行にしました');
  await expect(row(page, RUN)).toHaveCount(0);
  await page.getByTestId('stmt-tab-excluded').click();
  await expect(row(page, RUN)).toHaveCount(2);

  // 解除 of the registration: its transaction is withdrawn and the line is 未処理 again.
  await page.getByTestId('stmt-tab-booked').click();
  await on(page, day('11-02')).click();
  await page.getByTestId('stmt-unlink-reason').fill('科目の選び間違い（合成）');
  await page.getByTestId('stmt-unlink').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('登録した取引 1 件を取り消しました');
  await page.getByTestId('stmt-tab-open').click();
  await expect(on(page, day('11-02'))).toHaveCount(1);

  // Dealt with meanwhile by someone else: the press is refused, the list is read again and says why.
  await on(page, day('11-02')).click();
  const lines = await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=open`)).json();
  const fee = (lines.lines as { id: string; version: number; date: string; description: string }[]).find((l) => l.date === day('11-02') && l.description === `テスウリョウ${RUN}`)!;
  expect((await editor.post('/api/books/ledger/statements/exclude', { data: { lines: [{ id: fee.id, expectedVersion: fee.version }], note: 'ほかの人が先に' } })).ok()).toBe(true);
  await page.getByTestId('stmt-pane-tab-other').click();
  await page.getByTestId('stmt-mark-yayoi').click();
  await expect(page.getByTestId('stmt-error')).toContainText('最新の内容を読み込みました');
  await expect(on(page, day('11-02'))).toHaveCount(0);

  // やること: 未処理の明細, and its link opens 口座 at the statement.
  await page.getByTestId('books-section-todo').click();
  const todo = page.getByTestId('books-todo-statements');
  await expect(todo).toContainText('未処理の銀行明細');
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
    await openBooksSection(page, 'accounts');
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
