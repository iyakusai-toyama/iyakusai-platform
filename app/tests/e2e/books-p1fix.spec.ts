import type { BooksFeaturesResponse } from '../../src/shared/books-features.js';
import { expect, loginAs, openTab, test } from './fixtures.js';

// Small fixes of the books tab (P1, 2026-12-04): a part switched on in 会計の設定 shows its section at once (BooksMe is
// read again after the write), and after the switch to the single-entry book (the demo on the ledger demo (server: 'ledger')) the settings no
// longer offer the old book's 期首残高 but show 期首と締め there (a view of 残高と予算 until 2026-12-11). The demo's
// synthetic books only.

const SWITCH = 'ledger-switch';

async function setSwitch(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<import('@playwright/test').APIRequestContext> } }, baseURL: string, enabled: boolean): Promise<void> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  const now = (await (await ctx.get('/api/books/features')).json()) as BooksFeaturesResponse;
  if (now.features.find((f) => f.key === SWITCH)?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: now.version, key: SWITCH, enabled } })).ok()).toBe(true);
  }
  await ctx.dispose();
}

test.describe('before the switch (the demo)', () => {
  test.afterAll(async ({ playwright, servers }) => {
    await setSwitch(playwright, await servers.url('demo'), false);
  });

  test('a part switched on in the settings shows its section at once, and hides it when switched off', async ({ page, playwright, baseURL }) => {
    await setSwitch(playwright, baseURL!, false);
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.getByTestId('books-section-settings').click();
    await expect(page.getByTestId('books-section-conversion')).toHaveCount(0);
    await page.getByTestId(`books-feature-${SWITCH}`).click();
    await expect(page.getByTestId('books-section-conversion')).toBeVisible();
    await page.getByTestId(`books-feature-${SWITCH}`).click();
    await expect(page.getByTestId('books-section-conversion')).toHaveCount(0);
  });
});

test.describe('after the switch (the ledger demo)', () => {
  test.use({ server: 'ledger' });

  test('the settings show 期首と締め instead of the old book’s 期首残高', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await page.getByTestId('books-section-settings').click();
    await expect(page.getByTestId('ledger-rep-openings')).toContainText('締めの日');
    await expect(page.getByTestId('openings-edit')).toHaveCount(0);
  });

  test('the tabs go by the work done, and the links to a screen that moved still open it', async ({ page }) => {
    // 委員長の決定 (2026-12-11): やること｜口座・証憑・立替精算・請求｜帳簿・レポート｜設定・弥生会計連携. 証憑 is there while
    // its switch is on (shared with the other specs of this port).
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    // 請求 shows once the payments screen's permissions are read (after BooksMe).
    await expect(page.getByTestId('books-section-payments')).toBeVisible();
    const names = (await page.locator('nav[aria-label="会計の画面"] a').evaluateAll((links) => links.map((a) => a.getAttribute('data-testid')))).filter((t) => t !== 'books-section-filebox');
    expect(names).toEqual(['books-section-todo', 'books-section-accounts', 'books-section-claims', 'books-section-payments', 'books-section-ledger', 'books-section-reports', 'books-section-settings', 'books-section-yayoi']);
    await expect(page.getByTestId('books-section-reports')).toHaveText('レポート');
    await expect(page.getByTestId('books-section-settings')).toHaveText('設定');
    // 現金 had a tab of its own (#/books/cash): its links open 口座.
    await page.goto('/#/books/cash');
    await expect(page.getByTestId('books-section-accounts')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('money-accounts')).toBeVisible();
    // やること's map shows the tabs, not the steps (入金から記帳 is a step of 請求).
    await page.getByTestId('books-section-todo').click();
    await expect(page.getByTestId('books-todo-map-payments')).toContainText('請求');
    await expect(page.getByTestId('books-todo-map-deposits')).toHaveCount(0);
  });
});
