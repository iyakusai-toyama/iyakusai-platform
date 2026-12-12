import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.js';

// The second factor (2026-12-12) in the browser: the sign-in's second step (a code, and a passkey whose browser answer
// is stubbed: WebAuthn does not run on the tests' IP address origin), and the first setup in the settings with the QR
// code and the backup codes. The server is answered by the test (synthetic data only); its own rules are in
// tests/discord-auth/mfa*.test.ts.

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

test('a password sign-in asks for the second factor: a code, or a passkey', async ({ page }) => {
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
  await serve(page, {
    session: () => (signed ? signedIn(true) : signedOut),
    posts: (path, body, route) => {
      if (path === '/api/auth/login') return route.fulfill({ json: { ok: true, mfa: { challengeId: 'mf_' + '1'.repeat(32), expiresInSeconds: 300, methods: ['passkey', 'totp', 'backup'], passkey: passkeyOptions } } });
      // Each passkey try asks for a new challenge.
      if (path === '/api/auth/mfa/login/passkey') return route.fulfill({ json: { passkey: passkeyOptions } });
      if (path === '/api/auth/mfa/login') {
        factors.push(body.factor);
        const factor = body.factor as { method: string; code?: string };
        if (factor.method === 'totp' && factor.code !== '123456') return route.fulfill({ status: 401, json: { error: 'unauthenticated', message: '2段目が正しくないか、期限が切れています。' } });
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
  // The other way: a backup code; and back to the authenticator app.
  await step.getByRole('button', { name: '予備のコードを使う' }).click();
  await expect(step.getByLabel('予備のコード（10 文字）')).toBeVisible();
  await step.getByRole('button', { name: '認証アプリのコードを使う' }).click();
  // The passkey: the browser's answer goes to the server in base64url.
  await step.getByTestId('login-second-factor-passkey').click();
  await expect(page.getByTestId('discord-login')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { seenChallenge: string }).seenChallenge)).toBe('challenge-for-the-test-0000000000');
  expect(factors.at(-1)).toEqual({
    method: 'passkey',
    credential: { id: 'Y3JlZGVudGlhbC0wMDAx', rawId: 'Y3JlZGVudGlhbC0wMDAx', type: 'public-key', response: { clientDataJSON: 'eyJjIjoxfQ', authenticatorData: 'YXV0aC1kYXRh', signature: 'c2ln', userHandle: 'aGFuZGxl' } },
  });
});

test('the first setup: the password, the e-mail code, an authenticator app from its QR code, then the backup codes', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let enrolled = false;
  const posts: string[] = [];
  const codes = Array.from({ length: 10 }, (_, i) => `abcde-${String(10000 + i).replace(/\d/g, (d) => 'fghjkmnpqr'[Number(d)]!)}`);
  await serve(page, {
    session: () => signedIn(enrolled),
    get: (path) =>
      path === '/api/auth/mfa'
        ? {
            enrolled,
            totp: enrolled ? { createdAt: '2026-12-12T12:00:00.000Z' } : null,
            passkeys: [],
            backupCodesLeft: enrolled ? 10 : 0,
            backupCodesAt: enrolled ? '2026-12-12T12:00:00.000Z' : null,
            enrolledAt: enrolled ? '2026-12-12T12:00:00.000Z' : null,
            rememberedDevices: 0,
            thisDeviceRemembered: false,
            canEnroll: true,
            loginEmail: 'member@example.invalid',
            rememberDays: 30,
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
        return route.fulfill({ json: { ok: true, backupCodes: codes } });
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
  const backup = panel.getByTestId('mfa-backup-codes');
  await expect(backup.getByRole('listitem')).toHaveCount(10);
  await expect(backup).toContainText(codes[0]!);
  await backup.getByRole('button', { name: '控えました' }).click();
  await expect(panel.getByTestId('mfa-backup-codes')).toHaveCount(0);
  await expect(panel.getByTestId('mfa-totp')).toBeVisible();
  expect(posts).toEqual(['/api/auth/mfa/setup', '/api/auth/mfa/setup/prove', '/api/auth/mfa/totp/begin', '/api/auth/mfa/totp/finish']);
});
