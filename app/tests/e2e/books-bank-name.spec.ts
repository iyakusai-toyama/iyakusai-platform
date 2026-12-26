import type { APIRequestContext, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// Every screen of the books says which bank an account is of (2026-12-26, 委員長「帳簿の一覧・記帳・レポート・月次締めにも」): an
// account with a 表示名 (「メインの口座」) is 「ごうせいあおぞらネット銀行 メインの口座」 on the list, in the form's choices, on
// 出納帳・仕訳帳・総勘定元帳・貸借対照表 and the reports. The names are as long as the committee's; a table whose name cell
// got longer still stays inside the window. The accounts are this file's own, turned off at the end. Synthetic only.

test.use({ server: 'ledger' });

const SHOTS = '.tmp';
const RUN = Date.now().toString(36).slice(-3).toUpperCase();
const BANK = 'ごうせいあおぞらネット銀行';
const LABELS = [`運営協力金の窓口${RUN}`, `物品部門${RUN}`];
const FULL = LABELS.map((l) => `${BANK} ${l}`);
const FEATURES = ['double-entry', 'financial-report', 'month-close'];

let was: Record<string, boolean> = {};
const made: { id: string; version: number; account: Record<string, unknown> }[] = [];

async function editorOf(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  return ctx;
}

async function feature(ctx: APIRequestContext, key: string, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const now = f.features.find((x: { key: string; enabled: boolean }) => x.key === key)?.enabled === true;
  if (now !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key, enabled } })).ok()).toBe(true);
  return now;
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await editorOf(playwright, await servers.url('ledger'));
  was = {};
  for (const key of FEATURES) was[key] = await feature(ctx, key, true);
  for (const [i, label] of LABELS.entries()) {
    const account = { name: '普通預金', sub: `${BANK} 本店営業部 ${RUN}${i}`, kind: 'asset', group: '現金・預金', money: true, label, taxClass: '対象外', active: true };
    const answer = await ctx.post('/api/books/accounts', { data: { account, accountNumber: '' } });
    expect(answer.ok(), await answer.text()).toBe(true);
    const row = (await (await ctx.get('/api/books/settings')).json()).accounts.find((a: { sub: string }) => a.sub === account.sub);
    made.push({ id: row.id, version: row.version, account });
  }
  const { accounts } = await (await ctx.get('/api/books/settings')).json();
  const category = accounts.find((a: { name: string; active: boolean }) => a.name === '消耗品費' && a.active).id;
  const { day } = daysOf(await bookYear(ctx));
  const base = { toCategoryId: null, department: '', sourceRef: undefined };
  const rows = [
    { kind: 'expense', accountId: made[0]!.id, toAccountId: null, categoryId: category, amountYen: 4_321, counterparty: `合成文具${RUN}`, memo: 'コピー用紙（合成）' },
    { kind: 'move', accountId: made[0]!.id, toAccountId: made[1]!.id, categoryId: null, amountYen: 30_000, counterparty: '', memo: `口座の移動（合成${RUN}）` },
  ];
  for (const [i, r] of rows.entries()) {
    const tx = { ...base, ...r, date: day('12-08'), accrualDate: day('12-08') };
    const answer = await ctx.post('/api/books/ledger/tx', { data: { clientToken: `bank-name-${RUN}-${i}-0000`, tx } });
    expect(answer.ok(), await answer.text()).toBe(true);
  }
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await editorOf(playwright, await servers.url('ledger'));
  for (const m of made) expect((await ctx.put(`/api/books/accounts/${m.id}`, { data: { expectedVersion: m.version, account: { ...m.account, active: false } } })).ok()).toBe(true);
  for (const key of FEATURES) await feature(ctx, key, was[key]!);
  await ctx.dispose();
});

for (const [what, size] of [
  ['a laptop', { width: 1366, height: 768 }],
  ['a phone', { width: 375, height: 812 }],
] as const) {
  test(`銀行名: on the list, the form and the reports, on ${what}`, async ({ page }) => {
    const phone = size.width < 680;
    await page.setViewportSize(size);
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.addStyleTag({ content: '.demo-bar { display: none !important; }' });
    const shot = async (page: Page, name: string) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `${name}: nothing wider than the window`).toBeLessThanOrEqual(size.width);
      await page.screenshot({ path: `${SHOTS}/bank-all-${size.width}-${name}.png` });
    };

    await openBooksSection(page, 'ledger');
    await page.getByTestId('ledger-tx-search').fill(RUN);
    const spent = page.getByTestId('ledger-tx-row').filter({ hasText: `合成文具${RUN}` });
    await expect(spent).toContainText(FULL[0]!);
    const moved = page.getByTestId('ledger-tx-row').filter({ hasText: `合成${RUN}` }).filter({ hasText: FULL[1]! });
    await expect(moved).toContainText(FULL[0]!);
    // A 移動 between two banks is longer than a phone's line: its 先 is read whole.
    if (phone) expect(await moved.locator('.ledger-tx-flow').evaluate((el) => el.scrollWidth <= el.clientWidth && getComputedStyle(el).whiteSpace !== 'nowrap')).toBe(true);
    await expect(page.getByTestId('ledger-tx-row')).toHaveCount(2);
    await shot(page, 'list');
    const pick = page.getByTestId('ledger-tx-account');
    await pick.selectOption({ label: FULL[0]! });
    await expect(page.getByTestId('ledger-tx-cashbook-bar')).toContainText(FULL[0]!);
    // On a laptop the closed choice says it whole too (its words, the arrow and the paddings inside the box).
    const needs = await pick.evaluate((el: HTMLSelectElement) => {
      const style = getComputedStyle(el);
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      return ctx.measureText(el.selectedOptions[0]!.text).width + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + 20;
    });
    if (!phone) expect((await pick.boundingBox())!.width).toBeGreaterThanOrEqual(needs);
    await shot(page, 'picked');
    await pick.selectOption('');
    await page.getByTestId('ledger-tx-new').click();
    await expect(page.getByTestId('tx-form')).toBeVisible();
    for (const full of FULL) await expect(page.getByTestId('tx-form').locator('option', { hasText: full }).first()).toBeAttached();
    await page.getByTestId('tx-form').locator('select').filter({ has: page.locator('option', { hasText: FULL[0]! }) }).first().selectOption({ label: FULL[0]! });
    await shot(page, 'form');
    await page.keyboard.press('Escape');

    await openBooksSection(page, 'reports');
    await expect(page.getByTestId('ledger-rep-balances')).toContainText(FULL[0]!);
    await shot(page, 'balances');
    await page.getByTestId('ledger-rep-view-docs').click();
    await page.getByTestId('ledger-rep-view-cashbook').click();
    await page.getByTestId('ledger-rep-cashbook-account').selectOption({ label: FULL[0]! });
    await expect(page.getByTestId('ledger-rep-cashbook-row').filter({ hasText: FULL[1]! })).toHaveCount(1);
    await shot(page, 'cashbook');
    await page.getByTestId('ledger-rep-doc-back').click();
    await page.getByTestId('ledger-rep-view-journal').click();
    const journal = page.getByTestId('ledger-rep-journal-row').filter({ hasText: `合成文具${RUN}` });
    await expect(journal).toContainText(FULL[0]!);
    await journal.scrollIntoViewIfNeeded();
    await shot(page, 'journal');
    await page.getByTestId('ledger-rep-doc-back').click();
    await page.getByTestId('ledger-rep-view-general').click();
    await expect(page.getByTestId('ledger-rep-general-list-row').filter({ hasText: FULL[0]! })).toHaveCount(1);
    await shot(page, 'general');
    await page.getByTestId('ledger-rep-doc-back').click();
    await page.getByTestId('ledger-rep-view-sheet').click();
    await expect(page.getByTestId('ledger-reports')).toContainText(FULL[0]!);
    await shot(page, 'sheet');
    expect(phone || (await page.getByTestId('books-sidenav').isVisible())).toBe(true);
  });
}
