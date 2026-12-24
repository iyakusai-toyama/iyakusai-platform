import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { installWorld } from './redesign-world.js';

// A press on a status button leaves the list where it is (2026-12-24, the chair: 進捗を選択するたびに勝手にスクロールされる).
// Tasks of the same deadline are ordered by their last change, so a saved status used to take its row to the top of
// its deadline (a completed one to the end), and the view went with it or lost it. Synthetic world; no deadline on any
// task, as in the committee's list, so every row is in one such group.

const pane = (page: Page) => page.getByRole('region', { name: 'タスク一覧', exact: true });
const rowOf = (page: Page, id: string) => pane(page).locator('li.task-row').filter({ has: page.locator(`[data-task-id="${id}"]`) });
const order = (page: Page) => pane(page).locator('[data-task-id]').evaluateAll((els) => els.map((el) => el.getAttribute('data-task-id')!));
const topOf = (page: Page, id: string) => rowOf(page, id).evaluate((el) => Math.round(el.getBoundingClientRect().top));

/** Scrolls so that the row is in the middle of the screen, and lets the scroll settle. */
async function toMiddle(page: Page, id: string) {
  await rowOf(page, id).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function press(page: Page, id: string, status: string, said = `${status}にしました。`) {
  const title = (await rowOf(page, id).locator('.subject').getAttribute('title'))!;
  await rowOf(page, id).getByRole('button', { name: status, exact: true }).click();
  // The message floats on the screen, wherever the list is scrolled to.
  await expect(page.getByTestId('task-notice')).toContainText(`「${title}」を${said}`);
  await expect(page.getByTestId('task-notice')).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function openList(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  const world = await installWorld(page, { persona: 'officer' });
  for (const t of world.tasks) {
    t.deadline = null;
    t.overdue = false;
  }
  await page.goto('/#/tasks');
  await expect(pane(page).locator('[data-task-id]').first()).toBeVisible();
  return world;
}

for (const width of [1440, 375]) {
  test(`pressing a status keeps the row and the scroll where they are at ${width}px`, async ({ page }) => {
    await openList(page, width);
    const before = await order(page);
    expect(before.length).toBeGreaterThan(20);
    // Several rows one after another, as when going through the list; then one of them again.
    const targets = [before[14]!, before[15]!, before[17]!, before[14]!];
    const statuses = ['保留', '保留', '保留', '未着手'];
    for (const [i, id] of targets.entries()) {
      await toMiddle(page, id);
      const top = await topOf(page, id);
      // Pressing the status a row already has does nothing, so such a row gets another one.
      const pressed = await rowOf(page, id).locator('.status-button[aria-pressed="true"]').textContent();
      await press(page, id, pressed === statuses[i] ? '進行中' : statuses[i]!);
      expect(await order(page), `order after press ${i + 1}`).toEqual(before);
      expect(Math.abs((await topOf(page, id)) - top), `row ${id} moved from ${top}`).toBeLessThanOrEqual(1);
    }
  });

  test(`at the top of the list the message does not push the rows down at ${width}px`, async ({ page }) => {
    await openList(page, width);
    const before = await order(page);
    const id = before[1]!;
    const top = await topOf(page, id);
    const pressed = await rowOf(page, id).locator('.status-button[aria-pressed="true"]').textContent();
    await press(page, id, pressed === '保留' ? '進行中' : '保留');
    expect(Math.abs((await topOf(page, id)) - top), `row ${id} moved from ${top}`).toBeLessThanOrEqual(1);
  });
}

test('at the end of the list, one press after another moves nothing', async ({ page }) => {
  await openList(page, 1440);
  const before = await order(page);
  await pane(page).evaluate((el) => el.scrollTo(0, el.scrollHeight));
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const [a, b] = [before.at(-2)!, before.at(-3)!];
  const top = await topOf(page, a);
  for (const id of [a, b, a]) {
    const pressed = await rowOf(page, id).locator('.status-button[aria-pressed="true"]').textContent();
    await press(page, id, pressed === '保留' ? '進行中' : '保留');
    expect(Math.abs((await topOf(page, a)) - top), `after ${id}`).toBeLessThanOrEqual(1);
  }
  expect(await order(page)).toEqual(before);
});

test('a completed row stays in its place too, and undo and reopening leave it there', async ({ page }) => {
  await openList(page, 1440);
  const before = await order(page);
  const id = before[14]!;
  await toMiddle(page, id);
  const top = await topOf(page, id);
  const next = await topOf(page, before[15]!);
  const was = (await rowOf(page, id).locator('.status-button[aria-pressed="true"]').textContent())!;
  await press(page, id, '完了');
  expect(await order(page)).toEqual(before);
  expect(Math.abs((await topOf(page, id)) - top)).toBeLessThanOrEqual(1);
  // The row keeps its height with 再開する on it, so the next one to press has not moved either.
  expect(Math.abs((await topOf(page, before[15]!)) - next)).toBeLessThanOrEqual(1);
  const pressed = () => rowOf(page, id).locator('.status-button[aria-pressed="true"]');
  await page.getByTestId('task-notice').getByRole('button', { name: '元に戻す', exact: true }).click();
  await expect(page.getByTestId('task-notice')).toContainText('に戻しました。');
  await expect(pressed()).toHaveText(was);
  expect(await order(page)).toEqual(before);
  await press(page, id, '完了');
  await rowOf(page, id).getByRole('button', { name: '再開する（未着手に戻す）' }).click();
  await expect(rowOf(page, id).getByRole('button', { name: '未着手', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(await order(page)).toEqual(before);
  expect(Math.abs((await topOf(page, id)) - top)).toBeLessThanOrEqual(1);
});

test('choosing the order again puts the changed row where the new order says', async ({ page }) => {
  await openList(page, 1440);
  const before = await order(page);
  const id = before[14]!;
  await toMiddle(page, id);
  const pressed = await rowOf(page, id).locator('.status-button[aria-pressed="true"]').textContent();
  await press(page, id, pressed === '保留' ? '進行中' : '保留');
  expect(await order(page)).toEqual(before);
  await pane(page).getByRole('combobox', { name: '並べ順' }).selectOption({ label: '更新が新しい順' });
  expect((await order(page))[0]).toBe(id);
});
