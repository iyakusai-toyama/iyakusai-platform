import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// What the bookkeeping test of 2026-12-19 (記帳テストの指摘 v1) found in レポート and 帳簿, on the ledger demo
// (server: 'ledger', 版 '2', 2026-12-20):
// - H3: 帳簿's table does not run past its box at 1280px and 1024px — with nothing open, one account chosen, a row open,
//   the entry form open — even with a long 相手先 and 摘要 (the layout narrows: full → compact → the cards).
// - K7: 未収・未払 lists 請求管理's invoices not paid yet, and a row opens the invoice in 請求管理.
// - N9: 予算と実績 shows the months of the year; 帳簿's ほかの条件 has a period of 日付, its totals the period's.
// - U3: a transaction of another screen links to it; 記帳を取り消す says the reason is missing instead of not pressing.
// The demo's book stays between runs and is shared with the other specs of the port: each run writes its own names
// and amounts, counts nothing exactly, and withdraws what it wrote when it can.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const money = (n: number) => (n < 0 ? `−${(-n).toLocaleString('ja-JP')}円` : `${n.toLocaleString('ja-JP')}円`);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function openSection(page: Page, key: string, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await openBooksSection(page, key);
}

/** The table's run past its box (0 or less: it fits), or null while the list is shown as cards. */
async function tableOver(page: Page): Promise<number | null> {
  return page.locator('.pay-list').evaluate((list) => {
    const box = list.querySelector('.ledger-tx-scroll');
    if (!box) return null;
    const receipt = box.querySelector('thead th:last-child')!.getBoundingClientRect().right;
    // The scroll of the box, and the last column's right edge against the box's (a part of a pixel is a rounding).
    return Math.max(box.scrollWidth - box.clientWidth, Math.round(receipt - box.getBoundingClientRect().right));
  });
}

async function pageOver(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('H3: 帳簿\'s table fits its box at 1280px and 1024px, with a long 相手先 and 摘要, whatever is open', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const accounts = (await (await editor.get('/api/books/settings')).json()).accounts as { id: string; name: string; sub: string }[];
  const id = (name: string) => accounts.find((a) => a.name === name && a.sub === '')!.id;
  // The longest words a row is likely to carry: a company with its branch, and a pasted reference without a break.
  const counterparty = `合成の長い名前の取引先株式会社 富山中央支店 営業第二部 ${RUN}`;
  const memo = `合成の摘要（とても長い説明）振込依頼書番号ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ${RUN}`;
  const made = await editor.post('/api/books/ledger/tx', {
    data: { clientToken: `e2e-books-fix-h3-${RUN}`, tx: { kind: 'expense', date: today(), accrualDate: today(), amountYen: 1_234_567, accountId: id('普通預金'), categoryId: id('消耗品費'), counterparty, memo, department: '当日運営課' } },
  });
  expect(made.ok()).toBe(true);
  const tx = (await made.json()).tx as { id: string; version: number };

  for (const width of [1280, 1024]) {
    await page.setViewportSize({ width, height: 800 });
    await openSection(page, 'ledger');
    const table = page.getByTestId('ledger-tx-table');
    await expect(table).toBeVisible();
    await expect(page.getByTestId('ledger-tx-row').filter({ hasText: RUN }).first()).toBeVisible();
    // Nothing open: a table (at 1280px the one with 口座 and 科目 as columns), the number under the date.
    if (width === 1280) await expect(table.getByRole('columnheader', { name: '口座' })).toBeVisible();
    expect(await tableOver(page), `${width}: nothing open`).toBeLessThanOrEqual(0);
    expect(await pageOver(page), `${width}: the page`).toBeLessThanOrEqual(0);

    await page.getByTestId('ledger-tx-account').selectOption({ label: '普通預金' });
    await expect(page.getByTestId('ledger-tx-table').getByRole('columnheader', { name: '残高' })).toBeVisible();
    expect(await tableOver(page), `${width}: one account`).toBeLessThanOrEqual(0);

    await page.getByTestId('ledger-tx-row').filter({ hasText: RUN }).first().click();
    await expect(page.getByTestId('tx-pane')).toBeVisible();
    const open = await tableOver(page);
    if (open !== null) expect(open, `${width}: a row open with one account`).toBeLessThanOrEqual(0);
    await page.getByTestId('ledger-tx-account').selectOption({ label: 'すべて' });
    await expect(page.getByTestId('tx-pane')).toBeVisible();
    const openAll = await tableOver(page);
    if (openAll !== null) expect(openAll, `${width}: a row open`).toBeLessThanOrEqual(0);
    // At 1280px a row open still leaves room for the table (compact: 口座・科目 under 摘要).
    if (width === 1280) {
      expect(openAll).not.toBeNull();
      await expect(page.getByTestId('ledger-tx-table').getByRole('columnheader', { name: '口座' })).toHaveCount(0);
      await expect(page.getByTestId('ledger-tx-row').filter({ hasText: RUN }).first()).toContainText('普通預金 → 消耗品費');
    }

    await page.getByTestId('ledger-tx-new').click();
    await expect(page.getByTestId('tx-form')).toBeVisible();
    const form = await tableOver(page);
    if (form !== null) expect(form, `${width}: the form open`).toBeLessThanOrEqual(0);
    // Shown as cards, the list still says what it adds up to.
    if (form === null) await expect(page.getByTestId('ledger-tx-total')).toContainText('入金');
    expect(await pageOver(page), `${width}: the page with the form`).toBeLessThanOrEqual(0);
  }

  expect((await editor.post(`/api/books/ledger/tx/${tx.id}/void`, { data: { expectedVersion: tx.version, reason: '表の幅の試験で記帳した（合成）' } })).ok()).toBe(true);
  await editor.dispose();
});

test('K7: 未収・未払 lists the invoices not paid yet, and a row opens the invoice in 請求管理', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const year = (await (await editor.get('/api/books/me')).json()).fiscalYear as number;
  const amount = 10_000 + (Date.now() % 89_999);
  const name = `合成協賛 未収 ${RUN}`;
  const org = await editor.post('/api/organizations', { data: { kind: 'sponsor', fiscalYear: year, name, department: '渉外課', ownerId: null, contactId: null, status: '請求済み', amountYen: amount, content: '', nextAction: '', nextDue: null, notes: '' } });
  expect(org.ok()).toBe(true);
  const orgId = (await org.json()).org.id as string;
  const inv = await editor.post('/api/payments/invoices', { data: { clientToken: `e2e-books-fix-k7-${RUN}`, invoice: { orgId, number: '', amountYen: amount, issuedOn: `${year}-06-01`, dueOn: `${year}-12-31`, payerKana: 'ゴウセイミシユウ', memo: '' } } });
  expect(inv.ok()).toBe(true);
  const invoice = (await inv.json()).invoice as { id: string; number: string };
  const items = (await (await editor.get(`/api/books/ledger/open-items?fiscalYear=${year}`)).json()) as { invoices: { totalYen: number; rows: { invoiceId: string }[] } };
  expect(items.invoices.rows.some((r) => r.invoiceId === invoice.id)).toBe(true);
  await editor.dispose();

  await openSection(page, 'reports');
  await page.getByTestId('ledger-rep-view-open').click();
  const section = page.getByTestId('ledger-rep-open-invoices');
  await expect(section.getByRole('heading', { level: 3 })).toHaveText(`請求管理の未入金の請求（${year}年度・${items.invoices.rows.length} 件・${money(items.invoices.totalYen)}）`);
  await expect(section).toContainText('貸借対照表には入れていません');
  const row = section.getByTestId('ledger-rep-invoice-row').filter({ hasText: name });
  await expect(row).toContainText(`請求 ${invoice.number}`);
  await expect(row).toContainText(money(amount));

  await row.getByTestId('ledger-rep-invoice-open').click();
  const pane = page.getByTestId('accounting-invoice');
  await expect(pane).toBeVisible();
  await expect(pane).toContainText(invoice.number);
  await expect(pane).toContainText(name);
  // Read once: 請求管理 opened again from its tab opens no invoice by itself.
  await openBooksSection(page, 'reports');
  await openBooksSection(page, 'payments');
  await expect(page.getByTestId('accounting-invoice')).toHaveCount(0);
});

test('N9: 予算と実績 shows the year\'s months; 帳簿 is narrowed to a period of 日付 with its totals', async ({ page }) => {
  await openSection(page, 'reports');
  const year = await page.getByTestId('books-year').inputValue();
  const report = (await (await page.request.get(`/api/books/ledger/report?fiscalYear=${year}`)).json()) as { today: string; surplus: { incomeYen: number; expenseYen: number }; months: { month: string; from: string; incomeYen: number; expenseYen: number }[] };
  const months = page.getByTestId('ledger-rep-months');
  await expect(months).toBeVisible();
  const shown = report.months.filter((m) => m.from <= report.today || m.incomeYen !== 0 || m.expenseYen !== 0);
  await expect(months.getByTestId('ledger-rep-month')).toHaveCount(shown.length);
  for (const m of shown) {
    const line = months.locator(`[data-month="${m.month}"]`);
    await expect(line).toContainText(money(m.incomeYen));
    await expect(line).toContainText(money(m.expenseYen));
  }
  await expect(months.locator('tfoot')).toContainText(money(report.surplus.expenseYen));

  // 帳簿: the period of a month under ほかの条件; the button counts it; the totals are the server's for the same days.
  await openBooksSection(page, 'ledger');
  await expect(page.getByTestId('ledger-tx-table')).toBeVisible();
  await page.getByTestId('ledger-tx-more').click();
  const month = shown.find((m) => m.expenseYen !== 0) ?? shown[0]!;
  const from = month.from;
  const to = `${month.month}-28`;
  await page.getByTestId('ledger-tx-from').fill(from);
  await page.getByTestId('ledger-tx-to').fill(to);
  await expect(page.getByTestId('ledger-tx-period-note')).toContainText(`${from}から${to}まで`);
  const list = (await (await page.request.get(`/api/books/ledger/tx?fiscalYear=${year}&from=${from}&to=${to}`)).json()) as { total: number; totals: { inYen: number; outYen: number }; txs: { date: string }[] };
  for (const t of list.txs) expect(t.date >= from && t.date <= to).toBe(true);
  await expect(page.getByTestId('ledger-tx-total')).toContainText(`${list.total} 件（条件で絞っています）`);
  if (list.total > 0) {
    await expect(page.getByTestId('ledger-tx-total-in')).toHaveText(money(list.totals.inYen));
    await expect(page.getByTestId('ledger-tx-total-out')).toHaveText(money(list.totals.outYen));
  }
  // A start after the end moves the end with it (the period stays in order).
  await page.getByTestId('ledger-tx-from').fill(`${month.month}-27`);
  await page.getByTestId('ledger-tx-to').fill(`${month.month}-20`);
  await expect(page.getByTestId('ledger-tx-from')).toHaveValue(`${month.month}-20`);
  await page.getByTestId('ledger-tx-more').click();
  await expect(page.getByTestId('ledger-tx-more')).toHaveText('ほかの条件（1）');
  await page.getByTestId('ledger-tx-clear').click();
  await expect(page.getByTestId('ledger-tx-period-note')).toHaveCount(0);
});

test('U3: a transaction of 立替精算 links to its screen; 記帳を取り消す asks for the reason', async ({ page, playwright, baseURL }) => {
  const member = await as(playwright, baseURL!, 'u-editor-a');
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const accounts = (await (await editor.get('/api/books/settings')).json()).accounts as { id: string; name: string; sub: string }[];
  const id = (name: string) => accounts.find((a) => a.name === name && a.sub === '')!.id;
  const purpose = `合成の画鋲 ${RUN}`;
  const filed = await member.post('/api/books/claims', { data: { clientToken: `e2e-books-fix-u3-${RUN}-claim`, claim: { spentOn: today(), amountYen: 330, payee: '合成文具', purpose, department: '', accountId: null, preapproval: '' } } });
  expect(filed.ok()).toBe(true);
  const claim = (await filed.json()).claim as { id: string; version: number };
  const approved = await editor.post(`/api/books/claims/${claim.id}/approve`, { data: { expectedVersion: claim.version, accountId: id('消耗品費') } });
  expect(approved.ok()).toBe(true);
  expect((await editor.post('/api/books/claims/pay', { data: { paidOn: today(), moneyAccountId: id('現金'), claims: [{ id: claim.id, expectedVersion: (await approved.json()).claim.version }] } })).ok()).toBe(true);

  // A deposit of an invoice, booked from 未記帳の入金.
  const year = (await (await editor.get('/api/books/me')).json()).fiscalYear as number;
  const amount = 20_000 + (Date.now() % 79_999);
  const name = `合成協賛 取消 ${RUN}`;
  const org = await editor.post('/api/organizations', { data: { kind: 'sponsor', fiscalYear: year, name, department: '渉外課', ownerId: null, contactId: null, status: '請求済み', amountYen: amount, content: '', nextAction: '', nextDue: null, notes: '' } });
  const orgId = (await org.json()).org.id as string;
  const inv = await editor.post('/api/payments/invoices', { data: { clientToken: `e2e-books-fix-u3-inv-${RUN}`, invoice: { orgId, number: '', amountYen: amount, issuedOn: `${year}-06-01`, dueOn: `${year}-06-30`, payerKana: 'ゴウセイトリケシ', memo: '' } } });
  const invoice = (await inv.json()).invoice as { id: string; version: number };
  const rows = [{ line: 2, date: `${year}/06/12`, description: `ﾌﾘｺﾐ ｺﾞｳｾｲﾄﾘｹｼ ${RUN}`, deposit: amount.toLocaleString('en-US'), withdrawal: '', balance: '9,999,999' }];
  const dry = await (await editor.post('/api/payments/statements/import', { data: { dryRun: true, rows } })).json();
  expect((await editor.post('/api/payments/statements/import', { data: { dryRun: false, label: `合成の明細 ${RUN}`, rows, planToken: dry.planToken } })).ok()).toBe(true);
  const detail = await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json();
  const deposit = (detail.candidates as { deposit: { id: string; amountYen: number; description: string } }[]).find((c) => c.deposit.description.includes(RUN))!.deposit;
  expect((await editor.post(`/api/payments/invoices/${invoice.id}/confirm`, { data: { expectedVersion: detail.invoice.version, depositIds: [deposit.id] } })).ok()).toBe(true);
  expect((await editor.post('/api/books/ledger/deposits/book', { data: { items: [{ depositId: deposit.id, moneyAccountId: id('普通預金'), accountId: id('協賛金') }] } })).ok()).toBe(true);
  await member.dispose();
  await editor.dispose();

  // 帳簿: the transaction of 立替精算 says where it is changed, with the way there.
  await openSection(page, 'ledger');
  await page.getByTestId('ledger-tx-row').filter({ hasText: purpose }).first().click();
  const pane = page.getByTestId('tx-pane');
  await expect(pane.locator('#tx-blocked')).toContainText('「立替の確認・返金」の画面');
  await pane.getByTestId('tx-elsewhere-claims-review').click();
  await expect(page.getByTestId('books-section-claims-review')).toHaveAttribute('aria-current', 'page');
  // The one booked from the deposit links to 未記帳の入金 and 請求管理.
  await openBooksSection(page, 'ledger');
  await page.getByTestId('ledger-tx-row').filter({ hasText: name }).first().click();
  await expect(page.getByTestId('tx-pane').locator('#tx-blocked')).toContainText('未記帳の入金（移行回収）');
  await expect(page.getByTestId('tx-pane').getByTestId('tx-elsewhere-payments')).toBeVisible();
  await page.getByTestId('tx-pane').getByTestId('tx-elsewhere-deposits').click();

  // 未記帳の入金: 記帳を取り消す can be pressed with no reason and asks for one at the field.
  const deposits = page.getByTestId('deposits-pane');
  await expect(deposits).toBeVisible();
  await deposits.locator('summary', { hasText: '帳簿に登録した入金' }).click();
  const booked = deposits.locator('li', { hasText: name });
  await booked.getByTestId('deposits-unbook-open').click();
  await expect(booked.getByTestId('deposits-unbook-reason')).toHaveAttribute('placeholder', /^例：/);
  await booked.getByTestId('deposits-unbook').click();
  await expect(booked.getByRole('alert')).toHaveText('取り消す理由を書いてください。');
  await expect(booked.getByTestId('deposits-unbook-reason')).toHaveAttribute('aria-invalid', 'true');
  await booked.getByTestId('deposits-unbook-reason').fill('試験で記帳を取り消す（合成）');
  await booked.getByTestId('deposits-unbook').click();
  await expect(page.getByRole('status').filter({ hasText: '記帳する入金」に戻しました' })).toBeVisible();
});
