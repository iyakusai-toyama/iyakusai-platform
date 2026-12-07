import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import type { TaskView } from '../../src/shared/tasks.js';
import { installWorld, TODAY, type World, type WorldOptions } from './redesign-world.js';

// カレンダー as a tab of its own (2026-12-07; it was a view of the tasks tab). The month table takes the whole width;
// a task opened from a deadline opens beside it (on a phone, in its place with a way back), so the month and the day
// stay. The older links to a day (`#/tasks?cal=`) open the tab on that day. The tasks come from the synthetic world
// (tests/e2e/redesign-world.ts, today 2026-10-25); the calendar's own API is answered here.

// The member's departments in the world (its /api/tasks/all answers only these).
const VISIBLE = ['gaimu', 'shogai', 'koho'];
const EMPTY_EVENTS = { events: [], departments: ['企画課', '会場課'], myDepartments: ['企画課'], canAdminister: false };

async function open(page: Page, hash = '/#/calendar', options: WorldOptions = {}) {
  const world = await installWorld(page, options);
  await page.route('**/api/calendar/events?**', (route) => route.fulfill({ json: EMPTY_EVENTS }));
  await page.route('**/api/calendar/yearly?**', (route) => route.fulfill({ json: { year: 2026, items: [] } }));
  await page.route('**/api/calendar/subscription', (route) => route.fulfill({ json: { enabled: false } }));
  await page.goto(hash);
  return world;
}

/**
 * An open task the member sees (the world answers only their departments' tasks) on a day with at most three, so
 * its chip is not behind "ほか N 件" — its deadline this month, after today.
 */
function lonelyTask(world: World): TaskView {
  const seen = world.tasks.filter((t) => t.tags?.some((k) => VISIBLE.includes(k)));
  const task = seen.find((t) => t.deadline && t.deadline > TODAY && t.deadline.startsWith('2026-10') && t.status !== 'done' && seen.filter((o) => o.deadline === t.deadline).length <= 3);
  if (!task) throw new Error('the world has no such task');
  return task;
}

const chip = (page: Page, title: string) => page.locator('.cal-month .cal-chip').filter({ hasText: new RegExp(`${title}$`) });

test('the calendar is a tab of its own, after the tasks, and shows the deadlines over the whole width', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await open(page, '/#/home');
  await page.getByTestId('nav-calendar').click();
  await expect(page).toHaveURL(/#\/calendar$/);
  await expect(page.getByTestId('nav-calendar')).toHaveAttribute('aria-current', 'page');
  await expect(page).toHaveTitle(/^カレンダー｜/);
  await expect(page.getByRole('heading', { level: 1, name: 'カレンダー' })).toBeVisible();
  await expect(page.locator('.cal-title')).toContainText('2026年10月');
  // Every department's deadlines (one request), with no note about a department chosen elsewhere.
  const due = lonelyTask(world);
  await expect(chip(page, due.title)).toBeVisible();
  expect(world.calls.filter((c) => c.startsWith('GET /api/tasks/all'))).toHaveLength(1);
  await expect(page.getByText('上で選んだ部局')).toHaveCount(0);
  // Nothing beside it until a task is opened: the table takes the row.
  const table = await page.locator('.cal-month').boundingBox();
  expect(table!.width).toBeGreaterThan(1300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1440);
});

test('a deadline opens its task beside the calendar, which keeps its month; 閉じる and Back work', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Parent tasks on: the task shows its family, but the button to add a child stays in the tasks tab.
  const world = await open(page, '/#/calendar', { nested: true });
  const due = lonelyTask(world);
  await page.getByRole('button', { name: '次へ' }).click();
  await expect(page.locator('.cal-title')).toContainText('2026年11月');
  await page.getByRole('button', { name: '前へ' }).click();
  await chip(page, due.title).click();
  await expect(page).toHaveURL(new RegExp(`#/calendar\\?date=${due.deadline}&task=${due.id}$`));
  const detail = page.getByRole('region', { name: 'タスク詳細' });
  await expect(detail.getByRole('heading', { name: due.title })).toBeVisible();
  await expect(page.getByTestId('calendar-view')).toBeVisible();
  await expect(page.locator('.cal-title')).toContainText('2026年10月');
  await expect(detail.getByRole('link', { name: 'タスクのタブで開く' })).toHaveAttribute('href', `#/tasks?task=${due.id}`);
  // Adding a child task is left to the tasks tab (its form is there).
  await expect(detail.getByRole('button', { name: '＋ 子タスクを追加' })).toHaveCount(0);
  await detail.getByRole('button', { name: '閉じる' }).click();
  await expect(page).toHaveURL(new RegExp(`#/calendar\\?date=${due.deadline}$`));
  await expect(detail).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole('region', { name: 'タスク詳細' }).getByRole('heading', { name: due.title })).toBeVisible();
});

test('on a phone the task opens in place of the calendar, and the way back returns to the same week', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const world = await open(page);
  const due = lonelyTask(world);
  const week = page.locator('.cal-week-list');
  await expect(week.getByRole('button', { name: new RegExp(`${due.title}$`) })).toBeVisible();
  await week.getByRole('button', { name: new RegExp(`${due.title}$`) }).click();
  const detail = page.getByRole('region', { name: 'タスク詳細' });
  await expect(detail.getByRole('heading', { name: due.title })).toBeVisible();
  await expect(page.getByTestId('calendar-view')).toBeHidden();
  await expect(detail.getByRole('button', { name: '閉じる' })).toBeHidden();
  await detail.getByRole('button', { name: '← カレンダーに戻る' }).click();
  await expect(page.getByTestId('calendar-view')).toBeVisible();
  await expect(week.getByRole('button', { name: new RegExp(`${due.title}$`) })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
});

test('an older link to a day of the calendar under the tasks tab opens the calendar tab on that day', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, '/#/tasks?cal=2026-11-03');
  await expect(page).toHaveURL(/#\/calendar\?date=2026-11-03$/);
  await expect(page.getByTestId('nav-calendar')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.cal-title')).toContainText('2026年11月');
  await expect(page.getByRole('region', { name: /11月3日.* の予定/ })).toBeVisible();
});

test('the tasks tab has no calendar view any more, and a browser that kept it opens the list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.addInitScript(() => window.localStorage.setItem('iyakusai.tasks.view', 'calendar'));
  await open(page, '/#/tasks');
  const views = page.getByRole('group', { name: '表示の形' });
  await expect(views.getByRole('button', { name: '一覧' })).toHaveAttribute('aria-pressed', 'true');
  await expect(views.getByRole('button', { name: 'カレンダー' })).toHaveCount(0);
  await expect(page.getByTestId('calendar-view')).toHaveCount(0);
});
