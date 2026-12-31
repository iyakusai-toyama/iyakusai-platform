import type { APIRequestContext } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 証憑から立替精算を記帳する (2026-12-19): 編集担当C puts in a receipt handed over by 閲覧担当B, records it as 閲覧担当B's
// claim from 証憑 (立替として登録), and is told another member approves it; until then 閲覧担当B and 会計課 both change it,
// and the history says what (2026-12-31). Synthetic names and amounts only.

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

  // Whoever recorded it corrects it there, without taking it back: the form says whose it is.
  await page.getByTestId('claim-edit').click();
  const edit = page.getByTestId('claim-form');
  await expect(edit.getByRole('heading', { level: 2 })).toHaveText(/（閲覧担当Bさん） を編集$/);
  await expect(edit.getByTestId('claim-payee')).toHaveValue('合成文具店');
  await edit.getByTestId('claim-payee').fill('合成ホームセンター');
  await edit.getByRole('button', { name: '変更を保存' }).click();
  await expect(page.getByTestId('claims-notice')).toContainText('（閲覧担当Bさん）を変更しました。');
  await expect(page.getByTestId('claim-pane')).toContainText('払った先：合成文具店 → 合成ホームセンター');

  // The member sees it among their own claims, and changes it too.
  await loginAs(page, 'u-viewer-b');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims');
  const mine = page.getByRole('button', { name: new RegExp(`e2e ${RUN} 手渡しのレシート`) });
  await mine.click();
  await expect(page.getByTestId('claim-recorded-note')).toContainText('承認されるまでは下の［編集］で変更できます');
  await expect(page.getByTestId('claim-withdraw')).toBeVisible();
  await page.getByTestId('claim-edit').click();
  await page.getByTestId('claim-amount').fill(String(AMOUNT + 10));
  await page.getByTestId('claim-submit').click();
  await expect(page.getByTestId('claims-notice')).toContainText('を変更しました。会計課が確認すると「返金待ち」になります。');
  await expect(page.getByTestId('claim-pane')).toContainText(`金額：${AMOUNT.toLocaleString('ja-JP')}円 → ${(AMOUNT + 10).toLocaleString('ja-JP')}円`);

  // Approved, the claim is no longer changed, and its member still adds a receipt, which 会計課 sees marked.
  const other = await as(playwright, baseURL!, 'u-viewer-b');
  const claim = ((await (await other.get('/api/books/claims')).json()).mine as { id: string; version: number; purpose: string }[]).find((c) => c.purpose === `e2e ${RUN} 手渡しのレシート`)!;
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: (await (await admin.get('/api/payments/admin/access')).json()).revision, userId: 'u-editor-a', permission: 'accounting.confirm', on: true } })).ok()).toBe(true);
  const approver = await as(playwright, baseURL!, 'u-editor-a');
  const accounts = (await (await approver.get('/api/books/settings')).json()).accounts as { id: string; name: string }[];
  const approved = await approver.post(`/api/books/claims/${claim.id}/approve`, { data: { expectedVersion: claim.version, accountId: accounts.find((a) => a.name === '消耗品費')!.id } });
  expect(approved.ok(), await approved.text()).toBe(true);
  await page.reload();
  await openBooksSection(page, 'claims');
  await page.getByRole('button', { name: /^自分の申請/ }).click();
  await mine.click();
  await expect(page.getByTestId('claim-edit')).toHaveCount(0);
  await page.getByTestId('claim-pane').locator('input[type=file]').setInputFiles([
    { name: 'unreadable.png', mimeType: 'image/png', buffer: Buffer.from('A synthetic invalid PNG') },
    { name: `IMG_${RUN}_later.png`, mimeType: 'image/png', buffer: PNG },
  ]);
  await expect(page.getByTestId('receipt-added-later')).toContainText('承認のあとに本人が追加');
  await expect(page.getByTestId('claims-notice')).toContainText('unreadable.png');
  await expect(page.getByRole('button', { name: `IMG_${RUN}_later.png を削除` })).toHaveCount(0);

  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims');
  await page.getByRole('button', { name: /^返金待ち/ }).click();
  await expect(page.locator('li', { hasText: `e2e ${RUN} 手渡しのレシート` }).getByTestId('claim-row-added-later')).toHaveText('承認のあとに領収書 1 枚追加');
});

test('one’s own receipt is recorded there too, as one’s own claim (2026-12-31)', async ({ page }) => {
  const purpose = `e2e ${RUN} 自分の立替`;
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await openBooksSection(page, 'claims');
  await page.getByTestId('claim-onbehalf').click();
  const form = page.getByTestId('claim-onbehalf-form');
  await form.getByTestId('claim-onbehalf-spot-check').check();
  await form.getByTestId('claim-onbehalf-claimant').selectOption('u-editor-c');
  await expect(form.getByTestId('claim-onbehalf-own')).toContainText('ご自身の申請として登録します');
  await expect(form.getByTestId('claim-onbehalf-spot-check')).not.toBeChecked();
  await expect(form.getByTestId('claim-onbehalf-spot-check')).toBeDisabled();
  await form.getByTestId('claim-onbehalf-amount').fill('640');
  await form.getByTestId('claim-onbehalf-payee').fill('合成商店');
  await form.getByTestId('claim-onbehalf-purpose').fill(purpose);
  await form.getByTestId('claim-onbehalf-submit').click();
  await expect(page.getByTestId('claim-pane').getByRole('heading', { level: 2 })).toHaveText(purpose);
  await expect(page.getByTestId('claim-recorded-by')).toHaveCount(0);
  await expect(page.getByTestId('claim-approve')).toHaveCount(0);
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
  await expect(form.getByTestId('claim-onbehalf-spot-note')).toContainText('承認されるまで、月次締めの「確認待ちの立替」に残りとして出ます');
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
