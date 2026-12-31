import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 設定 › ログインの記録 (access administrators): the last access is shown right of the last sign-in (2026-12-05). The
// server is answered by the test (synthetic data only); the server's own rules are in tests/discord-auth/*.test.ts.

const session = {
  demoAuthentication: false,
  authMode: 'discord',
  user: { id: 'iy-00000001', displayName: '合成 花子', roleLabel: '総務部', canManageAccess: true },
  account: { initialLoginId: 'iy-00000001', studentId: '20000001', temporaryStaff: false, departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: null },
  degraded: false,
  passwordPolicy: { minLength: 12, maxLength: 128 },
  sessionDays: 14,
  emailLogin: false,
};

const account = (n: number, o: { name: string; lastLoginAt: string | null; lastAccessAt: string | null }) => ({
  initialLoginId: `iy-0000000${n}`,
  name: o.name,
  studentId: `2000000${n}`,
  status: 'active',
  lastLoginAt: o.lastLoginAt,
  lastAccessAt: o.lastAccessAt,
  failedSinceLogin: 0,
  failures24h: 0,
  limited: false,
  pendingCode: null,
  sessions: 1,
});

const event = (at: string, loginId: string) => ({ at, kind: 'login_failed', loginId, account: null, name: null, client: '192.0.2.1', reason: 'unknown_id', site: null });

async function serve(page: Page) {
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: session });
    if (path === '/api/auth/admin/activity') {
      return route.fulfill({
        json: {
          accounts: [
            account(1, { name: '合成 花子', lastLoginAt: '2026-11-20T01:00:00.000Z', lastAccessAt: '2026-12-05T09:30:00.000Z' }),
            account(2, { name: '合成 太郎', lastLoginAt: null, lastAccessAt: null }),
          ],
          events: [event('2026-12-05T09:00:00.000Z', '21000001')],
          eventsSince: '2026-11-21T09:30:00.000Z',
          moreEvents: true,
          limits: { accountTriesPer10Min: 5, accountFailuresPerDay: 15, clientFailures: 60, clientWindowMinutes: 15 },
        },
      });
    }
    if (path.startsWith('/api/auth/admin/activity/events/')) {
      expect(decodeURIComponent(path.split('/').at(-1)!)).toBe('2026-11-21T09:30:00.000Z');
      return route.fulfill({ json: { events: [event('2026-11-01T00:00:00.000Z', '21000002')], moreEvents: false } });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
}

test('the log goes on before the first fourteen days', async ({ page }) => {
  await serve(page);
  await page.goto('/#/settings/login');
  const panel = page.getByTestId('login-activity');
  const rows = page.getByTestId('login-activity-events').locator('tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(panel).toContainText('記録（2026/11/21 18:30 から・新しい順）');
  await page.getByTestId('login-activity-more').click();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText('21000002');
  await expect(panel).toContainText('記録（すべて・新しい順）');
  await expect(page.getByTestId('login-activity-more')).toHaveCount(0);
});

test('the last access is shown next to the last sign-in', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await serve(page);
  await page.goto('/#/settings/login');
  const table = page.getByTestId('login-activity-accounts');
  await expect(table).toBeVisible();
  const headers = await table.locator('thead th').allTextContents();
  expect(headers.indexOf('最後のアクセス')).toBe(headers.indexOf('最後のログイン') + 1);
  const column = headers.indexOf('最後のアクセス');
  const cell = (n: number) => table.locator(`tbody tr[data-account="iy-0000000${n}"] td`).nth(column);
  // Japan time: 2026-12-05 18:30 for the last access, 2026-11-20 10:00 for the sign-in left of it.
  await expect(cell(1)).toHaveText('2026/12/05 18:30');
  await expect(table.locator('tbody tr[data-account="iy-00000001"] td').nth(column - 1)).toHaveText('2026/11/20 10:00');
  await expect(cell(2)).toHaveText('—');
  await expect(page.getByTestId('login-activity')).toContainText('最後のアクセスは');
});
