import type { APIRequestContext, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 記帳テストの再試験 (2026-12-20) on 口座 › 銀行明細, on a PC (1280×800):
// - A's first wish: after a CSV import the old 未処理 lines (6〜11 月) and this month's stood together. The list is
//   narrowed to a month or to the last import (「表示する行」); right after an import it shows that import only; the
//   tabs count inside the narrowing, which says so; 絞り込みを解除 shows every month again. 残高照合's
//   ［その n 行だけを表示］ is a narrowing of its own and lifts the month.
// - A move from a line (ATM の預け入れ・引き出し) has both of its accounts filled whichever the way of the line: the
//   line's account on its side and the one cash account on the other, said in one line (現金 → 普通預金（この行は入金）).
// - 残高照合 and the account's bar say the difference with the books as the subject (帳簿が銀行より ◯円 少ない).
// The single-entry book (版 '2'), 明細から記帳 (statements) on for this file. The books are shared by the specs of a
// worker: every line is this run's own (RUN). Synthetic names and amounts only.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';
let year = 2026;
let { slash, compact } = daysOf(year);
let prevStatements = false;

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setStatements(ctx: APIRequestContext, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === 'statements')?.enabled === true;
  if (was !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'statements', enabled } })).ok()).toBe(true);
  return was;
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  year = await bookYear(ctx);
  ({ slash, compact } = daysOf(year));
  prevStatements = await setStatements(ctx, true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await setStatements(ctx, prevStatements);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

/** Lines into the bank's statement through the API, with balances of their own. */
async function importRows(editor: APIRequestContext, bank: string, rows: [date: string, description: string, deposit: string, withdrawal: string][]) {
  let balance = 600_000;
  const cells = rows.map(([date, description, deposit, withdrawal], i) => {
    balance += deposit ? Number(deposit) : -Number(withdrawal);
    return { line: i + 2, date, description, deposit, withdrawal, balance: String(balance) };
  });
  const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows: cells } })).json();
  expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows: cells, planToken: preview.planToken } })).ok()).toBe(true);
}

/** A statement in the shape GMO gives it (日付・摘要・入金金額・出金金額・残高・メモ, YYYYMMDD). */
function csv(rows: [date: string, description: string, deposit: string, withdrawal: string, balance: string][]): Buffer {
  const quote = (s: string) => `"${s}"`;
  return Buffer.from([['日付', '摘要', '入金金額', '出金金額', '残高', 'メモ'], ...rows.map((r) => [...r, ''])].map((r) => r.map(quote).join(',')).join('\r\n') + '\r\n');
}

const yenOf = (n: number) => `${n.toLocaleString('ja-JP')}円`;
const countOf = (page: Page, tab: string) => page.getByTestId(`stmt-tab-${tab}`).locator('.books-v2-utab-count');

test('PC: 月と最後に取り込んだ分で絞る・タブの件数・解除・残高照合とぶつからない、移動の口座はどちらの向きも入る', async ({ page, playwright, baseURL }) => {
  test.setTimeout(180_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const settings = await (await editor.get('/api/books/settings')).json();
  const idOf = (name: string) => (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === name && a.sub === '')!.id;
  const bank = idOf('普通預金');
  const cash = idOf('現金');
  // The demo has one cash account: that is the one a move fills in.
  const overview = await (await editor.get('/api/books/ledger/statements')).json();
  expect((overview.accounts as { cash: boolean; active: boolean }[]).filter((a) => a.cash && a.active)).toHaveLength(1);

  // Old lines of October (as left from an earlier import), then November's through the screen. The days are before the
  // other specs' December lines (books-statements-reconcile reads the statement's last day), in the books' first year
  // (it starts in January).
  await importRows(editor, bank, [
    [slash('10-24'), `OLD-A-${RUN}`, '1111', ''],
    [slash('10-25'), `OLD-B-${RUN}`, '', '2222'],
  ]);
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'accounts');
  const row = (text: string) => page.getByTestId('stmt-row').filter({ hasText: text });
  const filter = page.getByTestId('stmt-filter');
  const note = page.getByTestId('stmt-filter-note');
  await expect(row(`OLD-A-${RUN}`)).toBeVisible();
  await expect(filter).toHaveValue('all');
  await expect(note).toHaveCount(0);
  // The months with lines are offered, October among them, with what is left in each.
  await expect(filter.locator(`option[value="${year}-10"]`)).toHaveText(/年10月/);

  await page.getByTestId('stmt-import-open').click();
  await page.getByTestId('stmt-import-file').setInputFiles({
    name: `statement-month-${RUN}.csv`,
    mimeType: 'text/csv',
    buffer: csv([
      [compact('11-21'), `SHOP-${RUN}`, '', '1357', '700000'],
      [compact('11-22'), `ATM-IN-${RUN}`, '3071', '', '703071'],
      [compact('11-23'), `ATM-OUT-${RUN}`, '', '20093', '682978'],
    ]),
  });
  await page.getByTestId('stmt-import-check').click();
  await expect(page.getByTestId('stmt-plan-counts')).toContainText('新しい行 3 件（入金 1・出金 2）');
  await page.getByTestId('stmt-import-commit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('明細を 3 行取り込みました');

  // Right after the import: that import only, the tabs counting inside it, and the note saying so.
  await expect(filter).toHaveValue('last');
  await expect(filter.locator('option[value="last"]')).toContainText('最後に取り込んだ分');
  await expect(page.getByTestId('stmt-row')).toHaveCount(3);
  await expect(row(RUN)).toHaveCount(3);
  await expect(row(`OLD-A-${RUN}`)).toHaveCount(0);
  await expect(countOf(page, 'open')).toHaveText('3');
  await expect(note).toContainText('最後に取り込んだ分の行だけを表示しています');
  await expect(note).toContainText('タブの件数も、この中の件数です');
  await expect(page.getByTestId('stmt-filter-clear')).toHaveText('絞り込みを解除');
  // The page comes back to the head of the statement (it stayed where the import's pane ended).
  await expect(filter).toBeInViewport();
  await expect(note).toBeInViewport();
  await page.screenshot({ path: `${SHOTS}/stmt-month-1-last-import.png` });

  // A move from a line of money in (ATM の預け入れ): 現金 → 普通預金, both filled; the line's own side stays.
  await row(`ATM-IN-${RUN}`).click();
  const pane = page.getByTestId('stmt-pane');
  await pane.getByTestId('stmt-pane-tab-new').click();
  await pane.getByTestId('tx-kind-move').check();
  await expect(pane.getByTestId('tx-account')).toHaveValue(cash);
  await expect(pane.getByTestId('tx-to-account')).toHaveValue(bank);
  await expect(pane.getByTestId('tx-to-account')).toBeDisabled();
  await expect(pane.getByTestId('tx-move-way')).toHaveText('現金 → 普通預金（この行は入金）');
  await page.screenshot({ path: `${SHOTS}/stmt-month-2-move-in.png` });
  await pane.getByTestId('tx-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('を登録しました（3,071円）');

  // A move from a line of money out (ATM の引き出し): 普通預金 → 現金, both filled.
  await row(`ATM-OUT-${RUN}`).click();
  await expect(pane).toContainText('出金 20,093円');
  await pane.getByTestId('stmt-pane-tab-new').click();
  await pane.getByTestId('tx-kind-move').check();
  await expect(pane.getByTestId('tx-account')).toHaveValue(bank);
  await expect(pane.getByTestId('tx-account')).toBeDisabled();
  await expect(pane.getByTestId('tx-to-account')).toHaveValue(cash);
  await expect(pane.getByTestId('tx-move-way')).toHaveText('普通預金 → 現金（この行は出金）');
  // Emptied by hand, the move is stopped before it is sent (and says which side is missing).
  await pane.getByTestId('tx-to-account').selectOption('');
  await expect(pane.getByTestId('tx-move-way')).toContainText('移す先の口座を選んでください');
  await pane.getByTestId('tx-submit').click();
  await expect(pane).toContainText('移す先の口座を選んでください。');
  await pane.getByTestId('tx-to-account').selectOption(cash);
  await pane.getByTestId('tx-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('を登録しました（20,093円）');

  // What was written: two moves, each with the line's account on its own side and the cash account on the other.
  const booked = await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}&state=booked`)).json();
  for (const [text, from, to] of [
    [`ATM-IN-${RUN}`, cash, bank],
    [`ATM-OUT-${RUN}`, bank, cash],
  ] as const) {
    const line = (booked.lines as { description: string; booked: { txs: { id: string }[] } }[]).find((l) => l.description === text)!;
    const tx = (await (await editor.get(`/api/books/ledger/tx/${line.booked.txs[0]!.id}`)).json()).tx;
    expect(tx, text).toMatchObject({ kind: 'move', accountId: from, toAccountId: to });
  }

  // The narrowing stays as the lines are dealt with: one 未処理 line left in the last import.
  await page.getByTestId('stmt-pane-close').click();
  await expect(filter).toHaveValue('last');
  await expect(countOf(page, 'open')).toHaveText('1');
  await expect(page.getByTestId('stmt-row')).toHaveCount(1);
  await expect(countOf(page, 'booked')).toHaveText('2');
  // A tab with nothing inside the narrowing says so, and how to see every month.
  await page.getByTestId('stmt-tab-excluded').click();
  await expect(page.getByTestId('stmt-filter-empty')).toContainText('最後に取り込んだ分に帳簿に入れない行はありません。「絞り込みを解除」で、すべての月を表示します。');
  await page.getByTestId('stmt-tab-open').click();

  // 絞り込みを解除: every month again, the note gone, the tabs counting the whole account.
  await page.getByTestId('stmt-filter-clear').click();
  await expect(filter).toHaveValue('all');
  await expect(note).toHaveCount(0);
  await expect(row(RUN)).toHaveCount(3);

  // A month: its lines only, the tab's count the rows shown, in every tab.
  await filter.selectOption(`${year}-10`);
  await expect(row(RUN)).toHaveCount(2);
  await expect(note).toContainText(`${year}年10月の行だけを表示しています`);
  await expect(countOf(page, 'open')).toHaveText(String(await page.getByTestId('stmt-row').count()));
  await page.getByTestId('stmt-tab-all').click();
  await expect(filter).toHaveValue(`${year}-10`);
  await expect(row(`ATM-IN-${RUN}`)).toHaveCount(0);
  await expect(countOf(page, 'all')).toHaveText(String(await page.getByTestId('stmt-row').count()));
  await page.getByTestId('stmt-tab-booked').click();
  await expect(countOf(page, 'booked')).toHaveText(String(await page.getByTestId('stmt-row').count()));
  await page.getByTestId('stmt-tab-open').click();
  await page.screenshot({ path: `${SHOTS}/stmt-month-3-november.png` });

  // 残高照合's ［その n 行だけを表示］ is a narrowing of its own: it lifts the month, and a month chosen lifts it.
  const show = page.getByTestId('stmt-rec-show-missing');
  if (await show.isVisible()) {
    await show.click();
    await expect(page.getByTestId('stmt-missing')).toBeVisible();
    await expect(filter).toHaveValue('all');
    await expect(note).toHaveCount(0);
    await filter.selectOption(`${year}-11`);
    await expect(page.getByTestId('stmt-missing')).toHaveCount(0);
    await expect(row(`SHOP-${RUN}`)).toHaveCount(1);
    await expect(row(`OLD-A-${RUN}`)).toHaveCount(0);
  } else {
    console.info('残高照合 shows no missing lines on this run: the clash with ［その n 行だけを表示］ is not checked');
  }
  await page.getByTestId('stmt-filter-clear').click();
  await expect(filter).toHaveValue('all');

  // The difference with the books as the subject, the same in the account's bar and in 残高照合's 説明を見る.
  const now = await (await editor.get('/api/books/ledger/statements')).json();
  const last = (now.accounts as { accountId: string; statementBalance: { diffYen: number; date: string } | null }[]).find((a) => a.accountId === bank)!.statementBalance;
  if (last && last.diffYen !== 0) {
    const amount = yenOf(Math.abs(last.diffYen));
    const words = last.diffYen > 0 ? `帳簿が銀行より ${amount} 少ない（銀行の明細が ${amount} 多い）` : `帳簿が銀行より ${amount} 多い（銀行の明細が ${amount} 少ない）`;
    await expect(page.getByTestId('money-accounts-diff')).toContainText(words);
    await page.getByTestId('stmt-rec-more-toggle').click();
    await expect(page.getByTestId('stmt-rec-more')).toContainText(words);
    // The bar with the longer words, at both laptop sizes: how tall it is (its height is logged, not bound).
    for (const [w, h] of [
      [1280, 800],
      [1366, 768],
    ] as const) {
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => window.scrollTo(0, 0));
      const bar = (await page.getByTestId('money-accounts-card').boundingBox())!;
      console.info(`口座の帯 ${w}x${h}: ${Math.round(bar.y)}–${Math.round(bar.y + bar.height)}px（高さ ${Math.round(bar.height)}px）`);
      await page.screenshot({ path: `${SHOTS}/stmt-month-4-bar-${w}.png` });
    }
    await page.setViewportSize({ width: 1280, height: 800 });
  } else {
    console.info('the statement and the books agree on this run: the words of a difference are checked by the unit test');
  }
  await editor.dispose();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('表示する行 has a line of its own: the label on one line above, the select within the width', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'accounts');
    const filter = page.getByTestId('stmt-filter');
    await expect(filter).toBeVisible();
    const box = (await filter.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375);
    expect(box.height).toBeGreaterThanOrEqual(44);
    const label = await filter.evaluate((select) => {
      const range = document.createRange();
      range.selectNodeContents(select.closest('label')!.firstChild!);
      return range.getBoundingClientRect().height;
    });
    expect(label, 'the label on one line').toBeLessThan(30);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  });
});
