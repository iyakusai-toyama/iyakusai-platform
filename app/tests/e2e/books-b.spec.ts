import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 現金出納帳・金庫 (担当 B) on the demo after the switch to the single-entry book (版 '2', the ledger demo (server: 'ledger')): the part's switch
// turned on from 設定, shown in 口座 (its own tab until 2026-12-11), a movement out of the safe, one of 100,000 yen or more checked by the person who watched
// (u-viewer-b, 会計を見る) and another sent back, a count of the safe with the reason of a difference, the cash
// accounts' book, and a phone's width (375px, touch). The demo's book stays between runs and is shared with the other
// specs of this port: each run writes its own synthetic memos, amounts are read from the API, money only goes out
// in small amounts (the 100,000 yen movements come in), and the period is never closed.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36);
const SMALL = 1_000 + (Date.now() % 500);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setSwitch(ctx: APIRequestContext, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'cash')?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'cash', enabled } })).ok()).toBe(true);
  }
}

async function openCash(page: Page, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await openBooksSection(page, 'cash');
  await expect(page.getByTestId('cash-view')).toBeVisible();
}

async function noSideScroll(page: Page, where: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/** The visible controls of the section lower than 44px (none expected). A check box or a kind is pressed by its label. */
async function smallControls(page: Page, rootId = 'cash-view'): Promise<string[]> {
  return page.getByTestId(rootId).evaluate((root) =>
    [...root.querySelectorAll('button, select, input:not([type="checkbox"]):not([type="radio"]), a, label.cash-kind, label.checkbox')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 44 && el.tagName !== 'A';
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );
}

const money = (n: number) => `${n.toLocaleString('ja-JP')}円`;

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('現金: switched on from 設定, a movement out, one of 100,000 yen checked and one sent back by the person who watched', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await setSwitch(editor, false);

  // Off: no 現金（金庫） section. 会計の確定 turns it on in 会計設定 › 高度な設定.
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-cash')).toHaveCount(0);
  await openBooksSection(page, 'settings');
  await page.getByTestId('books-settings-cat-advanced').click();
  page.once('dialog', (d) => void d.accept());
  await page.getByTestId('books-feature-cash').click();
  await expect(page.getByTestId('books-features').getByRole('status').filter({ hasText: '現金出納帳・金庫' })).toContainText('を有効にしました');
  // 会計 reads the switches once when it opens (BooksView's /api/books/me): the section shows from the next opening.
  await page.reload();
  await openBooksSection(page, 'cash');
  await expect(page.getByTestId('cash-view')).toBeVisible();

  const before = await (await editor.get('/api/books/ledger/cash')).json();
  const cash = before.cashAccounts[0];
  expect(cash.title).toBe('現金');
  // Its balance is on the status bar at the top of 現金（金庫）.
  const cashStatus = page.getByTestId('cash-status-bar');
  await expect(cashStatus).toContainText(money(cash.balanceYen));

  // A movement out of the safe, under the line: in the book at once.
  const form = page.getByTestId('cash-form');
  await page.getByTestId('cash-kind-expense').check();
  await page.getByTestId('cash-amount').fill(String(SMALL));
  await page.getByTestId('cash-category').selectOption({ label: '消耗品費' });
  await page.getByTestId('cash-counterparty').fill('合成ホームセンター');
  await page.getByTestId('cash-memo').fill(`合成の出金 ${RUN}`);
  await expect(page.getByTestId('cash-submit')).toHaveText('登録');
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-saved')).toContainText(`${money(SMALL)}を登録しました`);
  const out = page.getByTestId('cash-entry-row').filter({ hasText: `合成の出金 ${RUN}` });
  await expect(out).toContainText('記録済み');
  await expect(out).toContainText(`−${money(SMALL)}`);
  await expect(cashStatus).toContainText(money(cash.balanceYen - SMALL));
  await expect(page.getByTestId('cash-amount')).toHaveValue('');
  // N4: for the next one only the kind and the day stay; the 科目 and the 相手先 are chosen again.
  await expect(page.getByTestId('cash-kind-expense')).toBeChecked();
  await expect(page.getByTestId('cash-category')).toHaveValue('');
  await expect(page.getByTestId('cash-counterparty')).toHaveValue('');

  // 100,000 yen in: the person who watched must be named (not oneself), then it waits for that person's check.
  await page.getByTestId('cash-kind-income').check();
  await page.getByTestId('cash-amount').fill('100000');
  await expect(form).toContainText('立ち会った人がアプリで確認するまで「確認待ち」');
  await expect(page.getByTestId('cash-submit')).toHaveText('登録して確認を依頼');
  await page.getByTestId('cash-category').selectOption({ label: '協賛金' });
  await page.getByTestId('cash-memo').fill(`合成の協賛金 ${RUN}`);
  await page.getByTestId('cash-submit').click();
  await expect(form.getByRole('alert')).toContainText('立ち会った人を選んでください');
  await expect(page.getByTestId('cash-witness').locator('option', { hasText: '編集担当C' })).toHaveCount(0);
  await page.getByTestId('cash-witness').selectOption({ label: '閲覧担当B' });
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-saved')).toContainText('閲覧担当Bさんの確認を待っています');
  const waiting = page.getByTestId('cash-pending-row').filter({ hasText: `合成の協賛金 ${RUN}` });
  await expect(waiting).toContainText('確認待ち');
  await expect(waiting.getByTestId('cash-confirm')).toHaveCount(0);
  // A second one, to be sent back (its 科目 chosen again: N4).
  await page.getByTestId('cash-amount').fill('100000');
  await page.getByTestId('cash-category').selectOption({ label: '協賛金' });
  await page.getByTestId('cash-memo').fill(`合成の差し戻し ${RUN}`);
  await page.getByTestId('cash-witness').selectOption({ label: '閲覧担当B' });
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-pending-row').filter({ hasText: `合成の差し戻し ${RUN}` })).toBeVisible();
  await expect(page.getByTestId('books-section-cash')).toContainText(/\d/);

  // The person who watched (会計を見る only): not 現金（金庫） of 編集・記帳 (2026-12-21) but 申請 › 現金の立ち会い確認, with only
  // the movements they were named for; checks one, sends the other back with a reason.
  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-cash')).toHaveCount(0);
  await openBooksSection(page, 'cash-witness');
  await expect(page.getByTestId('cash-witness-view')).toBeVisible();
  await expect(page.getByTestId('cash-form')).toHaveCount(0);
  await expect(page.getByTestId('cash-tab-count')).toHaveCount(0);
  await expect(page.getByTestId('cash-status-bar')).toHaveCount(0);
  const mine = page.getByTestId('cash-pending-row').filter({ hasText: `合成の協賛金 ${RUN}` });
  await mine.getByTestId('cash-confirm').click();
  await expect(page.getByTestId('cash-pending-row').filter({ hasText: `合成の協賛金 ${RUN}` })).toHaveCount(0);
  await expect(page.getByTestId('cash-entry-row').filter({ hasText: `合成の協賛金 ${RUN}` })).toContainText('確認済み');
  const back = page.getByTestId('cash-pending-row').filter({ hasText: `合成の差し戻し ${RUN}` });
  await back.getByTestId('cash-return').click();
  await back.getByTestId('cash-return-submit').click();
  await expect(back.getByRole('alert')).toContainText('差し戻す理由');
  await back.getByTestId('cash-return-reason').fill('金額が違う（合成）');
  await back.getByTestId('cash-return-submit').click();
  const sent = page.getByTestId('cash-entry-row').filter({ hasText: `合成の差し戻し ${RUN}` });
  await expect(sent).toContainText('差し戻し');
  await expect(sent).toContainText('金額が違う（合成）');
  // An old link to 現金（金庫） opens this screen.
  await page.goto('/#/books/cash');
  await expect(page.getByTestId('books-section-cash-witness')).toHaveAttribute('aria-current', 'page');

  // In the book: the checked one counts, the sent back one does not.
  const after = await (await editor.get('/api/books/ledger/cash')).json();
  expect(after.cashAccounts[0].balanceYen).toBe(cash.balanceYen - SMALL + 100_000);
  await editor.dispose();
});

test('現金: a count of the safe against the book, the reason of a difference, the cash book', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await setSwitch(editor, true);
  await openCash(page);
  const screen = await (await editor.get('/api/books/ledger/cash')).json();
  const cash = screen.cashAccounts[0];
  const book = (await (await editor.get(`/api/books/ledger/cash/balance?accountId=${cash.accountId}&date=${screen.today}`)).json()).bookYen as number;

  await page.getByTestId('cash-tab-count').click();
  await expect(page.getByTestId('cash-count-book')).toHaveText(money(book));
  await expect(page.getByTestId('cash-count-form')).toContainText('実査は、金庫の現金を数えて、帳簿の残高と比べることです。');
  // Nothing entered: no difference yet, and nothing is kept.
  await expect(page.getByTestId('cash-count-diff')).toHaveText('枚数を入れると出ます');
  await page.getByTestId('cash-count-submit').click();
  await expect(page.getByTestId('cash-count-form').getByRole('alert')).toContainText('金種ごとの枚数を入力してください');
  // One yen short: the pieces add up, the difference shows, a reason is needed.
  const counted = book - 1;
  await page.getByTestId('cash-piece-10000').fill(String(Math.floor(counted / 10_000)));
  await page.getByTestId('cash-piece-1').fill(String(counted % 10_000));
  await expect(page.getByTestId('cash-count-sum')).toHaveText(money(counted));
  await expect(page.getByTestId('cash-count-diff')).toHaveText('現金が帳簿より 1円 少ない');
  await page.getByTestId('cash-count-submit').click();
  await expect(page.getByTestId('cash-count-form').getByRole('alert')).toContainText('差の理由');
  await page.getByTestId('cash-count-reason').fill(`原因を調べる ${RUN}`);
  await page.getByTestId('cash-count-witness').selectOption({ label: '閲覧担当B' });
  await page.getByTestId('cash-count-submit').click();
  // N5: kept, the form closes and the result stays alone (no difference left under an empty form).
  const result = page.getByTestId('cash-count-result');
  await expect(result).toContainText(`帳簿 ${money(book)}`);
  await expect(page.getByTestId('cash-count-form')).toHaveCount(0);
  const row = page.getByTestId('cash-count-row').filter({ hasText: `原因を調べる ${RUN}` });
  await expect(row).toContainText('差あり');
  await expect(row).toContainText('立ち会った人 閲覧担当B');
  // 差を記帳する: the 科目 is chosen (none first), a 出金 of 1 yen on the day counted, its number shown.
  await expect(page.getByTestId('cash-count-settle-category')).toHaveValue('');
  await page.getByTestId('cash-count-settle').click();
  await expect(result.getByRole('alert')).toContainText('科目を選んでください');
  await page.getByTestId('cash-count-settle-category').selectOption({ label: '雑費' });
  await expect(page.getByTestId('cash-count-settle')).toHaveText('差 1円 を記帳する');
  await page.getByTestId('cash-count-settle').click();
  await expect(page.getByTestId('cash-count-settled')).toContainText(/差 1円 を T-\d{4}-\d{6}（雑費・出金）として記帳しました。/);
  expect((await (await editor.get(`/api/books/ledger/cash/balance?accountId=${cash.accountId}&date=${screen.today}`)).json()).bookYen).toBe(counted);
  await expect(row).toContainText(/差は T-\d{4}-\d{6}（雑費） で帳簿に記帳済みです。/);
  await page.screenshot({ path: '.tmp/books-cash/pc-count-settled.png', fullPage: true });
  // Counted again: the form opens empty.
  await page.getByTestId('cash-count-again').click();
  await expect(page.getByTestId('cash-piece-10000')).toHaveValue('');

  // The cash book (帳簿 filtered to the cash account): status bar link opens it directly in cashbook mode.
  await page.getByTestId('cash-open-cashbook').click();
  // Read in 閲覧's 帳簿（取引一覧） (2026-12-21).
  await expect(page).toHaveURL(/#\/books\/ledger-view$/);
  await expect(page.getByTestId('ledger-tx-cashbook-bar')).toBeVisible();
  await expect(page.getByTestId('ledger-tx-account')).toHaveValue(cash.accountId);
  await editor.dispose();
});

test('現金: 預り金 is taken in as 預かる and given back from 預かっているお金 (N8)', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await setSwitch(editor, true);
  // A 預り金 of this run's own (a 補助科目), so the list holds only what this run puts in it.
  const made = await editor.post('/api/books/accounts', { data: { account: { name: '預り金', sub: `合成${RUN}`, kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true } } });
  expect(made.status()).toBe(201);
  const held = (await made.json()).account as { id: string; title: string };
  const who = `合成の出展者 ${RUN}`;
  const amount = 3_000 + (Date.now() % 700);
  await openCash(page);

  // 入金 with 預り金: the kinds read 預かる・返す, and one line says it is not the committee's income.
  await page.getByTestId('cash-kind-income').check();
  await expect(page.getByTestId('cash-kind-words-income')).toHaveText('入金収入');
  await page.getByTestId('cash-category').selectOption(held.id);
  await expect(page.getByTestId('cash-kind-words-income')).toHaveText('預かる（入金）');
  await expect(page.getByTestId('cash-kind-words-expense')).toHaveText('返す（出金）');
  await expect(page.getByTestId('cash-suspense-note')).toContainText('預り金・仮受金は、委員会の収入・支出に入りません');
  await page.getByTestId('cash-form').screenshot({ path: '.tmp/books-cash/pc-held-form.png' });
  await page.getByTestId('cash-amount').fill(String(amount));
  await page.getByTestId('cash-counterparty').fill(who);
  await page.getByTestId('cash-memo').fill(`合成の保証金 ${RUN}`);
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-saved')).toContainText(`${money(amount)}を登録しました`);
  // The 科目 is cleared for the next one (N4): the kinds read 入金・出金 again.
  await expect(page.getByTestId('cash-kind-words-income')).toHaveText('入金収入');

  // 預かっているお金: the 相手先 with what is held; 返す fills the form in as a 出金 of the same 科目 and 相手先.
  const row = page.getByTestId('cash-held-row').filter({ hasText: who });
  await expect(row).toContainText(money(amount));
  await expect(row).toContainText(held.title);
  await page.screenshot({ path: '.tmp/books-cash/pc-held.png', fullPage: true });
  await row.getByTestId('cash-held-return').click();
  await expect(page.getByTestId('cash-kind-expense')).toBeChecked();
  await expect(page.getByTestId('cash-kind-words-expense')).toHaveText('返す（出金）');
  await expect(page.getByTestId('cash-category')).toHaveValue(held.id);
  await expect(page.getByTestId('cash-amount')).toHaveValue(amount.toLocaleString('en-US'));
  await expect(page.getByTestId('cash-counterparty')).toHaveValue(who);
  await page.getByTestId('cash-submit').click();
  await expect(page.getByTestId('cash-saved')).toContainText(`${money(amount)}を登録しました`);
  // Given back: nothing is held for that 相手先 any more.
  await expect(page.getByTestId('cash-held-row').filter({ hasText: who })).toHaveCount(0);
  const after = await (await editor.get('/api/books/ledger/cash')).json();
  expect(after.held.filter((r: { accountId: string }) => r.accountId === held.id)).toEqual([]);
  await editor.dispose();
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('every view fits the width and every control is 44px high, with its forms and errors open', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    await setSwitch(editor, true);
    await openCash(page);
    await expect(page.getByTestId('cash-form')).toBeVisible();
    await page.getByTestId('cash-submit').click(); // nothing put in: the error under the amount
    await expect(page.getByTestId('cash-form').getByRole('alert')).toBeVisible();
    await page.getByTestId('cash-kind-move').check();
    await expect(page.getByTestId('cash-to')).toBeVisible();
    await noSideScroll(page, '出し入れ（移動・エラー）');
    expect(await smallControls(page)).toEqual([]);
    const voidable = page.getByTestId('cash-entry-row').filter({ has: page.getByTestId('cash-void') }).first();
    if (await voidable.count()) {
      await voidable.getByTestId('cash-void').click();
      // The button gives way to the reason's form (one open at a time), so the row is found by the form now.
      const reasonForm = page.getByTestId('cash-void-form');
      await expect(reasonForm.getByTestId('cash-void-reason')).toBeVisible();
      await noSideScroll(page, '取り消しの理由');
      expect(await smallControls(page)).toEqual([]);
      await reasonForm.getByRole('button', { name: 'キャンセル' }).click();
      await expect(reasonForm).toHaveCount(0);
    }

    await page.getByTestId('cash-tab-count').click();
    await expect(page.getByTestId('cash-count-form')).toBeVisible();
    await page.getByTestId('cash-piece-1000').fill('1');
    await expect(page.getByTestId('cash-count-diff')).not.toHaveText('…');
    await noSideScroll(page, '実査');
    expect(await smallControls(page)).toEqual([]);

    // Cash settings moved to 会計設定 › 記帳・照合ルール.
    await openBooksSection(page, 'settings');
    await page.getByTestId('books-settings-cat-rules').click();
    await expect(page.getByTestId('cash-settings')).toBeVisible();
    await noSideScroll(page, '設定');
    expect(await smallControls(page, 'cash-settings')).toEqual([]);
    await editor.dispose();
  });
});
