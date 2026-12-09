import { mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { installWorld } from './redesign-world.js';

// The colour theme (2026-10-28): 若葉 by default. Since 2026-12-10 the header's button opens the same list as
// 設定 › 画面の色 (若葉・ライト・ライト（やわらか）・生成り・ダーク（やわらか）・ダーク・端末の設定に合わせる); a choice recolours
// the page at once and the list stays open. Kept in this browser.

const ground = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
const WAKABA_GROUND = 'rgb(243, 247, 236)';
const LIGHT_GROUND = 'rgb(243, 246, 250)';
const LIGHT_SOFT_GROUND = 'rgb(221, 227, 234)';
const KINARI_GROUND = 'rgb(230, 220, 200)';
const DARK_SOFT_GROUND = 'rgb(31, 40, 51)';
const DARK_GROUND = 'rgb(14, 21, 29)';

const settingsChoice = (page: Page) => page.locator('#settings-theme-title').locator('xpath=..').getByRole('group', { name: '画面の色' });
const toggle = (page: Page) => page.getByTestId('theme-toggle');
const menu = (page: Page) => page.getByTestId('theme-menu');

test('若葉 is the default; the header menu lists every theme and changes the page at once, in step with 設定', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await installWorld(page);
  await page.goto('/#/settings/theme');
  await expect(settingsChoice(page).getByRole('radio', { name: '若葉', exact: true })).toBeChecked();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'wakaba');
  expect(await ground(page)).toBe(WAKABA_GROUND);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#2e5e2a');
  await expect(toggle(page)).toHaveAccessibleName('画面の色: 若葉');
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(settingsChoice(page).getByRole('radio')).toHaveCount(7);

  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'true');
  const list = menu(page).getByRole('group', { name: '画面の色' });
  await expect(list.getByRole('radio')).toHaveCount(7);
  // The checked choice has the focus, so the arrow keys step through the themes straight away.
  await expect(list.getByRole('radio', { name: '若葉', exact: true })).toBeFocused();
  await expect(list.getByRole('radio', { name: 'ライト（やわらか）', exact: true })).toHaveAccessibleDescription('ライトの色のまま、白のまぶしさを抑えた画面');

  await list.getByText('ライト（やわらか）', { exact: true }).click();
  expect(await ground(page)).toBe(LIGHT_SOFT_GROUND);
  await expect(menu(page)).toBeVisible();
  await expect(settingsChoice(page).getByRole('radio', { name: 'ライト（やわらか）', exact: true })).toBeChecked();
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#1f4068');
  await expect(toggle(page)).toHaveAccessibleName('画面の色: ライト（やわらか）');
  await expect(menu(page)).toBeInViewport({ ratio: 1 });
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/theme-menu-desktop.png', animations: 'disabled' });

  await page.keyboard.press('ArrowDown');
  expect(await ground(page)).toBe(KINARI_GROUND);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#4a3b2c');
  await page.keyboard.press('ArrowDown');
  expect(await ground(page)).toBe(DARK_SOFT_GROUND);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#18222e');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  expect(await ground(page)).toBe(LIGHT_GROUND);

  await page.keyboard.press('Escape');
  await expect(menu(page)).toHaveCount(0);
  await expect(toggle(page)).toBeFocused();
  await expect(toggle(page)).toHaveAttribute('aria-expanded', 'false');

  await settingsChoice(page).getByRole('radio', { name: '生成り', exact: true }).check();
  expect(await ground(page)).toBe(KINARI_GROUND);
  await expect(toggle(page)).toHaveAccessibleName('画面の色: 生成り');
  await page.reload();
  await expect(settingsChoice(page).getByRole('radio', { name: '生成り', exact: true })).toBeChecked();
  expect(await ground(page)).toBe(KINARI_GROUND);
  expect(await page.evaluate(() => localStorage.getItem('iyakusai.theme'))).toBe('kinari');

  // A click outside closes the list; 若葉 is kept by forgetting the choice.
  await toggle(page).click();
  await menu(page).getByText('若葉', { exact: true }).click();
  expect(await ground(page)).toBe(WAKABA_GROUND);
  await page.locator('h3#settings-theme-title').click();
  await expect(menu(page)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('iyakusai.theme'))).toBeNull();
});

test('the header menu closes when the focus moves on, and the button opens and closes it', async ({ page }) => {
  await installWorld(page);
  await page.goto('/#/home');
  await toggle(page).click();
  await expect(menu(page)).toBeVisible();
  await toggle(page).click();
  await expect(menu(page)).toHaveCount(0);

  await toggle(page).click();
  await expect(menu(page).getByRole('radio', { name: '若葉', exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(menu(page)).toHaveCount(0);
});

test('a dark device still opens in 若葉; 端末の設定に合わせる turns it dark, and ライト keeps it light', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await installWorld(page);
  await page.goto('/#/settings/theme');
  expect(await ground(page)).toBe(WAKABA_GROUND);

  await settingsChoice(page).getByRole('radio', { name: '端末の設定に合わせる', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'system');
  expect(await ground(page)).toBe(DARK_GROUND);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#0b1826');
  await expect(toggle(page)).toHaveAccessibleName('画面の色: 自動');
  expect(await page.evaluate(() => localStorage.getItem('iyakusai.theme'))).toBe('system');

  await page.reload();
  expect(await ground(page)).toBe(DARK_GROUND);

  await settingsChoice(page).getByRole('radio', { name: 'ライト', exact: true }).check();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await ground(page)).toBe(LIGHT_GROUND);
});

test('the header button fits a 375px phone as a 44px dot, and its menu stays on screen', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installWorld(page);
  await page.goto('/#/home');
  await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();
  const box = await toggle(page).boundingBox();
  expect(box?.width).toBeGreaterThanOrEqual(44);
  expect(box?.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/theme-wakaba-phone.png', animations: 'disabled' });

  await toggle(page).click();
  const panel = await menu(page).boundingBox();
  expect(panel!.x).toBeGreaterThanOrEqual(0);
  expect(panel!.x + panel!.width).toBeLessThanOrEqual(375);
  expect(panel!.y + panel!.height).toBeLessThanOrEqual(812);
  for (const radio of await menu(page).locator('.theme-option').all()) {
    expect((await radio.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await expect(menu(page)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: '.tmp/theme-menu-phone.png', animations: 'disabled' });
});

for (const theme of ['wakaba', 'light', 'light-soft', 'kinari', 'dark-soft', 'dark'] as const) {
  test(`the main screens in the ${theme} theme`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.addInitScript((t) => localStorage.setItem('iyakusai.theme', t), theme);
    const world = await installWorld(page, { persona: 'officer', nested: true });
    mkdirSync('.tmp', { recursive: true });
    const shot = (name: string) => page.screenshot({ path: `.tmp/theme-${theme}-${name}.png`, animations: 'disabled' });

    await page.goto('/#/home');
    await expect(page.getByRole('heading', { level: 2 }).first()).toBeVisible();
    await page.waitForLoadState('networkidle');
    await shot('home');

    await page.goto('/#/tasks');
    const pane = page.getByRole('region', { name: 'タスク一覧', exact: true });
    await expect(pane.locator('[data-task-id]').first()).toBeVisible();
    await shot('tasks');
    await pane.getByRole('button', { name: '関係図', exact: true }).click();
    await pane.locator('.bowtie-node button').first().click();
    await shot('tasks-bowtie');

    await page.goto(`/#/all?thread=${world.threads[0]!.id}`);
    await expect(page.getByRole('region', { name: 'スレッド詳細' }).getByRole('heading', { level: 2 })).toBeVisible();
    await shot('mail');
    const expected = { wakaba: WAKABA_GROUND, light: LIGHT_GROUND, 'light-soft': LIGHT_SOFT_GROUND, kinari: KINARI_GROUND, 'dark-soft': DARK_SOFT_GROUND, dark: DARK_GROUND }[theme];
    expect(await ground(page)).toBe(expected);
  });
}
