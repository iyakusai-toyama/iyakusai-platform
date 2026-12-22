import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// What the bookkeeping test's second run (記帳テスト 再試験 2026-12-20) still found, on the ledger demo (server: 'ledger',
// 版 '2'):
// - C-5: 予算と実績 shows the year's 収支 of each 部局 (as the API counts it), and a 部局 opens 帳簿 narrowed to it
//   (部局なし: to those without one).
// - B-6: a transaction booked to be paid later says 「未払・M/D に払う予定」 (one to come in 「未収・M/D に入る予定」) in 帳簿's
//   table and in the opened one, the table still fits its box at 1280px, and ほかの条件 narrows to those.
// - B-3: 返金待ち says first how many members' claims the person may mark paid back.
// - B-4: 現金（金庫） says a receipt paid back on the spot is put in from 立替精算's 代わりに登録, and opens it with
//   その場で返金した chosen; the button says what it is for.
// The demo's book stays between runs and is shared with the other specs of the port: each run writes its own names and
// amounts, counts nothing exactly (the figures are read from the API), and withdraws what it wrote. 現金（金庫） is
// switched on for its tests and back to what it was after them.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
const later = (days: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const money = (n: number) => (n < 0 ? `−${(-n).toLocaleString('ja-JP')}円` : `${n.toLocaleString('ja-JP')}円`);
/** 1/15, as the badge says it (without the year: the whole day is beside it). */
const shortDay = (day: string) => {
  const [, m, d] = day.split('-');
  return `${Number(m)}/${Number(d)}`;
};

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

async function accountIds(api: APIRequestContext) {
  const accounts = (await (await api.get('/api/books/settings')).json()).accounts as { id: string; name: string; sub: string }[];
  return (name: string) => accounts.find((a) => a.name === name && a.sub === '')!.id;
}

/** A transaction of 手入力 through the API; withdrawn by `withdraw` at the end of the test. */
async function book(api: APIRequestContext, token: string, tx: Record<string, unknown>): Promise<{ id: string; version: number }> {
  const made = await api.post('/api/books/ledger/tx', { data: { clientToken: token, tx } });
  expect(made.status(), await made.text()).toBe(201);
  return (await made.json()).tx as { id: string; version: number };
}

async function withdraw(api: APIRequestContext, t: { id: string; version: number }) {
  expect((await api.post(`/api/books/ledger/tx/${t.id}/void`, { data: { expectedVersion: t.version, reason: '試験で書いた取引を取り消す（合成）' } })).ok()).toBe(true);
}

/** 現金（金庫） switched on for a test (it is off in the demo), and back to what it was after it. */
async function withCash(api: APIRequestContext, run: () => Promise<void>) {
  const f = await (await api.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === 'cash')?.enabled === true;
  const set = async (enabled: boolean) => {
    const now = await (await api.get('/api/books/features')).json();
    expect((await api.put('/api/books/features', { data: { expectedVersion: now.version, key: 'cash', enabled } })).ok()).toBe(true);
  };
  if (!was) await set(true);
  try {
    await run();
  } finally {
    if (!was) await set(false);
  }
}

/** The table's run past its box (0 or less: it fits), or null while the list is shown as cards. */
async function tableOver(page: Page): Promise<number | null> {
  return page.locator('.pay-list').evaluate((list) => {
    const box = list.querySelector('.ledger-tx-scroll');
    if (!box) return null;
    const receipt = box.querySelector('thead th:last-child')!.getBoundingClientRect().right;
    return Math.max(box.scrollWidth - box.clientWidth, Math.round(receipt - box.getBoundingClientRect().right));
  });
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('C-5: 予算と実績 shows the year\'s 収支 of each 部局, and a 部局 opens 帳簿 narrowed to it', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const id = await accountIds(editor);
  const amount = 1_000 + (Date.now() % 8_999);
  const memo = `部局の試験 ${RUN}`;
  const made = await book(editor, `e2e-books-rest-c5-${RUN}`, { kind: 'expense', date: today(), accrualDate: today(), amountYen: amount, accountId: id('現金'), categoryId: id('消耗品費'), counterparty: '合成文具店', memo, department: '広報課' });
  try {
    await openSection(page, 'reports');
    const year = await page.getByTestId('books-year').inputValue();
    const report = (await (await page.request.get(`/api/books/ledger/report?fiscalYear=${year}`)).json()) as {
      surplus: { incomeYen: number; expenseYen: number };
      departments: { department: string; incomeYen: number; expenseYen: number; surplusYen: number }[];
    };
    const table = page.getByTestId('ledger-rep-departments');
    await expect(table).toBeVisible();
    // Every 部局 of the API with its figures, 部局なし last (with 0 too), the year's 収支 in the foot.
    for (const d of report.departments) {
      const row = table.locator(`[data-testid="ledger-rep-department"][data-department="${d.department}"]`);
      await expect(row).toContainText(money(d.incomeYen));
      await expect(row).toContainText(money(d.expenseYen));
    }
    await expect(table.getByTestId('ledger-rep-department').last()).toHaveAttribute('data-department', '');
    await expect(table.getByTestId('ledger-rep-department').last()).toContainText('部局なし');
    await expect(table.locator('tfoot')).toContainText(money(report.surplus.expenseYen));
    expect(report.departments.find((d) => d.department === '広報課')!.expenseYen).toBeGreaterThanOrEqual(amount);
    await expect(page.getByTestId('ledger-rep-departments-note')).toContainText('発生日で数えています');

    // 広報課 opens 帳簿 narrowed to it: the condition shown, the count the server's.
    await table.getByRole('button', { name: '広報課の取引を帳簿で見る' }).click();
    // 閲覧's 帳簿（取引一覧） (2026-12-21): a name of 分析・レポート opens the list to read.
    await expect(page.getByTestId('books-section-ledger-view')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('ledger-tx-department')).toHaveValue('広報課');
    await expect(page.getByTestId('ledger-tx-more')).toHaveText('ほかの条件をしまう');
    const pr = (await (await page.request.get(`/api/books/ledger/tx?fiscalYear=${year}&department=${encodeURIComponent('広報課')}`)).json()) as { total: number };
    await expect(page.getByTestId('ledger-tx-total')).toContainText(`${pr.total} 件（条件で絞っています）`);
    await expect(page.getByTestId('ledger-tx-row').filter({ hasText: memo })).toHaveCount(1);

    // 部局なし opens it narrowed to the transactions without one.
    await openBooksSection(page, 'reports');
    await page.getByTestId('ledger-rep-departments').getByRole('button', { name: '部局なしの取引を帳簿で見る' }).click();
    await expect(page.getByTestId('ledger-tx-department').locator('option:checked')).toHaveText('（部局なし）');
    const none = (await (await page.request.get(`/api/books/ledger/tx?fiscalYear=${year}&noDepartment=1`)).json()) as { total: number };
    await expect(page.getByTestId('ledger-tx-total')).toContainText(`${none.total} 件（条件で絞っています）`);
    await expect(page.getByTestId('ledger-tx-row').filter({ hasText: memo })).toHaveCount(0);
  } finally {
    await withdraw(editor, made);
    await editor.dispose();
  }
});

test('B-6: what is paid or received later says so in 帳簿, and ほかの条件 narrows to it', async ({ page, playwright, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const id = await accountIds(editor);
  const payDay = later(25);
  const inDay = later(3);
  // まだ払っていない (the form's way: 日付 the planned day, 発生日 the day it arose), and money to come in.
  const pay = await book(editor, `e2e-books-rest-b6-pay-${RUN}`, { kind: 'expense', date: payDay, accrualDate: today(), amountYen: 33_000, accountId: id('普通預金'), categoryId: id('消耗品費'), counterparty: '合成印刷株式会社', memo: `後で払う ${RUN}`, department: '広報課' });
  const income = await book(editor, `e2e-books-rest-b6-in-${RUN}`, { kind: 'income', date: inDay, accrualDate: today(), amountYen: 12_000, accountId: id('普通預金'), categoryId: id('協賛金'), counterparty: '合成商事', memo: `後で入る ${RUN}`, department: '渉外課' });
  try {
    await openSection(page, 'ledger');
    await expect(page.getByTestId('ledger-tx-table')).toBeVisible();
    await page.getByTestId('ledger-tx-search').fill(RUN);
    const payRow = page.getByTestId('ledger-tx-row').filter({ hasText: `後で払う ${RUN}` });
    const inRow = page.getByTestId('ledger-tx-row').filter({ hasText: `後で入る ${RUN}` });
    await expect(payRow.getByTestId('ledger-tx-upcoming')).toHaveText(`未払・${shortDay(payDay)} に払う予定`);
    await expect(inRow.getByTestId('ledger-tx-upcoming')).toHaveText(`未収・${shortDay(inDay)} に入る予定`);
    expect(await tableOver(page)).toBeLessThanOrEqual(0);

    // ほかの条件: only those whose 日付 is after today; the count is the server's.
    await page.getByTestId('ledger-tx-search').fill('');
    await page.getByTestId('ledger-tx-more').click();
    await page.getByTestId('ledger-tx-upcoming-only').check();
    const year = await page.getByTestId('books-year').inputValue();
    const listed = (await (await page.request.get(`/api/books/ledger/tx?fiscalYear=${year}&upcoming=1`)).json()) as { total: number; today: string; txs: { date: string; upcoming?: string }[] };
    for (const t of listed.txs) {
      expect(t.date > listed.today).toBe(true);
      expect(t.upcoming).toBeDefined();
    }
    await expect(page.getByTestId('ledger-tx-total')).toContainText(`${listed.total} 件（条件で絞っています）`);
    await expect(payRow).toHaveCount(1);
    await expect(page.getByTestId('ledger-tx-more')).toHaveText('ほかの条件をしまう');
    // The table fits with a row open too; the opened one says the same.
    await payRow.click();
    await expect(page.getByTestId('tx-pane')).toContainText(`未払・${shortDay(payDay)} に払う予定`);
    expect(await tableOver(page)).toBeLessThanOrEqual(0);
  } finally {
    await withdraw(editor, pay);
    await withdraw(editor, income);
    await editor.dispose();
  }
});

test('B-3: 返金待ち says first how many members\' claims one may mark paid back', async ({ page, playwright, baseURL }) => {
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const id = await accountIds(editor);
  const purpose = `合成の色紙 ${RUN}`;
  const filed = await member.post('/api/books/claims', { data: { clientToken: `e2e-books-rest-b3-${RUN}-0001`, claim: { spentOn: today(), amountYen: 770, payee: '合成画材店', purpose, department: '', accountId: null, preapproval: '' } } });
  expect(filed.ok()).toBe(true);
  const claim = (await filed.json()).claim as { id: string; version: number };
  const approved = await editor.post(`/api/books/claims/${claim.id}/approve`, { data: { expectedVersion: claim.version, accountId: id('消耗品費') } });
  expect(approved.ok()).toBe(true);
  await member.dispose();

  await openSection(page, 'claims-review');
  await page.getByRole('button', { name: /^返金待ち/ }).click();
  const year = await page.getByTestId('books-claims').getByTestId('books-year').inputValue();
  // Counted as the list keeps the checkboxes: one's own claims, and those of a member whose 返金先 one saved, are not.
  const overview = (await (await page.request.get(`/api/books/claims?fiscalYear=${year}`)).json()) as { approved: { claimantId: string; mine: boolean }[]; refunds?: Record<string, { setByYou?: boolean }> };
  const groups = new Map<string, { claims: number; blocked: boolean }>();
  for (const c of overview.approved) {
    const g = groups.get(c.claimantId) ?? { claims: 0, blocked: c.mine || overview.refunds?.[c.claimantId]?.setByYou === true };
    g.claims += 1;
    groups.set(c.claimantId, g);
  }
  const free = [...groups.values()].filter((g) => !g.blocked);
  const reach = page.getByTestId('payback-reach');
  await expect(reach).toBeVisible();
  await expect(reach).toContainText(`${free.length} 人分（${free.reduce((s, g) => s + g.claims, 0)} 件）`);
  if (free.length < groups.size) await expect(reach).toContainText('ほかの「会計の確定」の人が返金済みにします');
  else await expect(reach).toContainText('すべてあなたが返金済みにできます');
  // Above the list.
  const reachTop = (await reach.boundingBox())!.y;
  expect(reachTop).toBeLessThan((await page.getByRole('region', { name: '委員Dさんへの返金' }).boundingBox())!.y);

  // Paid back, so that 返金待ち is left as it was.
  expect((await editor.post('/api/books/claims/pay', { data: { paidOn: today(), moneyAccountId: id('現金'), claims: [{ id: claim.id, expectedVersion: (await approved.json()).claim.version }] } })).ok()).toBe(true);
  await editor.dispose();
});

test('B-4: 現金（金庫） sends a receipt paid back on the spot to 代わりに登録, opened with その場で返金した', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await withCash(editor, async () => {
    await openSection(page, 'cash');
    const hint = page.getByTestId('cash-claim-hint');
    await expect(hint).toHaveText('立替のレシートを受け取ってその場で現金で返したときは、立替の確認・返金の［代わりに登録］から記録します（領収書と返した記録が残ります）›');
    await hint.click();
    await expect(page.getByTestId('books-section-claims-review')).toHaveAttribute('aria-current', 'page');
    const form = page.getByTestId('claim-onbehalf-form');
    await expect(form).toBeVisible();
    await expect(form.getByTestId('claim-onbehalf-spot-check')).toBeChecked();
    await expect(form.getByTestId('claim-onbehalf-money').locator('option:checked')).toContainText('現金');
    await expect(form.getByTestId('claim-onbehalf-submit')).toHaveText('登録して返金済みにする');

    // The button says what it is for; opened from it, その場で返金した starts unchosen (the handoff was read once).
    const open = page.getByTestId('claim-onbehalf');
    await expect(open).toContainText('代わりに登録');
    await expect(open).toContainText('手渡しのレシート・その場で返金も');
    await form.getByRole('button', { name: 'キャンセル' }).click();
    await open.click();
    await expect(page.getByTestId('claim-onbehalf-form').getByTestId('claim-onbehalf-spot-check')).not.toBeChecked();
    await page.reload();
    await expect(page.getByTestId('books-claims')).toBeVisible();
    await expect(page.getByTestId('claim-onbehalf-form')).toHaveCount(0);
  });
  await editor.dispose();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the cash hint, the 部局 table and [代わりに登録] stay inside the screen, 44px high', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    await withCash(editor, async () => {
      const sideways = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      await openSection(page, 'cash');
      await expect(page.getByTestId('cash-claim-hint')).toBeVisible();
      expect(await sideways()).toBeLessThanOrEqual(0);
      expect((await page.getByTestId('cash-claim-hint').boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await openBooksSection(page, 'claims-review');
      const open = page.getByTestId('claim-onbehalf');
      await expect(open).toBeVisible();
      expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await sideways()).toBeLessThanOrEqual(0);
      await openBooksSection(page, 'reports');
      await expect(page.getByTestId('ledger-rep-departments').or(page.getByText(/年度の収入・支出はまだありません/))).toBeVisible();
      expect(await sideways()).toBeLessThanOrEqual(0);
    });
    await editor.dispose();
  });
});
