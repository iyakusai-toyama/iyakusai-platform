import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 月の締め (第 3 弾 R8, 担当 D) on the demo after the switch to the single-entry book (版 '2', server: 'ledger'): 今月の
// 締め on やること while the switch 'month-close' is on, the month closed with its button (会計の確定), the sheet for
// the 役員会 shown and printed, the close taken back with a reason; 会計を見る sees the block without the button; a
// phone's width (375px, touch). The demo's book is shared with the other specs of this worker and is not reset: the
// test reads the 締めの日 and the switches it touches first and puts them back at the end, even when it fails. The
// parts whose checks depend on other specs' rows (明細・証憑・現金) are switched off while it runs, so the month to
// close is the book's first (2026-01: nothing of the demo is dated in it).

test.use({ server: 'ledger' });

const SWITCHES = ['month-close', 'statements', 'filebox', 'cash'] as const;
const SHOTS = '.tmp/books-month-close';

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function flags(ctx: APIRequestContext): Promise<Record<string, boolean>> {
  const f = await (await ctx.get('/api/books/features')).json();
  return Object.fromEntries(f.features.map((x: { key: string; enabled: boolean }) => [x.key, x.enabled]));
}

async function setSwitch(ctx: APIRequestContext, key: string, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === key)?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key, enabled } })).ok()).toBe(true);
  }
}

async function closedThrough(ctx: APIRequestContext): Promise<string | null> {
  return (await (await ctx.get('/api/books/ledger/openings')).json()).closedThrough;
}

async function setClosedThrough(ctx: APIRequestContext, to: string | null) {
  const now = await closedThrough(ctx);
  if (now === to) return;
  expect((await ctx.put('/api/books/ledger/closed-through', { data: { closedThrough: to, expected: now, reason: '試験の前後で締めの日を戻す（合成）' } })).ok()).toBe(true);
}

/** Runs a test with the 締めの日 cleared and the switches set, and puts both back afterwards. */
async function withBook(editor: APIRequestContext, on: Partial<Record<(typeof SWITCHES)[number], boolean>>, run: () => Promise<void>) {
  const was = await flags(editor);
  const through = await closedThrough(editor);
  try {
    await setClosedThrough(editor, null);
    for (const key of SWITCHES) await setSwitch(editor, key, on[key] ?? false);
    await run();
  } finally {
    await setClosedThrough(editor, through);
    for (const key of SWITCHES) await setSwitch(editor, key, was[key] === true);
  }
}

async function openTodo(page: Page, persona: string) {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await expect(page.getByTestId('books-todo')).toBeVisible();
}

async function noSideScroll(page: Page, where: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/** The visible controls of the block lower than 44px (none expected). */
async function smallControls(page: Page): Promise<string[]> {
  return page.getByTestId('books-close').evaluate((root) =>
    [...root.querySelectorAll('button, select, input, a')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 44;
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('今月の締め: shown while switched on, the month closed in order, the sheet printed, the close taken back', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await withBook(editor, {}, async () => {
    // Off: やること as before, and nothing asked of the month close.
    const asked: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/books/ledger/month-close')) asked.push(r.url());
    });
    await openTodo(page, 'u-editor-c');
    await expect(page.getByTestId('books-todo-figures')).toBeVisible();
    await expect(page.getByTestId('books-close')).toHaveCount(0);
    expect(asked).toEqual([]);

    // On (設定 › 機能の切り替え): the block after what waits, with the book's first month.
    await setSwitch(editor, 'month-close', true);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    const block = page.getByTestId('books-close');
    await expect(block).toBeVisible();
    await expect(page.getByTestId('books-close-month')).toHaveText('2026年1月');
    await expect(block).toContainText('はじめての締めです');
    await expect(page.getByTestId('books-close-claims')).toHaveAttribute('data-state', 'ok');
    await expect(page.getByTestId('books-close-claims')).toContainText('済み');
    await expect(page.getByTestId('books-close-balances')).toHaveAttribute('data-state', 'unknown');
    await expect(page.getByTestId('books-close-balances')).toContainText('手で確認');
    await expect(page.getByTestId('books-close-balances').getByRole('link', { name: 'レポートを開く' })).toBeVisible();
    for (const key of ['statements', 'filebox', 'cash']) await expect(page.getByTestId(`books-close-${key}`)).toHaveAttribute('data-state', 'off');
    await expect(page.getByTestId('books-close-yayoi')).toHaveAttribute('data-state', 'ok');
    await expect(block).toContainText('「対象外」（使っていない機能）と「手で確認」（アプリではまだ確かめられないもの）は締めを止めません');
    const submit = page.getByTestId('books-close-submit');
    await expect(submit).toHaveText('1月を締める');
    await expect(submit).toBeEnabled();
    await noSideScroll(page, 'PC の やること');
    await page.screenshot({ path: `${SHOTS}/pc-todo.png`, fullPage: true });

    // Closed: the 締めの日 at the month's end, the next month shown, the sheet under it.
    await submit.click();
    await expect(page.getByTestId('books-close-notice')).toContainText('2026年1月を締めました');
    expect(await closedThrough(editor)).toBe('2026-01-31');
    await expect(page.getByTestId('books-close-month')).toHaveText('2026年2月');
    await expect(page.getByTestId('books-close-last')).toContainText('2026年1月まで締めています');
    await expect(page.getByTestId('books-close-sheet-month')).toHaveValue('2026-01');
    const sheet = page.getByTestId('books-close-sheet');
    await expect(sheet).toBeVisible();
    const s = await (await editor.get('/api/books/ledger/month-close/sheet?month=2026-01')).json();
    const total = s.money.reduce((n: number, r: { closingYen: number }) => n + r.closingYen, 0);
    await expect(page.getByTestId('books-close-sheet-closing')).toHaveText(`${total.toLocaleString('ja-JP')}円`);
    await expect(page.getByTestId('books-close-sheet-meta')).toContainText('締めの日 2026-01-31');
    await expect(sheet).toContainText('予算の残り（2026年度の予算と、2026-01-31 までの実績）');
    await expect(sheet).toContainText('現金出納帳を使っていないため、実査の記録はありません。');
    await noSideScroll(page, 'PC の 1 枚');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: `${SHOTS}/pc-sheet.png`, fullPage: true });

    // 印刷する: the browser's print, the sheet alone on paper.
    await page.evaluate(() => {
      (window as unknown as { printed: number }).printed = 0;
      window.print = () => {
        (window as unknown as { printed: number }).printed += 1;
      };
    });
    await page.getByTestId('books-close-sheet-print').click();
    expect(await page.evaluate(() => (window as unknown as { printed: number }).printed)).toBe(1);
    await page.emulateMedia({ media: 'print' });
    await expect(page.getByTestId('books-close-print')).toBeVisible();
    await expect(page.getByTestId('books')).toBeHidden();
    await page.screenshot({ path: `${SHOTS}/print.png`, fullPage: true });
    await page.emulateMedia({ media: 'screen' });
    await expect(page.getByTestId('books-close-print')).toBeHidden();

    // 会計を見る: the block and the sheet, not the buttons.
    await openTodo(page, 'u-viewer-b');
    await expect(page.getByTestId('books-close')).toBeVisible();
    await expect(page.getByTestId('books-close-submit')).toHaveCount(0);
    await expect(page.getByTestId('books-close')).toContainText('締めるのは「会計の確定」の権限がある人です。');
    await expect(page.getByTestId('books-close-reopen')).toHaveCount(0);
    await page.getByTestId('books-close-sheet-open').click();
    await expect(page.getByTestId('books-close-sheet')).toBeVisible();

    // Taken back with a reason: the 締めの日 where the close found it (none).
    await openTodo(page, 'u-editor-c');
    await page.getByTestId('books-close-reopen').click();
    await page.getByTestId('books-close-reopen-submit').click();
    await expect(page.getByTestId('books-close-error')).toContainText('解除する理由を書いてください');
    expect(await closedThrough(editor)).toBe('2026-01-31');
    await page.getByTestId('books-close-reopen-reason').fill('合成の理由：1月の証憑の入れ忘れ');
    await page.getByTestId('books-close-reopen-submit').click();
    await expect(page.getByTestId('books-close-notice')).toContainText('2026年1月の締めを解除しました');
    expect(await closedThrough(editor)).toBeNull();
    await expect(page.getByTestId('books-close-month')).toHaveText('2026年1月');
    await expect(page.getByTestId('books-close-done')).toHaveCount(0);
    // The record of the 締めの日 (設定 › 期首と締め) has both, with the reasons.
    const history = (await (await editor.get('/api/books/ledger/openings')).json()).closedHistory;
    expect(history[0]).toMatchObject({ text: '締めを解除しました（前は 2026-01-31 まで）', reason: '2026年1月の締めを解除（合成の理由：1月の証憑の入れ忘れ）' });
    expect(history[1]).toMatchObject({ text: '2026-01-31 まで締めました', reason: '2026年1月の締め（やること・月の締め）。アプリで確かめていない項目：口座ごとに残高が一致' });
  });
  await editor.dispose();
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the block and the sheet fit the width, every control 44px high', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    await withBook(editor, { 'month-close': true, filebox: true }, async () => {
      await openTodo(page, 'u-editor-c');
      const block = page.getByTestId('books-close');
      await expect(block).toBeVisible();
      await expect(page.getByTestId('books-close-filebox')).toHaveAttribute('data-state', 'ok');
      await noSideScroll(page, 'スマホの今月の締め');
      expect(await smallControls(page)).toEqual([]);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${SHOTS}/phone-todo.png`, fullPage: true });
      await page.getByTestId('books-close-submit').tap();
      await expect(page.getByTestId('books-close-notice')).toContainText('2026年1月を締めました');
      await expect(page.getByTestId('books-close-sheet')).toBeVisible();
      await page.getByTestId('books-close-reopen').tap();
      await expect(page.getByTestId('books-close-reopen-form')).toBeVisible();
      await noSideScroll(page, 'スマホの 1 枚と解除');
      expect(await smallControls(page)).toEqual([]);
      await page.getByTestId('books-close-sheet').screenshot({ path: `${SHOTS}/phone-sheet-only.png` });
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${SHOTS}/phone-sheet.png`, fullPage: true });
    });
    await editor.dispose();
  });
});
