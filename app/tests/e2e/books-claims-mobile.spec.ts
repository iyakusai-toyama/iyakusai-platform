import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// 立替精算の申請 on a phone (2026-12-12, 見直し R6): the year's closing and the payday in one line at the top, the
// receipts first (the camera on a touch screen) with small pictures, and 返金先 registered or changed inside the form —
// the claim typed so far stays, and a refused 返金先 sends nothing. The single-entry book (版 '2', as in production),
// 返金先と総合振込 (claims-refund) switched on for this file and off again after it. Every name and number is synthetic.

test.use({ server: 'ledger' });

// A 1×1 PNG for the receipts.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);
const RULE = '12/31 までに払った分は 12/31 までに申請・返金は毎月 15 日ごろにまとめて';

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function switchRefund(ctx: APIRequestContext, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'claims-refund')?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'claims-refund', enabled } })).ok()).toBe(true);
  }
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await switchRefund(ctx, true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await switchRefund(ctx, false);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

async function openClaimForm(page: Page, persona: string, viaSection: boolean) {
  await loginAs(page, persona);
  await openTab(page, 'books');
  if (viaSection) await page.getByTestId('books-section-claims').click();
  await page.getByTestId('claim-new').click();
  await expect(page.getByTestId('claim-form')).toBeVisible();
}

const top = async (l: Locator) => (await l.boundingBox())!.y;

async function noSidewaysScroll(page: Page) {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
}

async function atLeast44(...targets: Locator[]) {
  for (const t of targets) expect((await t.boundingBox())!.height, await t.evaluate((el) => el.textContent ?? el.outerHTML)).toBeGreaterThanOrEqual(44);
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('without 返金先: the photo first with its picture, 返金先 registered in the form, and nothing typed is lost', async ({ page, playwright, baseURL }) => {
    await openClaimForm(page, 'u-noaccess-d', false);
    const form = page.getByTestId('claim-form');
    await expect(form.getByTestId('claim-rule')).toHaveText(RULE);

    // The receipts come before the amount, and the camera is the first button.
    const camera = form.locator('label', { has: page.getByTestId('claim-camera') });
    await expect(camera).toBeVisible();
    await expect(camera).toHaveText('レシートを撮る');
    expect(await top(form.getByTestId('claim-picker'))).toBeLessThan(await top(form.getByTestId('claim-amount')));
    await expect(page.getByTestId('claim-camera')).toHaveAttribute('capture', 'environment');

    await page.getByTestId('claim-camera').setInputFiles({ name: 'IMG_CAMERA.png', mimeType: 'image/png', buffer: PNG });
    const picture = form.locator('.claim-thumbs img');
    await expect(picture).toBeVisible();
    await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0 && img.src.startsWith('data:image/jpeg'))).toBe(true);
    await expect(form.locator('.books-picker .books-picked-name')).toHaveText(['IMG_CAMERA.png']);

    const purpose = `合成の受付の文具 ${RUN}`;
    await form.getByTestId('claim-amount').fill('1,280');
    await form.getByTestId('claim-payee').fill('合成文具店');
    await form.getByTestId('claim-purpose').fill(purpose);

    // No 返金先 yet: its fields are open in the form (no more "go to 返金先 above").
    const box = form.getByTestId('claim-refund-box');
    await expect(box.getByTestId('refund-bank-code')).toBeVisible();
    await expect(form).not.toContainText('上の「返金先」から登録してください');

    // The 返金先 button at the top opens the form's own fields; the claim typed so far stays.
    await page.getByTestId('claim-refund').click();
    await expect(page.getByTestId('refund-form')).toHaveCount(0);
    await expect(form.getByTestId('claim-amount')).toHaveValue('1,280');
    await expect(form.getByTestId('claim-purpose')).toHaveValue(purpose);
    await expect(picture).toBeVisible();
    await expect(box.getByTestId('refund-method-transfer')).toBeFocused();

    await noSidewaysScroll(page);
    await atLeast44(camera, form.locator('label', { has: page.getByTestId('claim-files') }), form.getByRole('button', { name: 'IMG_CAMERA.png を削除' }), box.getByTestId('refund-bank-code'), box.getByTestId('claim-refund-close'), form.getByTestId('claim-submit'));

    // A wrong account: refused by its field, the claim not sent, everything still there.
    await box.getByTestId('refund-bank-code').fill('31');
    await box.getByTestId('refund-bank-name').fill('合成銀行');
    await box.getByTestId('refund-branch-code').fill('101');
    await box.getByTestId('refund-branch-name').fill('合成支店');
    await box.getByTestId('refund-number').fill('1234567');
    await box.getByTestId('refund-holder').fill('ごうせい たろう');
    await form.getByTestId('claim-submit').click();
    await expect(box.locator('.field-error')).toContainText('金融機関コードを 4 桁の数字で入力してください');
    // The field refused is brought into view with the keyboard on it (the box is longer than the screen).
    await expect(box.getByTestId('refund-bank-code')).toBeFocused();
    await expect(box.locator('.field-error')).toBeInViewport();
    await expect(form.locator('.status.error').last()).toContainText('申請はまだ送信していません');
    await expect(page.getByTestId('claim-pane')).toHaveCount(0);
    await expect(form.getByTestId('claim-purpose')).toHaveValue(purpose);
    await expect(picture).toBeVisible();

    await box.getByTestId('refund-bank-code').fill('0310');
    await form.getByTestId('claim-submit').click();
    const pane = page.getByTestId('claim-pane');
    await expect(pane.getByRole('heading', { level: 2 })).toHaveText(purpose);
    await expect(pane.getByTestId('claim-refund-line')).toHaveText('振込：0310 合成銀行 / 101 合成支店 / 普通 1234567 / ｺﾞｳｾｲ ﾀﾛｳ');
    await expect(pane.locator('.books-receipt-photo img')).toBeVisible();
    const mine = await as(playwright, baseURL!, 'u-noaccess-d');
    expect((await (await mine.get('/api/books/refund-account')).json()).account).toMatchObject({ method: 'transfer', bankCode: '0310', accountNumber: '1234567' });
    await mine.dispose();

    // The next claim starts from it.
    await page.getByTestId('claim-new').click();
    await expect(page.getByTestId('claim-own-refund')).toContainText('振込（合成銀行 合成支店 普通 1234567）');
    await expect(page.getByTestId('claim-own-refund')).toContainText('前に登録した返金先を使います');
    await expect(page.getByTestId('claim-form').getByTestId('refund-bank-code')).toHaveCount(0);
  });

  test('with 返金先: shown as the default in one line, changed in the form with the claim', async ({ page, playwright, baseURL }) => {
    const self = await as(playwright, baseURL!, 'u-editor-a');
    const before = await (await self.get('/api/books/refund-account')).json();
    expect(
      (await self.put('/api/books/refund-account', { data: { expectedVersion: before.version, account: { method: 'transfer', bankCode: '0005', bankName: '合成信金', branchCode: '201', branchName: '駅前', accountType: 1, accountNumber: '7654321', holder: 'ｺﾞｳｾｲ ﾊﾅｺ' } } })).ok(),
    ).toBe(true);

    await openClaimForm(page, 'u-editor-a', false);
    const form = page.getByTestId('claim-form');
    await expect(form.getByTestId('claim-own-refund')).toHaveText('返金の受け取り方：振込（合成信金 駅前 普通 7654321）。前に登録した返金先を使います。');
    await form.getByTestId('claim-refund-open').click();
    const box = form.getByTestId('claim-refund-box');
    await expect(box.getByTestId('refund-number')).toHaveValue('7654321');
    // Changing and then keeping the one registered puts the line back.
    await box.getByTestId('refund-method-cash').check();
    await box.getByTestId('claim-refund-close').click();
    await expect(form.getByTestId('claim-own-refund')).toContainText('振込（合成信金');

    await form.getByTestId('claim-refund-open').click();
    await box.getByTestId('refund-method-cash').check();
    const purpose = `合成の養生テープ ${RUN}`;
    await form.getByTestId('claim-amount').fill('640');
    await form.getByTestId('claim-payee').fill('合成ホームセンター');
    await form.getByTestId('claim-purpose').fill(purpose);
    await noSidewaysScroll(page);

    // Changed on another screen meanwhile: nothing is sent, the latest is read, and what was typed stays.
    const now = await (await self.get('/api/books/refund-account')).json();
    expect(
      (await self.put('/api/books/refund-account', { data: { expectedVersion: now.version, account: { method: 'transfer', bankCode: '0005', bankName: '合成信用金庫', branchCode: '201', branchName: '駅前', accountType: 1, accountNumber: '7654321', holder: 'ｺﾞｳｾｲ ﾊﾅｺ' } } })).ok(),
    ).toBe(true);
    await form.getByTestId('claim-submit').click();
    const refused = box.locator('.status.error');
    await expect(refused).toContainText('返金先がほかの画面で変更されていました');
    await expect(refused).toBeInViewport();
    await expect(page.getByTestId('claim-pane')).toHaveCount(0);
    await expect(box.getByTestId('refund-method-cash')).toBeChecked();
    await expect(form.getByTestId('claim-purpose')).toHaveValue(purpose);

    // Sent again: saved over the latest, then the claim.
    await form.getByTestId('claim-submit').click();
    const pane = page.getByTestId('claim-pane');
    await expect(pane.getByRole('heading', { level: 2 })).toHaveText(purpose);
    await expect(pane.getByTestId('claim-refund-line')).toHaveText('現金で受け取る');
    expect((await (await self.get('/api/books/refund-account')).json()).account).toMatchObject({ method: 'cash' });
    await self.dispose();
  });
});

test.describe('on a computer', () => {
  test.use({ viewport: { width: 1280, height: 860 } });

  test('no camera button, the receipts first; 返金先 can be left for later, and the 返金先 screen still opens from the list', async ({ page, playwright, baseURL }) => {
    await openClaimForm(page, 'u-viewer-b', true);
    const form = page.getByTestId('claim-form');
    await expect(form.getByTestId('claim-rule')).toHaveText(RULE);
    await expect(form.locator('label', { has: page.getByTestId('claim-camera') })).toBeHidden();
    await expect(form.locator('label', { has: page.getByTestId('claim-files') })).toHaveText('写真・PDF を選ぶ');
    expect(await top(form.getByTestId('claim-picker'))).toBeLessThan(await top(form.getByTestId('claim-amount')));
    await noSidewaysScroll(page);

    await page.getByTestId('claim-files').setInputFiles([
      { name: 'receipt-a.png', mimeType: 'image/png', buffer: PNG },
      { name: 'receipt-b.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%synthetic\n') },
    ]);
    await expect(form.locator('.claim-thumbs li')).toHaveCount(2);
    await expect(form.locator('.claim-thumbs li').nth(1).locator('.claim-thumb-mark')).toHaveText('PDF');
    await page.getByRole('button', { name: 'receipt-b.pdf を削除' }).click();
    await expect(form.locator('.books-picker .books-picked-name')).toHaveText(['receipt-a.png']);

    // Not now: the fields close into a line that says so, and the claim goes without one (as before).
    const box = form.getByTestId('claim-refund-box');
    await box.getByTestId('refund-bank-code').fill('0310');
    await box.getByTestId('claim-refund-close').click();
    await expect(form.getByTestId('claim-own-refund')).toContainText('返金先がまだ登録されていません');
    const purpose = `合成の模造紙 ${RUN}`;
    await form.getByTestId('claim-amount').fill('880');
    await form.getByTestId('claim-payee').fill('合成画材店');
    await form.getByTestId('claim-purpose').fill(purpose);
    await form.getByTestId('claim-submit').click();
    await expect(page.getByTestId('claim-pane').getByRole('heading', { level: 2 })).toHaveText(purpose);
    const self = await as(playwright, baseURL!, 'u-viewer-b');
    expect((await (await self.get('/api/books/refund-account')).json()).account).toBeNull();
    await self.dispose();

    // With no claim being written, [返金先] opens its own screen, as before.
    await page.getByTestId('claim-refund').click();
    await expect(page.getByTestId('refund-form')).toBeVisible();
  });
});
