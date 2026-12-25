import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 記帳テストの指摘 (2026-12-20) on 口座 › 銀行明細 and 請求管理, on a PC (1280×800, the size the test's Sonnet used):
// - N3: a line tied by the row's own 照合 stays in its place saying what it was tied to; after the last open line the
//   one before it opens (not the top). H2: an open line leaves 日付・摘要・金額・状態 in the list, with its own 閉じる.
// - N2: 残高照合 says the difference by the lines the books lack, and shows only them on a press.
// - N11: a payment with the bank's fee taken off, booked as its 収入 and its 支払手数料 from the line.
// - K4: a deposit 入金確認 confirmed on another day is offered on the line; 確定を解除 in 請求管理 withdraws the 収入 too.
// - N10・H5・K5: 請求管理's ranked bank lines, its one-line hint, and 移行前の未照合の入金.
// The single-entry book (版 '2'), 明細から記帳 (statements) on for this file. The books are shared by the specs of a
// worker: every line and invoice is this run's own (RUN), dated at the end of December of the books' year. Synthetic only.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';
let { day, slash } = daysOf(2026);
let prevStatements = false;

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setStatements(ctx: APIRequestContext, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === 'statements')?.enabled === true;
  if (was !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'statements', enabled } })).ok()).toBe(true);
  return was;
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  ({ day, slash } = daysOf(await bookYear(ctx)));
  prevStatements = await setStatements(ctx, true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await setStatements(ctx, prevStatements);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

async function accountsOf(editor: APIRequestContext) {
  const settings = await (await editor.get('/api/books/settings')).json();
  return (name: string) => (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === name && a.sub === '')!.id;
}

/** Lines into the bank's statement, with balances of their own (残高照合 compares them day by day). */
async function importRows(editor: APIRequestContext, bank: string, rows: [date: string, description: string, deposit: string, withdrawal: string][]) {
  let balance = 500_000;
  const cells = rows.map(([date, description, deposit, withdrawal], i) => {
    balance += deposit ? Number(deposit) : -Number(withdrawal);
    return { line: i + 2, date, description, deposit, withdrawal, balance: String(balance) };
  });
  const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows: cells } })).json();
  expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows: cells, planToken: preview.planToken } })).ok()).toBe(true);
}

async function invoiceOf(editor: APIRequestContext, tag: string, amountYen: number, payerKana: string) {
  const overview = await (await editor.get('/api/payments/overview')).json();
  const org = (overview.unpaid as { orgId: string }[])[0] ?? (overview.paid as { orgId: string }[])[0];
  const made = await editor.post('/api/payments/invoices', {
    data: { clientToken: `stmt-fix-${tag}-${RUN}`, allowAnother: true, invoice: { orgId: org!.orgId, number: '', amountYen, issuedOn: day('12-01'), dueOn: day('12-31'), payerKana, memo: `合成の請求 ${RUN}` } },
  });
  expect(made.status(), await made.text()).toBe(201);
  return (await made.json()).invoice as { id: string; number: string; version: number };
}

/** At both PC sizes the test's Sonnet and the members use: the button is on the screen while the head is (H2). */
async function buttonInView(page: Page, head: Locator, button: Locator, what: string) {
  for (const [width, height] of [
    [1280, 800],
    [1366, 768],
  ] as const) {
    await page.setViewportSize({ width, height });
    await head.scrollIntoViewIfNeeded();
    const h = (await head.boundingBox())!;
    const b = (await button.boundingBox())!;
    console.info(`${what} ${width}x${height}: head ${Math.round(h.y)}–${Math.round(h.y + h.height)}px, button ${Math.round(b.y)}–${Math.round(b.y + b.height)}px`);
    expect(h.y, `${what}: the head on the screen (${width}x${height})`).toBeGreaterThanOrEqual(0);
    expect(b.y + b.height, `${what}: the button on the screen (${width}x${height})`).toBeLessThanOrEqual(height);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function shot(page: Page, name: string) {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: false });
}

test('口座: the row’s 照合 says what it did, the next line after the last one, the compact list, 残高照合’s cause and the fee split', async ({ page, playwright, baseURL }) => {
  test.setTimeout(150_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const idOf = await accountsOf(editor);
  const bank = idOf('普通預金');
  // A transaction the books have (as from 弥生) for the line of 12-26; nothing for the others.
  const made = await editor.post('/api/books/ledger/tx', {
    data: { clientToken: `stmt-fix-tx-${RUN}`, tx: { kind: 'expense', date: day('12-26'), accrualDate: null, amountYen: 7_311, accountId: bank, toAccountId: null, categoryId: idOf('消耗品費'), toCategoryId: null, counterparty: `合成商店${RUN}`, memo: '手入力', department: '' } },
  });
  expect(made.status()).toBe(201);
  const tx = (await made.json()).tx as { number: string };
  const invoice = await invoiceOf(editor, 'fee', 5_000, `ｺﾞｳｾｲﾃｽｳ${RUN}`);
  await importRows(editor, bank, [
    [slash('12-26'), `ｺﾞｳｾｲｼｮｳﾃﾝ${RUN}`, '', '7311'],
    [slash('12-27'), `ﾌﾘｺﾐ ｺﾞｳｾｲﾃｽｳ${RUN}`, '4560', ''],
    [slash('12-28'), `ﾘｿｸA${RUN}`, '13', ''],
    [slash('12-29'), `ｺﾞｳｾｲﾌﾞﾝｸﾞB${RUN}`, '', '1717'],
    [slash('12-30'), `ｺﾞｳｾｲﾌﾞﾝｸﾞC${RUN}`, '', '2727'],
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'accounts');
  const rowOf = (text: string) => page.getByTestId('stmt-row').filter({ hasText: text });
  await expect(rowOf(`ゴウセイショウテン${RUN}`)).toBeVisible();

  // N2: the difference by its cause — the lines the books lack — and a press that shows only them.
  const show = page.getByTestId('stmt-rec-show-missing');
  await page.getByTestId('stmt-rec-more-toggle').click();
  await expect(page.getByTestId('stmt-rec-missing')).toContainText('帳簿に入っていない明細の行');
  await page.getByTestId('stmt-rec-more-toggle').click();
  await expect(page.getByTestId('stmt-rec-more')).toHaveCount(0);
  const n = Number((await show.textContent())!.match(/その (\d+) 行/)![1]);
  await show.click();
  await expect(page.getByTestId('stmt-missing')).toBeVisible();
  await expect(page.getByTestId('stmt-row')).toHaveCount(n);
  await expect(rowOf(`リソクA${RUN}`)).toHaveCount(1);
  await expect(rowOf(`ゴウセイショウテン${RUN}`)).toHaveCount(0);
  await shot(page, 'stmt-fix-1-missing');
  await page.getByTestId('stmt-missing-clear').click();

  // N3: the row's 照合 leaves the line in its place, saying what it was tied to.
  await rowOf(`ゴウセイショウテン${RUN}`).getByTestId('stmt-row-match').click();
  const doneRow = page.getByTestId('stmt-row-done').filter({ hasText: `ゴウセイショウテン${RUN}` });
  await expect(doneRow).toContainText(`帳簿の${tx.number}`);
  await expect(doneRow).toContainText('と結び付けました');
  await expect(page.getByTestId('stmt-notice')).toContainText('出金 7,311円 の行を');

  // H2: an open line leaves 日付・摘要・金額・状態 in the list, and closes from its own 閉じる.
  await rowOf(`ゴウセイブングC${RUN}`).click();
  const pane = page.getByTestId('stmt-pane');
  await expect(pane).toContainText(day('12-30'));
  await expect(page.getByTestId('stmt-table').locator('thead th')).toHaveCount(4);
  await expect(page.getByTestId('stmt-check-all')).toHaveCount(0);
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll with a line open').toBeLessThanOrEqual(size.viewport);
  // The open tab's actions are reached without scrolling the page (1280×800).
  await pane.getByTestId('stmt-pane-tab-new').click();
  const tabs = await pane.getByTestId('stmt-pane-tabs').boundingBox();
  expect(tabs!.y + tabs!.height).toBeLessThan(800);
  await shot(page, 'stmt-fix-2-compact');
  // ［登録する］stays at the foot of the screen with the open tab's head in view (1280×800 and 1366×768).
  await buttonInView(page, pane.getByTestId('stmt-pane-tabs'), pane.getByTestId('tx-submit'), 'H2 登録する');

  // N3: after the last open line, the one before it opens (not the oldest at the top).
  await pane.getByTestId('tx-category').selectOption({ label: '消耗品費' });
  await pane.getByTestId('tx-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('を登録しました（2,727円）');
  await expect(pane).toContainText(day('12-29'));
  await pane.getByTestId('stmt-pane-close').click();
  await expect(page.getByTestId('stmt-pane')).toHaveCount(0);
  await expect(page.getByTestId('stmt-table').locator('thead th').first()).toHaveAttribute('class', /stmt-check/);

  // N11: the 4,560 of a 5,000 invoice, the 440 booked as 支払手数料 (checked by default).
  await rowOf(`ゴウセイテスウ${RUN}`).click();
  await pane.getByTestId('stmt-flex-invoice-select').selectOption(invoice.id);
  await expect(pane.getByTestId('stmt-flex-invoice-mode')).toHaveValue('short');
  await expect(pane.getByTestId('stmt-flex-fee')).toBeChecked();
  await expect(pane).toContainText('収入 5,000円（請求の額）と支払手数料 440円');
  await shot(page, 'stmt-fix-3-fee');
  await buttonInView(page, pane.getByTestId('stmt-pane-tabs'), pane.getByTestId('stmt-flex-invoice-submit'), 'H2 請求の入金として結び付ける');
  await pane.getByTestId('stmt-flex-invoice-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText(`請求 ${invoice.number} の入金として結び付け、収入`);
  await expect(page.getByTestId('stmt-notice')).toContainText('支払手数料');
  const lines = (await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=all`)).json()).lines as { description: string; state: string; booked: { txs: { id: string }[] } | null }[];
  const feeLine = lines.find((l) => l.description === `フリコミ ゴウセイテスウ${RUN}`)!;
  expect(feeLine.state).toBe('booked');
  const txs = await Promise.all(feeLine.booked!.txs.map(async (t) => (await (await editor.get(`/api/books/ledger/tx/${t.id}`)).json()).tx as { kind: string; amountYen: number }));
  expect(txs.map((t) => [t.kind, t.amountYen])).toEqual([
    ['income', 5_000],
    ['expense', 440],
  ]);
  await editor.dispose();
});

test('口座 and 請求管理: a deposit confirmed on another day is offered on the line; 確定を解除 withdraws its 収入 too', async ({ page, playwright, baseURL }) => {
  test.setTimeout(150_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const idOf = await accountsOf(editor);
  const bank = idOf('普通預金');
  const invoice = await invoiceOf(editor, 'apart', 6_123, `ｺﾞｳｾｲﾍﾞﾂﾋﾞ${RUN}`);
  // 入金確認 has it on 12-02 (by hand, no balance), confirmed; the bank's statement on 12-22.
  const payRows = [{ line: 2, date: slash('12-02'), description: `ﾌﾘｺﾐ ｺﾞｳｾｲﾍﾞﾂﾋﾞ${RUN}`, deposit: '6123', withdrawal: '', balance: '' }];
  const preview = await (await editor.post('/api/payments/statements/import', { data: { dryRun: true, rows: payRows } })).json();
  expect((await editor.post('/api/payments/statements/import', { data: { dryRun: false, rows: payRows, planToken: preview.planToken } })).ok()).toBe(true);
  const detail = await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json();
  const deposit = (detail.candidates as { deposit: { id: string; description: string } }[]).find((c) => c.deposit.description === `フリコミ ゴウセイベツビ${RUN}`)!.deposit;
  expect((await editor.post(`/api/payments/invoices/${invoice.id}/confirm`, { data: { expectedVersion: detail.invoice.version, depositIds: [deposit.id] } })).ok()).toBe(true);
  await importRows(editor, bank, [[slash('12-22'), `ﾌﾘｺﾐ ｺﾞｳｾｲﾍﾞﾂﾋﾞ${RUN}`, '6123', '']]);

  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'accounts');
  const line = page.getByTestId('stmt-row').filter({ hasText: `ゴウセイベツビ${RUN}` });
  // Opened and checked, not one press.
  await expect(line.getByTestId('stmt-row-match')).toHaveCount(0);
  await line.getByTestId('stmt-row-open').click();
  const pane = page.getByTestId('stmt-pane');
  await expect(pane).toContainText('20 日違い');
  await shot(page, 'stmt-fix-4-apart');
  const category = pane.getByTestId('stmt-cand-deposit-category');
  if (await category.count()) await category.selectOption({ index: 1 });
  await pane.getByTestId('stmt-cand-deposit-apart').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('入金確認の入金と結び付け');
  const deposits = await (await editor.get('/api/books/ledger/deposits')).json();
  expect((deposits.toBook as { depositId: string }[]).map((d) => d.depositId)).not.toContain(deposit.id);

  // 請求管理: one small line about the bank; ［＋ 請求を作成］ is the head's button.
  await openBooksSection(page, 'payments');
  await expect(page.getByTestId('accounting-new-invoice')).toBeVisible();
  const bar = page.getByTestId('accounting-bank-link-bar');
  if (await bar.count()) expect((await bar.boundingBox())!.height).toBeLessThan(60);
  await page.getByTestId('accounting-tab-paid').click();
  await page.getByRole('button', { name: new RegExp(invoice.number) }).click();
  await expect(page.getByTestId('accounting-invoice')).toContainText('帳簿 T-');
  await page.getByTestId('accounting-unconfirm').click();
  const ask = page.getByTestId('accounting-unconfirm-ask');
  await expect(ask).toContainText('として記帳済みです');
  await expect(page.getByTestId('accounting-unconfirm-void')).toBeChecked();
  await expect(ask).toContainText('未処理に戻ります');
  await shot(page, 'stmt-fix-5-unconfirm');
  await page.getByTestId('accounting-unconfirm-run').click();
  await expect(page.getByTestId('accounting-invoice').getByRole('status').filter({ hasText: '入金の確定を解除しました。帳簿の' })).toBeVisible();
  expect((await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json()).invoice.state).toBe('open');
  const after = (await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=all`)).json()).lines as { description: string; state: string }[];
  expect(after.find((l) => l.description === `フリコミ ゴウセイベツビ${RUN}`)!.state).toBe('open');
  await editor.dispose();
});

test('請求管理: the payer’s name helps, the next step is said, the bank lines come best first, 移行前の未照合の入金', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const idOf = await accountsOf(editor);
  const bank = idOf('普通預金');
  // A deposit only 入金確認 has (before the statements), and bank lines: one of an invoice with its fee taken off.
  const payRows = [{ line: 2, date: slash('11-20'), description: `ﾌﾘｺﾐ ｺﾞｳｾｲｲｺｳﾏｴ${RUN}`, deposit: '8642', withdrawal: '', balance: '' }];
  const preview = await (await editor.post('/api/payments/statements/import', { data: { dryRun: true, rows: payRows } })).json();
  expect((await editor.post('/api/payments/statements/import', { data: { dryRun: false, rows: payRows, planToken: preview.planToken } })).ok()).toBe(true);
  const invoice = await invoiceOf(editor, 'rank', 9_000, `ｺﾞｳｾｲﾅﾗﾋﾞ${RUN}`);
  await importRows(editor, bank, [
    [slash('12-23'), `ﾌﾘｺﾐ ﾍﾞﾂﾉﾋﾄ${RUN}`, '30000', ''],
    [slash('12-24'), `ﾌﾘｺﾐ ｺﾞｳｾｲﾅﾗﾋﾞ${RUN}`, '8560', ''],
  ]);

  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'payments');

  // K5: 移行前の未照合の入金, with the deposit only 入金確認 has.
  await page.getByTestId('accounting-tab-legacy').click();
  await expect(page.getByTestId('accounting-tab-what')).toContainText('銀行明細には無い入金');
  await expect(page.getByTestId('accounting-legacy-list')).toContainText(`ゴウセイイコウマエ${RUN}`);
  await shot(page, 'stmt-fix-6-legacy');

  // N10: the form says what the payer's name is for; after it, the next step.
  await page.getByTestId('accounting-new-invoice').click();
  await expect(page.getByText('入れておくと、入金の候補が出ます')).toBeVisible();
  await page.getByTestId('accounting-tab-unpaid').click();

  // N10: in the invoice, the bank lines best first (the fee taken off), each with why; narrowed by name.
  await page.getByRole('button', { name: new RegExp(invoice.number) }).click();
  const list = page.getByTestId('invoice-bank-deposits');
  await expect(list.getByTestId('invoice-bank-deposit-option').first()).toBeVisible();
  const first = list.locator('li').first();
  await expect(first).toContainText(`ゴウセイナラビ${RUN}`);
  await expect(first).toContainText('振込手数料');
  await page.getByTestId('invoice-bank-filter-name').fill(`ﾍﾞﾂﾉﾋﾄ${RUN}`);
  await expect(list.locator('li')).toHaveCount(1);
  await expect(list).toContainText(`ベツノヒト${RUN}`);
  await page.getByTestId('invoice-bank-filter-name').fill('');
  await first.getByTestId('invoice-bank-deposit-option').check();
  await expect(page.getByTestId('invoice-bank-fee')).toBeChecked();
  await shot(page, 'stmt-fix-7-invoice-bank');
  await page.getByTestId('invoice-bank-match-submit').click();
  await expect(page.getByTestId('accounting-invoice').getByRole('status').filter({ hasText: '支払手数料' })).toBeVisible();
  expect((await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json()).invoice.state).toBe('paid');
  await editor.dispose();
});
