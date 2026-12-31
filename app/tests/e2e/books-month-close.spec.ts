import type { APIRequestContext, Page } from '@playwright/test';
import { monthLabel, monthOf, monthRange, nextMonth, type MonthCloseTarget, type MonthCloseView } from '../../src/shared/books-month-close.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 月の締め (第 3 弾 R8, 担当 D) on the demo after the switch to the single-entry book (版 '2', server: 'ledger'): 今月の
// 締め on やること while the switch 'month-close' is on, the month closed with its button (会計の確定), the sheet for
// the 役員会 shown and printed, the close taken back with a reason; 会計を見る sees the block without the button; a
// phone's width (375px, touch). The demo's book is shared with the other specs of this worker and is not reset: the
// test reads the 締めの日 and the switches it touches first and puts them back at the end, even when it fails. The
// parts whose checks depend on other specs' rows (明細・証憑・現金) are switched off while it runs. The demo's book
// starts on the first day of this year (real time), so the month to close is the book's first; in January, when that
// month is not over yet, the test sets the 締めの日 by hand to close December of the year before instead (nothing of
// the demo is dated in either). Months and labels are read from the API, never written here. Since K3 (2026-12-20)
// the first close offers the month before today's: the test chooses the book's first month in the select, as a person
// does, and a second test closes several months at once. What is left does not stop a close (2026-12-31): a third part
// closes a month with something left, and the sheet of a month not closed says it is provisional.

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

async function monthClose(ctx: APIRequestContext, month?: string): Promise<MonthCloseView> {
  const res = await ctx.get(`/api/books/ledger/month-close${month ? `?month=${month}` : ''}`);
  expect(res.ok()).toBe(true);
  return res.json();
}

/**
 * Runs a test with the switches set and the 締めの日 cleared (or, while the book's first month is not over, set to the
 * day before last month), so that the month to close is over and has nothing of the demo; puts both back afterwards.
 * The test gets that month and the 締めの日 it started from.
 */
async function withBook(editor: APIRequestContext, on: Partial<Record<(typeof SWITCHES)[number], boolean>>, run: (t: MonthCloseTarget, start: string | null) => Promise<void>) {
  const was = await flags(editor);
  const through = await closedThrough(editor);
  try {
    for (const key of SWITCHES) await setSwitch(editor, key, key === 'month-close' ? true : (on[key] ?? false));
    await setClosedThrough(editor, null);
    // The first month alone (the first of the choices; the screen offers more on the first close).
    let v = await monthClose(editor);
    v = await monthClose(editor, v.choices[0]!.month);
    if (!v.target.ended) {
      const last = nextMonth(monthOf(v.today), -1);
      await setClosedThrough(editor, monthRange(nextMonth(last, -1)).to);
      v = await monthClose(editor);
    }
    expect(v.target.ended).toBe(true);
    expect(v.target.checks.filter((c) => c.state === 'open')).toEqual([]);
    for (const key of SWITCHES) await setSwitch(editor, key, on[key] ?? false);
    await run(v.target, v.closedThrough);
  } finally {
    await setClosedThrough(editor, through);
    for (const key of SWITCHES) await setSwitch(editor, key, was[key] === true);
  }
}

/** Chooses up to which month to close, when the screen offers a choice (more than one month). */
async function pick(page: Page, month: string) {
  // The block has read the close first (the select is there only with more than one month to choose).
  await expect(page.getByTestId('books-close-month')).toBeVisible();
  const select = page.getByTestId('books-close-pick');
  if ((await select.count()) === 0) return;
  await select.selectOption(month);
  // Read again with the month chosen: the select is off while it loads.
  await expect(select).toHaveValue(month);
  await expect(select).toBeEnabled();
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
  await withBook(editor, {}, async (t, start) => {
    const next = monthLabel(nextMonth(t.month));
    // Off: やること as before, and nothing asked of the month close.
    const asked: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/books/ledger/month-close')) asked.push(r.url());
    });
    await openTodo(page, 'u-editor-c');
    await expect(page.getByTestId('books-todo-figures')).toBeVisible();
    await expect(page.getByTestId('books-close')).toHaveCount(0);
    expect(asked).toEqual([]);

    // On (設定 › 高度な設定): the 1-line bar appears on ホーム and leads to the standalone 月次締め screen.
    await setSwitch(editor, 'month-close', true);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.reload();
    await expect(page.getByTestId('books-home-month-close')).toBeVisible();
    await openBooksSection(page, 'month-close');
    const block = page.getByTestId('books-close');
    await expect(block).toBeVisible();
    // Opened: the close the server offers (on the first close, the book's first month up to the month before today's),
    // with why it starts there; then the first month alone is chosen.
    const offered = await monthClose(editor);
    await expect(page.getByTestId('books-close-month')).toHaveText(offered.target.rangeLabel);
    if (t.first) await expect(page.getByTestId('books-close-why')).toContainText(`まだ一度も締めていないので、帳簿の始まりの月（${t.label}）から出しています。`);
    else await expect(page.getByTestId('books-close-why')).toContainText(`次の${t.label}から出しています。`);
    // 記帳テストの再試験 (2026-12-20): by the choice, why the months before the one chosen close with it; the choice is
    // on the first screen of a laptop (1280×800).
    if (offered.choices.length > 1) {
      const order = page.getByTestId('books-close-order');
      const first = monthLabel(offered.target.firstMonth);
      await expect(order).toContainText(`締めは${offered.closedThrough === null ? `帳簿の始まりの月（${first}）` : `まだ締めていない最初の月（${first}）`}から順に、選んだ月までをまとめて締めます（途中の 1 か月だけは締められません）。`);
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.evaluate(() => window.scrollTo(0, 0));
      const box = (await page.getByTestId('books-close-pick').boundingBox())!;
      const line = (await order.boundingBox())!;
      console.info(`どの月まで締めるか 1280x800: the choice ${Math.round(box.y)}–${Math.round(box.y + box.height)}px, the line ${Math.round(line.y)}–${Math.round(line.y + line.height)}px`);
      expect(box.y + box.height, 'the choice on the first screen').toBeLessThanOrEqual(800);
      expect(line.y + line.height, 'the line on the first screen').toBeLessThanOrEqual(800);
      await page.screenshot({ path: `${SHOTS}/pc-first-screen.png` });
      await page.setViewportSize({ width: 1280, height: 900 });
    }
    await pick(page, t.month);
    await expect(page.getByTestId('books-close-month')).toHaveText(t.label);
    await expect(page.getByTestId('books-close-claims')).toHaveAttribute('data-state', 'ok');
    await expect(page.getByTestId('books-close-claims')).toContainText('済み');
    await expect(page.getByTestId('books-close-balances')).toHaveAttribute('data-state', 'unknown');
    await expect(page.getByTestId('books-close-balances')).toContainText('手で確認');
    await expect(page.getByTestId('books-close-balances').getByRole('link', { name: 'レポートを開く' })).toBeVisible();
    for (const key of ['statements', 'filebox', 'cash']) await expect(page.getByTestId(`books-close-${key}`)).toHaveAttribute('data-state', 'off');
    await expect(page.getByTestId('books-close-yayoi')).toHaveAttribute('data-state', 'ok');
    await expect(block).toContainText('「残りあり」の項目があっても締められます。');
    await expect(page.getByTestId('books-close-left')).toHaveCount(0);
    // What cannot be done after the close is said before it.
    await expect(block).toContainText(`締めると、${t.to} までの日付か発生日を持つ取引・未収・未払と期首は、作成・修正・取り消しができなくなります。`);
    await expect(block).toContainText('その日までに払った立替の承認もできなくなります。');
    // The 1 枚 of a month not closed yet: the same figures, said to be provisional.
    await page.getByTestId('books-close-sheet-month').selectOption(t.month);
    await expect(page.getByTestId('books-close-sheet-month').locator('option:checked')).toHaveText(`${t.label}（締める前）`);
    await page.getByTestId('books-close-sheet-open').click();
    await expect(page.getByTestId('books-close-sheet')).toContainText(`${t.label} 会計の報告（締める前の途中の数字）`);
    await expect(page.getByTestId('books-close-sheet-draft')).toContainText('この月はまだ締めていません。');
    await page.screenshot({ path: `${SHOTS}/pc-sheet-provisional.png`, fullPage: true });
    await page.getByTestId('books-close-sheet').getByRole('button', { name: '閉じる' }).click();
    const submit = page.getByTestId('books-close-submit');
    await expect(submit).toHaveText(`${t.shortLabel}を締める`);
    await expect(submit).toBeEnabled();
    await noSideScroll(page, 'PC の やること');
    await page.screenshot({ path: `${SHOTS}/pc-todo.png`, fullPage: true });

    // Closed: the 締めの日 at the month's end, the next month shown, the button to the sheet in the notice.
    await submit.click();
    await expect(page.getByTestId('books-close-notice')).toContainText(`${t.label}を締めました`);
    expect(await closedThrough(editor)).toBe(t.to);
    await expect(page.getByTestId('books-close-month')).toHaveText(next);
    await expect(page.getByTestId('books-close-why')).toContainText(`${t.label}まで締めてあるので、次の${next}から出しています。`);
    await expect(page.getByTestId('books-close-last')).toContainText(`${t.label}まで締めています`);
    await expect(page.getByTestId('books-close-sheet-month')).toHaveValue(t.month);
    const sheet = page.getByTestId('books-close-sheet');
    await expect(sheet).toHaveCount(0);
    await page.getByTestId('books-close-sheet-open-after').click();
    await expect(sheet).toBeVisible();
    const s = await (await editor.get(`/api/books/ledger/month-close/sheet?month=${t.month}`)).json();
    const total = s.money.reduce((n: number, r: { closingYen: number }) => n + r.closingYen, 0);
    await expect(page.getByTestId('books-close-sheet-closing')).toHaveText(`${total.toLocaleString('ja-JP')}円`);
    await expect(page.getByTestId('books-close-sheet-meta')).toContainText(`締めの日 ${t.to}`);
    await expect(page.getByTestId('books-close-sheet-draft')).toHaveCount(0);
    await expect(sheet).toContainText(`予算の残り（${s.fiscalYear}年度の予算と、${t.to} までの実績）`);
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

    // 会計を見る: 閲覧 › 月次の報告 (2026-12-21), the block and the sheet, not the buttons; no 月次締め of 編集・記帳.
    await openTodo(page, 'u-viewer-b');
    await expect(page.getByTestId('books-section-month-close')).toHaveCount(0);
    await expect(page.getByTestId('books-home-open-month-close')).toHaveText('月次の報告を開く ›');
    await openBooksSection(page, 'month-report');
    await expect(page.getByTestId('books-month-report-page')).toBeVisible();
    await expect(page.getByTestId('books-close')).toBeVisible();
    await expect(page.getByTestId('books-close-submit')).toHaveCount(0);
    await expect(page.getByTestId('books-close')).toContainText('締めるのは「会計の確定」の権限がある人です。');
    await expect(page.getByTestId('books-close-reopen')).toHaveCount(0);
    // The 1 枚 of the latest month closed is open already, above the checks of the next close (2026-12-28).
    await expect(page.getByTestId('books-close-sheet-open')).toHaveCount(0);
    await expect(sheet).toBeVisible();
    await expect(page.getByTestId('books-close-sheet-meta')).toContainText(`締めの日 ${t.to}`);
    expect((await sheet.boundingBox())!.y, 'the sheet above the checks').toBeLessThan((await page.getByTestId('books-close-list').boundingBox())!.y);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.getByTestId('books-close-sheet-meta')).toBeInViewport();
    await page.screenshot({ path: `${SHOTS}/pc-report.png` });
    await page.getByTestId('books-close-to-progress').click();
    await expect(page.getByTestId('books-close-list')).toBeInViewport();

    // 会計の確定 in 閲覧 › 月次の報告: the same, read only (its buttons are on 月次締め).
    await openTodo(page, 'u-editor-c');
    await openBooksSection(page, 'month-report');
    await expect(page.getByTestId('books-close')).toBeVisible();
    await expect(page.getByTestId('books-close-submit')).toHaveCount(0);
    await expect(page.getByTestId('books-close-reopen')).toHaveCount(0);

    // Taken back, with a reason (optional): the 締めの日 where the close found it (none).
    await openBooksSection(page, 'month-close');
    await page.getByTestId('books-close-reopen').click();
    await expect(page.getByTestId('books-close-reopen-hint')).toContainText(start === null ? '解除すると、締めていない状態に戻ります。' : `解除すると、締めの日は ${start} に戻ります。`);
    await expect(page.getByTestId('books-close-reopen-form')).toContainText('解除する理由（任意）');
    await page.getByTestId('books-close-reopen-reason').fill(`合成の理由：${t.shortLabel}の証憑の入れ忘れ`);
    await page.getByTestId('books-close-reopen-submit').click();
    await expect(page.getByTestId('books-close-notice')).toContainText(`${t.label}の締めを解除しました`);
    expect(await closedThrough(editor)).toBe(start);
    await expect(page.getByTestId('books-close-month')).toHaveText((await monthClose(editor)).target.rangeLabel);
    // The record of the 締めの日 (設定 › 期首と締め) has both, with the reasons.
    const history = (await (await editor.get('/api/books/ledger/openings')).json()).closedHistory;
    expect(history[0]).toMatchObject({
      text: start === null ? `締めを解除しました（前は ${t.to} まで）` : `締めの日を ${t.to} から ${start} に変えました`,
      reason: `${t.label}の締めを解除（合成の理由：${t.shortLabel}の証憑の入れ忘れ）`,
    });
    expect(history[1]).toMatchObject({ text: start === null ? `${t.to} まで締めました` : `締めの日を ${start} から ${t.to} に変えました`, reason: `${t.label}の締め（やること・月の締め）。手で確認の項目：口座ごとに残高が一致` });

    // 現金出納帳 on (put back by withBook): without a count since the month began, 実査 has something left. It is said,
    // the month closes all the same, and the record keeps it (the other specs of the worker may have counted).
    await setSwitch(editor, 'cash', true);
    await page.reload();
    await pick(page, t.month);
    await expect(page.getByTestId('books-close-month')).toHaveText(t.label);
    const cash = page.getByTestId('books-close-cash');
    await expect(cash).toBeVisible();
    if ((await cash.getAttribute('data-state')) === 'open') {
      await expect(cash).toContainText('残りあり');
      await expect(page.getByTestId('books-close-left')).toHaveText('「残りあり」が 1 項目あります。残ったまま締めることもできます。');
      await page.screenshot({ path: `${SHOTS}/pc-left.png`, fullPage: true });
      await page.getByTestId('books-close-submit').click();
      await expect(page.getByTestId('books-close-notice')).toContainText(`${t.label}を締めました`);
      const kept = (await (await editor.get('/api/books/ledger/openings')).json()).closedHistory[0];
      expect(kept.reason).toContain(`${t.label}の締め（やること・月の締め）。残ったまま締めた項目：`);
      // Taken back without a reason.
      await page.getByTestId('books-close-reopen').click();
      await page.getByTestId('books-close-reopen-submit').click();
      await expect(page.getByTestId('books-close-notice')).toContainText(`${t.label}の締めを解除しました`);
      expect((await (await editor.get('/api/books/ledger/openings')).json()).closedHistory[0].reason).toBe(`${t.label}の締めを解除`);
    }
  });
  await editor.dispose();
});

test('K3: several months chosen and closed at once, then opened again at once', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await withBook(editor, { 'month-close': true }, async (t, start) => {
    // The latest month over after the first, whatever is left up to it.
    const v = await monthClose(editor);
    const last = v.choices.at(-1)!.month;
    test.skip(last === t.month, 'only one month of the book is over');
    const u = (await monthClose(editor, last)).target;
    expect(u.ended).toBe(true);
    expect(u.firstMonth).toBe(t.month);

    await openTodo(page, 'u-editor-c');
    await openBooksSection(page, 'month-close');
    await pick(page, u.month);
    await expect(page.getByTestId('books-close-month')).toHaveText(u.rangeLabel);
    await expect(page.getByTestId('books-close')).toContainText(`選んだ月の末日（${u.to}）までを一度に締めます。`);
    const submit = page.getByTestId('books-close-submit');
    await expect(submit).toHaveText(`${u.rangeShortLabel}を締める`);
    await submit.click();
    await expect(page.getByTestId('books-close-notice')).toContainText(`${u.rangeLabel}を締めました`);
    expect(await closedThrough(editor)).toBe(u.to);
    const record = (await (await editor.get('/api/books/ledger/openings')).json()).closedHistory[0];
    expect(record.reason).toContain(`${u.rangeLabel}の締め（やること・月の締め）`);
    // The 1 枚 of the last month closed, from the notice.
    await expect(page.getByTestId('books-close-sheet-open-after')).toHaveText(`役員会に出す 1 枚（${u.label}）を開く`);
    await page.getByTestId('books-close-sheet-open-after').click();
    await expect(page.getByTestId('books-close-sheet-meta')).toContainText(`締めの日 ${u.to}`);
    await page.screenshot({ path: `${SHOTS}/pc-range-closed.png`, fullPage: true });

    // 解除: the months closed at once open again at once (the hint says so).
    await page.getByTestId('books-close-reopen').click();
    await expect(page.getByTestId('books-close-reopen-hint')).toContainText(`（${u.rangeLabel}をまとめて締めたので、まとめて外れます）`);
    await page.getByTestId('books-close-reopen-reason').fill(`合成の理由：まとめて締めた分の見直し`);
    await page.getByTestId('books-close-reopen-submit').click();
    await expect(page.getByTestId('books-close-notice')).toContainText(`${u.rangeLabel}の締めを解除しました`);
    expect(await closedThrough(editor)).toBe(start);
  });
  await editor.dispose();
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the block and the sheet fit the width, every control 44px high', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    await withBook(editor, { 'month-close': true, filebox: true }, async (t) => {
      await openTodo(page, 'u-editor-c');
      await openBooksSection(page, 'month-close');
      const block = page.getByTestId('books-close');
      await expect(block).toBeVisible();
      await pick(page, t.month);
      await expect(page.getByTestId('books-close-filebox')).toHaveAttribute('data-state', 'ok');
      await noSideScroll(page, 'スマホの今月の締め');
      expect(await smallControls(page)).toEqual([]);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.screenshot({ path: `${SHOTS}/phone-todo.png`, fullPage: true });
      await page.getByTestId('books-close-submit').tap();
      await expect(page.getByTestId('books-close-notice')).toContainText(`${t.label}を締めました`);
      await page.getByTestId('books-close-sheet-open-after').tap();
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
