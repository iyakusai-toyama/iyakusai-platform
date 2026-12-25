import type { APIRequestContext, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// 会計 on a laptop (2026-12-26, 会計とUIの見直し §5): the menu at the left showed nine of its fifteen screens, and the first
// line of 銀行明細 was under the end of the window. The page is at its top throughout (the header still in sight), without
// the demo's own bar (production has none). 明細から記帳 (statements) on for this file; synthetic lines only.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
let prevStatements = false;

async function setStatements(ctx: APIRequestContext, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === 'statements')?.enabled === true;
  if (was !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'statements', enabled } })).ok()).toBe(true);
  return was;
}

async function editorOf(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string) {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  return ctx;
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await editorOf(playwright, await servers.url('ledger'));
  prevStatements = await setStatements(ctx, true);
  const { slash } = daysOf(await bookYear(ctx));
  const settings = await (await ctx.get('/api/books/settings')).json();
  const accountId = (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === '普通預金' && a.sub === '')!.id;
  const rows = ['12-05', '12-06', '12-07'].map((d, i) => ({ line: i + 2, date: slash(d), description: `ｺﾞｳｾｲｶﾞﾒﾝ${i}${RUN}`, deposit: String(1_201 + i), withdrawal: '', balance: String(300_000 + i) }));
  const preview = await (await ctx.post('/api/books/ledger/statements/import', { data: { accountId, dryRun: true, rows } })).json();
  expect((await ctx.post('/api/books/ledger/statements/import', { data: { accountId, dryRun: false, rows, planToken: preview.planToken } })).ok()).toBe(true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await editorOf(playwright, await servers.url('ledger'));
  await setStatements(ctx, prevStatements);
  await ctx.dispose();
});

async function openBooks(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.addStyleTag({ content: '.demo-bar { display: none !important; }' });
  await expect(page.getByTestId('books-section-ledger')).toBeVisible();
}

/** The screens of the menu whose whole line is seen, and how many there are. */
const seenInMenu = (page: Page) =>
  page.getByTestId('books-sidenav').evaluate((nav) => {
    const more = nav.querySelector('[data-testid="books-sidenav-more"]');
    const end = Math.min(nav.getBoundingClientRect().bottom, innerHeight, more ? more.getBoundingClientRect().top : Infinity);
    const lines = [...nav.querySelectorAll('.books-v2-nav-link')].map((a) => a.getBoundingClientRect());
    return { all: lines.length, seen: lines.filter((r) => r.top >= nav.getBoundingClientRect().top && r.bottom <= end + 6).length };
  });

test('会計: every screen of the menu is seen in a window 768px high', async ({ page }) => {
  await openBooks(page, 1366, 768);
  const { all, seen } = await seenInMenu(page);
  expect(all).toBeGreaterThanOrEqual(10);
  expect(seen).toBe(all);
  await expect(page.getByTestId('books-sidenav-more')).toHaveCount(0);
});

test('会計: where the window is too short for the menu, its foot says how many are below, and a press goes to them', async ({ page }) => {
  await openBooks(page, 1366, 480);
  const more = page.getByTestId('books-sidenav-more');
  await expect(more).toBeVisible();
  const { all, seen } = await seenInMenu(page);
  await expect(more).toHaveText(`ほか ${all - seen} 画面 ▼`);
  await more.click();
  await expect(more).toHaveCount(0);
  await expect(page.getByTestId('books-section-settings')).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBe(0);

  // A screen at the end of the menu, opened by its address: the menu shows it, and the page stays where it is.
  await page.getByTestId('books-sidenav').evaluate((nav) => nav.scrollTo({ top: 0 }));
  await page.evaluate(() => { location.hash = '#/books/settings'; });
  const current = page.getByTestId('books-section-settings');
  await expect(current).toHaveAttribute('aria-current', 'page');
  await expect(current).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBe(0);
});

test('銀行明細: the first lines are in the first view, and 説明を見る opens how the balances were compared', async ({ page }) => {
  for (const [width, height] of [
    [1366, 768],
    [1280, 720],
  ] as const) {
    await openBooks(page, width, height);
    await openBooksSection(page, 'accounts');
    const first = page.getByTestId('stmt-row').first();
    await expect(first).toBeVisible();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(first).toBeInViewport({ ratio: 1 });
    // The state tabs, 表示する行 and 明細を取り込む are in one row.
    const tab = (await page.getByTestId('stmt-tab-open').boundingBox())!;
    const button = (await page.getByTestId('stmt-import-open').boundingBox())!;
    expect(Math.abs(tab.y + tab.height - (button.y + button.height))).toBeLessThan(20);
  }
  const toggle = page.getByTestId('stmt-rec-more-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('stmt-rec-more')).toContainText('照らした');
  await page.screenshot({ path: '.tmp/laptop-fit-more.png' });
});
