import type { Page } from '@playwright/test';
import type { OidcLauncher, OidcLaunchersResponse, SiteRole, SiteRolesResponse } from '../../src/shared/oidc.js';
import { expect, openTab, test } from './fixtures.js';

// The Webサイト tab (2026-11-23; rebuilt 2026-12-16): the buttons that open WebGenEngine and the site, this member's role
// and what stands in the way of the sign-in, a short guide, and for access administrators the roles. The server is a
// stand-in (page.route): the Discord login's answers, the sites to open and the roles. Every name and ID is synthetic.

const CMS: OidcLauncher = { id: 'cms', name: '合成の WebGenEngine', url: 'https://cms.example.invalid/editor/login.html#external=start', siteUrl: 'https://site.example.invalid/' };

type Access = Omit<OidcLaunchersResponse, 'launchers'> & { launchers?: OidcLauncher[] };
const EDITOR: Access = { launchers: [CMS], role: 'editor', mfaEnrolled: true, manageRoles: false, registerSites: false };

const ROLES: SiteRolesResponse = {
  version: 3,
  canEdit: true,
  people: [
    { account: 'u1', name: '合成 一郎', studentId: '21000001', departments: ['総務部'], role: 'admin', self: true },
    { account: 'u2', name: '合成 二郎', studentId: '21000002', departments: ['総務部'], role: 'editor', self: false },
    { account: 'u3', name: '合成 三郎', studentId: '21000003', departments: ['広報部'], role: 'writer', self: false },
    { account: 'u4', name: '合成 四郎', studentId: '21000004', departments: ['広報部'], role: 'writer', self: false },
    { account: 'u5', name: '合成 五郎', studentId: '21000005', departments: ['広報部'], role: null, self: false },
  ],
  history: [],
};

async function open(page: Page, o: { access?: Access | (() => Access | 'down') | 'down'; admin?: boolean; hash?: string; roles?: 'down' } = {}) {
  const calls: string[] = [];
  await page.route(/\/(api|site-editor)\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    calls.push(`${request.method()} ${path}`);
    switch (`${request.method()} ${path}`) {
      case 'GET /api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '総務部', canManageAccess: o.admin ?? false },
          account: { initialLoginId: 'iy-000002', studentId: '21000002', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
        });
      case 'GET /api/oidc/launchers': {
        // An answer, or one read at each request (the tests change it meanwhile); 'down': the read fails.
        const now = typeof o.access === 'function' ? o.access() : (o.access ?? EDITOR);
        if (now === 'down') return respond({ error: 'unavailable', message: '合成の失敗です。' }, 503);
        return respond({ launchers: [], ...now } satisfies OidcLaunchersResponse);
      }
      case 'GET /api/oidc/site-roles':
        return o.roles === 'down' ? respond({ error: 'unavailable', message: '合成の失敗です。' }, 503) : respond(ROLES);
      default:
        return respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto(o.hash ?? '/#/site');
  return { calls };
}

const role = (r: SiteRole | null, more: Partial<Access> = {}): Access => ({ ...EDITOR, role: r, ...more });

test('an editor with a second factor opens WebGenEngine and the site, reads their role, and nothing of the old editor is asked', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page);
  // A tab after 連絡先 (2026-12-28; 掲示板 was between them), marked while the site is shown.
  const tab = page.getByTestId('nav-site');
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.global-nav li:has([data-testid="nav-contacts"]) + li a')).toHaveAttribute('data-testid', 'nav-site');
  // One main button: open WebGenEngine, in a tab of its own; the site beside it.
  const launch = page.getByTestId('site-launch');
  await expect(launch).toHaveText('合成の WebGenEngineを開く');
  await expect(launch).toHaveAttribute('href', CMS.url);
  await expect(launch).toHaveAttribute('target', '_blank');
  await expect(launch).not.toHaveClass(/secondary/);
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://site.example.invalid/');
  await expect(page.getByTestId('site-view')).toHaveClass(/secondary/);
  await expect(page.locator('.site-head-actions a.button:not(.secondary)')).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'あなたの役割：編集者' })).toBeVisible();
  await expect(page.getByTestId('site-role')).toContainText('編集して公開できます');
  await expect(page.getByTestId('site-help')).toBeVisible();
  // Nothing in the way, and no roles' part for a member who does not give them.
  await expect(page.getByTestId('site-mfa')).toHaveCount(0);
  await expect(page.getByTestId('site-mfa-missing')).toHaveCount(0);
  await expect(page.getByTestId('site-roles-summary')).toHaveCount(0);
  expect(calls).not.toContain('GET /api/oidc/site-roles');
  // The old editor behind this app is no longer asked (2026-12-16).
  expect(calls.filter((c) => c.includes('/site-editor'))).toEqual([]);
});

test('a writer without a second factor is sent to set it first: that is the main button, opening comes second', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { access: role('writer', { mfaEnrolled: false }) });
  const mfa = page.getByTestId('site-mfa');
  await expect(mfa).toHaveText('2段階認証を設定');
  await expect(mfa).toHaveAttribute('href', '#/settings/mfa');
  await expect(mfa).not.toHaveClass(/secondary/);
  await expect(page.getByTestId('site-launch')).toHaveClass(/secondary/);
  await expect(page.locator('.site-head-actions a.button:not(.secondary)')).toHaveCount(1);
  await expect(page.getByTestId('site-mfa-missing')).toContainText('2段階認証の設定が必要です');
  await expect(page.getByRole('heading', { name: 'あなたの役割：書き手' })).toBeVisible();
  await expect(page.getByTestId('site-role')).toContainText('公開は編集者・管理者が行います');
  // The button leads to the settings' part.
  await mfa.click();
  await expect(page).toHaveURL(/#\/settings\/mfa$/);
});

test('an access administrator without a role sees the tab, the counts of each role and the way to give them', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { admin: true, access: role(null, { launchers: [], manageRoles: true }) });
  await expect(page.getByTestId('nav-site')).toBeVisible();
  await expect(page.getByTestId('site-launch')).toHaveCount(0);
  await expect(page.getByTestId('site-no-role')).toContainText('自分にも付与できます');
  await expect(page.getByTestId('site-help')).toHaveCount(0);
  await expect(page.getByTestId('site-roles-counts')).toHaveText('管理者 1 人・編集者 1 人・書き手 2 人');
  const link = page.getByTestId('site-roles-link');
  await expect(link).toHaveAttribute('href', '#/settings/siteroles');
  await link.click();
  await expect(page).toHaveURL(/#\/settings\/siteroles$/);
});

test('the roles that cannot be read say so beside their part, with a way to read again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { admin: true, access: role('admin', { manageRoles: true }), roles: 'down' });
  const summary = page.getByTestId('site-roles-summary');
  await expect(summary.getByRole('alert')).toContainText('役割の一覧を読み込めませんでした');
  await expect(summary.getByRole('button', { name: '再読み込み' })).toBeVisible();
  // The rest of the tab stays.
  await expect(page.getByTestId('site-launch')).toBeVisible();
});

test('a member with a role and no site to open is told why and whom to ask', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { access: role('editor', { launchers: [] }) });
  await expect(page.getByTestId('site-launch')).toHaveCount(0);
  await expect(page.getByTestId('site-view')).toHaveCount(0);
  await expect(page.getByTestId('site-none-to-open')).toContainText('マスター管理者に連絡してください');
});

test('a master with a role and no site to open is shown where to register it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { access: role('editor', { launchers: [], registerSites: true }) });
  const none = page.getByTestId('site-none-to-open');
  await expect(none.getByRole('link', { name: '設定 › ほかのサイトのログイン' })).toHaveAttribute('href', '#/settings/oidc');
});

test('a member with neither a role nor the right to give one has no tab, and the address says whom to ask', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { access: role(null, { launchers: [] }) });
  await expect(page.getByTestId('nav-settings')).toBeVisible();
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
  await expect(page.getByTestId('site-no-role')).toContainText('権限設定者に役割の付与を依頼してください');
  // Nor from another screen.
  await page.getByTestId('nav-line').click();
  await expect(page).toHaveURL(/#\/line$/);
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
});

test('a first read that fails says so on the address, with a way to read again that brings the tab', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let now: Access | 'down' = 'down';
  await open(page, { access: () => now });
  await expect(page.getByTestId('site-failed')).toContainText('Webサイトの情報を読み込めませんでした');
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
  now = EDITOR;
  await page.getByTestId('site-failed').getByRole('button', { name: '再読み込み' }).click();
  await expect(page.getByTestId('site-launch')).toBeVisible();
  await expect(page.getByTestId('site-failed')).toHaveCount(0);
  await expect(page.getByTestId('nav-site')).toBeVisible();
});

test('a site registered meanwhile shows on opening the tab, and on coming back to the app; a failed read keeps the button', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  let now: Access | 'down' = role('editor', { launchers: [] });
  const { calls } = await open(page, { hash: '/#/line', access: () => now });
  const reads = () => calls.filter((c) => c === 'GET /api/oidc/launchers').length;
  await expect.poll(reads).toBe(1);
  await expect(page.getByTestId('nav-site')).toBeVisible();
  // Saved meanwhile (another tab): opening the Webサイト tab reads the list again.
  now = EDITOR;
  await page.getByTestId('nav-site').click();
  await expect(page.getByTestId('site-launch')).toHaveText('合成の WebGenEngineを開く');
  expect(reads()).toBe(2);
  // Taken off meanwhile: coming back to the app reads it again, at most every 15 seconds.
  now = role('editor', { launchers: [] });
  const before = reads();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(300);
  expect(reads()).toBe(before);
  await page.clock.fastForward(16_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('site-launch')).toHaveCount(0);
  // A read that fails keeps what was shown (no blinking tab or button), and says so.
  now = EDITOR;
  await page.getByTestId('nav-line').click();
  await page.getByTestId('nav-site').click();
  await expect(page.getByTestId('site-launch')).toBeVisible();
  now = 'down';
  await page.getByTestId('nav-line').click();
  const failed = page.waitForResponse((r) => r.url().endsWith('/api/oidc/launchers') && r.status() === 503);
  await page.getByTestId('nav-site').click();
  await failed;
  await expect(page.getByTestId('site-failed')).toBeVisible();
  await expect(page.getByTestId('nav-site')).toBeVisible();
  await expect(page.getByTestId('site-launch')).toBeVisible();
});

test('a member given a role meanwhile gets the tab on coming back to the app, without a reload', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  let now: Access = role(null, { launchers: [] });
  const { calls } = await open(page, { hash: '/#/line', access: () => now });
  await expect.poll(() => calls.filter((c) => c === 'GET /api/oidc/launchers').length).toBe(1);
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
  now = EDITOR;
  await page.clock.fastForward(16_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('nav-site')).toBeVisible();
  await page.getByTestId('nav-site').click();
  await expect(page.getByRole('link', { name: '合成の WebGenEngineを開く' })).toBeVisible();
});

test('with two sites to open, only the first is the main button', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { access: role('editor', { launchers: [CMS, { id: 'other', name: '合成のほかのサイト', url: 'https://other.example.invalid/', siteUrl: null }] }) });
  await expect(page.locator('.site-head-actions a.button:not(.secondary)')).toHaveText(['合成の WebGenEngineを開く']);
  await expect(page.getByTestId('site-launch')).toHaveCount(2);
});

test('its first address under the settings opens the tab', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { hash: '/#/settings/site' });
  await expect(page).toHaveURL(/#\/site$/);
  await expect(page.getByTestId('nav-site')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('site-launch')).toBeVisible();
  await page.getByTestId('nav-line').click();
  await openTab(page, 'site');
  await expect(page.getByTestId('site-launch')).toBeVisible();
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the buttons are one under another, large enough to press, the main one first, and nothing scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await open(page, { admin: true, access: role('writer', { mfaEnrolled: false, manageRoles: true, launchers: [{ ...CMS, name: '合成のとても長い表示名の WebGenEngine の編集画面' }] }) });
    await expect(page.getByTestId('site-launch')).toBeVisible();
    await expect(page.getByTestId('site-roles-counts')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.getByTestId('nav-site')).toBeInViewport({ ratio: 1 });
    let previous = -1;
    for (const id of ['site-mfa', 'site-launch', 'site-view', 'site-roles-link']) {
      const box = (await page.getByTestId(id).boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.y).toBeGreaterThan(previous);
      previous = box.y;
    }
  });
}
