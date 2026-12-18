import type { APIRequestContext } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 証憑から立替精算を記帳する (2026-12-19): 編集担当C puts in a receipt handed over by 閲覧担当B, records it as 閲覧担当B's
// claim from 証憑 (立替として登録), and is told another member approves it; 閲覧担当B sees it among their own claims,
// recorded for them, without the buttons to change it. Synthetic names and amounts only.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);
const AMOUNT = 30_000 + (Date.now() % 9_000);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('立替として登録: a receipt handed over becomes the member’s claim, approved by someone else', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, 'u-editor-c');
  const admin = await as(playwright, baseURL!, 'u-admin');
  const f = await (await api.get('/api/books/features')).json();
  if (!f.features.find((x: { key: string; enabled: boolean }) => x.key === 'filebox')?.enabled) {
    expect((await api.put('/api/books/features', { data: { expectedVersion: f.version, key: 'filebox', enabled: true } })).ok()).toBe(true);
  }
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId: 'u-editor-c', permission: 'accounting.filebox', on: true } })).ok()).toBe(true);

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'filebox');
  await page.getByTestId('filebox-input').setInputFiles({ name: `IMG_${RUN}_handed.png`, mimeType: 'image/png', buffer: PNG });
  await expect(page.getByRole('status').filter({ hasText: '1 件をアップロードしました。' })).toBeVisible();
  // The card of this upload (the demo's own files may be listed beside it).
  const box = await (await api.get('/api/books/filebox?state=open')).json();
  const mineFile = box.items.find((i: { file: { name: string } }) => i.file.name === `IMG_${RUN}_handed.png`);
  expect(mineFile).toBeTruthy();
  await page.getByRole('button', { name: new RegExp(`^No\\.${mineFile.no} `) }).click();

  // 立替として登録: the member first, then what the receipt says.
  await page.getByTestId('filebox-how-claim').click();
  const form = page.getByTestId('claim-onbehalf-form');
  await expect(form.getByTestId('claim-onbehalf-rule')).toContainText('登録した人とは別の「会計の確定」の人');
  await form.getByTestId('claim-onbehalf-claimant').selectOption('u-viewer-b');
  await form.getByTestId('claim-onbehalf-amount').fill(String(AMOUNT));
  await form.getByTestId('claim-onbehalf-payee').fill('合成文具店');
  await form.getByTestId('claim-onbehalf-purpose').fill(`e2e ${RUN} 手渡しのレシート`);
  await form.getByTestId('claim-onbehalf-submit').click();
  await expect(page.getByRole('status').filter({ hasText: 'として登録しました。承認はほかの「会計の確定」の人がします。' })).toBeVisible();

  // In 立替精算: marked as recorded for the member, and no approval for whoever recorded it.
  await openBooksSection(page, 'claims');
  const row = page.getByRole('button', { name: new RegExp(`e2e ${RUN} 手渡しのレシート`) });
  await expect(row.getByTestId('claim-row-onbehalf')).toBeVisible();
  await row.click();
  await expect(page.getByTestId('claim-recorded-by')).toContainText('さんが代わりに登録');
  await expect(page.getByTestId('claim-recorder-note')).toBeVisible();
  await expect(page.getByTestId('claim-approve')).toHaveCount(0);
  await expect(page.getByTestId('claim-pane')).toContainText(`IMG_${RUN}_handed.png`);

  // The member sees it among their own claims, without the buttons to change it.
  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims');
  const mine = page.getByRole('button', { name: new RegExp(`e2e ${RUN} 手渡しのレシート`) });
  await mine.click();
  await expect(page.getByTestId('claim-recorded-note')).toBeVisible();
  await expect(page.getByRole('button', { name: '編集' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '取り下げる…' })).toHaveCount(0);
});

test('その場で返金した: recorded and paid back at once, then approved by another accountant', async ({ page, playwright, baseURL }) => {
  const admin = await as(playwright, baseURL!, 'u-admin');
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId: 'u-editor-a', permission: 'accounting.confirm', on: true } })).ok()).toBe(true);
  const purpose = `e2e ${RUN} その場で返金`;

  // 編集担当C records it from 立替精算 with a photo, paid back from 現金 on the spot.
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims');
  await page.getByTestId('claim-onbehalf').click();
  const form = page.getByTestId('claim-onbehalf-form');
  await form.getByTestId('claim-onbehalf-claimant').selectOption('u-viewer-b');
  await form.getByTestId('claim-files').setInputFiles({ name: `IMG_${RUN}_spot.png`, mimeType: 'image/png', buffer: PNG });
  await form.getByTestId('claim-onbehalf-amount').fill('1200');
  await form.getByTestId('claim-onbehalf-purpose').fill(purpose);
  await form.getByTestId('claim-onbehalf-spot-check').check();
  await expect(form.getByTestId('claim-onbehalf-spot-note')).toContainText('承認されるまで、その月は締められません');
  // The 科目 is required for it.
  await form.getByTestId('claim-onbehalf-submit').click();
  await expect(form.getByRole('alert')).toContainText('科目を選んでください');
  await form.getByTestId('claim-onbehalf-account').selectOption({ label: (await form.getByTestId('claim-onbehalf-account').locator('option').nth(1).textContent())! });
  await expect(form.getByTestId('claim-onbehalf-money')).toContainText('現金');
  await form.getByTestId('claim-onbehalf-submit').click();
  await expect(page.getByRole('status').filter({ hasText: '返金済みにしました' })).toBeVisible();
  await expect(page.getByTestId('claim-spot-waiting')).toBeVisible();
  await expect(page.getByTestId('claim-pane')).toContainText(`IMG_${RUN}_spot.png`);

  // 編集担当A finds it under その場で返金・未承認 and approves it.
  await loginAs(page, 'u-editor-a');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims');
  await page.getByRole('button', { name: /その場で返金・未承認/ }).click();
  await page.getByRole('button', { name: new RegExp(purpose) }).click();
  await page.getByTestId('claim-spot-approve').click();
  await expect(page.getByRole('status').filter({ hasText: 'を承認しました' })).toBeVisible();
  await expect(page.getByTestId('claim-spot')).toHaveCount(0);
});
