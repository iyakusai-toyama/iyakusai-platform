import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › ロールと部署 (2026-12-07, master administrators): a role is told apart by who holds it, a choice
// shows whose departments it would change before the save, and the save sends the whole table (the roles nobody holds
// included). The server is answered by the test (synthetic data only); its own rules are in
// tests/discord-auth/department-roles.test.ts and tests/api/department-roles-discord.test.ts.

const ROLE_SOMU = '1000000000000002001';
const ROLE_NEW = '1000000000000002003';
const ROLE_UNHELD = '1000000000000002004';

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

const table = {
  version: 0,
  source: 'config',
  unreadable: null,
  updatedAt: null,
  updatedByName: null,
  departmentRoleIds: { [ROLE_SOMU]: '総務部', [ROLE_UNHELD]: '渉外課' },
  roles: [
    { roleId: ROLE_SOMU, holders: 2, examples: ['合成 委員長', '合成 花子'] },
    { roleId: ROLE_UNHELD, holders: 0, examples: [] },
    { roleId: ROLE_NEW, holders: 1, examples: ['合成 太郎'] },
  ],
  candidates: ['総務部', '会計課', '渉外課'],
  unusableCandidates: ['会場・設備課'],
  withoutDepartment: { count: 1, examples: ['合成 太郎'] },
  history: [],
};

async function serve(page: Page, options: { roles: 'master' | 'absent' }) {
  const sent: { preview: unknown[]; save: unknown[] } = { preview: [], save: [] };
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path.startsWith('/api/department-roles') && options.roles === 'absent') return route.fulfill({ status: 404, json: { error: 'not_found', message: '対象が見つからないか、閲覧権限がありません。' } });
    if (path === '/api/department-roles' && request.method() === 'GET') return route.fulfill({ json: table });
    if (path === '/api/department-roles/preview') {
      sent.preview.push(request.postDataJSON());
      return route.fulfill({ json: { changes: [{ name: '合成 太郎', before: [], after: ['会計課'] }] } });
    }
    if (path === '/api/department-roles' && request.method() === 'PUT') {
      const body = request.postDataJSON() as { departmentRoleIds: Record<string, string> };
      sent.save.push(body);
      return route.fulfill({
        json: {
          ...table,
          version: 1,
          source: 'saved',
          updatedAt: '2026-12-07T01:00:00.000Z',
          updatedByName: '合成 委員長',
          departmentRoleIds: body.departmentRoleIds,
          withoutDepartment: { count: 0, examples: [] },
          history: [{ at: '2026-12-07T01:00:00.000Z', actorName: '合成 委員長', changes: [{ roleId: ROLE_NEW, before: null, after: '会計課' }] }],
        },
      });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  return sent;
}

test('a master picks a department for a role, sees whose departments change, and saves the whole table', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent = await serve(page, { roles: 'master' });
  await page.goto('/#/settings/roles');
  const panel = page.getByTestId('department-roles');
  await expect(panel.getByRole('heading', { name: 'ロールと部署' })).toBeVisible();
  await expect(page.getByTestId('settings-section-roles')).toBeVisible();
  await expect(page.getByTestId('department-roles-source')).toContainText('サーバーの設定ファイルの初めの値');
  await expect(page.getByTestId('department-roles-without')).toContainText('部署の付かない委員が 1 人います（合成 太郎）');
  await expect(panel).toContainText('「会場・設備課」は選べません');

  // Each role is named by its last digits and who holds it; the role nobody holds is listed too.
  const row = (roleId: string) => panel.locator(`li[data-role="${roleId}"]`);
  await expect(row(ROLE_SOMU)).toContainText('ロール …2001');
  await expect(row(ROLE_SOMU)).toContainText('2 人：合成 委員長、合成 花子');
  await expect(row(ROLE_UNHELD)).toContainText('持っている委員はいません');
  await expect(page.getByTestId('department-roles-save')).toHaveCount(0);

  await row(ROLE_NEW).getByRole('combobox').selectOption('会計課');
  await expect(row(ROLE_NEW)).toContainText('変更：（部署なし） → 会計課');
  const bar = page.getByTestId('department-roles-save');
  await expect(bar).toContainText('変更 1 件（ロール …2003：（部署なし） → 会計課）。');
  await expect(bar).toContainText('この変更で 1 人の部署が変わります。');
  await expect(bar).toContainText('合成 太郎：（部署なし） → 会計課');
  expect(sent.preview.at(-1)).toEqual({ departmentRoleIds: { [ROLE_SOMU]: '総務部', [ROLE_UNHELD]: '渉外課', [ROLE_NEW]: '会計課' } });

  await bar.getByRole('button', { name: '保存する' }).click();
  await expect(page.getByTestId('department-roles-message')).toHaveText('保存しました。1 人の部署が変わりました（もう効いています）。');
  // The whole table, with the role nobody holds kept, and the version read.
  expect(sent.save).toEqual([{ departmentRoleIds: { [ROLE_SOMU]: '総務部', [ROLE_UNHELD]: '渉外課', [ROLE_NEW]: '会計課' }, expectedVersion: 0 }]);
  await expect(page.getByTestId('department-roles-save')).toHaveCount(0);
  await expect(page.getByTestId('department-roles-source')).toContainText('この画面で保存したもの');
  await page.getByTestId('department-roles-history').locator('summary').click();
  await expect(page.getByTestId('department-roles-history')).toContainText('ロール …2003：（部署なし） → 会計課');
});

test('a name the app cannot use is pointed out at the row, and nothing can be saved until it is changed', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await serve(page, { roles: 'master' });
  await page.goto('/#/settings/roles');
  const row = page.getByTestId('department-roles').locator(`li[data-role="${ROLE_NEW}"]`);
  await row.getByRole('combobox').selectOption({ label: 'ほかの名前を入れる…' });
  const bar = page.getByTestId('department-roles-save');
  await expect(bar).toContainText('部署の名前を入れてください');
  await expect(bar.getByRole('button', { name: '保存する' })).toBeDisabled();
  await row.getByLabel('部署の名前').fill('会場・設備課');
  await expect(row).toContainText('「・」は');
  await expect(bar.getByRole('button', { name: '保存する' })).toBeDisabled();
  await row.getByLabel('部署の名前').fill('会場設備課');
  await expect(bar).toContainText('この変更で 1 人の部署が変わります。');
  await expect(bar.getByRole('button', { name: '保存する' })).toBeEnabled();
  // The phone width keeps the page from scrolling sideways.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await bar.getByRole('button', { name: '変更を取り消す' }).click();
  await expect(page.getByTestId('department-roles-save')).toHaveCount(0);
});

test('is not listed for anyone the server answers 404', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page, { roles: 'absent' });
  // Asked first, then left out once the server has answered 404 (before that the part is not listed either).
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/department-roles' && r.status() === 404);
  await page.goto('/#/settings/account');
  await answered;
  await expect(page.getByTestId('settings-section-account')).toBeVisible();
  await expect(page.getByTestId('settings-section-roles')).toHaveCount(0);
});
