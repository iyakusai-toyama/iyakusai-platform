import type { Page, Route } from '@playwright/test';
import { MCP_SCOPES } from '../../src/shared/mcp.js';
import { expect, test } from './fixtures.js';

// Connections from AI assistants (MCP, 2026-12-18, docs/mcp.md): the consent page (which assistant, where it goes back,
// the scopes the member leaves ticked, the password and the second factor when they are old, the refusals) and the
// settings' list of connections. The server is answered by the test (synthetic data only); its rules are in
// tests/mailbox/mcp*.test.ts and tests/unit/mcp*.test.ts. The demo server has no mcp.json, so it does not serve the
// consent page's address either: the test hands the app's page (/) to that address.

const REQUEST = 'ma_' + 'b'.repeat(32);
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
const ALL_SCOPES = ['mail:read', 'mail:draft', 'tasks:read', 'tasks:write'];
const baseView = { clientName: '合成のアシスタント', clientHost: 'assistant.example.invalid', returnHost: 'assistant.example.invalid', loopback: false, scopes: ALL_SCOPES, refused: null, needsPassword: false, needsMfa: false, windowMinutes: 60, connectionDays: 30, expiresInSeconds: 500 };

async function serve(page: Page, o: { view: () => unknown; posts: (path: string, body: Record<string, unknown>, route: Route) => Promise<void> | void }) {
  await page.route('**/mcp-auth/consent', async (route) => route.fulfill({ response: await route.fetch({ url: new URL('/', route.request().url()).href }) }));
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/mcp/request/view') return route.fulfill({ json: o.view() });
    if (route.request().method() === 'POST') return o.posts(path, (route.request().postDataJSON() ?? {}) as Record<string, unknown>, route);
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/auth/mfa') return route.fulfill({ json: { enrolled: true, totp: { createdAt: '2026-12-12T00:00:00.000Z' }, passkeys: [], backupCodesLeft: 9, backupCodesAt: null, enrolledAt: null, rememberedDevices: 0, thisDeviceRemembered: false, canEnroll: true, loginEmail: null, rememberDays: 30 } });
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  await page.route('**/landed**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>landed</title><p>AI に戻りました</p>' }));
}

test('sends only the scopes left ticked, and none disables the button', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const approved: Record<string, unknown>[] = [];
  await serve(page, {
    view: () => ({ ...baseView, loopback: true, returnHost: '127.0.0.1' }),
    posts: (path, body, route) => {
      if (path === '/api/mcp/request/approve') {
        approved.push(body);
        return route.fulfill({ json: { redirect: `${baseURL}/landed?code=c&state=s` } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto(`/mcp-auth/consent#${REQUEST}`);
  const consent = page.getByTestId('mcp-consent');
  await expect(consent.getByText('合成のアシスタント', { exact: true })).toBeVisible();
  await expect(consent.locator('.oidc-target')).toContainText('（assistant.example.invalid が公開している名前）を、統合システムのアカウント（合成 太郎）につなぎます。');
  await expect(consent.getByTestId('mcp-loopback')).toContainText('このパソコンで動いているプログラム');
  await expect(consent).toContainText('AI はメールを送信できません。下書きを作るところまでです。');
  await expect(consent).toContainText('接続は 30 日続きます。');
  for (const scope of ALL_SCOPES) await expect(consent.getByTestId(`mcp-scope-${scope}`)).toBeChecked();
  // Nothing ticked: the button cannot be pressed.
  for (const scope of ALL_SCOPES) await consent.getByTestId(`mcp-scope-${scope}`).uncheck();
  await expect(consent.getByTestId('mcp-approve')).toBeDisabled();
  await expect(consent.getByText('許可する範囲を 1 つ以上選んでください。')).toBeVisible();
  await consent.getByTestId('mcp-scope-mail:read').check();
  await consent.getByTestId('mcp-scope-tasks:read').check();
  await consent.getByTestId('mcp-approve').click();
  await expect(page.getByText('AI に戻りました')).toBeVisible();
  expect(approved).toEqual([{ requestId: REQUEST, scopes: ['mail:read', 'tasks:read'] }]);
});

test('starts every scope ticked, on a phone too, and says what goes to the assistant', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const approved: Record<string, unknown>[] = [];
  await serve(page, {
    view: () => ({ ...baseView, scopes: MCP_SCOPES }),
    posts: (path, body, route) => {
      if (path !== '/api/mcp/request/approve') return route.fulfill({ status: 404, json: { error: 'not_found' } });
      approved.push(body);
      return route.fulfill({ json: { redirect: `${baseURL}/landed?code=c&state=s` } });
    },
  });
  await page.goto(`/mcp-auth/consent#${REQUEST}`);
  const consent = page.getByTestId('mcp-consent');
  for (const scope of MCP_SCOPES) await expect(consent.getByTestId(`mcp-scope-${scope}`)).toBeChecked();
  await expect(consent).toContainText('渡したくない範囲は、印を外してください。');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await consent.getByTestId('mcp-scope-line:read').uncheck();
  await consent.getByTestId('mcp-approve').click();
  await expect(page.getByText('AI に戻りました')).toBeVisible();
  expect(approved).toEqual([{ requestId: REQUEST, scopes: MCP_SCOPES.filter((s) => s !== 'line:read') }]);
});

test('asks for the password and the second factor when they are old, keeping the scopes chosen', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let password = false;
  let mfa = false;
  const posts: string[] = [];
  let scopes: unknown = null;
  await serve(page, {
    view: () => ({ ...baseView, needsPassword: !password, needsMfa: !mfa }),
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
      if (path === '/api/mcp/request/approve') {
        scopes = body.scopes;
        return route.fulfill({ json: { redirect: `${baseURL}/landed?code=c&state=s` } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found' } });
    },
  });
  await page.goto(`/mcp-auth/consent#${REQUEST}`);
  const consent = page.getByTestId('mcp-consent');
  await consent.getByTestId('mcp-scope-tasks:write').uncheck();
  await expect(consent.getByTestId('mcp-approve')).toHaveCount(0);
  const form = consent.getByTestId('mcp-password');
  await expect(form).toContainText('60 分以内に入力していれば不要です');
  await form.getByLabel('パスワード').fill('合成テスト用のパスワード-0001');
  await form.getByRole('button', { name: '確認', exact: true }).click();
  await expect(consent.getByTestId('mcp-second-factor')).toContainText('60 分以内に入力していれば不要です');
  await consent.getByTestId('mcp-second-factor-code').fill('123456');
  await consent.getByRole('button', { name: '確かめる', exact: true }).click();
  await consent.getByTestId('mcp-approve').click();
  await expect(page.getByText('AI に戻りました')).toBeVisible();
  expect(posts).toEqual(['/api/auth/reauth', '/api/auth/mfa/verify', '/api/mcp/request/approve']);
  expect(scopes).toEqual(['mail:read', 'mail:draft', 'tasks:read']);
});

test('says why a member cannot connect, and sends them back', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const posts: string[] = [];
  await serve(page, {
    view: () => ({ ...baseView, refused: 'not_listed' }),
    posts: (path, _body, route) => {
      posts.push(path);
      return path === '/api/mcp/request/deny' ? route.fulfill({ json: { redirect: `${baseURL}/landed?error=access_denied` } }) : route.fulfill({ status: 404, json: {} });
    },
  });
  await page.goto(`/mcp-auth/consent#${REQUEST}`);
  const consent = page.getByTestId('mcp-consent');
  await expect(consent.getByTestId('mcp-refused')).toContainText('試行の対象の委員だけ');
  await expect(consent.getByTestId('mcp-approve')).toHaveCount(0);
  await expect(consent.getByTestId('mcp-scope-mail:read')).toHaveCount(0);
  await consent.getByRole('button', { name: '合成のアシスタント に戻る' }).click();
  await expect(page.getByText('AI に戻りました')).toBeVisible();
  expect(posts).toEqual(['/api/mcp/request/deny']);
});

test('says of a registered assistant that only its way back was checked, not its name, and shows that way back whole', async ({ page }) => {
  const back = 'https://oauth-redirect.googleusercontent.com/r/synthetic-project-with-a-rather-long-name-0123456789';
  await serve(page, {
    view: () => ({ ...baseView, clientName: '合成 Gemini', clientHost: 'oauth-redirect.googleusercontent.com', returnHost: 'oauth-redirect.googleusercontent.com', returnUri: back, registered: true }),
    posts: (_p, _b, route) => route.fulfill({ status: 404, json: {} }),
  });
  // A desktop, and a phone's width: the long address wraps.
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`/mcp-auth/consent#${REQUEST}`);
    await page.reload();
    const consent = page.getByTestId('mcp-consent');
    await expect(consent.getByTestId('mcp-registered')).toContainText('合成 Gemini（登録の窓口から登録した AI が名乗った名前。確かめられるのは戻り先だけです）を、統合システムのアカウント（合成 太郎）につなぎます。');
    await expect(consent).not.toContainText('が公開している名前');
    // The way back whole, above the scopes, and never wider than the page.
    const returnUri = consent.getByTestId('mcp-return-uri');
    await expect(returnUri).toContainText('戻り先（全体）');
    await expect(returnUri.locator('code')).toHaveText(back);
    await expect(returnUri).toContainText('自分で AI のアプリ（Gemini など）に統合システムを追加し、いま接続を始めたときだけ許可してください。');
    const [uriBox, scopesBox] = [await returnUri.boundingBox(), await consent.locator('.mcp-scopes').boundingBox()];
    expect(uriBox!.y).toBeLessThan(scopesBox!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(consent).toContainText('許可したあと oauth-redirect.googleusercontent.com に戻ります。');
    for (const scope of ALL_SCOPES) await expect(consent.getByTestId(`mcp-scope-${scope}`)).toBeChecked();
  }
});

test('shows no whole way back for an assistant of a metadata document', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page, { view: () => baseView, posts: (_p, _b, route) => route.fulfill({ status: 404, json: {} }) });
  await page.goto(`/mcp-auth/consent#${REQUEST}`);
  const consent = page.getByTestId('mcp-consent');
  await expect(consent.locator('.oidc-target')).toContainText('assistant.example.invalid が公開している名前');
  await expect(consent.getByTestId('mcp-return-uri')).toHaveCount(0);
});

test('shows a redirect URI the assistant did not publish on its own page', async ({ page }) => {
  await serve(page, { view: () => ({}), posts: (_p, _b, route) => route.fulfill({ status: 404, json: {} }) });
  await page.goto('/mcp-auth/consent#error=bad_redirect_uri');
  await expect(page.getByRole('alert')).toContainText('偽の接続のおそれ');
});

test.describe('the settings', () => {
  // Revoking asks first: these tests answer the question themselves.
  const t = test.extend<{ dialogs: string[] }>({
    dialogs: async ({ page }, use) => {
      const dialogs: string[] = [];
      page.on('dialog', (d) => {
        dialogs.push(d.message());
        void d.accept();
      });
      await use(dialogs);
    },
  });

  const connection = (id: string, o: Record<string, unknown> = {}) => ({ id, clientName: '合成のアシスタント', clientHost: 'assistant.example.invalid', scopes: ['mail:read', 'tasks:read'], createdAt: '2026-12-18T01:00:00.000Z', lastUsedAt: null, expiresAt: '2027-01-17T01:00:00.000Z', ...o });

  async function settings(page: Page, o: { admin: boolean; revoked: string[]; list: () => unknown }) {
    await page.route('**/api/**', async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === '/api/session') return route.fulfill({ json: { ...session, user: { ...session.user, canManageAccess: o.admin } } });
      if (path === '/api/mcp/connections' && request.method() === 'GET') return route.fulfill({ json: o.list() });
      const revoke = /^\/api\/mcp\/connections\/([^/]+)\/revoke$/.exec(path);
      if (revoke && request.method() === 'POST') {
        o.revoked.push(revoke[1]!);
        return route.fulfill({ json: { revoked: true } });
      }
      return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
    });
  }

  t('lists the own connections and revokes one after asking', async ({ page, dialogs }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const revoked: string[] = [];
    await settings(page, {
      admin: false,
      revoked,
      list: () => ({
        enabled: true,
        endpoint: 'https://app.example.invalid/mcp',
        refused: null,
        scopes: ALL_SCOPES,
        connectionDays: 30,
        connections: [
          connection('mc_1', { lastUsedAt: '2026-12-18T02:00:00.000Z' }),
          connection('mc_2'),
          connection('mc_4', { clientName: '合成 Gemini', clientHost: 'oauth-redirect.googleusercontent.com', returnUri: 'https://oauth-redirect.googleusercontent.com/r/synthetic-project' }),
        ].filter((c) => !revoked.includes(c.id)),
      }),
    });
    await page.goto('/#/settings/mcp');
    const panel = page.getByTestId('mcp-connections');
    await expect(page.getByTestId('settings-section-mcp')).toBeVisible();
    // A registered assistant's way back, whole; none for an assistant of a metadata document.
    await expect(panel.getByTestId('mcp-return-uri-mc_4')).toHaveText('戻り先（登録した AI）：https://oauth-redirect.googleusercontent.com/r/synthetic-project');
    await expect(panel.getByTestId('mcp-return-uri-mc_1')).toHaveCount(0);
    await expect(panel.getByTestId('mcp-endpoint')).toHaveText('https://app.example.invalid/mcp');
    await expect(panel).toContainText('claude mcp add --transport http iyakusai https://app.example.invalid/mcp');
    await expect(panel).toContainText('MCP サーバー（カスタムコネクタ）を追加する画面');
    await expect(panel.getByTestId('mcp-connection-mc_2')).toContainText('まだ使っていません');
    await expect(panel.getByTestId('mcp-connection-mc_1')).not.toContainText('まだ使っていません');
    await expect(panel.getByText('全員の接続')).toHaveCount(0);
    await panel.getByTestId('mcp-revoke-mc_1').click();
    await expect(panel.getByText('合成のアシスタント の接続を取り消しました。')).toBeVisible();
    await expect(panel.getByTestId('mcp-connection-mc_1')).toHaveCount(0);
    expect(revoked).toEqual(['mc_1']);
    expect(dialogs).toEqual(['合成のアシスタント（assistant.example.invalid）の接続を取り消しますか？ この AI は、もう一度接続するまでメールやタスクを扱えなくなります。']);
  });

  t("an access administrator sees every member's connections and revokes another's", async ({ page, dialogs }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const revoked: string[] = [];
    const mine = connection('mc_1');
    const theirs = connection('mc_3', { memberName: '合成 花子' });
    await settings(page, {
      admin: true,
      revoked,
      list: () => ({ enabled: true, endpoint: 'https://app.example.invalid/mcp', refused: null, scopes: ALL_SCOPES, connectionDays: 30, connections: [mine], all: [{ ...mine, memberName: '合成 太郎' }, theirs].filter((c) => !revoked.includes(c.id)) }),
    });
    await page.goto('/#/settings/mcp');
    const all = page.getByTestId('mcp-all');
    await expect(all.getByTestId('mcp-connection-mc_3')).toContainText('合成 花子');
    await expect(page.getByTestId('mcp-own').getByTestId('mcp-connection-mc_1')).toBeVisible();
    await all.getByTestId('mcp-revoke-mc_3').click();
    await expect(all.getByTestId('mcp-connection-mc_3')).toHaveCount(0);
    expect(revoked).toEqual(['mc_3']);
    expect(dialogs[0]).toContain('合成 花子 さんの合成のアシスタント');
  });

  t('leaves the settings while the server has no MCP', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await settings(page, { admin: false, revoked: [], list: () => ({ enabled: false, endpoint: null, refused: null, scopes: [], connectionDays: 0, connections: [] }) });
    await page.goto('/#/settings/account');
    await expect(page.getByRole('heading', { name: 'アカウント' })).toBeVisible();
    await expect(page.getByTestId('settings-section-mcp')).toHaveCount(0);
    await expect(page.getByTestId('mcp-connections')).toHaveCount(0);
  });
});
