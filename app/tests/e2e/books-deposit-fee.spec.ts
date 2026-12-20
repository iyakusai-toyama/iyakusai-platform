import type { APIRequestContext } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 記帳テストの指摘 N11 の残り (2026-12-20), on a PC (1280×800): a deposit 入金確認 confirmed with its shortfall accepted
// (請求 5,210円・入金 4,770円・差額 440円) is booked as its 収入 of the invoice's amount and a 支払手数料 of the difference
// (checked by default):
// - (A) from 未記帳の入金（移行回収）; 請求管理 then says why 「不足の承認を取り消す」 is not offered.
// - (B) from the bank line's candidate 「確定済みで帳簿に無い入金」 (opened, not one press from the row).
// The single-entry book (版 '2'). The books are shared by the specs of a worker: every invoice, deposit and line is this
// run's own (RUN, amounts no other spec uses), and each is taken back at the end. Synthetic only.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';
const INVOICE_YEN = 5_210;
const DEPOSIT_YEN = 4_770;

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

async function accountsOf(editor: APIRequestContext) {
  const settings = await (await editor.get('/api/books/settings')).json();
  return (name: string) => (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === name && a.sub === '')!.id;
}

/** This run's invoice, 入金確認's deposit of it (these cells), and its confirmation with the 440 accepted. */
async function confirmedWithFee(editor: APIRequestContext, tag: string, payer: string, row: { date: string; balance: string }) {
  const { day } = daysOf(await bookYear(editor));
  const overview = await (await editor.get('/api/payments/overview')).json();
  const org = (overview.unpaid as { orgId: string }[])[0] ?? (overview.paid as { orgId: string }[])[0];
  const made = await editor.post('/api/payments/invoices', {
    data: { clientToken: `deposit-fee-${tag}-${RUN}`, allowAnother: true, invoice: { orgId: org!.orgId, number: '', amountYen: INVOICE_YEN, issuedOn: day('11-01'), dueOn: day('11-30'), payerKana: payer, memo: `合成の請求 ${RUN}` } },
  });
  expect(made.status(), await made.text()).toBe(201);
  const invoice = (await made.json()).invoice as { id: string; number: string };
  const rows = [{ line: 2, date: row.date, description: `ﾌﾘｺﾐ ${payer}`, deposit: String(DEPOSIT_YEN), withdrawal: '', balance: row.balance }];
  const preview = await (await editor.post('/api/payments/statements/import', { data: { dryRun: true, rows } })).json();
  expect((await editor.post('/api/payments/statements/import', { data: { dryRun: false, label: `合成の明細 ${RUN}`, rows, planToken: preview.planToken } })).ok()).toBe(true);
  const detail = await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json();
  const deposit = (detail.candidates as { deposit: { id: string; description: string } }[]).find((c) => c.deposit.description.includes(RUN))!.deposit;
  const confirmed = await editor.post(`/api/payments/invoices/${invoice.id}/confirm`, { data: { expectedVersion: detail.invoice.version, depositIds: [deposit.id], acceptShort: { note: '振込手数料差し引き' } } });
  expect(confirmed.ok(), await confirmed.text()).toBe(true);
  return { invoice, deposit };
}

/** The end of a test: the confirmation taken back (with any transaction left), the deposit set aside, the invoice withdrawn. */
async function cleanUp(editor: APIRequestContext, invoiceId: string, depositId: string) {
  const latest = await (await editor.get(`/api/payments/invoices/${invoiceId}`)).json();
  if (latest.invoice.state !== 'open') {
    const undo = await editor.post('/api/books/ledger/invoices/unconfirm', { data: { invoiceId, expectedVersion: latest.invoice.version, depositIds: [depositId], voidBooked: true, reason: `試験の片付け ${RUN}` } });
    expect(undo.ok(), await undo.text()).toBe(true);
  }
  expect((await editor.post(`/api/payments/deposits/${depositId}/exclude`, { data: { excluded: true, note: `試験の片付け ${RUN}` } })).ok()).toBe(true);
  const open = await (await editor.get(`/api/payments/invoices/${invoiceId}`)).json();
  expect((await editor.post(`/api/payments/invoices/${invoiceId}/void`, { data: { expectedVersion: open.invoice.version, note: `試験の片付け ${RUN}` } })).ok()).toBe(true);
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('未記帳の入金: a deposit with the bank’s fee taken off is booked as 収入 5,210 and 支払手数料 440; 請求管理 says why', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const idOf = await accountsOf(editor);
  const { slash } = daysOf(await bookYear(editor));
  // 入金確認's deposit by hand (no balance column).
  const { invoice, deposit } = await confirmedWithFee(editor, 'a', `ｺﾞｳｾｲｻｼﾋｷ${RUN}`, { date: slash('11-27'), balance: '' });

  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, 'u-editor-c');
  await page.goto('/#/books/deposits');
  const pane = page.getByTestId('deposits-pane');
  const row = pane.locator('li.books-deposit', { hasText: RUN });
  await expect(row).toHaveCount(1);
  // The invoice's amount, what came in and the difference; the split is checked by default.
  const facts = row.getByTestId('deposits-fee-facts');
  await expect(facts).toContainText('請求額 5,210円');
  await expect(facts).toContainText('入金額 4,770円');
  await expect(facts).toContainText('差額 440円');
  await expect(row.getByTestId('deposits-fee')).toBeChecked();
  // Two choices, not a box to tick (再試験 2026-12-20): the other one says what it books instead.
  await expect(row.getByTestId('deposits-fee-no')).not.toBeChecked();
  await expect(row).toContainText('分けない：入金の額 4,770円 の収入 1 件');
  await expect(row).toContainText('収入 5,210円（請求の額）と支払手数料 440円');
  await row.locator('input[type="checkbox"]').first().check();
  await row.locator('select').nth(0).selectOption(idOf('普通預金'));
  await row.locator('select').nth(1).selectOption(idOf('協賛金'));
  await page.screenshot({ path: `${SHOTS}/deposit-fee-1-row.png`, fullPage: false });
  await page.getByTestId('deposits-book').click();
  await expect(page.getByTestId('deposits-ledger').getByRole('status').filter({ hasText: '差額は支払手数料として記帳しました' })).toBeVisible();
  const booked = (await (await editor.get(`/api/books/ledger/invoices/${invoice.id}/booked`)).json()).deposits as { depositId: string; txs: { kind: string; amountYen: number; number: string }[] }[];
  expect(booked).toHaveLength(1);
  expect(booked[0]!.txs.map((t) => [t.kind, t.amountYen])).toEqual([
    ['income', INVOICE_YEN],
    ['expense', 440],
  ]);
  const fee = booked[0]!.txs.find((t) => t.kind === 'expense')!;

  // 請求管理: instead of 「不足の承認を取り消す」, what to do first (the books keep the 440 as a fee).
  await openTab(page, 'books');
  await openBooksSection(page, 'payments');
  await page.getByTestId('accounting-tab-paid').click();
  await page.getByRole('button', { name: new RegExp(invoice.number) }).click();
  await expect(page.getByTestId('accounting-short-fee-held')).toContainText(`支払手数料（${fee.number}）`);
  await expect(page.getByTestId('accounting-short-unconfirm')).toHaveCount(0);
  await page.getByTestId('accounting-short-fee-held').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${SHOTS}/deposit-fee-2-invoice.png`, fullPage: false });

  await cleanUp(editor, invoice.id, deposit.id);
  await editor.dispose();
});

test('銀行明細: 入金確認’s deposit with the fee taken off is opened, not one press, and booked as 収入 and 支払手数料 from the line', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const prevStatements = await setStatements(editor, true);
  try {
    const idOf = await accountsOf(editor);
    const bank = idOf('普通預金');
    const { slash } = daysOf(await bookYear(editor));
    // 入金確認 and the bank's statement read the same CSV row (its balance column): the same bank line.
    const cells = { date: slash('11-28'), balance: '987,654' };
    const payer = `ｺﾞｳｾｲﾜｹﾙ${RUN}`;
    const { invoice, deposit } = await confirmedWithFee(editor, 'b', payer, cells);
    const rows = [{ line: 2, date: cells.date, description: `ﾌﾘｺﾐ ${payer}`, deposit: String(DEPOSIT_YEN), withdrawal: '', balance: cells.balance }];
    const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows } })).json();
    expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows, planToken: preview.planToken } })).ok()).toBe(true);

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'accounts');
    const line = page.getByTestId('stmt-row').filter({ hasText: `ゴウセイワケル${RUN}` });
    await expect(line).toHaveCount(1);
    // Opened and chosen, not one press.
    await expect(line.getByTestId('stmt-row-match')).toHaveCount(0);
    await line.getByTestId('stmt-row-open').click();
    const pane = page.getByTestId('stmt-pane');
    await expect(pane.getByTestId('stmt-cand-deposit-fee')).toBeChecked();
    await expect(pane).toContainText('差額 440円');
    await expect(pane).toContainText('収入 5,210円（請求の額）と支払手数料 440円');
    await page.screenshot({ path: `${SHOTS}/deposit-fee-3-line.png`, fullPage: false });
    const category = pane.getByTestId('stmt-cand-deposit-category');
    if (await category.count()) await category.selectOption(idOf('協賛金'));
    await pane.getByTestId('stmt-cand-match').first().click();
    await expect(page.getByTestId('stmt-notice')).toContainText('入金確認の入金と結び付け、収入');
    await expect(page.getByTestId('stmt-notice')).toContainText('支払手数料');
    const lines = (await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=all`)).json()).lines as { description: string; state: string; booked: { txs: { id: string }[] } | null }[];
    const booked = lines.find((l) => l.description === `フリコミ ゴウセイワケル${RUN}`)!;
    expect(booked.state).toBe('booked');
    const txs = await Promise.all(booked.booked!.txs.map(async (t) => (await (await editor.get(`/api/books/ledger/tx/${t.id}`)).json()).tx as { kind: string; amountYen: number }));
    expect(txs.map((t) => [t.kind, t.amountYen])).toEqual([
      ['income', INVOICE_YEN],
      ['expense', 440],
    ]);

    // Taken back (both transactions withdrawn, the line open again), then the line set aside.
    await cleanUp(editor, invoice.id, deposit.id);
    const after = (await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=all`)).json()).lines as { id: string; version: number; description: string; state: string }[];
    const open = after.find((l) => l.description === `フリコミ ゴウセイワケル${RUN}`)!;
    expect(open.state).toBe('open');
    expect((await editor.post('/api/books/ledger/statements/exclude', { data: { lines: [{ id: open.id, expectedVersion: open.version }], note: `試験の片付け ${RUN}` } })).ok()).toBe(true);
  } finally {
    await setStatements(editor, prevStatements);
    await editor.dispose();
  }
});
