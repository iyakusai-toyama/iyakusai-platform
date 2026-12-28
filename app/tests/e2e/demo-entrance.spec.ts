import { NAV_LAYOUT } from '../../src/client/navLayout.js';
import { expect, test } from './fixtures.js';

// The demo's first screen (2026-12-28). The person with every permission is in the full demo only: the "bank" server.
test.use({ server: 'bank' });

const nav = 'nav[aria-label="機能"]';

test('the way in opens home, and every feature opens in one click', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('委員会アプリのデモ');
  await page.getByRole('button', { name: 'すべての機能を見る' }).click();
  await expect(page.locator(`${nav} [aria-current="page"]`)).toHaveText('ホーム');
  await expect(page.getByTestId('current-user')).toContainText('全権限デモ');

  for (const { key, label } of NAV_LAYOUT.filter((i) => i.key !== 'home' && i.key !== 'rental')) {
    await page.getByRole('button', { name: '見る人を切り替える' }).click();
    await page.getByTestId('demo-entrance').getByRole('button', { name: label }).and(page.locator(`[data-feature="${key}"]`)).click();
    await expect(page.locator(`${nav} [aria-current="page"]`)).toHaveText(label);
  }

  await page.getByRole('button', { name: '見る人を切り替える' }).click();
  await page.locator('[data-feature="rental"]').click();
  await expect(page).toHaveURL(/\/rental\/?/);
});

test('another person is chosen by what they do, and the keyboard reaches everything', async ({ page }) => {
  await page.goto('/#/books');
  const people = page.getByRole('region', { name: 'ほかの委員として見る' });
  await expect(people.getByRole('button')).toHaveCount(5);
  await people.getByRole('button', { name: '会計の担当' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('current-user')).toContainText('編集担当C');
  await expect(page.locator(`${nav} [aria-current="page"]`)).toHaveText('ホーム');
});

test('it fits a phone, and a failure is told and can be tried again', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.route('**/api/session', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: 'internal', message: '合成の失敗' } }) : route.continue()));
  await page.goto('/');
  const start = page.getByRole('button', { name: 'すべての機能を見る' });
  await expect(start).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await start.click();
  await expect(page.getByRole('alert')).toContainText('合成の失敗');
  await page.unroute('**/api/session');
  await start.click();
  await expect(page.getByTestId('current-user')).toBeVisible();
});

test('the published pages have no rental screens and say the demo’s notice once', async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { __iyakusaiPagesDemo: { misses: [] } }));
  await page.goto('/');
  await expect(page.locator('[data-feature="books"]')).toBeVisible();
  await expect(page.locator('[data-feature="rental"]')).toHaveCount(0);
  await expect(page.getByText('この公開デモでは開けません')).toBeVisible();
  await expect(page.getByTestId('demo-auth-banner')).toHaveCount(0);
});
