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

test('a member reads the changes to the system: by target, by a word, and the pull requests open on GitHub', async ({ page }) => {
  // ログ › システムの更新 (2026-12-12): the demo's synthetic record (server/ops/update-log-seed.ts), newest first.
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/logs');
  await page.getByTestId('logs-section-updates').click();
  await expect(page).toHaveURL(/#\/logs\/updates$/);
  await expect(page.getByTestId('logs-section-updates')).toHaveAttribute('aria-current', 'page');
  const items = page.getByTestId('update-item');
  await expect(items).toHaveCount(6);
  await expect(items.first()).toContainText('一覧の行を詰める');
  await expect(items.first().getByRole('link', { name: '#9003' })).toHaveAttribute('href', /\/pull\/9003$/);
  await expect(items.first().getByRole('link', { name: '#9003' })).toHaveAttribute('target', '_blank');
  // A failed one says so in words, not by colour alone.
  await expect(page.locator('[data-testid="update-item"][data-result="failed"]')).toContainText('失敗');

  await page.getByTestId('updates-target-bot').click();
  await expect(page.getByTestId('updates-target-bot')).toHaveAttribute('aria-pressed', 'true');
  await expect(items).toHaveCount(1);
  await expect(items.first()).toContainText('音なし');
  await page.getByTestId('updates-target-all').click();

  await page.getByTestId('updates-q').fill('サーバー 移した');
  await expect(items).toHaveCount(1);
  await page.getByTestId('updates-q').fill('見つからない語');
  await expect(page.getByTestId('updates-none')).toBeVisible();
  await page.getByRole('button', { name: '条件を解除する' }).click();
  await expect(items).toHaveCount(6);

  // The address alone opens it (a link, a reload).
  await page.reload();
  await expect(page.getByTestId('updates')).toBeVisible();
  await expect(items).toHaveCount(6);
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
