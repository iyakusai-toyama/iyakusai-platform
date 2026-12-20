import type { APIRequestContext, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 口座 › 銀行の明細 A-2b (2026-12-12): how many presses a statement just imported over the past takes, most of its lines
// being transactions the book already has (並走中): 100 lines of this run — 90 of a transaction of the same day and
// amount, 5 a day off, 5 with nothing — and まとめて照合. Then a line of 入金確認's invoice and one of an approved claim,
// each with its candidate and its one press. The single-entry book (版 '2'), 明細から記帳 (statements) switched on for
// this file and off again after it. The books are not reset between the specs of a worker: the lines are this run's own
// (RUN), dated in October of the books' year (books-year.ts). Every name and number is synthetic.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';

/** The days of this run's lines, in the books' year: set before the tests. */
let { day, slash } = daysOf(2026);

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
  ({ day, slash } = daysOf(await bookYear(ctx)));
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

async function shot(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

async function accountsOf(editor: APIRequestContext) {
  const settings = await (await editor.get('/api/books/settings')).json();
  return (name: string) => (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === name && a.sub === '')!.id;
}

async function importRows(editor: APIRequestContext, bank: string, rows: [date: string, description: string, deposit: string, withdrawal: string][]) {
  // Balances of their own: the comparison is 残高照合's, not this file's.
  let balance = 300_000;
  const cells = rows.map(([date, description, deposit, withdrawal], i) => {
    balance += deposit ? Number(deposit) : -Number(withdrawal);
    return { line: i + 2, date, description, deposit, withdrawal, balance: String(balance) };
  });
  const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows: cells } })).json();
  expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows: cells, planToken: preview.planToken } })).ok()).toBe(true);
}

test('PC: 100 lines of the past — 90 matched in 2 presses with まとめて照合, the rest one by one', async ({ page, playwright, baseURL }) => {
  test.setTimeout(240_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const idOf = await accountsOf(editor);
  const bank = idOf('普通預金');
  // The book has 95 of the transactions already (as from 弥生): 90 on the line's day, 5 a day before it.
  const rows: [string, string, string, string][] = [];
  for (let i = 0; i < 100; i += 1) {
    const md = `10-${String((i % 28) + 2).padStart(2, '0')}`;
    // Modest amounts no other spec uses (1,001〜1,298 円, about 115,000 円 in all): the books are shared with the specs
    // after this one in the worker, and a common small amount would meet another spec's transaction a day off.
    const amountYen = 1_001 + i * 3;
    rows.push([slash(md), `ｺﾞｳｾｲ${i}${RUN}`, '', String(amountYen)]);
    if (i >= 95) continue;
    const date = i < 90 ? day(md) : day(`10-${String((i % 28) + 1).padStart(2, '0')}`);
    const made = await editor.post('/api/books/ledger/tx', {
      data: { clientToken: `settle-e2e-${RUN}-${String(i).padStart(4, '0')}`, tx: { kind: 'expense', date, accrualDate: null, amountYen, accountId: bank, toAccountId: null, categoryId: idOf('消耗品費'), toCategoryId: null, counterparty: `合成商店${RUN}`, memo: '手入力', department: '' } },
    });
    expect(made.status()).toBe(201);
  }
  await importRows(editor, bank, rows);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-accounts').click();
  const mine = page.getByTestId('stmt-row').filter({ hasText: RUN });
  await expect(mine).toHaveCount(100);

  // The presses, counted.
  let presses = 0;
  const press = async (target: ReturnType<Page['getByTestId']>) => {
    presses += 1;
    await target.click();
  };
  await press(page.getByTestId('stmt-check-all'));
  await expect(page.getByTestId('stmt-bulk-match')).toContainText('まとめて結び付ける（');
  await shot(page, 'a2b-e2e-pc-1-bulk');
  await press(page.getByTestId('stmt-bulk-match'));
  await expect(page.getByTestId('stmt-notice')).toContainText('件を帳簿の取引と結び付けました');
  expect(presses).toBe(2);
  const lines = await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=all`)).json();
  const ofRun = (lines.lines as { description: string; state: string }[]).filter((l) => l.description.endsWith(RUN));
  expect(ofRun.filter((l) => l.state === 'booked')).toHaveLength(90);
  // The 5 a day off are left for a person, one press each (their row says 1 日違い); the 5 with nothing are opened.
  await expect(mine).toHaveCount(10);
  const dayOff = mine.filter({ hasText: '1 日違い' });
  await expect(dayOff).toHaveCount(5);
  await press(dayOff.first().getByTestId('stmt-row-match'));
  await expect(page.getByTestId('stmt-notice')).toContainText('と結び付けました');
  expect(presses).toBe(3);
  await expect(mine.filter({ has: page.getByTestId('stmt-row-open') })).toHaveCount(5);
  await editor.dispose();
});

test('PC: a line of an invoice and a line of an approved claim, each confirmed or paid back in one press', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const member = await as(playwright, baseURL!, 'u-editor-a');
  const idOf = await accountsOf(editor);
  const bank = idOf('普通預金');
  // An approved claim of a member (paid back by 会計の確定, not by its claimant).
  const filed = await member.post('/api/books/claims', { data: { clientToken: `settle-e2e-claim-${RUN}`, claim: { spentOn: day('10-01'), amountYen: 2_468, payee: `合成商店${RUN}`, purpose: '合成の買い物', department: '', accountId: null, preapproval: '' } } });
  expect(filed.status()).toBe(201);
  const claim = (await filed.json()).claim as { id: string; version: number };
  expect((await editor.post(`/api/books/claims/${claim.id}/approve`, { data: { expectedVersion: claim.version, accountId: idOf('消耗品費') } })).ok()).toBe(true);
  // An invoice of this run's own (入金確認), for an organization of the demo: the demo's invoices stay as they are for
  // the specs after this one.
  const overview = await (await editor.get('/api/payments/overview')).json();
  const org = (overview.unpaid as { orgId: string }[])[0] ?? (overview.paid as { orgId: string }[])[0];
  const made = await editor.post('/api/payments/invoices', {
    data: { clientToken: `settle-e2e-invoice-${RUN}`, allowAnother: true, invoice: { orgId: org!.orgId, number: '', amountYen: 3_579, issuedOn: day('10-01'), dueOn: day('10-31'), payerKana: 'ｺﾞｳｾｲｷｮｳｻﾝ', memo: '合成の請求' } },
  });
  expect(made.status(), await made.text()).toBe(201);
  const invoice = (await made.json()).invoice as { id: string; amountYen: number; number: string };
  // The refund's line is dated today: a refund comes after the approval (settle-sources.ts).
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  const rows: [string, string, string, string][] = [[today.replace(/-/g, '/'), `ﾌﾘｺﾐ ｺﾞｳｾｲﾀﾛｳ${RUN}`, '', '2468']];
  rows.push([slash('10-30'), `ﾌﾘｺﾐ ｺﾞｳｾｲｷｮｳｻﾝ${RUN}`, String(invoice.amountYen), '']);
  await importRows(editor, bank, rows);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-accounts').click();
  const refund = page.getByTestId('stmt-row').filter({ hasText: `ゴウセイタロウ${RUN}` });
  await expect(refund).toContainText('の返金');
  await expect(page.getByTestId('stmt-row').filter({ hasText: `ゴウセイキョウサン${RUN}` })).toContainText(`請求 ${invoice.number}`);
  await shot(page, 'a2b-e2e-pc-2-candidates');
  // The claim's line opened: its candidate says whose claim, and pays it back.
  await refund.click();
  await expect(page.getByTestId('stmt-pane').getByTestId('stmt-cand-claims')).toBeVisible();
  await shot(page, 'a2b-e2e-pc-3-claims-pane');
  await page.getByTestId('stmt-pane').getByTestId('stmt-cand-claims').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('の返金として結び付け、立替を返金済みにしました');
  expect((await (await editor.get(`/api/books/claims/${claim.id}`)).json()).claim.state).toBe('paid');
  const line = page.getByTestId('stmt-row').filter({ hasText: `ゴウセイキョウサン${RUN}` });
  await line.click();
  const pane = page.getByTestId('stmt-pane');
  const category = pane.getByTestId('stmt-cand-invoice-category');
  if (await category.count()) await category.selectOption({ index: 1 });
  await pane.getByTestId('stmt-cand-invoice').click();
  await expect(page.getByTestId('stmt-notice')).toContainText(`請求 ${invoice.number} の入金として確定し`);
  expect((await (await editor.get(`/api/payments/invoices/${invoice.id}`)).json()).invoice.state).toBe('paid');
  await member.dispose();
  await editor.dispose();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the statement with the new candidates stays read only and fits the width', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'accounts');
    await expect(page.getByTestId('stmt-row').first()).toBeVisible();
    await expect(page.getByTestId('stmt-bulk-match')).toBeHidden();
    await expect(page.getByTestId('stmt-row-match').first()).toBeHidden();
    const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
    await shot(page, 'a2b-e2e-phone-1-list');
  });
});
