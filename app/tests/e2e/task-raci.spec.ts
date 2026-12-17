import { mkdirSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';
import { installWorld } from './redesign-world.js';

// RACI on the task screens (2026-12-14): who approves (A), is consulted (C) and is informed (I) beside the assignee
// and the helpers (R). Synthetic world of tests/e2e/redesign-world.ts; every request is answered in the browser.

const detailPane = (page: Page) => page.getByRole('region', { name: 'タスク詳細', exact: true });
const taskList = (page: Page) => page.getByRole('region', { name: 'タスク一覧', exact: true });
const raciSection = (page: Page) => detailPane(page).getByRole('region', { name: '関わる人・部署', exact: true });

/** The cell of the RACI table under a column, on the row of a task title. */
async function cell(page: Page, title: string, column: string) {
  const headers = (await page.locator('.raci-table thead th').allTextContents()).map((t) => t.trim());
  const index = headers.indexOf(column);
  expect(index, `column ${column} in ${headers.join('|')}`).toBeGreaterThan(0);
  return page
    .locator('.raci-table tbody tr')
    .filter({ has: page.locator('.raci-title').getByText(title, { exact: true }) })
    .locator('th, td')
    .nth(index);
}

async function shot(page: Page, name: string) {
  mkdirSync('.tmp', { recursive: true });
  await page.screenshot({ path: `.tmp/task-raci-${name}.png`, fullPage: false, animations: 'disabled' });
}

test('the detail shows approve, consult and inform, and saves only the roles that changed', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await installWorld(page, { raci: true, helping: true });
  const patches: Record<string, unknown>[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && /\/api\/tasks\/T-101$/.test(new URL(r.url()).pathname)) patches.push((r.postDataJSON() as { changes: Record<string, unknown> }).changes);
  });
  await page.goto('/#/tasks?ws=dept-gaimu&task=T-101');
  const facts = detailPane(page).locator('.facts');
  await expect(facts.locator('[data-raci-fact="accountable"]')).toHaveText('承認役員会');
  await expect(facts.locator('[data-raci-fact="consulted"]')).toHaveText('相談試験 一郎、会計課');
  await expect(facts.locator('[data-raci-fact="informed"]')).toHaveCount(0);
  const section = raciSection(page);
  await expect(section).toContainText('人を設定すると、その人に Discord で知らせが届きます');
  // Approve takes one: choosing a person replaces 役員会.
  await section.locator('#task-raci-accountable').selectOption({ label: '合成 太郎' });
  await section.locator('#task-raci-informed').selectOption({ label: '見本 さくら' });
  await section.locator('#task-raci-informed').selectOption({ label: '広報課' });
  // Someone already on a role is not offered again for it.
  await expect(section.locator('#task-raci-informed option', { hasText: '見本 さくら' })).toHaveCount(0);
  await expect(detailPane(page).getByTestId('task-unsaved')).toContainText('関わる人・部署');
  await shot(page, 'detail-editing-1440');
  await section.getByRole('button', { name: '関わる人・部署を保存' }).click();
  await expect(detailPane(page).getByRole('status').filter({ hasText: '関わる人・部署を保存しました。' })).toContainText('新しく設定した人には、Discord で知らせが届きます。');
  const t101 = () => world.tasks.find((t) => t.id === 'T-101')!.raci!;
  expect(t101().accountable.map((e) => (e.kind === 'person' ? e.displayName : e.label))).toEqual(['合成 太郎']);
  expect(t101().informed.map((e) => (e.kind === 'person' ? e.displayName : e.label))).toEqual(['見本 さくら', '広報課']);
  expect(Object.keys(patches[0]!).sort()).toEqual(['accountable', 'informed']);
  await expect(facts.locator('[data-raci-fact="informed"]')).toHaveText('報告見本 さくら、広報課');
  // Removing someone and saving: only that role goes, and no one is told.
  await section.getByRole('button', { name: '試験 一郎を相談から削除' }).click();
  await section.getByRole('button', { name: '関わる人・部署を保存' }).click();
  await expect(detailPane(page).getByRole('status').filter({ hasText: '関わる人・部署を保存しました。' })).not.toContainText('知らせ');
  expect(patches[1]).toEqual({ consulted: [{ kind: 'department', key: 'kaikei' }] });
  expect(t101().consulted.map((e) => (e.kind === 'person' ? e.displayName : e.label))).toEqual(['会計課']);
  expect(world.calls.filter((c) => c.startsWith('UNHANDLED'))).toEqual([]);
});

test('a role someone else changed meanwhile is not sent back with its old value', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await installWorld(page, { raci: true, helping: true });
  const patches: Record<string, unknown>[] = [];
  page.on('request', (r) => {
    if (r.method() === 'PATCH' && /\/api\/tasks\/T-101$/.test(new URL(r.url()).pathname)) patches.push((r.postDataJSON() as { changes: Record<string, unknown> }).changes);
  });
  await page.goto('/#/tasks?ws=dept-gaimu&task=T-101');
  const section = raciSection(page);
  // Consult is being edited (not saved) ...
  await section.locator('#task-raci-consulted').selectOption({ label: '見本 さくら' });
  // ... while someone else puts 例示 美咲 on inform.
  const t101 = world.tasks.find((t) => t.id === 'T-101')!;
  t101.raci!.informed = [{ kind: 'person', id: 'discord-900000000000000006', displayName: '例示 美咲', active: true }];
  t101.version += 1;
  // A save of another field meets the newer version and the detail is read again.
  await detailPane(page).locator('#task-title').fill('協賛企業へのお礼状を送る（改）');
  await detailPane(page).getByRole('button', { name: 'タイトルを保存' }).click();
  await detailPane(page).getByRole('button', { name: '再読み込み' }).click();
  await expect(detailPane(page).locator('.facts [data-raci-fact="informed"]')).toHaveText('報告例示 美咲');
  // Inform follows the newer value; consult keeps the edit. Saving sends consult only.
  await expect(section.getByRole('list', { name: '報告（I）' })).toContainText('例示 美咲');
  await expect(section.getByRole('list', { name: '相談（C）' })).toContainText('見本 さくら');
  await section.getByRole('button', { name: '関わる人・部署を保存' }).click();
  await expect(detailPane(page).getByRole('status').filter({ hasText: '関わる人・部署を保存しました。' })).toBeVisible();
  expect(Object.keys(patches.at(-1)!)).toEqual(['consulted']);
  expect(world.tasks.find((t) => t.id === 'T-101')!.raci!.informed.map((e) => (e.kind === 'person' ? e.displayName : e.label))).toEqual(['例示 美咲']);
});

test('the list marks who approves and filters what I approve, or am consulted on or informed of', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installWorld(page, { raci: true });
  await page.goto('/#/tasks?ws=dept-gaimu');
  const list = taskList(page);
  const row = (id: string) => list.locator(`[data-task-id="${id}"]`);
  await expect(row('T-102')).toContainText('承認: 合成 花子');
  await list.getByRole('button', { name: /^自分が承認/ }).click();
  await expect(list.locator('[data-task-id]')).toHaveCount(1);
  await expect(row('T-102')).toBeVisible();
  await list.getByRole('button', { name: /^自分に相談・報告/ }).click();
  await expect(list.locator('[data-task-id]')).toHaveCount(1);
  await expect(row('T-108')).toBeVisible();
  await expect(list.getByRole('button', { name: /^自分が承認/ })).toHaveAttribute('aria-pressed', 'false');
  // The names on the roles are searched too: 役員会 is only T-101's approver here.
  await list.getByRole('button', { name: /^自分に相談・報告/ }).click();
  await list.getByRole('searchbox', { name: 'タスクを検索' }).fill('役員会');
  await expect(list.locator('[data-task-id]')).toHaveCount(1);
  await expect(row('T-101')).toBeVisible();
});

test('the RACI table shows departments or people against the listed tasks, and opens a task', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const world = await installWorld(page, { raci: true, helping: true, persona: 'officer' });
  await page.goto('/#/tasks');
  await taskList(page).getByRole('group', { name: '表示の形' }).getByRole('button', { name: 'RACI 表' }).click();
  const table = page.getByTestId('task-raci');
  await expect(table).toBeVisible();
  await expect(await cell(page, '協賛企業へのお礼状を送る', '渉外課')).toHaveText('R');
  await expect(await cell(page, '協賛企業へのお礼状を送る', '役員会')).toHaveText('A');
  await expect(await cell(page, '協賛企業へのお礼状を送る', '会計課')).toHaveText('C');
  await expect(await cell(page, '協賛金の入金を台帳と照合する', '会計課')).toHaveText('R');
  await shot(page, 'table-departments-1440');
  await table.getByRole('button', { name: '人ごと' }).click();
  // 試験 一郎 helps on T-101 and is consulted on it too: both letters, in the order R, A, C, I.
  await expect(await cell(page, '協賛企業へのお礼状を送る', '試験 一郎')).toHaveText('R補・C');
  const t101 = world.tasks.find((t) => t.id === 'T-101')!;
  await expect(await cell(page, '協賛企業へのお礼状を送る', t101.assignee!.displayName === '合成 太郎' ? '合成 太郎（自分）' : t101.assignee!.displayName)).toHaveText('R');
  await expect(await cell(page, '協賛金の入金を台帳と照合する', '合成 太郎（自分）')).toContainText('A');
  await shot(page, 'table-people-1440');
  await table.locator('.raci-title').getByText('協賛企業へのお礼状を送る', { exact: true }).click();
  await expect(page).toHaveURL(/task=T-101/);
  await expect(detailPane(page).locator('.facts [data-raci-fact="accountable"]')).toHaveText('承認役員会');
  // The view is kept in this browser.
  await page.reload();
  await expect(page.getByTestId('task-raci')).toBeVisible();
  expect(world.calls.filter((c) => c.startsWith('UNHANDLED'))).toEqual([]);
});

test('the people view counts approve, consult and inform apart from the load', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installWorld(page, { raci: true, helping: true, persona: 'officer' });
  await page.goto('/#/tasks');
  await taskList(page).getByRole('group', { name: '表示の形' }).getByRole('button', { name: '人ごと' }).click();
  await expect(page.getByTestId('people-view')).toContainText('承認・相談・報告は持ちに入れません');
  const person = page.getByTestId('people-list').getByRole('button').filter({ hasText: '試験 一郎' });
  await expect(person).toContainText('相談 1');
  await person.click();
  const tasks = page.getByTestId('person-tasks');
  await expect(tasks.getByRole('heading', { name: '相談（1 件）' })).toBeVisible();
  await expect(tasks.getByRole('region', { name: '相談（1 件）' })).toContainText('協賛企業へのお礼状を送る');
});

test('on a phone the table scrolls in its own box and the pickers fit', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installWorld(page, { raci: true, helping: true, persona: 'officer' });
  await page.goto('/#/tasks');
  await taskList(page).getByRole('group', { name: '表示の形' }).getByRole('button', { name: 'RACI 表' }).click();
  const scroll = page.locator('.raci-scroll');
  await expect(scroll).toBeVisible();
  await scroll.scrollIntoViewIfNeeded();
  await shot(page, 'table-departments-375');
  await page.getByTestId('task-raci').getByRole('button', { name: '人ごと' }).click();
  await scroll.scrollIntoViewIfNeeded();
  const widths = await page.evaluate(() => ({ page: document.scrollingElement!.scrollWidth, view: document.documentElement.clientWidth }));
  expect(widths.page).toBeLessThanOrEqual(widths.view);
  expect(await scroll.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  // The sticky task column stays compact (~40%) so at least half the box shows RACI columns (4+ visible at 375px).
  const geometry = await scroll.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const taskCol = el.querySelector('.raci-task-head')!.getBoundingClientRect();
    const visibleCols = [...el.querySelectorAll('thead th:not(.raci-task-head)')].filter((th) => {
      const r = th.getBoundingClientRect();
      return r.left >= taskCol.right - 1 && r.right <= box.right + 1;
    }).length;
    return { boxWidth: box.width, taskWidth: taskCol.width, matrixWidth: box.right - taskCol.right, visibleCols };
  });
  expect(geometry.matrixWidth).toBeGreaterThanOrEqual(geometry.boxWidth * 0.5);
  expect(geometry.visibleCols).toBeGreaterThanOrEqual(4);
  // Scrolling both sideways and down inside .raci-scroll keeps the task column and column headers pinned.
  const sticky = await scroll.evaluate((el) => {
    el.scrollLeft = 120;
    el.scrollTop = 180;
    const box = el.getBoundingClientRect();
    const head = el.querySelector('thead th:not(.raci-task-head)')!.getBoundingClientRect();
    const task = el.querySelector('tbody th.raci-task')!.getBoundingClientRect();
    return { scrollLeft: el.scrollLeft, scrollTop: el.scrollTop, headTopDelta: Math.abs(head.top - box.top), taskLeftDelta: Math.abs(task.left - box.left) };
  });
  expect(sticky.scrollLeft).toBeGreaterThan(0);
  expect(sticky.scrollTop).toBeGreaterThan(0);
  expect(sticky.headTopDelta).toBeLessThanOrEqual(2);
  expect(sticky.taskLeftDelta).toBeLessThanOrEqual(2);
  await scroll.evaluate((el) => {
    el.scrollLeft = 0;
    el.scrollTop = 0;
  });
  await shot(page, 'table-people-375');
  // Tapping a row opens the detail on a phone, and the back link returns to the RACI table.
  await page.getByTestId('task-raci').locator('.raci-title').getByText('協賛企業へのお礼状を送る', { exact: true }).click();
  await expect(page).toHaveURL(/task=T-101/);
  await expect(detailPane(page)).toBeVisible();
  await detailPane(page).getByRole('button', { name: '← 一覧に戻る' }).click();
  await expect(page.getByTestId('task-raci')).toBeVisible();
  await page.goto('/#/tasks?task=T-101');
  const section = raciSection(page);
  await section.scrollIntoViewIfNeeded();
  await expect(section.locator('#task-raci-consulted')).toBeVisible();
  const after = await page.evaluate(() => ({ page: document.scrollingElement!.scrollWidth, view: document.documentElement.clientWidth }));
  expect(after.page).toBeLessThanOrEqual(after.view);
  await shot(page, 'detail-375');
});

test('a Task API without RACI shows none of it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installWorld(page, { helping: true });
  await page.goto('/#/tasks?ws=dept-gaimu&task=T-101');
  await expect(detailPane(page).locator('.facts')).toContainText('主担当');
  await expect(raciSection(page)).toHaveCount(0);
  await expect(taskList(page).getByRole('button', { name: /^自分が承認/ })).toHaveCount(0);
  await expect(taskList(page).getByRole('group', { name: '表示の形' }).getByRole('button', { name: 'RACI 表' })).toHaveCount(0);
});
