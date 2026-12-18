import type { APIRequestContext } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 預り金・仮受金 (2026-12-12) on the ledger demo (server: 'ledger', 版 '2'): a 負債 named 預り金 is offered last among the
// 科目 of 記帳 as 「預り金・仮受金・仮払金（収支に入らない）」; chosen for a 収入, the form says it stays out of the 収支 and asks
// no 発生日; saved, the 収支 of the year does not move and the balance sheet shows it under 負債 as 預り. Withdrawn at
// the end. The demo's synthetic book only; the 補助科目 carries the run so that runs never meet.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('found money comes in as 預り金: no 発生日 asked, the 収支 does not move, the balance sheet holds it', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const sub = `合成${RUN}`;
  const made = await editor.post('/api/books/accounts', { data: { account: { name: '預り金', sub, kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true } } });
  expect(made.status()).toBe(201);
  const account = (await made.json()).account as { id: string; title: string };

  const year = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 4);
  const surplusOf = async () => (await (await editor.get(`/api/books/ledger/report?fiscalYear=${year}`)).json()).surplus.surplusYen as number;
  const before = await surplusOf();

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-ledger').click();
  await expect(page.getByTestId('ledger-tx')).toBeVisible();
  await page.getByTestId('ledger-tx-new').click();
  const form = page.getByTestId('tx-form');
  await form.getByTestId('tx-kind-income').check();
  await form.getByTestId('tx-amount').fill('2400');
  await form.getByTestId('tx-account').selectOption({ label: '現金' });
  // Offered last, apart from 収入 and 支出.
  const groups = await form.getByTestId('tx-category').locator('optgroup').evaluateAll((els) => els.map((e) => e.getAttribute('label')));
  expect(groups[groups.length - 1]).toBe('預り金・仮受金・仮払金（収支に入らない）');
  await expect(form.getByTestId('tx-accrual-toggle')).toBeVisible();
  await form.getByTestId('tx-category').selectOption({ label: account.title });
  await expect(form.getByTestId('tx-held-note')).toContainText('収支に入りません');
  await expect(form.getByTestId('tx-accrual-toggle')).toHaveCount(0);
  const memo = `e2e 拾得 ${RUN}`;
  await form.getByTestId('tx-memo').fill(memo);
  await form.getByTestId('tx-submit').click();
  await expect(page.getByRole('status').filter({ hasText: '記帳しました' })).toBeVisible();

  expect(await surplusOf()).toBe(before);
  const sheet = await (await editor.get(`/api/books/ledger/balance-sheet?fiscalYear=${year}`)).json();
  expect((sheet.byHeld as { accountId: string; balanceYen: number }[]).find((r) => r.accountId === account.id)?.balanceYen).toBe(2_400);

  await page.getByTestId('books-section-reports').click();
  await page.getByTestId('ledger-rep-view-docs').click();
  await page.getByTestId('ledger-rep-view-sheet').click();
  await expect(page.getByTestId('ledger-rep-held')).toBeVisible();
  await expect(page.getByTestId('ledger-rep-sheet-table')).toContainText(account.title);
  await expect(page.getByTestId('ledger-rep-check-result')).toContainText('合っています');

  // Put back: withdrawn with a reason; nothing is held any more.
  const list = await (await editor.get(`/api/books/ledger/tx?fiscalYear=${year}&q=${encodeURIComponent(memo)}`)).json();
  const tx = (list.txs as { id: string; version: number; memo: string }[]).find((t) => t.memo === memo)!;
  expect((await editor.post(`/api/books/ledger/tx/${tx.id}/void`, { data: { expectedVersion: tx.version, reason: 'e2e の後片付け' } })).ok()).toBe(true);
  const after = await (await editor.get(`/api/books/ledger/balance-sheet?fiscalYear=${year}`)).json();
  expect((after.byHeld as { accountId: string; balanceYen: number }[]).find((r) => r.accountId === account.id)?.balanceYen ?? 0).toBe(0);
  await editor.dispose();
});
