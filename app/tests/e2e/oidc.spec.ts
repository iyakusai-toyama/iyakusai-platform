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
    view: () => ({ clientName: 'サイトの編集', returnHost: 'cms.example.invalid', role: 'editor', refused: null, needsPassword: !password, needsMfa: !mfa, windowMinutes: 60, sessionWindow: false, expiresInSeconds: 500 }),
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
    view: () => ({ clientName: 'サイトの編集', returnHost: 'cms.example.invalid', role: null, refused: 'no_role', needsPassword: false, needsMfa: false, windowMinutes: 60, sessionWindow: false, expiresInSeconds: 500 }),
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

test("a master marks a site as the committee's own and gives its 開く URL; a site without roles has neither (2026-12-13)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const puts: Record<string, unknown>[] = [];
  const LAUNCH = 'https://cms.example.invalid/editor/login.html#external=start';
  let client: Record<string, unknown> = { id: 'cms', name: '合成のサイトの編集', redirectUris: ['https://cms.example.invalid/cb'], roles: 'site', roleClaim: 'roles', roleValues: { admin: 'admin', editor: 'editor', writer: 'writer' }, enabled: true, skipConsent: false, launchUrl: null, updatedAt: '2026-12-13T00:00:00.000Z', updatedByName: '合成 委員長', secretReady: true };
  let version = 1;
  const list = () => ({ version, issuer: 'https://app.example.invalid', discovery: 'https://app.example.invalid/.well-known/openid-configuration', clients: [client] });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: { ...session, user: { ...session.user, canManageAccess: true } } });
    if (path === '/api/oidc/clients' && request.method() === 'GET') return route.fulfill({ json: list() });
    if (path === '/api/oidc/clients/cms' && request.method() === 'PUT') {
      const body = request.postDataJSON() as Record<string, unknown>;
      delete body.expectedVersion;
      puts.push(body);
      client = { ...client, ...body };
      version += 1;
      return route.fulfill({ json: list() });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  await page.goto('/#/settings/oidc');
  const panel = page.getByTestId('oidc-clients');
  await panel.getByRole('button', { name: '編集' }).click();
  const form = page.getByTestId('oidc-client-form');
  await form.getByLabel('同意の画面を出さない（委員会のサイト）').check();
  const url = form.getByLabel('開く URL（任意。https）');
  await url.fill('http://cms.example.invalid/');
  await expect(form.getByText('開く URL は https:// の URL にしてください。')).toBeVisible();
  await expect(form.getByRole('button', { name: '保存' })).toBeDisabled();
  await url.fill(LAUNCH);
  await expect(form.getByText('［合成のサイトの編集を開く］ボタンが出ます', { exact: false })).toBeVisible();
  // The public site's address (2026-12-16): the tab's ［サイトを見る］.
  const site = form.getByLabel('公開サイトのアドレス（任意。https）');
  await site.fill('https://site.example.invalid/#top');
  await expect(form.getByText('サイトのアドレスに # 以降は入れられません。')).toBeVisible();
  await expect(form.getByRole('button', { name: '保存' })).toBeDisabled();
  await site.fill('https://site.example.invalid/');
  await form.getByRole('button', { name: '保存' }).click();
  await expect(page.getByText('合成のサイトの編集 を保存しました。')).toBeVisible();
  expect(puts[0]).toMatchObject({ skipConsent: true, launchUrl: LAUNCH, siteUrl: 'https://site.example.invalid/' });
  await expect(panel.getByTestId('oidc-client-row')).toContainText('同意の画面：条件がそろえば出さない（委員会のサイト）');
  await expect(panel.getByTestId('oidc-client-row')).toContainText(`開く URL：${LAUNCH}`);
  await expect(panel.getByTestId('oidc-client-row')).toContainText('公開サイト：https://site.example.invalid/');
  // Without the website's role, both leave the form and are not sent.
  await panel.getByRole('button', { name: '編集' }).click();
  await form.getByLabel('役割の出し方').selectOption('none');
  await expect(form.getByLabel('同意の画面を出さない（委員会のサイト）')).toHaveCount(0);
  await expect(form.getByLabel('開く URL（任意。https）')).toHaveCount(0);
  await expect(form.getByLabel('公開サイトのアドレス（任意。https）')).toHaveCount(0);
  await form.getByRole('button', { name: '保存' }).click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toMatchObject({ roles: 'none', skipConsent: false, launchUrl: null, siteUrl: null });
});
