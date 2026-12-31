import type { APIRequestContext, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 口座 › 銀行の明細 › 残高照合 (A-4a, 2026-12-12): the line above a bank account's statement saying whether its balance
// and the book's agree day by day, the days that differ when opened (one row a run of days), a day's lines below with
// its balances, and the book's 出納帳 of that day in レポート; やること's 今月の締め with 口座ごとに残高が一致 from it (its
// difference in words, its link to the statement). On a phone it is shown read only and fits. The amounts of
// the comparison are the vitest's (books-c4-statements-reconcile.test.ts): the books are not reset between the specs of
// a worker, so this file only shows and moves (its lines are this run's own, RUN, with a balance the book does not
// have). The single-entry book (版 '2'), 明細から記帳 (statements) switched on for this file and off again after it.
// Every name and number is synthetic.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';

/** The days of this run's lines, in the books' year (books-year.ts): set before the tests. */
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

/** A screenshot of the whole page from its top (the sticky row of tabs would otherwise cover a part of it). */
async function shot(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

/**
 * Runs with 月の締め on and the 締めの日 at the end of last month, so that やること shows this month (with this run's
 * lines of December); puts both back afterwards.
 */
async function withMonthClose(editor: APIRequestContext, run: () => Promise<void>) {
  const features = await (await editor.get('/api/books/features')).json();
  const was = features.features.find((x: { key: string; enabled: boolean }) => x.key === 'month-close')?.enabled === true;
  const through = (await (await editor.get('/api/books/ledger/openings')).json()).closedThrough as string | null;
  const setThrough = async (to: string | null) => {
    const now = (await (await editor.get('/api/books/ledger/openings')).json()).closedThrough as string | null;
    if (now !== to) expect((await editor.put('/api/books/ledger/closed-through', { data: { closedThrough: to, expected: now, reason: '試験の前後で締めの日を戻す（合成）' } })).ok()).toBe(true);
  };
  const setSwitch = async (enabled: boolean) => {
    const f = await (await editor.get('/api/books/features')).json();
    if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'month-close')?.enabled !== enabled) {
      expect((await editor.put('/api/books/features', { data: { expectedVersion: f.version, key: 'month-close', enabled } })).ok()).toBe(true);
    }
  };
  try {
    await setSwitch(true);
    await setThrough(day('11-30'));
    await run();
  } finally {
    await setThrough(through);
    await setSwitch(was);
  }
}

async function noSidewaysScroll(page: Page) {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
}

/** Lines of this run (through the API, as the screen's import sends them), with balances of their own: in 普通預金, or in another account. */
async function importLines(editor: APIRequestContext, into?: string) {
  const settings = await (await editor.get('/api/books/settings')).json();
  const bank = into ?? (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === '普通預金' && a.sub === '')!.id;
  const rows = [
    [slash('12-01'), `ﾌﾘｺﾐ ｺﾞｳｾｲ${RUN}`, '7,000', '', '123,456'],
    [slash('12-01'), `ﾃｽｳﾘｮｳ${RUN}`, '', '440', '123,016'],
    [slash('12-03'), `ﾘｿｸ${RUN}`, '5', '', '123,021'],
  ].map(([date, description, deposit, withdrawal, balance], i) => ({ line: i + 2, date: date!, description: description!, deposit: deposit!, withdrawal: withdrawal!, balance: balance! }));
  const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows } })).json();
  const made = await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows, planToken: preview.planToken } });
  expect(made.ok()).toBe(true);
  return { bank, importId: (await made.json()).importId as string };
}

/**
 * A bank account of this run's own (普通預金 under a synthetic bank), so that what 月の締め says of it does not hang on
 * the lines the other specs of the worker put in 普通預金 (the books are shared: a line of theirs after 12-03, or one
 * without a balance, changed the words; 2026-12-20). Its lines are taken back and the account turned off afterwards.
 */
async function withOwnAccount(editor: APIRequestContext, mark: string, run: (a: { id: string; title: string }) => Promise<void>) {
  const settings = await (await editor.get('/api/books/settings')).json();
  const base = (settings.accounts as { name: string; sub: string; kind: string; group: string; taxClass: string }[]).find((a) => a.name === '普通預金' && a.sub === '')!;
  const input = { name: '普通預金', sub: `合成銀行${mark}${RUN}`, kind: base.kind, group: base.group, money: true, label: '', taxClass: base.taxClass, active: true };
  const made = await editor.post('/api/books/accounts', { data: { account: input } });
  expect(made.status(), await made.text()).toBe(201);
  const account = (await made.json()).account as { id: string; title: string; version: number };
  let importId: string | null = null;
  try {
    importId = (await importLines(editor, account.id)).importId;
    await run(account);
  } finally {
    if (importId) await editor.post(`/api/books/ledger/statements/imports/${importId}/remove`);
    const now = ((await (await editor.get('/api/books/settings')).json()).accounts as { id: string; version: number }[]).find((a) => a.id === account.id)!;
    expect((await editor.put(`/api/books/accounts/${account.id}`, { data: { expectedVersion: now.version, account: { ...input, active: false } } })).ok()).toBe(true);
  }
}

test('PC: 残高照合 says how the balances compare, lists the days that differ, and opens a day and its 出納帳', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await importLines(editor);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-accounts').click();
  const rec = page.getByTestId('stmt-rec');
  await expect(rec).toBeVisible();
  // The statement's balance of this run is not the book's: there are days that differ, unexplained.
  await expect(page.getByTestId('stmt-rec-summary')).toContainText('説明のつかない差のある日');
  // The card's 差 is the same comparison's last day, with its parts.
  const card = page.getByTestId('money-accounts-card').filter({ hasText: '普通預金' });
  await expect(card.getByTestId('money-accounts-diff')).toContainText('の帳簿との差');
  await expect(card.getByTestId('money-accounts-diff-parts')).toContainText('説明のつかない差');

  // Opened: a row a run of days, newest first; this run's first day is one of them.
  await page.getByTestId('stmt-rec-toggle').click();
  await expect(page.getByTestId('stmt-rec-toggle')).toHaveAttribute('aria-expanded', 'true');
  const rows = page.getByTestId('stmt-rec-row');
  await expect(rows.first()).toBeVisible();
  const first = rows.filter({ has: page.getByTestId('stmt-rec-day').filter({ hasText: new RegExp(`^${day('12-01')}`) }) });
  await expect(first).toHaveCount(1);
  await expect(first).toContainText('この日に');
  await shot(page, 'a4-e2e-pc-1-reconcile');

  // A day: its lines only, with the day's balances; back to every day.
  await first.getByTestId('stmt-rec-day').click();
  await expect(page.getByTestId('stmt-day')).toContainText(`${day('12-01')} の明細`);
  await expect(page.getByTestId('stmt-day')).toContainText('明細の残高 123,016円');
  await expect(page.getByTestId('stmt-tab-all')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('stmt-row')).toHaveCount(2);
  for (const text of await page.getByTestId('stmt-row').allTextContents()) expect(text).toContain(day('12-01'));
  await noSidewaysScroll(page);
  await shot(page, 'a4-e2e-pc-2-day');
  await page.getByTestId('stmt-day-clear').click();
  await expect(page.getByTestId('stmt-day')).toHaveCount(0);
  expect(await page.getByTestId('stmt-row').count()).toBeGreaterThan(2);

  // The book's 出納帳 of the day, in レポート.
  await first.getByTestId('stmt-rec-day').click();
  await page.getByTestId('stmt-day-cashbook').click();
  await expect(page.getByTestId('ledger-rep-cashbook')).toBeVisible();
  await expect(page.getByTestId('ledger-rep-cashbook-from')).toHaveValue(day('12-01'));
  await expect(page.getByTestId('ledger-rep-cashbook-to')).toHaveValue(day('12-01'));
  await expect(page.getByTestId('ledger-rep-cashbook-account')).toHaveValue(/.+/);
  await expect(page.getByTestId('ledger-rep-cashbook-account').locator('option:checked')).toHaveText('普通預金');
  await editor.dispose();
});

test('PC: やること’s 口座ごとに残高が一致 says the difference at the month’s end, and opens the statement', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  // The lines go into an account of this run's own: its part of the check is this run's alone, whatever order the
  // specs of the worker run in (2026-12-20: after books-statements-planned or -fix it failed on main too).
  await withOwnAccount(editor, 'PC', async (own) =>
    withMonthClose(editor, async () => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await loginAs(page, 'u-editor-c');
      await openTab(page, 'books');
      await openBooksSection(page, 'month-close');
      const balances = page.getByTestId('books-close-balances');
      // Its balance is not the book's (the book has nothing in it): the check says an account differs, and goes on.
      await expect(balances).toHaveAttribute('data-state', 'unknown');
      await expect(balances).toContainText('の残高が明細と合わない口座があります');
      await expect(balances).toContainText('差の出た日を確かめてください');
      const part = balances.locator('li').filter({ hasText: own.title });
      await expect(part).toHaveCount(1);
      await expect(part).toContainText('説明のつかない差');
      await expect(part).toContainText(`明細は ${day('12-03')} まで`);
      await shot(page, 'a4-e2e-pc-3-close');
      await balances.getByRole('link', { name: '明細を開く' }).click();
      await expect(page.getByTestId('stmt')).toBeVisible();
      await expect(page.getByTestId('stmt-rec')).toBeVisible();
    }),
  );
  await editor.dispose();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('残高照合 is shown read only, fits the width, and its buttons are large enough to tap', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    await importLines(editor);
    await editor.dispose();
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'accounts');
    await expect(page.getByTestId('stmt-rec')).toBeVisible();
    await page.getByTestId('stmt-rec-toggle').click();
    await expect(page.getByTestId('stmt-rec-row').first()).toBeVisible();
    expect((await page.getByTestId('stmt-rec-toggle').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await page.getByTestId('stmt-rec-day').first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSidewaysScroll(page);
    await shot(page, 'a4-e2e-phone-1-reconcile');
    await page.getByTestId('stmt-rec-day').first().click();
    await expect(page.getByTestId('stmt-day')).toBeVisible();
    expect((await page.getByTestId('stmt-day-clear').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSidewaysScroll(page);
    await shot(page, 'a4-e2e-phone-2-day');
  });

  test('やること’s 口座ごとに残高が一致 fits the width with its difference in words', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    // An account of its own, as on the PC above: after books-statements-planned in the same worker, 普通預金 ends with
    // a line without a balance (2026-12-24).
    await withOwnAccount(editor, '携帯', async (own) =>
      withMonthClose(editor, async () => {
        await loginAs(page, 'u-editor-c');
        await openTab(page, 'books');
        await openBooksSection(page, 'month-close');
        await expect(page.getByTestId('books-close-balances').locator('li').filter({ hasText: own.title })).toContainText('説明のつかない差');
        await noSidewaysScroll(page);
        await shot(page, 'a4-e2e-phone-3-close');
      }),
    );
    await editor.dispose();
  });
});
