import type { APIRequestContext } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 会計 UI 再構成 v2 (2026-12-18) の統合ワークフロー E2E:
// - 左サイドナビの折りたたみ・再展開と「ホーム」の主 CTA「＋ 取引を記帳」からの記帳フォーム直行
// - 銀行明細での請求・立替返金の消込は一覧から 1 クリック実行せず、右ペインで確認してから確定する
// - 銀行明細の右ペインから振込手数料差額を認めて請求を完済確定＋自動記帳する
// - 請求管理の統合モード（重複 CSV 取り込み・未照合タブ非表示、案内バナー、現金で直接受領＋自動記帳）
// - 帳簿で 1 口座を選んだときの出納帳モードバー表示
// すべて合成データのみで動作する。

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
let { day, slash } = daysOf(2026);
let prevStatements = false;

async function as(
  playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } },
  baseURL: string,
  userId: string,
): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setFeature(ctx: APIRequestContext, key: string, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === key)?.enabled === true;
  if (was !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key, enabled } })).ok()).toBe(true);
  }
  return was;
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  ({ day, slash } = daysOf(await bookYear(ctx)));
  prevStatements = await setFeature(ctx, 'statements', true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await setFeature(ctx, 'statements', prevStatements);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('v2: sidenav collapse, home primary CTA, statement confirmation & shortfall match, integrated invoice cash receipt, and ledger cashbook mode', async ({ page, playwright, baseURL }) => {
  test.setTimeout(90_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');

  // Prepare 2 synthetic invoices and 1 bank deposit short by 440 yen (transfer fee).
  const settings = (await (await editor.get('/api/books/settings')).json()) as { accounts: { id: string; title: string }[] };
  const bankId = settings.accounts.find((a) => a.title === '普通預金')!.id;
  const overview = (await (await editor.get('/api/payments/overview')).json()) as {
    unpaid: { orgId: string }[];
    paid: { orgId: string }[];
  };
  const orgId = (overview.unpaid[0] ?? overview.paid[0])!.orgId;

  const invBankRes = await editor.post('/api/payments/invoices', {
    data: {
      clientToken: `v2-inv-bank-${RUN}`,
      allowAnother: true,
      invoice: { orgId, number: '', amountYen: 10_000, issuedOn: day('10-05'), dueOn: day('10-31'), payerKana: `ｺﾞｳｾｲﾌﾘｺﾐ${RUN}`, memo: `v2 銀行消込テスト ${RUN}` },
    },
  });
  expect(invBankRes.status(), await invBankRes.text()).toBe(201);
  const invBank = ((await invBankRes.json()) as { invoice: { id: string; number: string } }).invoice;

  const invCashRes = await editor.post('/api/payments/invoices', {
    data: {
      clientToken: `v2-inv-cash-${RUN}`,
      allowAnother: true,
      invoice: { orgId, number: '', amountYen: 4_500, issuedOn: day('10-06'), dueOn: day('10-31'), payerKana: `ｺﾞｳｾｲｹﾞﾝｷﾝ${RUN}`, memo: `v2 現金受領テスト ${RUN}` },
    },
  });
  expect(invCashRes.status(), await invCashRes.text()).toBe(201);
  const invCash = ((await invCashRes.json()) as { invoice: { id: string; number: string } }).invoice;

  // Import bank statement line of 9,560 yen (short by 440 yen fee).
  const rows = [{ line: 2, date: slash('10-15'), description: `ﾌﾘｺﾐ ｺﾞｳｾｲﾌﾘｺﾐ${RUN}`, deposit: '9560', withdrawal: '', balance: '' }];
  const preview = (await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bankId, dryRun: true, rows } })).json()) as { planToken: string };
  expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bankId, dryRun: false, rows, planToken: preview.planToken } })).ok()).toBe(true);

  await page.setViewportSize({ width: 1280, height: 860 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');

  // 1. Sidenav collapse & re-open.
  await expect(page.getByTestId('books-sidenav')).toBeVisible();
  await page.getByTestId('books-sidenav-collapse').click();
  await expect(page.getByTestId('books-sidenav')).toHaveCount(0);
  await expect(page.getByTestId('books-mobile-bar')).toBeVisible();
  await page.getByTestId('books-mobile-menu-open').click();
  await expect(page.getByTestId('books-sidenav')).toBeVisible();

  // 2. Home primary CTA "＋ 取引を記帳" opens ledger with entry form open.
  await page.getByTestId('books-home-new-tx').click();
  await expect(page.getByTestId('ledger-tx')).toBeVisible();
  await expect(page.getByTestId('tx-form')).toBeVisible();

  // 3. Ledger cashbook mode bar when filtered to 1 account.
  await page.getByTestId('ledger-tx-account').selectOption(bankId);
  await expect(page.getByTestId('ledger-tx-cashbook-bar')).toBeVisible();
  await expect(page.getByTestId('ledger-tx-cashbook-bar')).toContainText('出納帳モード');

  // 4. Bank statements: match shortfall invoice from detail pane (confirmation required, not 1-click).
  await openBooksSection(page, 'accounts');
  const stmtRow = page.getByTestId('stmt-row').filter({ hasText: `ゴウセイフリコミ${RUN}` });
  await expect(stmtRow).toBeVisible();
  await expect(stmtRow.getByTestId('stmt-row-match')).toHaveCount(0);
  await stmtRow.click();
  const pane = page.getByTestId('stmt-pane');
  await expect(pane).toBeVisible();
  await pane.getByTestId('stmt-flex-invoice-select').selectOption(invBank.id);
  await expect(pane.getByTestId('stmt-flex-invoice-mode')).toHaveValue('short');
  await pane.getByTestId('stmt-flex-short-note').fill(`振込手数料440円差引 ${RUN}`);
  await pane.getByTestId('stmt-flex-invoice-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText(`請求 ${invBank.number} の入金として結び付け、`);
  expect(((await (await editor.get(`/api/payments/invoices/${invBank.id}`)).json()) as { invoice: { state: string } }).invoice.state).toBe('paid');

  // 5. Integrated 請求管理: duplicate CSV import & unmatched tab hidden; direct cash receipt works end-to-end.
  await openBooksSection(page, 'payments');
  await expect(page.getByTestId('accounting')).toBeVisible();
  await expect(page.getByTestId('accounting-import')).toHaveCount(0);
  await expect(page.getByTestId('accounting-tab-unmatched')).toHaveCount(0);
  await page.getByRole('button', { name: new RegExp(invCash.number) }).click();
  await expect(page.getByTestId('invoice-integrated-settle')).toBeVisible();
  await page.getByTestId('invoice-cash-toggle').click();
  await page.getByTestId('invoice-cash-memo').fill(`窓口現金受領 ${RUN}`);
  await page.getByTestId('invoice-cash-submit').click();
  await expect(page.getByRole('status').filter({ hasText: `請求 ${invCash.number} を現金で受領し` })).toBeVisible();
  expect(((await (await editor.get(`/api/payments/invoices/${invCash.id}`)).json()) as { invoice: { state: string } }).invoice.state).toBe('paid');

  await editor.dispose();
});
