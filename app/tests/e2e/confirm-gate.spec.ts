import type { Page } from '@playwright/test';
import { expect, openTab, test } from './fixtures.js';

// 会計・連絡先を開くときの本人確認 (2026-12-25) in the browser: the demo server's own 会計 (版 '2') and 連絡先, with the sign-in
// answered by the test as the Discord login's (the confirmation's time, the password and the passkey). The server's
// rules are in tests/mailbox/confirm-gate.test.ts. Synthetic data only.

test.use({ server: 'ledger' });

const HOURS = 12;
const FULL = HOURS * 3600;
const PASSWORD = 'synthetic password 0000';
const passkeyOptions = { challenge: 'Y2hhbGxlbmdlLWZvci10aGUtdGVzdC0wMDAwMDAwMDAw', rpId: '127.0.0.1', allowCredentials: [{ id: 'Y3JlZGVudGlhbC0wMDAx', type: 'public-key' }], userVerification: 'required', timeout: 120000 };

interface World {
  /** The server's side: until when the confirmation counts (ms). */
  until: number;
  passkey: boolean;
  mailLocked: boolean;
  signedIn: boolean;
  /** Requests to the two tabs, and what was posted to confirm. */
  calls: string[];
  confirmed: string[];
}
const lock = (world: World) => (world.until = 0);

async function open(page: Page, o: Partial<Pick<World, 'passkey' | 'mailLocked'>> & { left?: number; hash?: string }): Promise<World> {
  const world: World = { until: Date.now() + (o.left ?? 0) * 1000, passkey: o.passkey ?? false, mailLocked: o.mailLocked ?? false, signedIn: true, calls: [], confirmed: [] };
  expect((await page.request.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  const { user } = (await (await page.request.get('/api/session')).json()) as { user: { id: string } };
  // The browser's passkey answer, as an authenticator's would be; the test may have it cancelled.
  await page.addInitScript(() => {
    const bytes = (text: string) => new TextEncoder().encode(text).buffer;
    const w = window as unknown as { cancelPasskey?: boolean; asked?: string };
    Object.defineProperty(window, 'PublicKeyCredential', { value: function PublicKeyCredential() {}, configurable: true });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: async (options: { publicKey: { userVerification: string } }) => {
          w.asked = options.publicKey.userVerification;
          if (w.cancelPasskey) throw new DOMException('cancelled', 'NotAllowedError');
          return { id: 'Y3JlZGVudGlhbC0wMDAx', rawId: bytes('credential-0001'), type: 'public-key', response: { clientDataJSON: bytes('{"c":1}'), authenticatorData: bytes('auth-data'), signature: bytes('sig'), userHandle: bytes('handle') } };
        },
      },
    });
  });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    const base = { demoAuthentication: false, authMode: 'discord', degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14, emailLogin: false };
    if (path === '/api/session') {
      if (!world.signedIn) return respond({ ...base, user: null, account: null });
      return respond({
        ...base,
        user,
        account: { initialLoginId: 'iy-00000002', studentId: '21110002', temporaryStaff: false, departments: ['会計課'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: null, mfaEnrolled: world.passkey },
        startup: { tasks: { enabled: false, bound: false }, mail: { enabled: true, canOpen: true, reauthRequired: world.mailLocked }, confirm: { hours: HOURS, remainingSeconds: Math.max(0, Math.ceil((world.until - Date.now()) / 1000)), passkey: world.passkey } },
      });
    }
    if (path === '/api/mail/status') return respond({ enabled: true, canOpen: true, reauthRequired: world.mailLocked, idleHours: 12, unhandledTotal: world.mailLocked ? null : 0 });
    if (path === '/api/auth/reauth/passkey/options') return respond({ passkey: world.passkey ? passkeyOptions : null });
    if (path === '/api/auth/reauth' || path === '/api/auth/reauth/passkey') {
      const body = request.postDataJSON() as { password?: string; credential?: { id: string } };
      world.confirmed.push(body.credential ? `passkey ${body.credential.id}` : 'password');
      if (!body.credential && body.password !== PASSWORD) return respond({ error: 'unauthenticated', message: 'パスワードが違います。' }, 401);
      world.until = Date.now() + FULL * 1000;
      world.mailLocked = false;
      return respond({ ok: true });
    }
    if (/^\/api\/(books|payments|contacts|organizations)(\/|$)/.test(path)) {
      world.calls.push(`${request.method()} ${path}`);
      if (world.until <= Date.now()) return respond({ error: 'confirm_required', message: '会計と連絡先を開くには、12 時間ごとに本人確認が必要です。画面の案内に沿って確認してから、もう一度操作してください。' }, 401);
    }
    return route.fallback();
  });
  await page.goto(o.hash ?? '/#/books');
  await expect(page.getByTestId('current-user')).toBeVisible();
  return world;
}
const gate = (page: Page) => page.getByTestId('confirm-gate');

test('会計 asks for the password before anything of it is read; one confirmation opens 連絡先 too', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const world = await open(page, {});
  await expect(gate(page).getByRole('heading', { name: '会計を開くには本人確認が必要です' })).toBeVisible();
  await expect(gate(page)).toContainText('12 時間ごとに本人確認をします');
  // The tabs stay, so the other screens can be used meanwhile.
  await expect(page.getByTestId('nav-tasks')).toBeVisible();
  // No passkey on the account: only the password, and where a passkey is registered.
  await expect(page.getByTestId('confirm-form-passkey')).toHaveCount(0);
  await expect(gate(page).getByRole('link', { name: '設定 › 2段階認証' })).toBeVisible();
  // With a mouse the keyboard is on the field already.
  const field = gate(page).getByLabel('ログインのパスワード');
  await expect(field).toBeFocused();
  await page.keyboard.type('wrong password 0000');
  await page.keyboard.press('Enter');
  await expect(gate(page).getByRole('alert')).toContainText('パスワードが違います');
  await expect(field).toHaveValue('wrong password 0000');
  expect(world.calls).toEqual([]);
  await field.fill(PASSWORD);
  await gate(page).getByRole('button', { name: '会計を開く' }).click();
  await expect(page.getByTestId('books')).toBeVisible();
  await expect(gate(page)).toHaveCount(0);
  await openTab(page, 'contacts');
  await expect(page.getByTestId('contact-search')).toBeVisible();
  await expect(gate(page)).toHaveCount(0);
  expect(world.confirmed).toEqual(['password', 'password']);
});

test('when the hours end in use, the screen is hidden and what was typed is there after the confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const world = await open(page, { left: 6, hash: '/#/contacts?new=1' });
  const name = page.getByTestId('contact-organization');
  await name.fill('合成の新しい取引先');
  await expect(gate(page)).toBeVisible({ timeout: 15_000 });
  await expect(gate(page).getByRole('heading', { name: '連絡先を開くには本人確認が必要です' })).toBeVisible();
  await expect(gate(page)).toContainText('入力中の内容は残っている');
  await expect(name).toBeHidden();
  await gate(page).getByLabel('ログインのパスワード').fill(PASSWORD);
  await gate(page).getByRole('button', { name: '連絡先を開く' }).click();
  await expect(name).toBeVisible();
  await expect(name).toHaveValue('合成の新しい取引先');
  await expect(name).toBeFocused();
  expect(world.confirmed).toEqual(['password']);
});

test('confirmed in another tab meanwhile: nothing is asked at the end of the hours', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const world = await open(page, { left: 5, hash: '/#/contacts' });
  await expect(page.getByTestId('contact-search')).toBeVisible();
  world.until = Date.now() + FULL * 1000;
  const asked = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/session', { timeout: 15_000 });
  await asked;
  await page.waitForTimeout(300);
  await expect(gate(page)).toHaveCount(0);
  await expect(page.getByTestId('contact-search')).toBeVisible();
});

test('a save the server refuses locks the screen, and the same press saves after the confirmation', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const world = await open(page, { left: FULL, hash: '/#/contacts?new=1' });
  const organization = `合成の取引先 ${Date.now().toString(36)}`;
  await page.getByTestId('contact-organization').fill(organization);
  lock(world);
  const form = page.getByTestId('contact-form');
  await form.locator('button[type=submit]').click();
  await expect(gate(page)).toBeVisible();
  await gate(page).getByLabel('ログインのパスワード').fill(PASSWORD);
  await gate(page).getByRole('button', { name: '連絡先を開く' }).click();
  await expect(form).toContainText('もう一度操作してください');
  await expect(page.getByTestId('contact-organization')).toHaveValue(organization);
  await form.locator('button[type=submit]').click();
  await expect(page.getByTestId('contact-detail')).toContainText(organization);
  expect(world.calls.filter((c) => c === 'POST /api/contacts')).toHaveLength(2);
});

test('signed out in another tab: the end of the hours leads to the sign-in, not to a form that cannot work', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const world = await open(page, { left: 5, hash: '/#/contacts' });
  await expect(page.getByTestId('contact-search')).toBeVisible();
  world.signedIn = false;
  await expect(page.getByTestId('discord-login')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId('contact-search')).toHaveCount(0);
});

test('a passkey opens 会計 with one press; cancelled, the password is still there', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const world = await open(page, { passkey: true });
  const button = page.getByTestId('confirm-form-passkey');
  await expect(button).toHaveText('パスキーで開く');
  // Large enough for a finger, and nothing wider than the phone.
  for (const el of [button, gate(page).getByRole('button', { name: '会計を開く' }), gate(page).getByLabel('ログインのパスワード')]) expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  await page.evaluate(() => ((window as unknown as { cancelPasskey?: boolean }).cancelPasskey = true));
  await button.click();
  await expect(gate(page).getByRole('alert')).toContainText('取り消されたか、時間切れ');
  await expect(gate(page).getByLabel('ログインのパスワード')).toBeEnabled();
  expect(world.confirmed).toEqual([]);
  await page.evaluate(() => ((window as unknown as { cancelPasskey?: boolean }).cancelPasskey = false));
  await button.click();
  await expect(page.getByTestId('books')).toBeVisible();
  expect(world.confirmed).toEqual(['passkey Y3JlZGVudGlhbC0wMDAx']);
  // The device is asked to check the person.
  expect(await page.evaluate(() => (window as unknown as { asked?: string }).asked)).toBe('required');
});

test('the mail opens with the passkey too', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const world = await open(page, { passkey: true, mailLocked: true, hash: '/#/all' });
  const locked = page.getByTestId('mail-reauth');
  await expect(locked).toContainText('12 時間メールを使っていなかった');
  await expect(locked.getByRole('button', { name: 'メールを開く' })).toBeVisible();
  await page.getByTestId('mail-reauth-form-passkey').click();
  await expect(locked).toHaveCount(0);
  expect(world.confirmed).toEqual(['passkey Y3JlZGVudGlhbC0wMDAx']);
});

test('nothing hidden comes out on paper while 会計 is locked', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { left: 10, hash: '/#/books/reports' });
  await page.getByTestId('ledger-rep-view-docs').click();
  await page.getByTestId('ledger-rep-view-cashbook').click();
  const paper = page.getByTestId('ledger-rep-print');
  await expect(paper).toHaveCount(1);
  await page.emulateMedia({ media: 'print' });
  await expect(paper).toBeVisible();
  await page.emulateMedia({ media: 'screen' });
  await expect(gate(page)).toBeVisible({ timeout: 15_000 });
  // Kept for the confirmation, like the screen it belongs to, but not printed.
  await expect(paper).toHaveCount(1);
  await page.emulateMedia({ media: 'print' });
  await expect(paper).toBeHidden();
});
