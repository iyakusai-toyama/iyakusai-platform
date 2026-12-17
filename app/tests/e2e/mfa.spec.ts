import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.js';

// The second factor (2026-12-12) in the browser: the sign-in's second step (a code, a code to the login e-mail
// (2026-12-17), and a passkey whose browser answer is stubbed: WebAuthn does not run on the tests' IP address origin), and
// the first setup in the settings with the QR code (no backup codes since 2026-12-17). The server is answered by the test
// (synthetic data only); its own rules are in tests/discord-auth/mfa*.test.ts.

const signedOut = {
  demoAuthentication: false,
  authMode: 'discord',
  user: null,
  account: null,
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: true,
};
const signedIn = (mfaEnrolled: boolean) => ({
  ...signedOut,
  user: { id: 'iy-00000002', displayName: '合成 太郎', roleLabel: '企画部', canManageAccess: false },
  account: { initialLoginId: 'iy-00000002', studentId: '21110002', temporaryStaff: false, departments: ['企画部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: 'member@example.invalid', mfaEnrolled },
});

const passkeyOptions = { challenge: 'Y2hhbGxlbmdlLWZvci10aGUtdGVzdC0wMDAwMDAwMDAw', rpId: '127.0.0.1', allowCredentials: [{ id: 'Y3JlZGVudGlhbC0wMDAx', type: 'public-key' }], userVerification: 'preferred', timeout: 120000 };

async function serve(page: Page, o: { session: () => unknown; get?: (path: string) => unknown; posts: (path: string, body: Record<string, unknown>, route: Route) => Promise<void> | void }) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'POST') return o.posts(path, (route.request().postDataJSON() ?? {}) as Record<string, unknown>, route);
    if (path === '/api/session') return route.fulfill({ json: o.session() });
    const answer = o.get?.(path);
    if (answer !== undefined) return route.fulfill({ json: answer });
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
}

test('a password sign-in asks for the second factor: a code, a code to the login e-mail, or a passkey', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // The browser's passkey answer, as an authenticator's would be (bytes chosen by the test).
  await page.addInitScript(() => {
    const bytes = (text: string) => new TextEncoder().encode(text).buffer;
    Object.defineProperty(window, 'PublicKeyCredential', { value: function PublicKeyCredential() {}, configurable: true });
    Object.defineProperty(navigator, 'credentials', {
      configurable: true,
      value: {
        get: async (options: { publicKey: { challenge: ArrayBuffer; rpId: string } }) => {
          (window as unknown as { seenChallenge: string }).seenChallenge = new TextDecoder().decode(options.publicKey.challenge);
          return { id: 'Y3JlZGVudGlhbC0wMDAx', rawId: bytes('credential-0001'), type: 'public-key', response: { clientDataJSON: bytes('{"c":1}'), authenticatorData: bytes('auth-data'), signature: bytes('sig'), userHandle: bytes('handle') } };
        },
      },
    });
  });
  let signed = false;
  const factors: unknown[] = [];
  const emailSends: string[] = [];
  await serve(page, {
    session: () => (signed ? signedIn(true) : signedOut),
    posts: (path, body, route) => {
      if (path === '/api/auth/login') return route.fulfill({ json: { ok: true, mfa: { challengeId: 'mf_' + '1'.repeat(32), expiresInSeconds: 300, methods: ['passkey', 'totp', 'email'], passkey: passkeyOptions } } });
      if (path === '/api/auth/mfa/login/email') {
        emailSends.push(body.challengeId as string);
        return route.fulfill({ json: { ok: true, emailHint: 'me****@example.invalid', expiresInSeconds: 290 } });
      }
      // Each passkey try asks for a new challenge.
      if (path === '/api/auth/mfa/login/passkey') return route.fulfill({ json: { passkey: passkeyOptions } });
      if (path === '/api/auth/mfa/login') {
        factors.push(body.factor);
        const factor = body.factor as { method: string; code?: string };
        if (factor.method !== 'passkey' && factor.code !== '123456') return route.fulfill({ status: 401, json: { error: 'unauthenticated', message: '2段目が正しくないか、期限が切れています。' } });
        signed = true;
        return route.fulfill({ json: { ok: true, signIn: { previousLoginAt: null, failedSince: 0 } } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto('/');
  const form = page.getByTestId('discord-login');
  await form.getByLabel('学籍番号またはメールアドレス').fill('21110002');
  await form.getByLabel('パスワード').fill('合成テスト用のパスワード-0001');
  await form.getByRole('button', { name: 'ログイン', exact: true }).click();
  const step = page.getByTestId('login-second-factor');
  await expect(step.getByRole('heading', { name: '2段階認証' })).toBeVisible();
  await step.getByTestId('login-second-factor-code').fill('000000');
  await step.getByRole('button', { name: '確かめる', exact: true }).click();
  await expect(step.getByRole('alert')).toContainText('2段目が正しくない');
  // The other way: a code to the login e-mail (sent only when asked; no backup codes since 2026-12-17).
  await expect(step.getByRole('button', { name: '予備のコードを使う' })).toHaveCount(0);
  expect(emailSends).toEqual([]);
  await step.getByTestId('login-second-factor-email').click();
  await expect(step.getByTestId('login-second-factor-email-sent')).toContainText('me****@example.invalid に確認コード（8 桁）を送信しました。4 分以内に入力してください。');
  expect(emailSends).toEqual(['mf_' + '1'.repeat(32)]);
  // A resend waits for the minute.
  await expect(step.getByTestId('login-second-factor-email')).toBeDisabled();
  await expect(step.getByTestId('login-second-factor-email')).toContainText('コードを再送信');
  await step.getByLabel('メールの確認コード（8 桁）').fill('11111111');
  await step.getByRole('button', { name: '確かめる', exact: true }).click();
  await expect(step.getByRole('alert')).toContainText('2段目が正しくない');
  expect(factors.at(-1)).toEqual({ method: 'email', code: '11111111' });
  // And back to the authenticator app.
  await step.getByRole('button', { name: '認証アプリのコードを使う' }).click();
  await expect(step.getByLabel('認証アプリの 6 桁のコード')).toBeVisible();
  // The passkey: the browser's answer goes to the server in base64url.
  await step.getByTestId('login-second-factor-passkey').click();
  await expect(page.getByTestId('discord-login')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { seenChallenge: string }).seenChallenge)).toBe('challenge-for-the-test-0000000000');
  expect(factors.at(-1)).toEqual({
    method: 'passkey',
    credential: { id: 'Y3JlZGVudGlhbC0wMDAx', rawId: 'Y3JlZGVudGlhbC0wMDAx', type: 'public-key', response: { clientDataJSON: 'eyJjIjoxfQ', authenticatorData: 'YXV0aC1kYXRh', signature: 'c2ln', userHandle: 'aGFuZGxl' } },
  });
});

test('the first setup: the password, the e-mail code, an authenticator app from its QR code (no backup codes)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let enrolled = false;
  const posts: string[] = [];
  await serve(page, {
    session: () => signedIn(enrolled),
    get: (path) =>
      path === '/api/auth/mfa'
        ? {
            enrolled,
            totp: enrolled ? { createdAt: '2026-12-12T12:00:00.000Z' } : null,
            passkeys: [],
            backupCodesLeft: 0,
            backupCodesAt: null,
            enrolledAt: enrolled ? '2026-12-12T12:00:00.000Z' : null,
            rememberedDevices: 0,
            thisDeviceRemembered: false,
            canEnroll: true,
            loginEmail: 'member@example.invalid',
            rememberDays: 30,
            emailFactor: enrolled,
          }
        : path === '/api/auth/cards'
          ? { cards: [], devices: [], deviceRegistered: false, people: [] }
          : undefined,
    posts: (path, body, route) => {
      posts.push(path);
      if (path === '/api/auth/mfa/setup') return route.fulfill({ json: { setupId: 'ms_' + '2'.repeat(32), proof: 'email', emailHint: 'me****@example.invalid', methods: [], passkey: null, expiresInSeconds: 600 } });
      if (path === '/api/auth/mfa/setup/prove') return route.fulfill({ json: { ok: true, openUntil: '2026-12-12T12:10:00.000Z' } });
      if (path === '/api/auth/mfa/totp/begin') return route.fulfill({ json: { secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', uri: 'otpauth://totp/test:21110002?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=test' } });
      if (path === '/api/auth/mfa/totp/finish') {
        expect(body.code).toBe('654321');
        enrolled = true;
        return route.fulfill({ json: { ok: true, backupCodes: null } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto('/#/settings/mfa');
  const panel = page.getByTestId('mfa-panel');
  await expect(panel.getByText('まだ登録していません。')).toBeVisible();
  await panel.getByTestId('mfa-password').fill('合成テスト用のパスワード-0001');
  await panel.getByRole('button', { name: '次へ' }).click();
  await expect(panel.getByText('me****@example.invalid に確認コード（8 桁）を送信しました。')).toBeVisible();
  await panel.getByTestId('mfa-email-code').fill('12345678');
  await panel.getByRole('button', { name: '確かめる', exact: true }).click();
  await panel.getByTestId('mfa-add-totp').click();
  await expect(panel.getByTestId('mfa-qr')).toBeVisible();
  await expect(panel.getByText('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP')).toBeVisible();
  await panel.getByTestId('mfa-totp-code').fill('654321');
  await panel.getByRole('button', { name: '登録する' }).click();
  await expect(panel.getByTestId('mfa-message')).toHaveText('認証アプリを登録しました。');
  await expect(panel.getByTestId('mfa-totp')).toBeVisible();
  // No backup codes are shown or counted, and none can be made.
  await expect(panel.getByTestId('mfa-backup-left')).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '予備のコードを作り直す' })).toHaveCount(0);
  expect(posts).toEqual(['/api/auth/mfa/setup', '/api/auth/mfa/setup/prove', '/api/auth/mfa/totp/begin', '/api/auth/mfa/totp/finish']);
});
