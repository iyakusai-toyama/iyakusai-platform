import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 2026-12-19: the mail list opens without the threads that are all 対応不要 (hide=not_needed), says how many it
// left out, and shows them with one click. Synthetic responses; tests/mailbox/http.test.ts covers the server.
async function inbox(page: Page) {
  const box = { id: 'contact', name: '問い合わせ', address: 'contact@committee.example' };
  const row = (n: number, subject: string, status: string) => ({
    source: 'email', threadId: `th_000000000000000${n}`, mailbox: box, mailboxes: [box], subject, latestReceivedAt: `2026-12-0${n}T01:00:00Z`,
    receiptCount: 1, matchCount: 1, snippet: '合成テストの本文です。', senders: ['取引先'], statuses: [status], labels: [], assignees: [], canSetStatus: true,
  });
  const open = row(2, '合成の見積の件', 'unhandled');
  const notNeeded = row(1, '合成の営業のご案内', 'not_needed');
  const requests: URLSearchParams[] = [];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (url.pathname === '/api/session') return respond({
      demoAuthentication: false, authMode: 'discord', user: { id: 'iy-000001', displayName: '合成 太郎', roleLabel: '委員', canManageAccess: false },
      account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: [], signIn: { previousLoginAt: null, failedSince: 0 } },
      degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14,
    });
    if (url.pathname === '/api/mail/status') return respond({ enabled: true, canOpen: true, reauthRequired: false, idleHours: 12, unhandledTotal: 1 });
    if (url.pathname === '/api/mailboxes') return respond([{ ...box, access: 'read', threadCount: 2, unhandledCount: 1 }]);
    if (url.pathname === '/api/tasks/context') return respond({ enabled: false, bound: false, memberships: [] });
    if (url.pathname === '/api/rental/me') return respond({ permissions: [] });
    if (url.pathname === '/api/line/accounts' || url.pathname === '/api/inbox/labels') return respond([]);
    if (url.pathname === '/api/inbox') {
      requests.push(url.searchParams);
      const status = url.searchParams.get('status');
      if (url.searchParams.get('hide') === 'not_needed') return respond({ items: [open], total: 1, page: 1, pageSize: 20, counts: { email: 1, line: 0 }, lineEnabled: false, hiddenNotNeeded: 1 });
      const items = status ? [open, notNeeded].filter((t) => t.statuses.includes(status)) : [open, notNeeded];
      return respond({ items, total: items.length, page: 1, pageSize: 20, counts: { email: items.length, line: 0 }, lineEnabled: false });
    }
    return respond({ error: 'not_found' }, 404);
  });
  return { requests };
}

test('the mail list opens without 対応不要, says how many are left out, and shows them on request', async ({ page }) => {
  const { requests } = await inbox(page);
  await page.goto('/#/all');
  const list = page.locator('ul.threads');
  await expect(list.getByText('合成の見積の件')).toBeVisible();
  await expect(list.getByText('合成の営業のご案内')).toHaveCount(0);
  expect(requests.at(-1)?.get('hide')).toBe('not_needed');
  expect(requests.at(-1)?.has('status')).toBe(false);

  const status = page.getByRole('combobox', { name: '対応状況', exact: true });
  await expect(status).toHaveValue('except_not_needed');
  await expect(status.locator('option:checked')).toHaveText('対応不要以外');
  await expect(page.getByTestId('hidden-not-needed')).toContainText('対応不要のスレッド 1 件は表示していません');
  // The default is not a condition: nothing to clear yet.
  await expect(page.getByRole('button', { name: '条件をクリア' })).toHaveCount(0);

  await page.getByTestId('hidden-not-needed').getByRole('button', { name: '表示する' }).click();
  await expect(list.getByText('合成の営業のご案内')).toBeVisible();
  await expect(status).toHaveValue('');
  expect(requests.at(-1)?.has('hide')).toBe(false);
  await expect(page.getByTestId('hidden-not-needed')).toHaveCount(0);

  // 「すべて」 is a choice of its own; clearing the conditions goes back to the default.
  await page.getByRole('button', { name: '条件をクリア' }).first().click();
  await expect(status).toHaveValue('except_not_needed');
  await expect(list.getByText('合成の営業のご案内')).toHaveCount(0);
  expect(requests.at(-1)?.get('hide')).toBe('not_needed');

  // 対応不要 itself can still be chosen.
  await status.selectOption('not_needed');
  await expect(list.getByText('合成の営業のご案内')).toBeVisible();
  expect(requests.at(-1)?.get('status')).toBe('not_needed');
  expect(requests.at(-1)?.has('hide')).toBe(false);
});

test('a home link to 未対応 still opens with that status', async ({ page }) => {
  const { requests } = await inbox(page);
  await page.goto('/#/all?filter=unhandled');
  await expect(page.locator('ul.threads').getByText('合成の見積の件')).toBeVisible();
  expect(requests.at(-1)?.get('status')).toBe('unhandled');
  expect(requests.at(-1)?.has('hide')).toBe(false);
  await expect(page.getByTestId('hidden-not-needed')).toHaveCount(0);
});
