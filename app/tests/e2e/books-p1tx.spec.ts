import { readFileSync } from 'node:fs';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 帳簿・記帳 after the switch (版 '2', the single-entry book, 担当 P1-4, 2026-12-04), on the demo of the ledger demo (server: 'ledger')
// (SMM_DEMO_BOOKS_VERSION=2, playwright.config.ts): the year's transactions are listed, an entry made by hand appears in
// the list and can be withdrawn with a reason, and on a phone (375px, touch) the list, the form and the opened
// transaction fit the width with every tapped control at least 44px high. The demo's synthetic book only; the book
// stays between runs (the demo reset leaves it), so each run writes its own words and counts nothing exactly.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36);
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function openLedger(page: Page, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await openBooksSection(page, 'ledger');
  await expect(page.getByTestId('ledger-tx')).toBeVisible();
}

/** Makes an expense from the form (支出 is chosen first), from 現金 to 消耗品費. */
async function makeExpense(page: Page, memo: string, amount: string) {
  await page.getByTestId('ledger-tx-new').click();
  const form = page.getByTestId('tx-form');
  await expect(form).toBeVisible();
  await expect(form.getByTestId('tx-kind-expense')).toBeChecked();
  await form.getByTestId('tx-amount').fill(amount);
  await form.getByTestId('tx-account').selectOption({ label: '現金' });
  await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
  await form.getByTestId('tx-memo').fill(memo);
  await form.getByTestId('tx-department').fill('企画課');
  await form.getByTestId('tx-submit').click();
  await expect(page.getByRole('status').filter({ hasText: '記帳しました' })).toBeVisible();
  await expect(page.getByTestId('tx-pane').getByRole('heading', { level: 2 })).toHaveText(memo);
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('the single-entry book: listed newest first, an entry made appears, and it is withdrawn with a reason', async ({ page }) => {
  await openLedger(page);
  // The new screen, not the journals' one (版 '2').
  await expect(page.getByTestId('books-ledger')).toHaveCount(0);
  const rows = page.getByTestId('ledger-tx-row');
  await expect(rows.filter({ hasText: 'ポスター印刷' })).toHaveCount(1);
  // The demo's 移動 reads from → to, its 付け替え from → to, without 借方・貸方.
  await expect(rows.filter({ hasText: '小口現金の補充' })).toContainText('普通預金 → 現金');
  await expect(rows.filter({ hasText: '科目の付け替え（デモ）' })).toContainText('消耗品費 → 事務用品費');
  await expect(page.getByTestId('ledger-tx')).not.toContainText('借方');

  const memo = `合成の画用紙 ${RUN}`;
  await makeExpense(page, memo, '1,234');
  const made = rows.filter({ hasText: memo });
  await expect(made).toHaveCount(1);
  // The table (a wide screen): 出金 in its column; 手入力 is the usual source and carries no badge.
  await expect(made.locator('td.num').nth(1)).toHaveText('1,234円');
  await expect(made.getByTestId('ledger-tx-receipt')).toHaveText('なし');
  await expect(made).not.toContainText('手入力');
  // Newest first: today's entry is above the demo's rows of earlier days.
  await expect(rows.first()).toContainText(memo);

  // Withdrawn: a reason is asked; it leaves the list and comes back with 取り消し when the withdrawn ones are shown.
  const pane = page.getByTestId('tx-pane');
  await pane.getByTestId('tx-void').click();
  await pane.getByTestId('tx-confirm').click();
  await expect(pane.getByRole('alert')).toContainText('理由');
  await pane.getByTestId('tx-reason-input').fill('試験で取り消す');
  await pane.getByTestId('tx-confirm').click();
  await expect(page.getByRole('status').filter({ hasText: '取り消しました' })).toBeVisible();
  await expect(rows.filter({ hasText: memo })).toHaveCount(0);
  await expect(pane.locator('.status.warning')).toContainText('理由: 試験で取り消す');
  if ((await page.getByTestId('ledger-tx-voided').count()) === 0) await page.getByTestId('ledger-tx-more').click();
  await page.getByTestId('ledger-tx-voided').check();
  await expect(rows.filter({ hasText: memo })).toContainText('取り消し');

  // The revisions keep who did what and why.
  await pane.getByTestId('tx-revisions').locator('summary').click();
  await expect(pane.getByTestId('tx-revisions')).toContainText('取り消しました（理由: 試験で取り消す）');
  await expect(pane.getByTestId('tx-revisions')).toContainText('記帳しました');
});

test('the table (2026-12-11): the whole width, totals, one account\'s balance, receipts and the smallest amount, sorting and a CSV file', async ({ page }) => {
  await openLedger(page);
  const table = page.getByTestId('ledger-tx-table');
  await expect(table).toBeVisible();
  // Nothing at the right until a row is opened.
  await expect(page.getByText('一覧から選ぶと、取引の中身と変更した記録を見られます。')).toHaveCount(0);
  // 口座 and 科目 have columns of their own; the number is under the date (2026-12-20, H3: no columns of 番号 and 区分).
  await expect(table.getByRole('columnheader', { name: '口座' })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: '番号' })).toHaveCount(0);
  await expect(page.getByTestId('ledger-tx-row').first().locator('.ledger-tx-date')).toContainText(/T-\d{4}-\d{6}/);
  await expect(table.getByRole('columnheader', { name: '残高' })).toHaveCount(0);
  await expect(page.getByTestId('ledger-tx-totals')).toContainText('合計（');
  // A 移動 without an account chosen is in neither column.
  await expect(page.getByTestId('ledger-tx-row').filter({ hasText: '小口現金の補充' }).locator('.ledger-tx-transfer')).toHaveText('移動 50,000円');

  // One account: its balance on each row, and the 移動 on its side.
  await page.getByTestId('ledger-tx-account').selectOption({ label: '普通預金' });
  await expect(table.getByRole('columnheader', { name: '残高' })).toBeVisible();
  const move = page.getByTestId('ledger-tx-row').filter({ hasText: '小口現金の補充' });
  await expect(move.locator('td.num').nth(1)).toHaveText('50,000円');
  await expect(move.locator('td.num').nth(2)).toHaveText(/^[−\d,]+円$/);
  await expect(page.getByTestId('ledger-tx-clear')).toBeVisible();

  // 証憑 without, at least 50,000 yen: the receipts the 5万円 rule asks for.
  await page.getByTestId('ledger-tx-more').click();
  await page.getByTestId('ledger-tx-receipts').selectOption('without');
  await page.getByTestId('ledger-tx-min').fill('50,000');
  await expect(page.getByTestId('ledger-tx-row').filter({ hasText: 'ポスター印刷' })).toHaveCount(1);
  // Folded, the button says how many of the other conditions are set.
  await page.getByTestId('ledger-tx-more').click();
  await expect(page.getByTestId('ledger-tx-more')).toHaveText('ほかの条件（2）');
  for (const cell of await page.getByTestId('ledger-tx-receipt').allTextContents()) expect(cell).toBe('なし');
  await page.getByTestId('ledger-tx-clear').click();
  await expect(table.getByRole('columnheader', { name: '残高' })).toHaveCount(0);

  // Sorted by 出金, largest first; the header says so.
  await page.getByTestId('ledger-tx-sort-out').click();
  await expect(table.getByRole('columnheader', { name: /出金/ })).toHaveAttribute('aria-sort', 'descending');
  const outs = (await page.getByTestId('ledger-tx-row').evaluateAll((rows) => rows.map((r) => r.querySelectorAll('td.num')[1]?.textContent ?? ''))).filter((t) => /^[\d,]+円$/.test(t)).map((t) => Number(t.replace(/[,円]/g, '')));
  expect(outs.length).toBeGreaterThan(1);
  expect([...outs].sort((a, b) => b - a)).toEqual(outs);

  // The CSV file of what is listed.
  const download = page.waitForEvent('download');
  await page.getByTestId('ledger-tx-csv').click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^帳簿_\d{4}年度\.csv$/);
  const text = readFileSync((await file.path())!, 'utf8');
  expect(text.startsWith('\ufeff"日付","発生日","番号","区分"')).toBe(true);
  expect(text).toContain('"ポスター印刷"');

  // A row opens the transaction at the right; the table keeps its rows, with 口座 and 科目 under 摘要.
  await page.getByTestId('ledger-tx-row').filter({ hasText: 'ポスター印刷' }).click();
  await expect(page.getByTestId('tx-pane').getByRole('heading', { level: 2 })).toHaveText('ポスター印刷');
  await expect(table).toBeVisible();
  await expect(table.getByRole('columnheader', { name: '口座' })).toHaveCount(0);
  await expect(page.getByTestId('ledger-tx-row').filter({ hasText: 'ポスター印刷' }).getByRole('button')).toHaveAttribute('aria-current', 'true');
});

test('レポート\'s names open 帳簿 narrowed to their account or 科目 (2026-12-11)', async ({ page }) => {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-reports').click();
  await page.getByRole('button', { name: '普通預金の取引を帳簿で見る' }).first().click();
  await expect(page.getByTestId('ledger-tx')).toBeVisible();
  await expect(page.getByTestId('ledger-tx-account').locator('option:checked')).toHaveText('普通預金');
  await expect(page.getByTestId('ledger-tx-table').getByRole('columnheader', { name: '残高' })).toBeVisible();

  await page.getByTestId('books-section-reports').click();
  await page.getByRole('button', { name: '広告宣伝費の取引を帳簿で見る' }).first().click();
  await expect(page.getByTestId('ledger-tx-category')).toBeVisible();
  await expect(page.getByTestId('ledger-tx-category').locator('option:checked')).toHaveText('広告宣伝費');
  await expect(page.getByTestId('ledger-tx-row').filter({ hasText: 'ポスター印刷' })).toHaveCount(1);
  // Read once: 帳簿 opened again from its tab has no conditions.
  await page.getByTestId('books-section-reports').click();
  await page.getByTestId('books-section-ledger').click();
  await expect(page.getByTestId('ledger-tx-account').locator('option:checked')).toHaveText('すべて');
});

test('on a PC the list scrolls on its own: a row far down opens with its pane in view (2026-12-12)', async ({ page }) => {
  // A short window, so the list is longer than it (the list sticks under the tabs and scrolls by itself, payments.css).
  await page.setViewportSize({ width: 1280, height: 560 });
  await openLedger(page);
  const list = page.locator('.pay-list');
  await expect(page.getByTestId('ledger-tx-row').first()).toBeVisible();
  expect(await list.evaluate((el) => ({ scrolls: el.scrollHeight > el.clientHeight, position: getComputedStyle(el).position, overflow: getComputedStyle(el).overflowY }))).toEqual({ scrolls: true, position: 'sticky', overflow: 'auto' });
  // The list is scrolled to its end, not the page; the last row opens, and the opened one is at the top, in view.
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.getByTestId('ledger-tx-row').last().click();
  await expect(page.getByTestId('tx-pane').getByRole('heading', { level: 2 })).toBeInViewport();
  // The list kept its place (it did not jump back to its first rows when the row opened beside it).
  expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
});

test('a reader sees the list and an opened transaction, without the buttons that write', async ({ page }) => {
  // 会計を見る reads 閲覧 › 帳簿（取引一覧） (2026-12-21); 取引の記帳・修正 is not offered.
  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-ledger')).toHaveCount(0);
  await openBooksSection(page, 'ledger-view');
  await expect(page.getByTestId('ledger-tx')).toBeVisible();
  await expect(page.getByTestId('ledger-tx-new')).toHaveCount(0);
  await page.getByTestId('ledger-tx-row').filter({ hasText: 'ポスター印刷' }).click();
  await expect(page.getByTestId('tx-pane')).toContainText('広告宣伝費');
  await expect(page.getByTestId('tx-edit')).toHaveCount(0);
  await expect(page.getByTestId('tx-void')).toHaveCount(0);
});

test('a transaction the claims made: changed on their screen (the buttons say why), its 科目 here', async ({ page, playwright, baseURL }) => {
  // A claim filed, approved and paid back through the API (A-2): its payment is a 支出 of the source 立替精算.
  const member = await as(playwright, baseURL!, 'u-noaccess-d');
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const purpose = `合成の延長コード ${RUN}`;
  const filed = await member.post('/api/books/claims', {
    data: { clientToken: `e2e-books-p1tx-${RUN}-claim`, claim: { spentOn: today(), amountYen: 2_200, payee: '合成電器', purpose, department: '', accountId: null, preapproval: '' } },
  });
  expect(filed.ok()).toBe(true);
  const claim = (await filed.json()).claim as { id: string; version: number };
  const accounts = (await (await editor.get('/api/books/settings')).json()).accounts as { id: string; name: string }[];
  const id = (name: string) => accounts.find((a) => a.name === name)!.id;
  const approved = await editor.post(`/api/books/claims/${claim.id}/approve`, { data: { expectedVersion: claim.version, accountId: id('消耗品費') } });
  expect(approved.ok()).toBe(true);
  const paid = await editor.post('/api/books/claims/pay', { data: { paidOn: today(), moneyAccountId: id('現金'), claims: [{ id: claim.id, expectedVersion: (await approved.json()).claim.version }] } });
  expect(paid.ok()).toBe(true);

  await openLedger(page);
  const row = page.getByTestId('ledger-tx-row').filter({ hasText: purpose });
  await expect(row).toContainText('立替精算');
  await row.click();
  const pane = page.getByTestId('tx-pane');
  await expect(pane.locator('#tx-blocked')).toContainText('「立替の確認・返金」の画面');
  await expect(pane.getByTestId('tx-edit')).toBeDisabled();
  await expect(pane.getByTestId('tx-void')).toBeDisabled();
  await expect(pane.getByTestId('tx-item')).toContainText('立替精算の未払を払ったもの');

  // 科目を直す is for it: unchanged is asked again, a reason is asked, then it is kept in the revisions.
  await pane.getByTestId('tx-recategorize').click();
  await pane.getByTestId('tx-confirm').click();
  await expect(pane.getByRole('alert')).toContainText('科目が今と同じ');
  await pane.getByTestId('tx-recategorize-category').selectOption({ label: '事務用品費' });
  await pane.getByTestId('tx-reason-input').fill('文具だった');
  await pane.getByTestId('tx-confirm').click();
  await expect(page.getByRole('status').filter({ hasText: '科目を変更しました' })).toBeVisible();
  await expect(pane).toContainText('事務用品費');
  await pane.getByTestId('tx-revisions').locator('summary').click();
  await expect(pane.getByTestId('tx-revisions')).toContainText('科目: 消耗品費 → 事務用品費');
  await member.dispose();
  await editor.dispose();
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

  /** Nothing wider than the screen, and every visible control of the section at least 44px high. */
  async function fits(page: Page, where: string) {
    const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
    expect(size.content, `${where}: no sideways scroll`).toBeLessThanOrEqual(size.viewport);
    const small = await page.getByTestId('ledger-tx').evaluate((root) =>
      [...root.querySelectorAll<HTMLElement>('button, select, input:not([type="checkbox"]):not([type="radio"]), .books-form-choice, .ledger-tx-kind, .ledger-tx-check, summary')]
        .filter((el) => el.offsetParent !== null && !el.classList.contains('sr-only'))
        .map((el) => ({ what: el.dataset.testid ?? el.textContent?.trim().slice(0, 20) ?? el.tagName, h: el.getBoundingClientRect().height }))
        .filter((r) => r.h < 44),
    );
    expect(small, `${where}: controls under 44px`).toEqual([]);
  }

  // The chip over the list while it is read again (LoadStatus) had a 28px button on a touch screen; the test below met
  // it only when a second, needless read of the list fell on the moment it measured (2026-12-25).
  test('the list is read once on opening, and the button of the chip shown while it is read again is 44px high', async ({ page }) => {
    let reads = 0;
    let hold: Promise<void> | null = null;
    await page.route(/\/api\/books\/ledger\/tx\?/, async (route) => {
      reads += 1;
      await hold;
      await route.fallback();
    });
    await openLedger(page);
    await expect(page.getByTestId('ledger-tx-row').first()).toBeVisible();
    await page.waitForTimeout(600); // past the 250ms wait of the typed conditions
    expect(reads, 'the list is read once').toBe(1);

    let answer = () => {};
    hold = new Promise((resolve) => { answer = resolve; });
    await page.getByTestId('ledger-tx-more').tap();
    await page.getByTestId('ledger-tx-voided').check();
    const chip = page.getByTestId('ledger-tx').locator('.status-reloading');
    await expect(chip.getByRole('button', { name: 'キャンセル' })).toBeVisible();
    await fits(page, 'the list being read again');
    answer();
    await expect(chip).toHaveCount(0);
    expect(reads, 'read again for the condition').toBe(2);
  });

  test('the list, the form and the opened transaction fit, and an entry is made and withdrawn by tapping', async ({ page }) => {
    await openLedger(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a touch screen').toBe(true);
    await expect(page.getByTestId('ledger-tx-row').first()).toBeVisible();
    await fits(page, 'the list');
    await page.getByTestId('ledger-tx-more').tap();
    await expect(page.getByTestId('ledger-tx-category')).toBeVisible();
    await fits(page, 'the other conditions');

    await page.getByTestId('ledger-tx-new').tap();
    const form = page.getByTestId('tx-form');
    await expect(form).toBeVisible();
    // One column: the form alone, with the way back.
    await expect(page.getByTestId('ledger-tx-row').first()).toBeHidden();
    await form.getByTestId('tx-accrual-toggle').tap();
    await expect(form.getByTestId('tx-accrual')).toBeVisible();
    await fits(page, 'the form');
    await form.getByTestId('tx-accrual-toggle').tap();

    // A long 摘要 and 相手先 without a break (a pasted reference) wrap instead of widening the page.
    const memo = `合成の模造紙 ${RUN} ${'X'.repeat(160)}`;
    await form.getByTestId('tx-amount').fill('880');
    await form.getByTestId('tx-account').selectOption({ label: '現金' });
    await form.getByTestId('tx-category').selectOption({ label: '消耗品費' });
    await form.getByTestId('tx-counterparty').fill('Y'.repeat(60));
    await form.getByTestId('tx-memo').fill(memo);
    await form.getByTestId('tx-submit').tap();
    const pane = page.getByTestId('tx-pane');
    await expect(pane.getByRole('heading', { level: 2 })).toHaveText(memo);
    await fits(page, 'the opened transaction');

    await pane.getByTestId('tx-void').tap();
    await pane.getByTestId('tx-reason-input').fill('試験で取り消す');
    await fits(page, 'the reason asked');
    await pane.getByTestId('tx-confirm').tap();
    await expect(page.getByRole('status').filter({ hasText: '取り消しました' })).toBeVisible();
    await fits(page, 'withdrawn');
    await page.getByRole('button', { name: '← 一覧に戻る' }).tap();
    await expect(page.getByTestId('ledger-tx-row').filter({ hasText: memo })).toHaveCount(0);
    await expect(page.getByTestId('ledger-tx-row').first()).toBeVisible();
    // In the list too (shown with the withdrawn ones; the other conditions are still open from the start).
    if (!(await page.getByTestId('ledger-tx-voided').isVisible())) await page.getByTestId('ledger-tx-more').tap();
    await page.getByTestId('ledger-tx-voided').check();
    await expect(page.getByTestId('ledger-tx-row').filter({ hasText: memo })).toHaveCount(1);
    await fits(page, 'the list with a long 摘要');
  });
});
