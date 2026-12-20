import type { APIRequestContext } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// K1 (2026-12-19, 記帳テストの指摘_v1): a bill entered in 帳簿 as 「まだ払っていない（後で払う）」 — the day the planned
// one, the 発生日 the day it arose — then paid on another day: the bank's line offers it (支払予定), the row opens it
// (［開いて照合］, never one press), and ［日付を ◯/◯ に直して照合］ moves its day to the bank's and ties it. The single-entry
// book (版 '2'), 明細から記帳 switched on for this file and off after it. The books are shared by the specs of a worker:
// the amount and the 摘要 are this run's own. Every name and number is synthetic.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
/** An amount no other spec uses (31,001〜31,999 円). */
const AMOUNT = 31_001 + (Date.now() % 999);

const iso = (d: Date) => new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
const TODAY = iso(new Date());
const PLANNED = iso(new Date(Date.now() + 10 * 86_400_000));
const BILLED = iso(new Date(Date.now() - 3 * 86_400_000));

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

test('PC: a bill entered as まだ払っていない is offered on the bank line of another day, and 照合 moves its day there', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'ledger');
  await page.getByTestId('ledger-tx-new').click();
  const form = page.getByTestId('tx-form');
  await expect(form).toBeVisible();

  // 払った is the default; まだ払っていない asks the planned day and the day the cost arose.
  await expect(form.getByTestId('tx-paid-done')).toBeChecked();
  await form.getByTestId('tx-paid-later').check();
  await expect(form.getByTestId('tx-later-hint')).toContainText('未払');
  await expect(form.getByText('払う予定の日（支払期限など）')).toBeVisible();
  await expect(form.getByTestId('tx-accrual-toggle')).toHaveCount(0);
  await form.getByTestId('tx-amount').fill(String(AMOUNT));
  await form.getByTestId('tx-account').selectOption({ label: '普通預金' });
  await form.getByTestId('tx-category').selectOption({ label: '広告宣伝費' });
  await form.getByTestId('tx-counterparty').fill(`合成看板工房${RUN}`);
  await form.getByTestId('tx-memo').fill(`案内看板 ${RUN}`);
  // A day already gone is refused, said by the day's field.
  await form.getByTestId('tx-date').fill(TODAY);
  await form.getByTestId('tx-accrual').fill(BILLED);
  await form.getByTestId('tx-submit').click();
  await expect(form.getByRole('alert')).toContainText('明日以降');
  await form.getByTestId('tx-date').fill(PLANNED);
  await form.getByTestId('tx-submit').click();
  await expect(page.getByRole('status').filter({ hasText: '記帳しました' })).toBeVisible();
  const listed = await (await editor.get(`/api/books/ledger/tx?fiscalYear=${BILLED.slice(0, 4)}&q=${encodeURIComponent(RUN)}`)).json();
  const tx = (listed.txs as { id: string; date: string; accrualDate: string; memo: string }[]).find((t) => t.memo === `案内看板 ${RUN}`)!;
  expect(tx).toMatchObject({ date: PLANNED, accrualDate: BILLED });

  // Paid today instead: the bank's line.
  const settings = await (await editor.get('/api/books/settings')).json();
  const bank = (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === '普通預金' && a.sub === '')!.id;
  const rows = [{ line: 2, date: TODAY.replaceAll('-', ''), description: `ゴウセイカンバン${RUN}`, deposit: '', withdrawal: String(AMOUNT), balance: '' }];
  const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows } })).json();
  expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows, planToken: preview.planToken } })).ok()).toBe(true);

  await openBooksSection(page, 'accounts');
  const row = page.getByTestId('stmt-row').filter({ hasText: `ゴウセイカンバン${RUN}` });
  await expect(row).toContainText('支払予定');
  await expect(row.getByTestId('stmt-row-match')).toHaveCount(0);
  await expect(row.getByTestId('stmt-row-open')).toHaveText('開いて結び付ける');
  await row.getByTestId('stmt-row-open').click();
  const pane = page.getByTestId('stmt-pane');
  await expect(pane.getByTestId('stmt-pane-tabhint')).toContainText('新しく登録はしません');
  await pane.getByTestId('stmt-cand-planned').click();
  await expect(page.getByTestId('stmt-notice')).toContainText(`お金が動いた日を ${PLANNED} から ${TODAY} に直しました`);
  const after = await (await editor.get(`/api/books/ledger/tx/${tx.id}`)).json();
  expect(after.tx).toMatchObject({ date: TODAY, accrualDate: BILLED });
  expect(after.link).not.toBeNull();
  await editor.dispose();
});
