import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { installWorld } from './redesign-world.js';

// タスクは自分の担当で開く (2026-12-26, 会計とUIの見直し §5): it had to be pressed each time. One press shows everyone's, and
// what was pressed last is kept in this browser. A link that says what to show, and the views that look over a
// department's work, are not narrowed. Synthetic tasks (redesign-world.ts).

const pane = (page: Page) => page.getByRole('region', { name: 'タスク一覧', exact: true });
const rows = (page: Page) => pane(page).locator('[data-task-id]');
const mine = (page: Page) => pane(page).getByRole('button', { name: /^自分の担当/ });
const count = (page: Page) => pane(page).locator('.task-list-summary .count');
const everyone = (page: Page) => page.getByTestId('tasks-everyone');

test('the list opens with my own tasks, one press shows everyone, and the choice is kept', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installWorld(page, { opensMine: true });
  await page.goto('/#/tasks');
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(rows(page).first()).toBeVisible();
  const own = await rows(page).count();
  expect(own).toBeGreaterThan(0);
  await expect(count(page)).toHaveText(`自分の担当 ${own} 件を表示`);
  for (const meta of await pane(page).locator('.task-row .row-meta').allInnerTexts()) expect(meta).toContain('担当: 合成 花子');
  const all = Number((await everyone(page).innerText()).match(/（(\d+)）/)![1]);
  expect(all).toBeGreaterThan(own);
  // Nothing else narrows the list: one button, not two that do the same.
  await expect(pane(page).getByRole('button', { name: '絞り込みを解除' })).toHaveCount(0);
  await page.screenshot({ path: '.tmp/tasks-mine-1.png' });

  await everyone(page).click();
  await expect(rows(page)).toHaveCount(all);
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'false');
  await expect(count(page)).toHaveText(`${all} 件`);
  await page.reload();
  await expect(rows(page)).toHaveCount(all);

  await mine(page).click();
  await expect(rows(page)).toHaveCount(own);
  await page.reload();
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(rows(page)).toHaveCount(own);
});

test('a search that finds nothing of mine says how many others have, and shows them on a press', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await installWorld(page, { opensMine: true });
  // The world repeats its titles（第 2 回）: one that none of my own open tasks has.
  const open = world.tasks.filter((t) => t.status !== 'done');
  const same = (title: string) => open.filter((t) => t.title.includes(title));
  const other = open.find((t) => same(t.title).every((x) => x.assignee && x.assignee.displayName !== '合成 花子'))!;
  const others = same(other.title).length;
  await page.goto('/#/tasks');
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'true');
  await pane(page).getByRole('searchbox', { name: 'タスクを検索' }).fill(other.title);
  await expect(rows(page)).toHaveCount(0);
  await expect(pane(page).locator('.list-empty')).toContainText('自分の担当には、条件に一致するタスクがありません。');
  await expect(everyone(page)).toHaveText(`全員のタスクを表示（${others}）`);
  await everyone(page).click();
  await expect(rows(page)).toHaveCount(others);
  await expect(rows(page).first()).toContainText(other.title);
});

test('a link to a department or a task, and 部局ごと, show everyone; the list is mine again', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installWorld(page, { opensMine: true });
  await page.goto('/#/tasks?ws=dept-gaimu');
  await expect(rows(page).first()).toBeVisible();
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'false');

  await page.goto('/#/home');
  await page.goto('/#/tasks');
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(rows(page).first()).toBeVisible();
  const own = await rows(page).count();
  await pane(page).getByRole('button', { name: '部局ごと', exact: true }).click();
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'false');
  await pane(page).getByRole('button', { name: '一覧', exact: true }).click();
  await expect(mine(page)).toHaveAttribute('aria-pressed', 'true');
  await expect(rows(page)).toHaveCount(own);
});

test('without a task of my own the list says so, and an older server without my ID shows everyone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installWorld(page, { opensMine: true, empty: true });
  await page.goto('/#/tasks');
  await expect(pane(page).locator('.list-empty')).toContainText('自分の担当の未完了のタスクはありません。');
  await expect(everyone(page)).toHaveText('全員のタスクを表示（0）');
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);

  await page.unrouteAll();
  await installWorld(page, { opensMine: true, oldServer: true });
  await page.goto('/#/home');
  await page.reload();
  await page.goto('/#/tasks');
  await expect(rows(page).first()).toBeVisible();
  await expect(mine(page)).toHaveCount(0);
  await expect(count(page)).not.toContainText('自分の担当');
});
