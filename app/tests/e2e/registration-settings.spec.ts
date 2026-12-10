import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › 登録と臨時スタッフ (2026-12-11, master administrators): the bulk issue is opened with an end time and stopped,
// a shared account is added and deleted, the staff range is checked on the screen and the server's reason is shown.
// The server is answered by the test (synthetic data only); its own rules are in tests/discord-auth/auth-settings.test.ts
// and tests/api/auth-settings-discord.test.ts.

const CHAIR = '1000000000000001001';
const SHARED = '1000000000000001999';
const ADDED = '1000000000000001888';

const session = {
  demoAuthentication: false,
  authMode: 'discord',
  user: { id: 'iy-00000001', displayName: '合成 委員長', roleLabel: '総務部', canManageAccess: true },
  account: { initialLoginId: 'iy-00000001', studentId: '20000001', temporaryStaff: false, departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: null },
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: false,
};

type Sent = { path: string; body: Record<string, unknown> };

/** A tiny stand-in for the server: the three values, a version that moves with every save, and the refusals. */
async function serve(page: Page, options: { absent?: boolean } = {}) {
  const sent: Sent[] = [];
  let version = 0;
  let until: string | null = null;
  let shared = [{ discordUserId: SHARED, note: '' }];
  let range: { first: string; last: string } | null = { first: '99000100', last: '99000199' };
  const view = () => ({
    version,
    unreadable: null,
    bulkRegistration: { source: version ? 'saved' : 'config', until, open: until !== null && Date.parse(until) > Date.now(), updatedAt: null, updatedByName: null },
    sharedAccounts: { source: version ? 'saved' : 'config', accounts: shared.map((a) => ({ ...a, account: null })), updatedAt: null, updatedByName: null },
    temporaryStaff: { source: version ? 'saved' : 'environment', range, disabled: false, accounts: { total: 1, active: 1, lowest: '99000150', highest: '99000150' }, updatedAt: null, updatedByName: null },
    history: [],
  });
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path.startsWith('/api/auth-settings') && options.absent) return route.fulfill({ status: 404, json: { error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' } });
    if (path === '/api/auth-settings' && request.method() === 'GET') return route.fulfill({ json: view() });
    if (path.startsWith('/api/auth-settings/') && request.method() === 'PUT') {
      const body = request.postDataJSON() as Record<string, unknown>;
      sent.push({ path, body });
      if (path.endsWith('/shared-accounts')) {
        const accounts = body.accounts as { discordUserId: string; note: string }[];
        if (accounts.some((a) => a.discordUserId === CHAIR)) {
          return route.fulfill({ status: 422, json: { error: 'validation', message: '初めのマスター管理者（委員長）の Discord ID は入れられません。' } });
        }
        shared = accounts;
      } else if (path.endsWith('/temporary-staff-range')) {
        const next = body.range as { first: string; last: string } | null;
        if (next && next.first > '99000150') {
          return route.fulfill({ status: 422, json: { error: 'validation', message: '今ある臨時スタッフのアカウントのうち 1 件が、この番号帯から外れます。' } });
        }
        range = next;
      } else {
        until = body.until as string | null;
      }
      version += 1;
      return route.fulfill({ json: view() });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  return sent;
}

test('a master opens the bulk issue with an end time and stops it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page);
  await page.goto('/#/settings/registration');
  await expect(page.getByTestId('settings-section-registration')).toBeVisible();
  const bulk = page.getByTestId('registration-bulk');
  await expect(page.getByTestId('registration-bulk-state')).toHaveText('受け付けていません');
  await expect(bulk).toContainText('初期値（まだ保存していません）');
  const before = Date.now();
  await bulk.getByRole('button', { name: '受付を開始' }).click();
  await expect(page.getByTestId('registration-bulk-state')).toContainText('受け付けています');
  expect(sent).toHaveLength(1);
  expect(sent[0]!.path).toBe('/api/auth-settings/bulk-registration');
  expect(sent[0]!.body.expectedVersion).toBe(0);
  // The suggested end: about three hours from now (rounded up to ten minutes).
  const end = Date.parse(String(sent[0]!.body.until));
  expect(end).toBeGreaterThan(before + 2.5 * 3_600_000);
  expect(end).toBeLessThan(before + 3.5 * 3_600_000);
  await bulk.getByRole('button', { name: '受付を停止' }).click();
  await expect(page.getByTestId('registration-bulk-state')).toHaveText('受け付けていません');
  expect(sent[1]!.body).toEqual({ until: null, expectedVersion: 1 });
});

test('a shared account is added and deleted on a phone, and the server’s reason is shown', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const sent = await serve(page);
  await page.goto('/#/settings/registration');
  const part = page.getByTestId('registration-shared');
  await expect(part.locator(`li[data-shared="${SHARED}"]`)).toContainText('（メモなし）');
  // The delete buttons' names start with "Discord ID" too: the box is found as a textbox by its exact name.
  const id = part.getByRole('textbox', { name: 'Discord ID', exact: true });
  await id.fill('12345');
  await expect(part.getByRole('button', { name: '追加' })).toBeDisabled();
  await expect(part).toContainText('17〜20 桁の数字');
  await id.fill(ADDED);
  await part.getByLabel('メモ（任意）').fill(' 合成の部室 PC ');
  await part.getByRole('button', { name: '追加' }).click();
  await expect(part.locator(`li[data-shared="${ADDED}"]`)).toContainText('合成の部室 PC');
  expect(sent.at(-1)!.body).toEqual({ accounts: [{ discordUserId: SHARED, note: '' }, { discordUserId: ADDED, note: '合成の部室 PC' }], expectedVersion: 0 });
  await expect(id).toHaveValue('');

  await id.fill(CHAIR);
  await part.getByRole('button', { name: '追加' }).click();
  await expect(part.getByRole('alert')).toContainText('委員長');
  await expect(id).toHaveValue(CHAIR);

  await part.getByRole('button', { name: `Discord ID …${SHARED.slice(-4)} を共用アカウントから削除` }).click();
  await expect(part.locator(`li[data-shared="${SHARED}"]`)).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('the staff range is checked before it is sent, and the server’s refusal is shown', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page);
  await page.goto('/#/settings/registration');
  const part = page.getByTestId('registration-staff');
  await expect(page.getByTestId('registration-staff-state')).toContainText('今の番号帯：99000100〜99000199');
  await expect(page.getByTestId('registration-staff-state')).toContainText('臨時スタッフのアカウント 1 件');
  // Nothing changed yet: nothing to save; with nobody left, no way to take the range away either (one account here).
  await expect(part.getByRole('button', { name: '保存' })).toBeDisabled();
  await expect(part.getByRole('button', { name: '番号帯を解除' })).toHaveCount(0);
  const first = part.getByLabel('始まりの番号');
  await first.fill('9900016');
  await expect(part).toContainText('8 桁の数字');
  await expect(part.getByRole('button', { name: '保存' })).toBeDisabled();
  await first.fill('99000160');
  await part.getByRole('button', { name: '保存' }).click();
  await expect(part.getByRole('alert')).toContainText('外れます');
  await expect(first).toHaveValue('99000160');
  await first.fill('99000150');
  await part.getByRole('button', { name: '保存' }).click();
  await expect(page.getByTestId('registration-staff-state')).toContainText('今の番号帯：99000150〜99000199');
  expect(sent.map((s) => s.body)).toEqual([
    { range: { first: '99000160', last: '99000199' }, expectedVersion: 0 },
    { range: { first: '99000150', last: '99000199' }, expectedVersion: 0 },
  ]);
});

test('is not listed for anyone the server answers 404', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page, { absent: true });
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/auth-settings' && r.status() === 404);
  await page.goto('/#/settings/account');
  await answered;
  await expect(page.getByTestId('settings-section-account')).toBeVisible();
  await expect(page.getByTestId('settings-section-registration')).toHaveCount(0);
});
