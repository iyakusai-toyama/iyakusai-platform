import type { Page } from '@playwright/test';
import { SETTINGS_SECTIONS } from '../../src/client/components/settingsSections.js';
import { expect, test } from './fixtures.js';
import { openFullSettings } from './settings-full.js';

// 設定の一覧 (2027-01-01): the 33 parts of a master administrator are in five groups that fold, with a search above
// them. One group is open at first; the group of a part opened from a link is never closed; what a person opened or
// closed by hand is kept in the browser. A member with no administration has a short list: no folding, no search.
// All data is synthetic (settings-full.ts).

const GROUPS = { self: '自分の設定', grants: '権限', members: '委員とログイン', ops: '運営と連携', system: 'システム' } as const;
type Group = keyof typeof GROUPS;

const nav = (page: Page) => page.getByRole('navigation', { name: '設定の項目' });
const group = (page: Page, key: Group) => page.getByTestId(`settings-group-${key}`);
const item = (page: Page, key: string) => page.getByTestId(`settings-section-${key}`);
const listed = (page: Page) => nav(page).locator('a[data-part]');
const search = (page: Page) => page.getByTestId('settings-search');

async function expectOpen(page: Page, ...open: Group[]) {
  for (const key of Object.keys(GROUPS) as Group[]) {
    await expect(group(page, key), GROUPS[key]).toHaveAttribute('aria-expanded', String(open.includes(key)));
  }
}

/** A new load of the page, as from a bookmark (a change of the hash keeps the state). */
async function load(page: Page, hash: string) {
  await page.goto('about:blank');
  await page.goto(hash);
  await expect(listed(page)).toHaveCount(33);
}

test.describe('on a PC', () => {
  test.use({ viewport: { width: 1280, height: 720 } });

  test('every part is in one of five groups, and only 自分の設定 is open at first', async ({ page }) => {
    await openFullSettings(page, '/#/settings');
    await expect(listed(page)).toHaveCount(33);
    // The order of the list is that of SETTINGS_SECTIONS (模擬ディレクトリ is on the trial server only).
    expect(await listed(page).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.part))).toEqual(SETTINGS_SECTIONS.filter((s) => s !== 'directory'));
    await expect(nav(page).getByRole('button', { expanded: true }).filter({ hasText: '設定' })).toHaveCount(1);
    for (const [key, name] of Object.entries(GROUPS)) await expect(group(page, key as Group)).toHaveAccessibleName(name);
    await expectOpen(page, 'self');
    await expect(nav(page).getByRole('link')).toHaveCount(8);
    await expect(item(page, 'account')).toHaveAttribute('aria-current', 'page');
    // Before, the list was 1,495px long here.
    expect(await nav(page).evaluate((e) => e.scrollHeight - parseFloat(getComputedStyle(e, '::after').height))).toBeLessThan(700);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);
  });

  test('a group opens beside the others, without moving the part on the right; what was opened is kept', async ({ page }) => {
    await openFullSettings(page, '/#/settings');
    await expect(listed(page)).toHaveCount(33);
    await group(page, 'system').scrollIntoViewIfNeeded();
    const before = await page.evaluate(() => scrollY);
    await group(page, 'system').click();
    await expectOpen(page, 'self', 'system');
    for (const key of ['system', 'watch', 'update', 'claude']) await expect(item(page, key)).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => scrollY)).toBe(before);

    await group(page, 'self').click();
    await expectOpen(page, 'system');
    await load(page, '/#/settings');
    await expectOpen(page, 'system');
    // The part on the screen is in the closed group: the group's row says so.
    await expect(group(page, 'self')).toHaveClass(/holds-current/);
  });

  for (const [key, where] of [['mail', 'grants'], ['loginmail', 'members'], ['bank', 'ops'], ['update', 'system']] as const) {
    test(`a link to ${key} opens its group and shows the part in the list`, async ({ page }) => {
      await openFullSettings(page, `/#/settings/${key}`);
      await expect(listed(page)).toHaveCount(33);
      await expectOpen(page, where);
      await expect(item(page, key)).toHaveAttribute('aria-current', 'page');
      await expect(item(page, key)).toBeInViewport({ ratio: 1 });
      // Not kept: the next visit starts with 自分の設定 again.
      await load(page, '/#/settings');
      await expectOpen(page, 'self');
    });
  }

  test('a group closed by hand opens again for a part opened from elsewhere', async ({ page }) => {
    await openFullSettings(page, '/#/settings/mail');
    await group(page, 'grants').click();
    await expectOpen(page);
    await page.evaluate(() => (location.hash = '#/settings/accounting'));
    await expectOpen(page, 'grants');
    await expect(item(page, 'accounting')).toHaveAttribute('aria-current', 'page');
  });

  test('a part this server does not have opens アカウント, with its group open', async ({ page }) => {
    await openFullSettings(page, '/#/settings/directory');
    await expect(listed(page)).toHaveCount(33);
    await expect(item(page, 'account')).toHaveAttribute('aria-current', 'page');
    await expect(item(page, 'account')).toBeVisible();
  });

  test('the search finds parts in closed groups by name, other names and text; choosing one brings the list back', async ({ page }) => {
    await openFullSettings(page, '/#/settings');
    await expect(listed(page)).toHaveCount(33);
    await search(page).fill('ログイン');
    await expect(nav(page).getByRole('link')).toHaveText(['委員カード', 'ログイン用メール', 'ログインの記録', 'ほかのサイトのログイン', 'アカウント', '2段階認証', '2段階認証の解除', 'みんなの画面']);
    await expect(nav(page).getByRole('list', { name: '説明に「ログイン」を含む項目' }).getByRole('link')).toHaveText(['アカウント', '2段階認証', '2段階認証の解除', 'みんなの画面']);
    await expect(page.getByTestId('settings-search-status')).toHaveText('8 件の項目が見つかりました。');

    await search(page).fill('ほげ');
    await expect(nav(page).getByRole('link')).toHaveCount(0);
    await expect(page.getByTestId('settings-search-status')).toHaveText('「ほげ」に当てはまる項目はありません。');
    await expect(page.getByTestId('settings-search-status')).toBeVisible();

    await search(page).fill('使う機能'); // its name until 2026-12
    await nav(page).getByRole('link', { name: '機能の有効・無効' }).click();
    await expect(page).toHaveURL(/#\/settings\/features$/);
    await expect(search(page)).toHaveValue('');
    await expectOpen(page, 'self', 'ops');
    await expect(item(page, 'features')).toHaveAttribute('aria-current', 'page');
    await expect(item(page, 'features')).toBeInViewport({ ratio: 1 });
  });

  test('a part chosen in the search has the focus in the list, and its group opens even if it is the part shown', async ({ page }) => {
    await openFullSettings(page, '/#/settings/bank');
    await expect(listed(page)).toHaveCount(33);
    // Found by its text only: its row in the results goes with them.
    await search(page).fill('ログイン');
    await item(page, 'mfaadmin').press('Enter');
    await expect(page).toHaveURL(/#\/settings\/mfaadmin$/);
    await expect(item(page, 'mfaadmin')).toBeFocused();
    await expect(item(page, 'mfaadmin')).toBeInViewport({ ratio: 1 });

    await group(page, 'members').click();
    await expectOpen(page, 'ops');
    await search(page).fill('解除');
    await item(page, 'mfaadmin').press('Enter');
    await expectOpen(page, 'members', 'ops');
    await expect(item(page, 'mfaadmin')).toBeFocused();
  });

  test('the keyboard: Tab from the search to the groups, Enter and Space open and close, no stop in a closed group', async ({ page }) => {
    await openFullSettings(page, '/#/settings/update');
    await expect(listed(page)).toHaveCount(33);
    await search(page).focus();
    for (const key of ['self', 'grants', 'members', 'ops', 'system'] as const) {
      await page.keyboard.press('Tab');
      await expect(group(page, key)).toBeFocused();
    }
    await page.keyboard.press('Space');
    await expectOpen(page);
    await page.keyboard.press('Enter');
    await expectOpen(page, 'system');
    await page.keyboard.press('Tab');
    await expect(item(page, 'system')).toBeFocused();
  });

  test('a member with no administration: nothing folds and there is no search', async ({ page }) => {
    await openFullSettings(page, '/#/settings', { admin: false });
    await expect(nav(page).getByRole('link')).toHaveText(['アカウント', '2段階認証', '委員カード', '通知', '画面の色', '署名', 'スケジュールの共有', 'AI の接続', '外部との連携', 'サーバーの状態']);
    await expect(search(page)).toHaveCount(0);
    for (const key of Object.keys(GROUPS) as Group[]) await expect(group(page, key)).toHaveCount(0);
  });
});

test('where the list is narrowest beside the part (901px), nothing goes over the side', async ({ page }) => {
  await page.setViewportSize({ width: 901, height: 720 });
  await openFullSettings(page, '/#/settings');
  await expect(listed(page)).toHaveCount(33);
  for (const key of ['grants', 'members', 'ops', 'system'] as const) await group(page, key).click();
  await expect(nav(page).getByRole('link')).toHaveCount(33);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(901);
  expect(await nav(page).evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(0);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 740 }, hasTouch: true, isMobile: true });

  test('a closed group names what it holds; coming back from a part lands on it', async ({ page }) => {
    await openFullSettings(page, '/#/settings');
    await expect(listed(page)).toHaveCount(33);
    await expectOpen(page, 'self');
    await expect(group(page, 'system')).toContainText('サーバーの状態、期限と見張り、システムの更新、Bot の AI（Claude）');
    await expect(group(page, 'system')).toHaveAccessibleName('システム');
    for (const key of Object.keys(GROUPS) as Group[]) expect((await group(page, key).boundingBox())!.height, GROUPS[key]).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);

    await group(page, 'system').tap();
    await expect(item(page, 'system')).toBeInViewport({ ratio: 1 });
    await item(page, 'update').tap();
    await expect(page).toHaveURL(/#\/settings\/update$/);
    await expect(nav(page)).toBeHidden();
    await page.getByRole('link', { name: '← 設定の一覧' }).tap();
    await expect(item(page, 'update')).toBeFocused();
    await expect(item(page, 'update')).toBeInViewport({ ratio: 1 });
    await expectOpen(page, 'self', 'system');
  });

  test('a part found by the search opens, and the way back shows it in its group', async ({ page }) => {
    await openFullSettings(page, '/#/settings');
    await expect(listed(page)).toHaveCount(33);
    await search(page).fill('めーる'); // as typed, before the IME makes it katakana
    await expect(nav(page).getByRole('link').first()).toHaveText('メールの権限');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
    await item(page, 'mail').tap();
    await expect(page).toHaveURL(/#\/settings\/mail$/);
    await page.getByRole('link', { name: '← 設定の一覧' }).tap();
    await expect(search(page)).toHaveValue('');
    await expect(item(page, 'mail')).toBeFocused();
    await expectOpen(page, 'self', 'grants');
  });
});
