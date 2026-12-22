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
    await page.getByTestId('books-settings-cat-fiscal').click();
    await expect(page.getByTestId('ledger-rep-openings')).toContainText('締めの日');
    await expect(page.getByTestId('openings-edit')).toHaveCount(0);
  });

  test('the tabs go by the work done, and the links to a screen that moved still open it', async ({ page }) => {
    // 区分の再編 (2026-12-21, the chair): ホーム / 編集・記帳(銀行明細・現金・証憑・立替の確認・返金・請求管理・未収・未払・取引の記帳・修正・月次締め)
    // / 閲覧(帳簿（取引一覧）・分析・レポート・月次の報告) / 申請(立替の申請) / 設定(弥生会計連携・会計設定).
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    // 請求管理 shows once the payments screen's permissions are read (after BooksMe).
    await expect(page.getByTestId('books-section-payments')).toBeVisible();
    const names = (await page.locator('nav[aria-label="会計の画面"] a').evaluateAll((links) => links.map((a) => a.getAttribute('data-testid')))).filter(
      (t) => t !== 'books-section-filebox' && t !== 'books-section-month-close' && t !== 'books-section-month-report' && t !== 'books-section-cash',
    );
    expect(names).toEqual([
      'books-section-todo',
      'books-section-accounts',
      'books-section-claims-review',
      'books-section-payments',
      'books-section-open-items',
      'books-section-ledger',
      'books-section-ledger-view',
      'books-section-reports',
      'books-section-claims',
      'books-section-yayoi',
      'books-section-settings',
    ]);
    const groups = await page.locator('[data-testid="books-sidenav"] .books-v2-group').evaluateAll((gs) => gs.map((g) => g.querySelector('.books-v2-group-label')?.textContent ?? ''));
    expect(groups).toEqual(['', '編集・記帳', '閲覧', '申請', '設定']);
    await expect(page.getByTestId('books-section-ledger')).toHaveText('取引の記帳・修正');
    await expect(page.getByTestId('books-section-ledger-view')).toHaveText('帳簿（取引一覧）');
    await expect(page.getByTestId('books-section-claims')).toHaveText('立替の申請');
    await expect(page.getByTestId('books-section-reports')).toContainText('分析・レポート');
    await expect(page.getByTestId('books-section-settings')).toContainText('会計設定');
    await expect(page.getByTestId('books-section-open-items')).toHaveText('未収・未払');
    // Moved aliases still route cleanly.
    await page.goto('/#/books/bank');
    await expect(page.getByTestId('books-section-accounts')).toHaveAttribute('aria-current', 'page');
    await page.goto('/#/books/home');
    await expect(page.getByTestId('books-section-todo')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('books-home-new-tx')).toBeVisible();
  });
});
