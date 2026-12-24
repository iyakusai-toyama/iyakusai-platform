import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// 会計 › 銀行明細, 明細を取り込む from the bank (2026-12-24): on the demo with its mock bank (server: 'bank'). Before the
// bank is connected the CSV is the way and the reason is said; after it, 銀行から（API） is chosen with the period filled
// in, so an import is プレビュー and 取り込む; read again, nothing is new. Synthetic data only; nothing goes out.

test.use({ server: 'bank' });

const SHOTS = '.tmp';

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

const openImport = async (page: Page) => {
  await openTab(page, 'books');
  await openBooksSection(page, 'accounts');
  await page.getByTestId('stmt-import-open').click();
};

test('明細を取り込む: the CSV until the bank is connected, then from the bank in two presses, and nothing twice', async ({ page, playwright, baseURL, external }) => {
  const ctx = await as(playwright, baseURL!, 'u-editor-c');
  const features = await (await ctx.get('/api/books/features')).json();
  expect((await ctx.put('/api/books/features', { data: { expectedVersion: features.version, key: 'statements', enabled: true } })).ok()).toBe(true);
  await ctx.dispose();

  await page.setViewportSize({ width: 1280, height: 900 });
  await loginAs(page, 'u-full');
  await openImport(page);
  await expect(page.getByTestId('stmt-bank-refusal')).toContainText('銀行とまだ接続していません');
  await expect(page.getByTestId('stmt-source-bank')).toBeDisabled();
  await expect(page.getByTestId('stmt-source-csv')).toBeChecked();
  await expect(page.getByTestId('stmt-import-file')).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/stmt-bank-1-not-connected.png` });

  // 設定 › 銀行の連携's 「銀行と接続する」 goes to this address; the mock bank's page is the app's own.
  const started = await page.request.post('/api/bank/oauth/start', { data: {} });
  expect(started.ok()).toBe(true);
  await page.goto((await started.json()).authorizeUrl);
  await page.getByRole('link', { name: '許可する' }).click();
  await expect.poll(async () => (await (await page.request.get('/api/bank/status')).json()).state).toBe('connected');

  await page.goto('/');
  await openImport(page);
  await expect(page.getByTestId('stmt-source-bank')).toBeChecked();
  await expect(page.getByTestId('stmt-bank-from')).not.toHaveValue('');
  await page.screenshot({ path: `${SHOTS}/stmt-bank-2-ready.png` });
  await page.getByTestId('stmt-bank-check').click();
  await expect(page.getByTestId('stmt-plan-counts')).toContainText('新しい行 3 件（入金 1・出金 2）');
  await expect(page.getByTestId('stmt-plan-same')).toContainText('1 件は、日付・金額・残高が同じで、摘要だけが違います');
  await expect(page.getByTestId('stmt-bank-account')).toContainText('模擬第二支店（デモ） 普通預金 下 4 桁 0002');
  await page.screenshot({ path: `${SHOTS}/stmt-bank-3-preview.png` });
  // Another period makes another preview: the one shown is put away.
  await page.getByRole('button', { name: '期間を変更' }).click();
  await expect(page.getByTestId('stmt-plan')).toHaveCount(0);
  await page.getByTestId('stmt-bank-check').click();
  await page.getByTestId('stmt-import-commit').click();
  await expect(page.getByRole('status').filter({ hasText: '明細を 3 行取り込みました（入金 1・出金 2）' })).toBeVisible();
  await expect(page.getByTestId('stmt-row').filter({ hasText: 'フリコミ ゴウセイシヤシンブ' })).toBeVisible();
  await page.screenshot({ path: `${SHOTS}/stmt-bank-4-imported.png` });

  await page.getByTestId('stmt-import-open').click();
  await page.getByTestId('stmt-bank-check').click();
  await expect(page.getByTestId('stmt-plan-counts')).toContainText('新しい行 0 件');
  await expect(page.getByTestId('stmt-import-commit')).toBeDisabled();
  // The CSV is one press away, and an empty period says so.
  await page.getByTestId('stmt-source-csv').check();
  await expect(page.getByTestId('stmt-import-file')).toBeVisible();
  await expect(page.getByTestId('stmt-plan')).toHaveCount(0);
  await page.getByTestId('stmt-imports').locator('summary').click();
  await expect(page.getByTestId('stmt-imports-row').first()).toContainText('銀行 API');
  expect(external).toEqual([]);
});
