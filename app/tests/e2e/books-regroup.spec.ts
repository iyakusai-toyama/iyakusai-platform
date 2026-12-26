import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// 会計の区分の再編 (2026-12-21, the chair: 「会計画面、編集記帳、閲覧、申請で分けて画面を再編しましょう」), on the ledger demo
// (server: 'ledger', 版 '2'). The groups follow the permissions: 申請 every member, 閲覧 会計を見る (nothing there changes
// a record), 編集・記帳 and 設定 会計の確定; a member who only reads has no screen of 編集・記帳 or 設定 (the chair's
// answer), but checks the cash they were named to watch in 申請 › 現金の立ち会い確認. A link to a screen one does not have
// opens its other side (booksSections.ts). Design: 共有ドライブ _目録/設計/会計UI再構成_20261213/設計メモ_v3.md.

test.use({ server: 'ledger' });

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

/** Turns a part on or off as 会計の確定; says what it was. */
async function setFeature(ctx: APIRequestContext, key: string, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === key)?.enabled === true;
  if (was !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key, enabled } })).ok()).toBe(true);
  return was;
}

async function setFilebox(admin: APIRequestContext, userId: string, on: boolean) {
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId, permission: 'accounting.filebox', on } })).ok()).toBe(true);
}

/** The side nav: each group's heading and its screens' keys. */
async function sideNav(page: Page): Promise<{ label: string; keys: string[] }[]> {
  await expect(page.getByTestId('books-sidenav')).toBeVisible();
  return page.locator('[data-testid="books-sidenav"] .books-v2-group').evaluateAll((groups) =>
    groups.map((g) => ({
      label: g.querySelector('.books-v2-group-label')?.textContent ?? '',
      keys: [...g.querySelectorAll('a')].map((a) => (a.getAttribute('data-testid') ?? '').replace('books-section-', '')),
    })),
  );
}

let was: Record<string, boolean> = {};

test.beforeAll(async ({ playwright, servers }) => {
  const editor = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  for (const key of ['cash', 'filebox', 'month-close']) was[key] = await setFeature(editor, key, true);
  await editor.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const editor = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  for (const [key, on] of Object.entries(was)) await setFeature(editor, key, on);
  was = {};
  await editor.dispose();
});

test('会計の確定: ホーム, then 編集・記帳, 閲覧, 申請 and 設定, each screen in one place', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-payments')).toBeVisible();
  const nav = await sideNav(page);
  expect(nav.map((g) => g.label)).toEqual(['', '編集・記帳', '閲覧', '申請', '設定']);
  expect(nav[0]!.keys).toEqual(['todo']);
  expect(nav[1]!.keys).toEqual(expect.arrayContaining(['accounts', 'cash', 'filebox', 'claims-review', 'payments', 'open-items', 'ledger', 'month-close']));
  expect(nav[2]!.keys).toEqual(['ledger-view', 'reports', 'month-report']);
  expect(nav[3]!.keys).toEqual(['claims']);
  expect(nav[4]!.keys).toEqual(['yayoi', 'settings']);
  // ホーム's work list is 会計課's; its 口座 opens the 出納帳 in 閲覧's 帳簿（取引一覧）.
  await expect(page.getByTestId('books-home-new-tx')).toBeVisible();
  await page.getByRole('button', { name: '現金', exact: true }).click();
  await expect(page.getByTestId('books-section-ledger-view')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('ledger-tx-cashbook-bar')).toBeVisible();
});

test('閲覧 › 帳簿（取引一覧） changes nothing, even for 会計の確定: an opened transaction goes to 取引の記帳・修正 to be changed', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'ledger-view');
  await expect(page.getByRole('heading', { level: 2, name: '帳簿（取引一覧）' })).toBeVisible();
  await expect(page.getByTestId('ledger-tx-readonly')).toContainText('見るだけの帳簿です');
  await expect(page.getByTestId('ledger-tx-new')).toHaveCount(0);
  const row = page.getByTestId('ledger-tx-row').filter({ hasText: 'ポスター印刷' }).first();
  await row.click();
  const pane = page.getByTestId('tx-pane');
  await expect(pane).toContainText('広告宣伝費');
  for (const id of ['tx-edit', 'tx-void', 'tx-duplicate', 'tx-restore', 'tx-recategorize']) await expect(pane.getByTestId(id), id).toHaveCount(0);
  const title = await pane.getByRole('heading', { level: 2 }).textContent();
  await pane.getByTestId('tx-edit-there').click();
  // The same transaction, opened where it is changed.
  await expect(page.getByTestId('books-section-ledger')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('heading', { level: 2, name: '取引の記帳・修正' })).toBeVisible();
  await expect(page.getByTestId('tx-pane').getByRole('heading', { level: 2 })).toHaveText(title ?? '');
  await expect(page.getByTestId('tx-pane')).toContainText('広告宣伝費');
  await expect(page.getByTestId('tx-pane').getByTestId('tx-edit')).toBeVisible();
  await expect(page.getByTestId('ledger-tx-new')).toBeVisible();
});

test('立替: 申請 has one\'s own claims and 申請する; 立替の確認・返金 has the claims to check and 代わりに登録', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims');
  const own = page.getByTestId('books-claims');
  await expect(own).toHaveAttribute('data-view', 'apply');
  await expect(own.locator('.pane-title h2')).toHaveText('立替の申請');
  await expect(page.getByTestId('claim-new')).toBeVisible();
  await expect(page.getByTestId('claim-onbehalf')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^確認待ち/ })).toHaveCount(0);

  await openBooksSection(page, 'claims-review');
  const check = page.getByTestId('books-claims');
  await expect(check).toHaveAttribute('data-view', 'review');
  await expect(check.locator('.pane-title h2')).toHaveText('立替の確認・返金');
  await expect(page.getByTestId('claim-onbehalf')).toBeVisible();
  await expect(page.getByTestId('claim-new')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^確認待ち/ })).toBeVisible();
  await expect(page.getByRole('button', { name: /^自分の申請/ })).toHaveCount(0);
});

test('閲覧の人: ホーム, 閲覧 and 申請 only; links to 会計課\'s screens open the side they have', async ({ page }) => {
  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-todo')).toBeVisible();
  const nav = await sideNav(page);
  expect(nav.map((g) => g.label)).toEqual(['', '閲覧', '申請']);
  expect(nav[1]!.keys).toEqual(['ledger-view', 'reports', 'month-report']);
  expect(nav[2]!.keys).toEqual(['claims', 'cash-witness']);
  // No work list on ホーム unless a movement of cash waits for their check (the next test); no 記帳.
  if (((await (await page.request.get('/api/books/summary')).json()).sectionCounts.cashWitness ?? 0) === 0) {
    await expect(page.getByRole('heading', { name: 'いま対応が必要なもの' })).toHaveCount(0);
  }
  await expect(page.getByTestId('books-home-new-tx')).toHaveCount(0);

  for (const [link, opens] of [
    ['ledger', 'ledger-view'],
    ['month-close', 'month-report'],
    ['claims-review', 'claims'],
    ['cash', 'cash-witness'],
    ['payments', 'todo'],
    ['settings', 'todo'],
  ] as const) {
    await page.goto(`/#/books/${link}`);
    await expect(page.getByTestId(`books-section-${opens}`), `#/books/${link}`).toHaveAttribute('aria-current', 'page');
  }
  await page.goto('/#/books/ledger');
  await expect(page.getByTestId('ledger-tx-readonly')).toContainText('記帳と修正は会計課がします。');
  await expect(page.getByTestId('ledger-tx-new')).toHaveCount(0);
});

test('閲覧の人 named to watch a movement of cash: ホーム and 現金の立ち会い確認 say it waits for them, until checked', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const screen = (await (await editor.get('/api/books/ledger/cash')).json()) as { today: string; settings: { checkYen: number }; cashAccounts: { accountId: string }[] };
  const settings = (await (await editor.get('/api/books/settings')).json()) as { accounts: { id: string; name: string; active: boolean }[] };
  const category = settings.accounts.find((a) => a.name === '雑収入' && a.active)!;
  const memo = `合成の立ち会い ${Date.now().toString(36)}`;
  const made = await editor.post('/api/books/ledger/cash/entries', {
    data: {
      clientToken: `e2e-regroup-witness-${Date.now().toString(36)}`,
      entry: { kind: 'income', date: screen.today, accountId: screen.cashAccounts[0]!.accountId, toAccountId: null, categoryId: category.id, counterparty: '合成の相手先', memo, department: '', witnessId: 'u-viewer-b', amountYen: Math.max(screen.settings.checkYen, 1) },
    },
  });
  expect(made.status()).toBe(201);
  await editor.dispose();

  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  const mine = (await (await page.request.get('/api/books/summary')).json()).sectionCounts.cashWitness as number;
  expect(mine).toBeGreaterThan(0);
  // ホーム's list (shown to them only while something waits) and the switch: their own count.
  await expect(page.getByRole('heading', { name: 'いま対応が必要なもの' })).toBeVisible();
  await expect(page.getByTestId('books-todo-cash-witness')).toContainText(`あなたの確認を待っている現金の出し入れ${mine} 件`);
  await expect(page.getByTestId('books-section-cash-witness')).toContainText(`（あなたの確認を待っている現金の出し入れ ${mine} 件）`);
  await page.getByTestId('books-todo-cash-witness').click();
  const row = page.getByTestId('cash-pending-row').filter({ hasText: memo });
  await row.getByTestId('cash-confirm').click();
  await expect(page.getByTestId('cash-pending-row').filter({ hasText: memo })).toHaveCount(0);
  if (mine === 1) {
    await page.getByTestId('books-section-todo').click();
    await expect(page.getByRole('heading', { name: 'いま対応が必要なもの' })).toHaveCount(0);
  }
});

test('委員: 立替の申請 alone (no side nav); with 「証憑を入れる」 also 証憑を出す, in 申請', async ({ page, playwright, baseURL }) => {
  await loginAs(page, 'u-noaccess-d');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-claims')).toHaveAttribute('data-view', 'apply');
  await expect(page.getByTestId('books-sidenav')).toHaveCount(0);
  await expect(page.getByTestId('books-mobile-menu-open')).toHaveCount(0);

  const admin = await as(playwright, baseURL!, 'u-admin');
  await setFilebox(admin, 'u-noaccess-d', true);
  try {
    await page.reload();
    const nav = await sideNav(page);
    expect(nav).toEqual([{ label: '申請', keys: ['claims', 'filebox'] }]);
    await openBooksSection(page, 'filebox');
    await expect(page.getByRole('heading', { level: 2, name: '証憑を出す' })).toBeVisible();
    await expect(page.getByTestId('filebox-input')).toBeAttached();
    await expect(page.getByTestId('filebox-pick-head')).toHaveCount(0);
    // What to put here and what not (2026-12-26): one's own money goes to 立替の申請, one press away.
    await page.getByTestId('filebox-to-claims').getByRole('link', { name: '立替の申請' }).click();
    await expect(page.getByTestId('books-claims')).toHaveAttribute('data-view', 'apply');
  } finally {
    await setFilebox(admin, 'u-noaccess-d', false);
    await admin.dispose();
  }
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the menu shows the same groups, and the page does not scroll sideways', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.getByTestId('books-mobile-menu-open').tap();
    const drawer = page.getByTestId('books-mobile-drawer');
    await expect(drawer).toBeVisible();
    const labels = await drawer.locator('.books-v2-group-label').allTextContents();
    expect(labels).toEqual(['編集・記帳', '閲覧', '申請', '設定']);
    await drawer.getByTestId('books-section-ledger-view').tap();
    await expect(page.getByTestId('ledger-tx-readonly')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
});
