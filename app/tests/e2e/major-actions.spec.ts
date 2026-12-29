import type { Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, test } from './fixtures.js';

// The weighty operations (2026-12-30, docs/ui-guidelines.md §7): the button that opens one is told from its neighbours,
// and whom it touches and how it is taken back are read before the last press. All data is synthetic.

const master = {
  demoAuthentication: false, authMode: 'discord', user: { id: 'iy-000001', displayName: '合成 委員長', roleLabel: '総務部', canManageAccess: true },
  account: { initialLoginId: 'iy-000001', studentId: '21000001', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
  degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14,
};
/** Relative luminance contrast of an element's own letters on its own ground (WCAG 1.4.3). */
const contrast = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => {
    const parse = (c: string) => c.match(/[\d.]+/g)!.map(Number);
    const lum = (c: number[]) => {
      const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const s = getComputedStyle(el);
    const [a, b] = [lum(parse(s.color)), lum(parse(s.backgroundColor))].sort((x, y) => y - x);
    return (a! + 0.05) / (b! + 0.05);
  });

test('a site that signs in through the app: 削除 stands apart from 編集, and the question names who is touched and the way back', async ({ page, dialogs }) => {
  const client = { id: 'cms', name: '合成のサイトの編集', redirectUris: ['https://cms.example.invalid/cb'], roles: 'none', roleClaim: 'roles', roleValues: { admin: 'admin', editor: 'editor', writer: 'writer' }, enabled: true, skipConsent: false, launchUrl: null, siteUrl: null, updatedAt: '2026-12-13T00:00:00.000Z', updatedByName: '合成 委員長', secretReady: true };
  const posts: string[] = [];
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: master });
    if (route.request().method() === 'POST') posts.push(path);
    if (path === '/api/oidc/clients') return route.fulfill({ json: { version: 1, issuer: 'https://app.example.invalid', discovery: 'https://app.example.invalid/.well-known/openid-configuration', clients: [client] } });
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  await page.goto('/#/settings/oidc');
  const row = page.getByTestId('oidc-client-row');
  const remove = row.getByRole('button', { name: '削除', exact: true });
  await expect(remove).toHaveClass(/major/);
  await expect(row.getByRole('button', { name: '編集', exact: true })).not.toHaveClass(/major/);
  expect(await contrast(page, 'button.major')).toBeGreaterThan(4.5);
  await remove.click(); // the fixture dismisses the question
  await expect.poll(() => dialogs.length).toBe(1);
  expect(dialogs[0]).toContain('影響する範囲：統合システムのアカウントで 合成のサイトの編集 にログインする全員');
  expect(dialogs[0]).toContain('元に戻すには：［サイトを追加］から');
  expect(posts.filter((p) => p.endsWith('/delete'))).toEqual([]);
  dialogs.length = 0; // asked on purpose here (the fixture refuses any dialog left at the end)
});

test('leaving the masters oneself: the question says who can bring it back, before the last press', async ({ page }) => {
  const puts: unknown[] = [];
  const person = (account: string, name: string, self: boolean) => ({ account, name, studentId: null, departments: ['総務部'], status: 'active', role: 'master', self });
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: master });
    if (path === '/api/auth/admin/managers') {
      if (route.request().method() === 'PUT') puts.push(route.request().postDataJSON());
      return route.fulfill({ json: { canEdit: true, version: 1, people: [person('iy-000001', '合成 委員長', true), person('iy-000002', '合成 花子', false)], history: [] } });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  await page.goto('/#/settings/managers');
  const row = page.getByRole('listitem').filter({ hasText: '（自分）' });
  await row.getByRole('combobox').selectOption('none');
  await row.getByRole('button', { name: '合成 委員長 さんの役割を保存' }).click();
  const asked = row.getByRole('alert');
  await expect(asked).toContainText('影響する範囲');
  await expect(asked).toContainText('自分では元に戻せません。ほかのマスター管理者に設定してもらいます。');
  await asked.getByRole('button', { name: 'キャンセル' }).click();
  await expect(asked).toHaveCount(0);
  expect(puts).toEqual([]);
});

test.describe('the books', () => {
  test.use({ server: 'ledger' });

  test('会計の機能: 無効にする is marked, 有効にする is not, and the two lines stand by the switches', async ({ page }) => {
    await loginAs(page, 'u-editor-c');
    await page.goto('/#/books');
    await openBooksSection(page, 'settings');
    await page.getByRole('button', { name: '高度な設定' }).click();
    const part = page.getByTestId('books-features');
    await expect(part.getByText('影響する範囲')).toBeVisible();
    await expect(part.getByText('元に戻すには')).toBeVisible();
    const on = part.getByRole('button', { name: '有効にする' }).first();
    await expect(on).not.toHaveClass(/major/);
    const key = await on.getAttribute('data-testid');
    await on.click();
    const off = part.getByTestId(key!);
    await expect(off).toHaveText('無効にする');
    await expect(off).toHaveClass(/major/);
    await off.click(); // as before, without another question
    await expect(part.getByTestId(key!)).toHaveText('有効にする');
  });
});
