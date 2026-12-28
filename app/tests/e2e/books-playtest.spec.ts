import type { APIRequestContext, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// What the people who played 会計の練習場 wrote (2026-12-28), on a laptop (1366×768):
// - an amount shows a comma every three digits while it is typed, and one too large says the limit;
// - a refused form brings its first error into view, with the field to correct focused;
// - まだ払っていない: 清算済にする on the opened transaction and on 未収・未払 puts the day it was paid;
// - a statement file is read as soon as it is chosen, with 取り込む beside the counts;
// - a line whose candidates are wrong can be tied to any transaction of the account;
// - the home says which money of days to come is not in the balances; 差し戻す says where the claimant reads the reason.
// The single-entry book (版 '2'); the account and lines are this run's own. Synthetic only.

test.use({ server: 'ledger', viewport: { width: 1366, height: 768 } });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';
let { day, slash } = daysOf(2026);
let statementsWas = false;

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setStatements(ctx: APIRequestContext, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string }) => x.key === 'statements')?.enabled === true;
  if (was !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'statements', enabled } })).ok()).toBe(true);
  return was;
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  ({ day, slash } = daysOf(await bookYear(ctx)));
  statementsWas = await setStatements(ctx, true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await setStatements(ctx, statementsWas);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

type Account = { id: string; name: string; sub: string; title: string; kind: string; group: string; taxClass: string; version: number };
const accounts = async (editor: APIRequestContext) => (await (await editor.get('/api/books/settings')).json()).accounts as Account[];
const idOf = (all: Account[], name: string) => all.find((a) => a.name === name && a.sub === '')!.id;
const todayIn = () => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);
const daysFromNow = (n: number) => new Date(Date.now() + 9 * 3_600_000 + n * 86_400_000).toISOString().slice(0, 10);

let seq = 0;
async function make(editor: APIRequestContext, over: object): Promise<{ id: string; number: string }> {
  seq += 1;
  const made = await editor.post('/api/books/ledger/tx', {
    data: { clientToken: `playtest-tx-${RUN}-${seq}`, tx: { kind: 'expense', accrualDate: null, toAccountId: null, toCategoryId: null, counterparty: '', memo: '', department: '', ...over } },
  });
  expect(made.status(), await made.text()).toBe(201);
  return (await made.json()).tx;
}
const txOf = async (editor: APIRequestContext, id: string) => (await (await editor.get(`/api/books/ledger/tx/${id}`)).json()).tx as { date: string; accountId: string; accrualDate: string };

const newTx = async (page: Page) => {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-home-new-tx').click();
  await expect(page.getByTestId('tx-form')).toBeVisible();
};

test('記帳: commas while typing, the limit in words, and the first error brought into view with its field', async ({ page }) => {
  await newTx(page);
  const form = page.getByTestId('tx-form');
  const amount = form.getByTestId('tx-amount');
  await amount.pressSequentially('1234567');
  await expect(amount).toHaveValue('1,234,567');
  // In the middle: the caret stays after the same digit.
  await amount.press('Home');
  await amount.press('ArrowRight');
  await amount.pressSequentially('9');
  await expect(amount).toHaveValue('19,234,567');
  expect(await amount.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(2);
  // Backspace on a comma takes the digit before it.
  await amount.press('ArrowRight');
  await amount.press('Backspace');
  await expect(amount).toHaveValue('1,234,567');

  // Too large: the words say the limit. The submit is at the form's end, its error above: both seen after the press.
  await amount.fill('1000000000');
  await expect(amount).toHaveValue('1,000,000,000');
  const submit = form.getByTestId('tx-submit');
  await submit.scrollIntoViewIfNeeded();
  await submit.click();
  const alert = page.getByRole('alert').first();
  await expect(alert).toBeInViewport();
  await expect(page.locator('[aria-invalid="true"]').first()).toBeFocused();
  await page.screenshot({ path: `${SHOTS}/playtest-1-error.png` });
  await expect(form).toContainText('999,999,999 円まで');
});

test('後で払う: 清算済にする on the opened transaction and on 未収・未払', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const all = await accounts(editor);
  const over = { date: daysFromNow(10), accrualDate: todayIn(), amountYen: 33_000, accountId: idOf(all, '普通預金'), categoryId: idOf(all, '消耗品費') };
  const a = await make(editor, { ...over, counterparty: `合成印刷A${RUN}`, memo: '後で払う' });
  const b = await make(editor, { ...over, counterparty: `合成印刷B${RUN}`, memo: '後で払う' });

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'ledger');
  await page.getByText(`合成印刷A${RUN}`).first().click();
  const pane = page.locator('.ledger-tx-pane');
  await expect(pane).toContainText(a.number);
  await pane.getByTestId('tx-settle').click();
  const form = page.getByTestId('tx-settle-form');
  await expect(form.getByTestId('tx-settle-date')).toBeFocused();
  await expect(form.getByTestId('tx-settle-date')).toHaveValue(todayIn());
  await expect(form.getByTestId('tx-settle-account')).toHaveValue(over.accountId);
  // Esc closes the form only; opened again, it is settled.
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(pane).toBeVisible();
  await pane.getByTestId('tx-settle').click();
  await page.screenshot({ path: `${SHOTS}/playtest-2-settle.png` });
  await form.getByTestId('tx-settle-confirm').click();
  await expect(page.getByRole('status').filter({ hasText: '清算済にしました' })).toBeVisible();
  await expect(page.getByTestId('tx-settle')).toHaveCount(0);
  expect(await txOf(editor, a.id)).toMatchObject({ date: todayIn(), accrualDate: todayIn() });

  // The other from the list of what is owed, from cash instead.
  await openBooksSection(page, 'open-items');
  const row = page.getByTestId('ledger-rep-open-row').filter({ hasText: `合成印刷B${RUN}` });
  await expect(row).toContainText('払う予定の日');
  await row.getByTestId('ledger-rep-settle').click();
  await form.getByTestId('tx-settle-account').selectOption(idOf(all, '現金'));
  await page.screenshot({ path: `${SHOTS}/playtest-3-open-items.png` });
  await form.getByTestId('tx-settle-confirm').click();
  await expect(page.getByTestId('ledger-rep-open-notice')).toContainText('清算済にしました');
  await expect(row).toHaveCount(0);
  expect(await txOf(editor, b.id)).toMatchObject({ date: todayIn(), accountId: idOf(all, '現金') });
  await editor.dispose();
});

test('口座: read as soon as the file is chosen, and tied to a transaction that is no candidate', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const all = await accounts(editor);
  const base = all.find((a) => a.name === '普通預金' && a.sub === '')!;
  const sub = `合成検証銀行${RUN}`;
  const input = { name: '普通預金', sub, kind: base.kind, group: base.group, money: true, label: '', taxClass: base.taxClass, active: true };
  const bank = (await (await editor.post('/api/books/accounts', { data: { account: input } })).json()).account as Account;
  try {
    const far = await make(editor, { date: day('11-02'), amountYen: 6_600, accountId: bank.id, categoryId: idOf(all, '消耗品費'), counterparty: `遠い日の店${RUN}` });
    await make(editor, { date: day('11-20'), amountYen: 5_000, accountId: bank.id, categoryId: idOf(all, '消耗品費'), counterparty: `金額の違う店${RUN}` });
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'accounts');
    const pick = page.getByTestId('money-accounts-pick').filter({ hasText: sub });
    await pick.click();
    await expect(pick).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('stmt-import-open').click();
    const csv = [['日付', '摘要', '入金', '出金', '残高'], [slash('11-21'), `ｺﾞｳｾｲ${RUN}`, '', '6600', '93400']].map((r) => r.join(',')).join('\r\n');
    await page.getByTestId('stmt-import-file').setInputFiles({ name: `playtest-${RUN}.csv`, mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf8') });
    // Nothing pressed: the counts, and 取り込む in view beside them.
    await expect(page.getByTestId('stmt-plan-counts')).toContainText('新しい行 1 件');
    await expect(page.getByTestId('stmt-import-commit')).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: `${SHOTS}/playtest-4-import.png` });
    await page.getByTestId('stmt-import-commit').click();

    const row = page.getByTestId('stmt-row').filter({ hasText: `ゴウセイ${RUN}` });
    await row.getByTestId('stmt-row-open').click();
    const pane = page.getByTestId('stmt-pane');
    await pane.getByTestId('stmt-pane-tab-match').click();
    const untied = pane.getByTestId('stmt-untied');
    await untied.locator('summary').click();
    const txs = untied.getByTestId('stmt-untied-tx');
    await expect(txs).toHaveCount(2);
    await expect(txs.first()).toContainText(far.number);
    await expect(txs.first()).toContainText('19 日前');
    const tie = untied.getByTestId('stmt-untied-match');
    await expect(tie).toBeDisabled();
    await txs.nth(1).getByRole('checkbox').check();
    await expect(untied.getByTestId('stmt-untied-sum')).toContainText('1,600円 違います');
    await expect(tie).toBeDisabled();
    await txs.nth(1).getByRole('checkbox').uncheck();
    await untied.getByTestId('stmt-untied-find').fill('遠い日');
    await expect(txs).toHaveCount(1);
    await txs.first().getByRole('checkbox').check();
    await page.screenshot({ path: `${SHOTS}/playtest-5-untied.png` });
    await tie.click();
    await expect(page.getByTestId('stmt-row')).toHaveCount(0);
    expect((await (await editor.get(`/api/books/ledger/tx/${far.id}`)).json()).link).toMatchObject({ lineDate: day('11-21') });
  } finally {
    const now = (await accounts(editor)).find((a) => a.id === bank.id)!;
    expect((await editor.put(`/api/books/accounts/${bank.id}`, { data: { expectedVersion: now.version, account: { ...input, active: false } } })).ok()).toBe(true);
    await editor.dispose();
  }
});

test('ホーム: a 収入 of a day to come is said beside the balances', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const all = await accounts(editor);
  const year = await bookYear(editor);
  const summary = async () => (await (await editor.get(`/api/books/summary?fiscalYear=${year}`)).json()) as { ahead: { count: number }; to: string };
  const { ahead, to } = await summary();
  const soon = daysFromNow(1);
  test.skip(soon > to, '年度の最後の日には、これからの日付がこの年度に無い');
  await make(editor, { kind: 'income', date: soon, amountYen: 100_000_000, accountId: idOf(all, '普通預金'), categoryId: idOf(all, '学内寄付金'), counterparty: `合成の会${RUN}` });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-home-ahead')).toContainText(`これからの日付の取引 ${ahead.count + 1} 件`);
  await expect(page.getByTestId('books-home-through')).toContainText(`${todayIn()} の時点`);
  await page.screenshot({ path: `${SHOTS}/playtest-6-home.png` });
  // The same said on 分析・レポート, where the day can be changed.
  await openBooksSection(page, 'reports');
  await expect(page.getByTestId('ledger-rep-balances-words')).toContainText('その日が来ると入ります');
  await page.getByTestId('ledger-rep-asof').fill(soon);
  await expect(page.getByTestId('ledger-rep-balances-words')).toContainText('見込み');
  await editor.dispose();
});
