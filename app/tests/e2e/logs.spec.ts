import { expect, loginAs, resetSample, test } from './fixtures.js';

// ログ (2026-12-08): the Bot's requests for everyone, the past chat logs for their readers only (the demo's synthetic
// logs; at first the 役員会 and the administrators read them), and the ways to the other records.

test('an administrator searches the past chat logs, opens the space at the message, and opens a picture', async ({ page }) => {
  await resetSample(page);
  await loginAs(page, 'u-admin');
  await page.goto('/#/logs');
  await expect(page.getByTestId('nav-logs')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle(/^ログ｜/);
  await page.getByTestId('logs-section-gchat').click();
  await expect(page).toHaveURL(/#\/logs\/gchat$/);
  await expect(page.getByTestId('gchat-message').first()).toBeVisible();

  await page.getByTestId('gchat-q').fill('定例');
  await page.getByTestId('gchat-search').click();
  await expect(page).toHaveURL(/#\/logs\/gchat\?q=/);
  const hits = page.getByTestId('gchat-hit');
  await expect(hits.first()).toBeVisible();
  await hits.first().click();
  await expect(page).toHaveURL(/space=demo-space-[a-z]+&at=\d+/);
  await expect(page.locator('.gchat-highlight')).toHaveCount(1);

  await page.getByTestId('logs-section-gchat').click();
  await page.getByTestId('gchat-file').first().click();
  await expect(page.locator('.gchat-image')).toBeVisible();
  await expect.poll(() => page.locator('.gchat-image').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);

  // A long space, 100 at a time, both ways.
  await page.goto('/#/logs/gchat?space=demo-space-board');
  await expect(page.getByTestId('gchat-message')).toHaveCount(100);
  await page.getByTestId('gchat-after').click();
  await expect(page.getByTestId('gchat-message')).toHaveCount(50);
  await expect(page.getByText('合成の連絡 148', { exact: true })).toBeVisible();
  await page.getByTestId('gchat-before').click();
  await expect(page.getByTestId('gchat-message')).toHaveCount(100);
});

test('a member who may not read the chat logs sees only the Bot part, even at the chat address', async ({ page }) => {
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/logs/gchat');
  await expect(page.getByTestId('logs')).toBeVisible();
  await expect(page.getByTestId('logs-section-bot')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('logs-section-gchat')).toHaveCount(0);
  await expect(page.getByTestId('gchat')).toHaveCount(0);
});
