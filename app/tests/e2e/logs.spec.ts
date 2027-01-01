import { aiUsage } from '../../src/shared/ai-usage.js';
import { addDays, jstDate } from '../../src/shared/calendar.js';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// The records under 事務 (2026-12-08; each a screen of its row since 2026-12-28): the Bot's requests for everyone, the past chat logs for their readers only (the demo's synthetic
// logs; at first the 役員会 and the administrators read them), and the ways to the other records.

test('an administrator searches the past chat logs, opens the space at the message, and opens a picture', async ({ page }) => {
  await resetSample(page);
  await loginAs(page, 'u-admin');
  await page.goto('/#/logs');
  await expect(page.getByTestId('office-bot')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle(/^Bot の依頼｜/);
  await expect(page.getByRole('heading', { name: 'Bot の依頼', exact: true })).toBeVisible();
  await page.getByTestId('office-gchat').click();
  await expect(page).toHaveURL(/#\/logs\/gchat$/);
  await expect(page).toHaveTitle(/^Google Chat｜/);
  await expect(page.getByTestId('gchat-message').first()).toBeVisible();

  await page.getByTestId('gchat-q').fill('定例');
  await page.getByTestId('gchat-search').click();
  await expect(page).toHaveURL(/#\/logs\/gchat\?q=/);
  const hits = page.getByTestId('gchat-hit');
  await expect(hits.first()).toBeVisible();
  await hits.first().click();
  await expect(page).toHaveURL(/space=demo-space-[a-z]+&at=\d+/);
  await expect(page.locator('.gchat-highlight')).toHaveCount(1);

  await page.getByTestId('office-gchat').click();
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
  // システムの更新 (2026-12-12): the demo's synthetic record (server/ops/update-log-seed.ts), newest first.
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/logs');
  await page.getByTestId('office-updates').click();
  await expect(page).toHaveURL(/#\/logs\/updates$/);
  await expect(page.getByTestId('office-updates')).toHaveAttribute('aria-current', 'page');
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

test('a member reads the website’s views: the periods, the chart by the keyboard, its table, and the pages', async ({ page }) => {
  // Webサイトの閲覧数 (2026-12-25): the demo's synthetic figures (server/site-stats/demo.ts).
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/logs');
  await page.getByTestId('office-site').click();
  await expect(page).toHaveURL(/#\/logs\/site$/);
  await expect(page.getByTestId('office-site')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('site-stats-days-28')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-stats-range')).toContainText('28 日間');
  await expect(page.getByTestId('site-stats-total-views')).toContainText('前の 28 日間');

  await page.getByTestId('site-stats-days-7').click();
  await expect(page.getByTestId('site-stats-range')).toContainText('7 日間');
  await page.getByText('表で見る').click();
  const days = page.locator('.site-stats-table tbody tr');
  await expect(days).toHaveCount(7);

  // The chart's last day, then the day before: the same figures as the table's first two rows.
  await page.getByTestId('site-stats-chart').focus();
  const tip = page.getByTestId('site-stats-tip');
  for (const row of [0, 1]) {
    if (row > 0) await page.keyboard.press('ArrowLeft');
    await expect(tip).toContainText((await days.nth(row).locator('th').textContent())!);
    await expect(tip).toContainText(`閲覧数 ${await days.nth(row).locator('td').first().textContent()} 回`);
  }

  const first = page.getByTestId('site-stats-page-list').getByRole('link').first();
  await expect(first).toHaveAttribute('href', 'https://festival.example/');
  await expect(first).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(page.getByTestId('site-stats-device-list')).toContainText('スマートフォン');
  await page.reload();
  await expect(page.getByTestId('site-stats')).toBeVisible();
});

test('a member reads what the AI was used for: the largest use first, the periods, a day by the keyboard, and its table', async ({ page }) => {
  // AI の使用量 (2027-01-01): the Bot is off in this demo, so its answer is given here (synthetic).
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/logs/ai');
  await expect(page.getByTestId('office-ai')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('logs-bot-off')).toContainText('Bot 機能は有効になっていません');

  const asked: string[] = [];
  let week = new Date(Date.now() + 86_400_000).toISOString();
  await page.route('**/api/assistant/meta', (route) => route.fulfill({ json: {} }));
  await page.route('**/api/assistant/usage?*', (route) => {
    const days = Number(new URL(route.request().url()).searchParams.get('days')) as 7 | 28 | 90;
    asked.push(String(days));
    const now = new Date();
    const row = (ago: number, use: string, calls: number, usd: number) => ({ date: addDays(jstDate(now), -ago), use, model: 'm1', calls, tokensIn: 120_000, tokensOut: 3_000, usd });
    const rows = [row(0, '/ask', 3, 0.25), row(0, 'screening', 1, 0.5), row(1, 'news', 2, 0.001), row(20, '/doc', 4, 2)];
    return route.fulfill({ json: aiUsage({ updatedAt: now.toISOString(), usdJpy: 160, sources: { bot: '2026-07-13', minutes: null }, week: { at: now.toISOString(), used: 0.38, resetsAt: week }, rows }, days, now) });
  });
  await page.reload();
  const uses = page.getByTestId('ai-usage-use-list').getByRole('listitem');
  await expect(uses.first()).toContainText('文書の下書き');
  await expect(uses.first()).toContainText('約 320 円（73%）・4 回');
  await expect(page.getByTestId('ai-usage-week')).toContainText('62%');
  await expect(page.getByTestId('ai-usage-total-cost')).toContainText('約 440 円');
  await expect(page.getByTestId('ai-usage-total-calls')).toContainText('うち今日：4 回');
  await expect(page.getByTestId('ai-usage-partial')).toContainText('議事録（まだ記録がありません）');

  await page.getByTestId('ai-usage-days-7').click();
  await expect(uses.first()).toContainText('タスクの候補');
  expect(new Set(asked)).toEqual(new Set(['28', '7']));
  await page.getByText('表で見る').click();
  const days = page.locator('.site-stats-table tbody tr');
  await expect(days).toHaveCount(7);
  await page.getByTestId('ai-usage-chart').focus();
  const tip = page.getByTestId('ai-usage-tip');
  await expect(tip).toContainText('約 120 円・4 回');
  await expect(tip).toContainText('質問への回答 約 40 円');
  await page.keyboard.press('ArrowLeft');
  await expect(tip).toContainText('News の記事 1 円未満');
  await expect(days.nth(1)).toContainText('1 円未満');

  week = new Date(Date.now() - 60_000).toISOString();
  await page.reload();
  await expect(page.getByTestId('ai-usage-week')).toContainText('今の残りは、次に AI を使うと出ます');
});

test('a member who may not read the chat logs has no Google Chat in the row, and sees the requests to the Bot at the chat address', async ({ page }) => {
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/logs/gchat');
  await expect(page.getByTestId('logs')).toBeVisible();
  await expect(page.getByTestId('office-site')).toBeVisible();
  await expect(page.getByTestId('office-bot')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle(/^Bot の依頼｜/);
  await expect(page.getByTestId('office-gchat')).toHaveCount(0);
  await expect(page.getByTestId('gchat')).toHaveCount(0);
});
