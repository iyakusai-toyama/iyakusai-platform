import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 立替精算の申請 on a phone (2026-12-12, 見直し R6): the year's closing in one line at the top (no payday), the
// receipts first (the camera on a touch screen) with small pictures, and 返金先 registered or changed inside the form —
// the claim typed so far stays, and a refused 返金先 sends nothing. The single-entry book (版 '2', as in production),
// 返金先と総合振込 (claims-refund) switched on for this file and off again after it. Every name and number is synthetic.
// 記帳テストの直し (2026-12-20): the line says what to do and why (U4); a refused field comes into view with the keyboard on
// it and the button says so, 今は登録しない takes away the line about 返金先, and the claim sent is said where it is seen
// (U4); 会計課 saves a member's 返金先 for them, who sees it, and the transfer file and 返金した口座 (K2・N6).
// 再試験の直し (2026-12-20, B-3): the rule is said again by the button that saves it, and 返金待ち says first in one line
// whose claims the person may mark paid back.

test.use({ server: 'ledger' });

// A 1×1 PNG for the receipts.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36);
// The fiscal year starts in January in the demo, and the committee's days are the default 30 (立替の確認の決まり).
const YEAR = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 4);
// No rule of days by default (CLAIM_DEADLINE_DAYS_DEFAULT): the line says the year’s end only.
const RULE = `${YEAR}年度に払った分は、12/31 までに申請してください（年度末に帳簿を締めるため）。`;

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
const TODAY = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });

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

  test('a refused field comes into view and is said by the button; 今は登録しない takes the 返金先 line away; the claim sent is said in view', async ({ page, playwright, baseURL }) => {
    // 閲覧担当B has no 返金先 (the computer's test below relies on it: nothing is saved here).
    await loginAs(page, 'u-viewer-b');
    await openTab(page, 'books');
    await openBooksSection(page, 'claims');
    await page.getByTestId('claim-new').click();
    const form = page.getByTestId('claim-form');
    await expect(form.getByTestId('claim-rule')).toHaveText(RULE);
    // 部局: the committee's departments, not the member's role (K8).
    await expect(form.getByTestId('claim-department').locator('option', { hasText: '広報課' })).toHaveCount(1);
    await form.getByTestId('claim-department').selectOption('広報課');

    const box = form.getByTestId('claim-refund-box');
    await box.getByTestId('refund-bank-code').fill('31');
    await form.getByTestId('claim-amount').fill('550');
    await form.getByTestId('claim-submit').click();
    await expect(form.locator('.status.error').last()).toContainText('返金先を保存できませんでした');
    // 今は登録しない: the fields close, and the line about 返金先 goes with them.
    await box.getByTestId('claim-refund-close').click();
    await expect(form).not.toContainText('返金先を保存できませんでした');

    // 何を is empty: refused by the server; the field comes into view with the keyboard on it, and the button says so.
    await form.getByTestId('claim-submit').click();
    await expect(form.getByTestId('claim-purpose')).toBeFocused();
    await expect(form.getByTestId('claim-purpose')).toBeInViewport();
    await expect(form.getByTestId('claim-form-refused')).toHaveText('申請していません。「何を、何のために」の欄を確認してください。');
    await noSidewaysScroll(page);

    const purpose = `合成のポスター用紙 ${RUN}`;
    await form.getByTestId('claim-purpose').fill(purpose);
    await form.getByTestId('claim-submit').click();
    const notice = page.getByTestId('claims-notice');
    await expect(notice).toContainText('を申請しました。');
    await expect(notice).toBeInViewport();
    const pane = page.getByTestId('claim-pane');
    await expect(pane.getByRole('heading', { level: 2 })).toHaveText(purpose);
    await expect(pane).toContainText('広報課');
    const self = await as(playwright, baseURL!, 'u-viewer-b');
    expect((await (await self.get('/api/books/refund-account')).json()).account).toBeNull();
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

  test('会計課 chooses any member of the committee to save a 返金先 for, a claim of theirs or not (2026-12-31)', async ({ page, playwright, baseURL }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'claims-review');
    await page.getByRole('button', { name: /^返金待ち/ }).click();
    const any = page.getByTestId('refund-for-any');
    await atLeast44(any);
    await noSidewaysScroll(page);
    await any.click();
    const who = page.getByTestId('refund-for-member');
    // Not oneself: that is on 立替の申請 › 返金先.
    await expect(who.locator('option', { hasText: '編集担当C' })).toHaveCount(0);
    await who.selectOption('u-admin');
    const form = page.getByTestId('refund-form');
    await expect(form.getByRole('heading', { level: 2 })).toContainText('の返金先を代わりに登録');
    await noSidewaysScroll(page);
    await form.getByTestId('refund-method-cash').check();
    await form.getByTestId('refund-submit').click();
    await expect(page.getByTestId('claims-notice')).toContainText('の返金先を代わりに登録しました（現金で受け取る）');
    const admin = await as(playwright, baseURL!, 'u-admin');
    expect((await (await admin.get('/api/books/refund-account')).json()).account).toMatchObject({ method: 'cash' });
    await admin.dispose();
  });

  test('会計課 saves a member’s 返金先 for them and pays them back no more; the member is told and corrects it; then the transfer file and 返金した口座', async ({ page, playwright, baseURL }) => {
    const member = await as(playwright, baseURL!, 'u-noaccess-d');
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    const amount = 1_000 + (Date.now() % 900);
    const shown = `${amount.toLocaleString('ja-JP')}円`;
    const purpose = `合成の画用紙 ${RUN}`;
    const filed = await member.post('/api/books/claims', { data: { clientToken: `e2e-proxy-${RUN}-0001`, claim: { spentOn: TODAY, amountYen: amount, payee: '合成画材店', purpose, department: '', accountId: null, preapproval: '' } } });
    expect(filed.ok()).toBe(true);
    const claim = (await filed.json()).claim as { id: string; version: number; number: string };
    const accounts = (await (await editor.get('/api/books/settings')).json()).accounts as { id: string; name: string }[];
    expect((await editor.post(`/api/books/claims/${claim.id}/approve`, { data: { expectedVersion: claim.version, accountId: accounts.find((a) => a.name === '消耗品費')!.id } })).ok()).toBe(true);
    await member.dispose();
    await editor.dispose();

    // 編集担当C opens the claim in 返金待ち and saves 委員D's account for them, without the codes.
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'claims-review');
    await page.getByRole('button', { name: /^返金待ち/ }).click();
    const group = page.getByRole('region', { name: '委員Dさんへの返金' });
    await group.locator('li', { hasText: purpose }).getByRole('button', { name: '開く' }).click();
    await page.getByTestId('claim-refund-for').click();
    const form = page.getByTestId('refund-form');
    await expect(form.getByRole('heading', { level: 2 })).toHaveText('委員Dさんの返金先を代わりに登録');
    await expect(form.getByTestId('refund-for-rule')).toContainText('委員Dさんへの返金（返金済みにする・総合振込のファイル）は、ほかの「会計の確定」の人がします');
    await expect(form.getByTestId('refund-code-hint')).toContainText('分からなければ空のまま保存できます');
    await expect(form.getByTestId('refund-for-save-note')).toHaveText('登録すると、あなたは委員Dさんへの返金をしません（ほかの「会計の確定」の人がします）。');
    await expect(form.getByTestId('refund-submit')).toHaveAttribute('aria-describedby', 'refund-for-save-note');
    await form.getByTestId('refund-method-transfer').check();
    await form.getByTestId('refund-bank-code').fill('');
    await form.getByTestId('refund-bank-name').fill('合成銀行');
    await form.getByTestId('refund-branch-code').fill('');
    await form.getByTestId('refund-branch-name').fill('駅前支店');
    await form.getByTestId('refund-number').fill('7654321');
    await form.getByTestId('refund-holder').fill('いいん でー');
    await form.getByTestId('refund-submit').click();
    await expect(page.getByTestId('claims-notice')).toContainText('委員Dさんの返金先を代わりに登録しました（振込）。委員Dさんへの返金は、ほかの「会計の確定」の人がします。');
    const line = page.getByTestId('claim-refund-line');
    await expect(line).toContainText('振込：合成銀行 / 駅前支店 / 普通 7654321 / ｲｲﾝ ﾃﾞ-');
    await expect(line).toContainText('金融機関コードか支店コードが未入力');
    await expect(line).toContainText('編集担当Cさんが代わりに登録');

    // In 返金待ち (the list beside the claim) the one who saved it does not choose 委員D's claims.
    await expect(group.locator('.books-owed-head')).toContainText('あなたが返金先を代わりに登録したので、ほかの「会計の確定」の権限がある人が返金済みにします');
    await expect(page.getByRole('checkbox', { name: `${claim.number} ${purpose}` })).toBeDisabled();
    await expect(group.getByTestId('payback-refund-for')).toHaveText('返金先を代わりに変更');
    await expect(page.getByTestId('payback-reach')).toContainText('あなたが返金先を代わりに登録した人の分は、ほかの「会計の確定」の人が返金済みにします。');

    // 委員D is told on their own 返金先, and enters the codes.
    await loginAs(page, 'u-noaccess-d');
    await openTab(page, 'books');
    await page.getByTestId('claim-refund').click();
    const own = page.getByTestId('refund-form');
    await expect(own.getByTestId('refund-set-by')).toContainText('編集担当Cさん（会計課）が');
    await expect(own.getByTestId('refund-set-by')).toContainText('違っていたら直してください。');
    await expect(own.getByTestId('refund-bank-name')).toHaveValue('合成銀行');
    await own.getByTestId('refund-bank-code').fill('0005');
    await own.getByTestId('refund-branch-code').fill('201');
    await own.getByTestId('refund-submit').click();
    await expect(page.getByTestId('claims-notice')).toContainText('返金先を保存しました（振込）');

    // 編集担当C pays them back again: 返金した口座 is chosen first, the bank's file is made, then 返金済みにする.
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'claims-review');
    await page.getByRole('button', { name: /^返金待ち/ }).click();
    const pick = page.getByRole('checkbox', { name: `${claim.number} ${purpose}` });
    await expect(pick).toBeEnabled();
    await pick.check();
    const pay = page.getByTestId('claims-pay');
    const money = page.getByTestId('claims-pay-money');
    await expect(money).toHaveValue('');
    await expect(pay).toHaveText('返金した口座を選んでください');
    await expect(pay).toBeDisabled();
    // The bar kept in view is low (the sum, then the buttons; 2026-12-28: with the day, the account and the bank's file in it, it hid the
    // second member); a button in it goes to the account under the list.
    const bar = page.getByTestId('claims-pay-bar');
    expect((await bar.boundingBox())!.height, 'the bar over the list').toBeLessThanOrEqual(100);
    await expect(bar).toBeInViewport({ ratio: 0.99 });
    // At the very foot of the window: no row shows below it.
    await expect.poll(async () => { const b = (await bar.boundingBox())!; return page.viewportSize()!.height - b.y - b.height; }).toBeLessThanOrEqual(2);
    await page.getByTestId('claims-pay-to-money').click();
    await expect(money).toBeFocused();
    await expect(money).toBeInViewport();
    expect((await money.boundingBox())!.y + (await money.boundingBox())!.height, 'the account above the bar').toBeLessThanOrEqual((await bar.boundingBox())!.y);
    await expect(page.getByTestId('claims-transfer-file')).toHaveText(`総合振込のファイルを作成（1 人・${shown}）`);
    const download = page.waitForEvent('download');
    await page.getByTestId('claims-transfer-file').click();
    expect((await download).suggestedFilename()).toMatch(/^総合振込_立替精算_\d{8}\.csv$/);
    const made = page.getByTestId('claims-transfer-made');
    await expect(made).toHaveText(`総合振込のファイルを作成しました（1 人・1 件・${shown}：委員Dさん ${shown}）。銀行で振り込んだら［返金済みにする］を押します（返金した口座は「普通預金」）。`);
    await expect(money.locator('option:checked')).toContainText('普通預金');
    await expect(pay).toHaveText('1 件を返金済みにする');
    await expect(page.getByTestId('claims-pay-to-money')).toHaveCount(0);
    await pay.click();
    await expect(page.getByTestId('claims-notice')).toContainText(`1 件（${shown}）を返金済みにして、帳簿に登録しました。`);
  });
});
