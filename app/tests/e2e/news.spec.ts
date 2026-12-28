import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// News (2026-12-28): a screen of 事務 beside お知らせ, on the home screen until it is opened, and an administrator's
// corrections. The demo's own items (src/server/news/seed.ts); each test signs in as someone who has not read them yet.

const rows = (page: Page) => page.getByTestId('news-row');

test('the home screen lists 重要 and three more, leads to the item, and keeps them without 新着 after they were read', async ({ page }) => {
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/home');
  const home = page.getByTestId('home-bulletin');
  await expect(rows(page).first()).toBeVisible();
  // Every 重要 on the board (another file's tests may have posted one on this server), and three rows under them.
  const important = home.locator('.bulletin-row').filter({ has: page.locator('.bulletin-mark-important') });
  const pinned = await important.count();
  expect(pinned).toBeGreaterThan(0);
  await expect(home.locator('.bulletin-row')).toHaveCount(pinned + 3);
  await expect(home.locator('#home-bulletin-title')).toContainText('掲示板の新着（');
  await expect(rows(page).first().getByText('新着', { exact: true })).toBeVisible();
  const last = rows(page).last();
  const title = (await last.locator('.bulletin-row-text').innerText()).trim();
  await last.click();
  await expect(page).toHaveURL(/#\/board\/news\?n=nw_[0-9a-f]{16}$/);
  const opened = page.locator('.news-item.is-opened');
  await expect(opened).toContainText(title);
  await expect(opened).toBeInViewport();
  await expect(opened).toBeFocused();
  // The marks of what was new stay while the page is open; the home screen has it still, as read.
  await expect(opened.getByText('新着', { exact: true })).toBeVisible();
  await page.goto('/#/home');
  await expect(home.locator('.bulletin-row')).toHaveCount(pinned + 3);
  await expect(rows(page).filter({ hasText: title })).toHaveCount(1);
  await expect(rows(page).getByText('新着', { exact: true })).toHaveCount(0);
  // 重要 stays over the three after it was opened, though they have what is still new.
  const isNew = page.locator('.bulletin-mark-new');
  const opening = important.filter({ has: isNew }).first();
  const notice = (await opening.locator('.bulletin-row-text').innerText()).trim();
  await opening.click();
  await expect(page.locator('.bulletin-pane')).toContainText(notice);
  await page.goto('/#/home');
  await expect(home.locator('.bulletin-row')).toHaveCount(pinned + 3);
  await expect(important.filter({ hasText: notice })).toHaveCount(1);
  await expect(important.filter({ hasText: notice }).locator('.bulletin-mark-new')).toHaveCount(0);
  for (let n = 0; n < pinned; n += 1) await expect(home.locator('.bulletin-row').nth(n).locator('.bulletin-mark-important')).toBeVisible();
  await expect(home.locator('.bulletin-row').nth(pinned).locator('.bulletin-mark-new')).toBeVisible();
});

test('News is beside お知らせ in the row of 事務: the count, the months, the way to the screen, and nothing to manage for a member', async ({ page }) => {
  await loginAs(page, 'u-viewer-b');
  await page.goto('/#/board');
  const row = page.getByRole('navigation', { name: '事務の画面' });
  await expect(page.getByTestId('office-board')).toHaveAttribute('aria-current', 'page');
  // The count is drawn over the corner: the next link stands where it stands without it.
  await expect(page.getByTestId('office-news')).toContainText('4');
  await expect(page.getByTestId('office-vault').or(page.getByTestId('office-site')).first()).toBeVisible();
  const left = async () => (await page.getByTestId('office-print').boundingBox())!.x;
  const before = await left();
  await page.getByTestId('office-news').click();
  await expect(page.getByRole('heading', { name: 'News', exact: true })).toBeVisible();
  await expect(page).toHaveTitle(/^News｜/);
  await expect(page.getByTestId('office-news')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('office-news')).toHaveText('News');
  expect(await left()).toBe(before);
  await expect(page.getByTestId('news-item')).toHaveCount(7);
  await expect(page.getByTestId('news-status')).toHaveCount(0);
  await expect(page.getByTestId('news-edit')).toHaveCount(0);
  await page.getByTestId('news-item').first().getByRole('link', { name: '印刷を開く' }).click();
  await expect(page).toHaveURL(/#\/print/);
  await page.goBack();
  await expect(page.getByTestId('news')).toBeVisible();
  await row.getByRole('link', { name: 'お知らせ', exact: true }).click();
  await expect(page).toHaveURL(/#\/board$/);
  // Read by opening it: no count any more.
  await expect(page.getByTestId('bulletin-list-current')).toBeVisible();
  await expect(page.getByTestId('office-news')).toHaveText('News');
});

test('an administrator corrects, hides and shows an item, and stops the writing; a member sees the result', async ({ page }) => {
  await loginAs(page, 'u-admin');
  await page.goto('/#/board/news');
  const item = page.getByTestId('news-item').last();
  await item.getByTestId('news-edit').click();
  await item.getByTestId('news-form-title').fill('');
  await item.getByTestId('news-form-save').click();
  await expect(item.getByRole('alert')).toContainText('題がありません');
  await item.getByTestId('news-form-title').fill('合成の直した題');
  await item.getByTestId('news-form-save').click();
  await expect(item.getByRole('heading')).toHaveText('合成の直した題');
  await item.getByTestId('news-hide').click();
  await expect(item.getByText('非表示', { exact: true })).toBeVisible();

  const status = page.getByTestId('news-status');
  await status.locator('summary').click();
  await status.getByTestId('news-writing').click();
  await expect(status.locator('summary')).toContainText('停止中');

  await loginAs(page, 'u-editor-c');
  await page.goto('/#/board/news');
  await expect(page.getByTestId('news-item')).toHaveCount(6);
  await expect(page.getByText('合成の直した題')).toHaveCount(0);

  await loginAs(page, 'u-admin');
  await page.goto('/#/board/news');
  await page.getByTestId('news-item').last().getByTestId('news-hide').click();
  await expect(page.getByTestId('news-item').last().getByText('非表示', { exact: true })).toHaveCount(0);
  await status.getByTestId('news-writing').click();
  await expect(status.locator('summary')).toContainText('オン');
});

test('on a phone: no sideways scroll, and an opened notice has the screen to itself', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 740 });
  await loginAs(page, 'u-editor-c');
  await page.goto('/#/board/news');
  await expect(page.getByTestId('news-item').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByTestId('office-board').click();
  await page.goto('/#/board?new=1');
  await expect(page.locator('.bulletin-form')).toBeVisible();
  await expect(page.locator('.bulletin-list')).toBeHidden();
});
