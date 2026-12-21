import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 未収・未払の項目を片付ける (版 '2', P1-9, 2026-12-07), on the demo of the ledger demo (server: 'ledger') (SMM_DEMO_BOOKS_VERSION=2): 会計の
// 確定 marks an item of 移行 清算済 from its line (the form opens under it, Esc closes it and gives the focus back), the
// line leaves the list and the record says 清算済 (never 返金); the transaction is then withdrawn over HTTP, which puts
// the item back for the next run (the demo's book stays between runs and is shared with the other specs of this port).
// 取り消す is opened and refused without a reason only (it cannot be undone here: books-p1-settle-items.test.ts).
// On a phone (375px, touch) the forms fit the width and every control is 44px high. SMM_E2E_LEDGER_URL points the spec
// at another server of the same demo (another run's server).
// Since 2026-12-21 this is the screen 未収・未払 (日々の処理): the chair made 分析・レポート read only, and its list of
// 未収・未払 has no buttons now (books-report-readonly.spec.ts).

test.use(process.env.SMM_E2E_LEDGER_URL ? { server: null, baseURL: process.env.SMM_E2E_LEDGER_URL } : { server: 'ledger' });

const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });

interface Line {
  via: 'item' | 'tx';
  id: string;
  counterparty: string;
  memo: string;
  openYen: number;
  now: { here: boolean; state: string; version: number } | null;
}

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

/** An item of 移行・弥生 open now (the demo's 未払 of 移行, unless an earlier run left it otherwise). */
async function settleable(api: APIRequestContext): Promise<{ line: Line; kind: 'payable' | 'receivable' }> {
  const o = await (await api.get('/api/books/ledger/open-items')).json();
  for (const kind of ['payable', 'receivable'] as const) {
    const line = (o[kind] as Line[]).find((l) => l.via === 'item' && l.now?.here && l.now.state === 'open');
    if (line) return { line, kind };
  }
  throw new Error('no item of 移行・弥生 is open in the demo book (an earlier run may have left one settled)');
}

async function openList(page: Page, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await openBooksSection(page, 'open-items');
  await expect(page.getByTestId('books-open-items')).toBeVisible();
  await expect(page.getByTestId('ledger-rep-open-date')).toBeVisible();
}

const rowOf = (page: Page, itemId: string) => page.locator(`[data-testid="ledger-rep-open-row"][data-item="${itemId}"]`);

async function noSideScroll(page: Page, where: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/** The visible controls of the section lower than 44px (none expected). */
async function smallControls(page: Page): Promise<string[]> {
  return page.getByTestId('books-open-items').evaluate((root) =>
    [...root.querySelectorAll('button, select, input:not([type="checkbox"]):not([type="radio"]), summary')]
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

test('清算済にする from the line: the form, Esc, the transaction made, the line gone, the record; put back after', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const { line, kind } = await settleable(editor);
  const label = kind === 'payable' ? '未払' : '未収';
  let txId: string | null = null;
  try {
    await openList(page);
    const row = rowOf(page, line.id);
    await expect(row).toHaveCount(1);
    const open = row.getByTestId('ledger-rep-settle');
    await expect(open).toHaveText('清算済にする…');
    await expect(row.getByTestId('ledger-rep-void')).toBeVisible();

    // The form opens under the line; Esc closes it and the focus is back on the button.
    await open.click();
    const form = page.getByTestId('ledger-rep-settle-form');
    await expect(form).toBeVisible();
    await expect(open).toHaveAttribute('aria-expanded', 'true');
    await expect(form).toContainText(`の${label}`);
    await expect(form).toContainText('を清算済にします。');
    await expect(form).not.toContainText('返金');
    await expect(form.getByTestId('ledger-rep-settle-date')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(form).toHaveCount(0);
    await expect(open).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(form).toBeVisible();
    await expect(form.getByTestId('ledger-rep-settle-date')).toHaveValue(today());

    // No account chosen: said next to it, nothing sent.
    await form.getByTestId('ledger-rep-settle-confirm').click();
    await expect(form.getByRole('alert')).toContainText('口座を選んでください');
    await form.getByTestId('ledger-rep-settle-account').selectOption({ label: '普通預金' });
    await noSideScroll(page, '清算済にする（1280px）');
    await form.getByTestId('ledger-rep-settle-confirm').click();

    const notice = page.getByTestId('ledger-rep-open-notice');
    await expect(notice).toContainText(`の${label} ${line.openYen.toLocaleString('ja-JP')}円 を清算済にしました（${today()}・普通預金・取引 T-`);
    await expect(notice).not.toContainText('返金');
    await expect(notice).toBeFocused();
    await expect(rowOf(page, line.id)).toHaveCount(0);

    // The transaction is in the book, made by hand from the item; the record of the list says 清算済.
    const o = await (await editor.get('/api/books/ledger/open-items')).json();
    const number = /取引 (T-\d{4}-\d{6})/.exec((await notice.textContent()) ?? '')![1]!;
    const list = await (await editor.get(`/api/books/ledger/tx?q=${encodeURIComponent(number)}&fiscalYear=${number.slice(2, 6)}`)).json();
    const tx = (list.txs as { id: string; number: string; source: string; itemId: string | null; amountYen: number }[]).find((t) => t.number === number)!;
    txId = tx.id;
    expect(tx).toMatchObject({ source: 'manual', itemId: line.id, amountYen: line.openYen });
    expect(o.closed[0]).toMatchObject({ itemId: line.id, text: `清算済にしました（${today()}・普通預金・取引 ${number}）` });
    const record = page.getByTestId('ledger-rep-open-closed');
    await record.locator('summary').click();
    await expect(record).toContainText(`清算済にしました（${today()}・普通預金・取引 ${number}）`);
    await expect(record).not.toContainText('返金');
  } finally {
    // Put back for the next run: withdrawing the transaction makes the item owed again.
    if (txId) {
      const t = await (await editor.get(`/api/books/ledger/tx/${txId}`)).json();
      expect((await editor.post(`/api/books/ledger/tx/${txId}/void`, { data: { expectedVersion: t.tx.version, reason: 'e2e：清算済にした取引を戻す（合成）' } })).ok()).toBe(true);
      const back = await (await editor.get('/api/books/ledger/open-items')).json();
      expect([...back.payable, ...back.receivable].find((l: Line) => l.id === line.id)?.now?.state).toBe('open');
    }
    await editor.dispose();
  }
});

test('取り消す asks for a reason before anything is sent; 会計を見る sees no buttons', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const { line } = await settleable(editor);
  await openList(page);
  const row = rowOf(page, line.id);
  await row.getByTestId('ledger-rep-void').click();
  const form = page.getByTestId('ledger-rep-void-form');
  await expect(form).toContainText('を取り消します。');
  await expect(form).toContainText('この画面からは戻せません');
  await expect(form.getByTestId('ledger-rep-void-reason')).toBeFocused();
  await form.getByTestId('ledger-rep-void-confirm').click();
  await expect(form.getByRole('alert')).toContainText('取り消す理由を書いてください');
  await form.getByRole('button', { name: '戻る' }).click();
  await expect(form).toHaveCount(0);
  await expect(row.getByTestId('ledger-rep-void')).toBeFocused();
  // Nothing was written.
  const after = await settleable(editor);
  expect(after.line).toMatchObject({ id: line.id, now: { version: line.now!.version } });
  await editor.dispose();

  // 会計を見る (2026-12-21): 未収・未払 is a screen of 編集・記帳, not offered; the list is read in 分析・レポート's 未収・未払.
  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  await expect(page.getByTestId('books-section-open-items')).toHaveCount(0);
  await openBooksSection(page, 'reports');
  await page.getByTestId('ledger-rep-view-open').click();
  await expect(page.getByTestId('ledger-rep-open-payable').or(page.getByTestId('ledger-rep-open-receivable')).first()).toBeVisible();
  await expect(page.getByTestId('ledger-rep-settle')).toHaveCount(0);
  await expect(page.getByTestId('ledger-rep-void')).toHaveCount(0);
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the line’s buttons and both forms fit the width, every control 44px high', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    const { line } = await settleable(editor);
    await editor.dispose();
    await openList(page);
    const row = rowOf(page, line.id);
    await expect(row.getByTestId('ledger-rep-settle')).toBeVisible();
    await noSideScroll(page, '未収・未払（片付けのボタン）');
    expect(await smallControls(page)).toEqual([]);

    await row.getByTestId('ledger-rep-settle').tap();
    const settle = page.getByTestId('ledger-rep-settle-form');
    await settle.getByTestId('ledger-rep-settle-confirm').tap(); // no account: the error under the field
    await expect(settle.getByRole('alert')).toBeVisible();
    await noSideScroll(page, '清算済にする（エラー）');
    expect(await smallControls(page)).toEqual([]);
    await settle.getByRole('button', { name: 'キャンセル' }).tap();

    await row.getByTestId('ledger-rep-void').tap();
    const withdraw = page.getByTestId('ledger-rep-void-form');
    await withdraw.getByTestId('ledger-rep-void-confirm').tap(); // no reason: refused on the screen, nothing sent
    await expect(withdraw.getByRole('alert')).toBeVisible();
    await noSideScroll(page, '取り消す（エラー）');
    expect(await smallControls(page)).toEqual([]);
    await withdraw.getByRole('button', { name: '戻る' }).tap();
    await expect(withdraw).toHaveCount(0);
  });
});
