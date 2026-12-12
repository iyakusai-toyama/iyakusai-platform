import type { Page, Route } from '@playwright/test';
import { expect, test } from './fixtures.js';

// The consent page of a sign-in to another site (2026-12-12): which site, where it goes back, the password and the
// second factor typed there when they are older than the window, then on to the site; and the page's own errors. The
// server is answered by the test (synthetic data only); its rules are in tests/discord-auth/oidc-*.test.ts.

const REQUEST = 'oa_' + 'a'.repeat(32);
const session = {
  demoAuthentication: false,
  authMode: 'discord',
  user: { id: 'iy-00000002', displayName: '合成 太郎', roleLabel: '企画部', canManageAccess: false },
  account: { initialLoginId: 'iy-00000002', studentId: '21110002', temporaryStaff: false, departments: ['企画部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: 'member@example.invalid', mfaEnrolled: true },
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: true,
};

async function serve(page: Page, o: { view: () => unknown; posts: (path: string, body: Record<string, unknown>, route: Route) => Promise<void> | void }) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/oidc/request/view') return route.fulfill({ json: o.view() });
    if (route.request().method() === 'POST') return o.posts(path, (route.request().postDataJSON() ?? {}) as Record<string, unknown>, route);
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/auth/mfa') return route.fulfill({ json: { enrolled: true, totp: { createdAt: '2026-12-12T00:00:00.000Z' }, passkeys: [], backupCodesLeft: 9, backupCodesAt: null, enrolledAt: null, rememberedDevices: 0, thisDeviceRemembered: false, canEnroll: true, loginEmail: null, rememberDays: 30 } });
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
}

test('asks for the password and the second factor when they are old, then goes on to the site', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let password = false;
  let mfa = false;
  const posts: string[] = [];
  await page.route('**/landed**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>landed</title><p>サイトに戻りました</p>' }));
  await serve(page, {
    view: () => ({ clientName: 'サイトの編集', returnHost: 'cms.example.invalid', role: 'editor', refused: null, needsPassword: !password, needsMfa: !mfa, windowMinutes: 60, expiresInSeconds: 500 }),
    posts: (path, body, route) => {
      posts.push(path);
      if (path === '/api/auth/reauth') {
        password = true;
        return route.fulfill({ json: { ok: true } });
      }
      if (path === '/api/auth/mfa/verify') {
        expect(body.factor).toEqual({ method: 'totp', code: '123456' });
        mfa = true;
        return route.fulfill({ json: { ok: true } });
      }
      if (path === '/api/oidc/request/approve') {
        expect(body.requestId).toBe(REQUEST);
        return route.fulfill({ json: { redirect: `${baseURL}/landed?code=c&state=s` } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto(`/oidc/consent#${REQUEST}`);
  const consent = page.getByTestId('oidc-consent');
  await expect(consent.getByText('サイトの編集')).toBeVisible();
  await expect(consent.getByText('cms.example.invalid')).toBeVisible();
  await expect(consent.getByText('このサイトでの役割：編集者')).toBeVisible();
  await expect(consent.getByTestId('oidc-approve')).toHaveCount(0);
  await consent.getByTestId('oidc-password').getByLabel('パスワード').fill('合成テスト用のパスワード-0001');
  await consent.getByRole('button', { name: '確かめる', exact: true }).click();
  // Only the authenticator app and backup codes: no passkey button.
  await expect(consent.getByTestId('oidc-second-factor-passkey')).toHaveCount(0);
  await consent.getByTestId('oidc-second-factor-code').fill('123456');
  await consent.getByRole('button', { name: '確かめる', exact: true }).click();
  await consent.getByTestId('oidc-approve').click();
  await expect(page.getByText('サイトに戻りました')).toBeVisible();
  expect(posts).toEqual(['/api/auth/reauth', '/api/auth/mfa/verify', '/api/oidc/request/approve']);
});

test('says why a member cannot go in, and sends them back', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.route('**/landed**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>landed</title><p>拒否で戻りました</p>' }));
  await serve(page, {
    view: () => ({ clientName: 'サイトの編集', returnHost: 'cms.example.invalid', role: null, refused: 'no_role', needsPassword: false, needsMfa: false, windowMinutes: 60, expiresInSeconds: 500 }),
    posts: (path, _body, route) => (path === '/api/oidc/request/deny' ? route.fulfill({ json: { redirect: `${baseURL}/landed?error=access_denied` } }) : route.fulfill({ status: 404, json: {} })),
  });
  await page.goto(`/oidc/consent#${REQUEST}`);
  await expect(page.getByTestId('oidc-refused')).toContainText('役割がありません');
  await page.getByRole('button', { name: 'サイトの編集 に戻る' }).click();
  await expect(page.getByText('拒否で戻りました')).toBeVisible();
});

test('shows an unregistered redirect URI on its own page', async ({ page }) => {
  await serve(page, { view: () => ({}), posts: (_p, _b, route) => route.fulfill({ status: 404, json: {} }) });
  await page.goto('/oidc/consent#error=bad_redirect_uri');
  await expect(page.getByRole('alert')).toContainText('偽のサイトから来たおそれ');
});
