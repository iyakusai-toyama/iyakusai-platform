import type { Page } from '@playwright/test';
import { expect, loginAs, test } from './fixtures.js';

// 決定事項の関係するタスク (2026-12-26, 会計とUIの見直し §5): the form took the tasks' internal IDs, which no screen shows, and
// refused the number that the screens do show (#12). A task is found and picked; a number alone is taken where there is
// no list. The full synthetic data (its decisions and tasks).

test.use({ server: 'bank' });

const RUN = Date.now().toString(36);
const input = (page: Page) => page.getByTestId('decision-task-input');
const options = (page: Page) => page.getByTestId('decision-task-option');
const chips = (page: Page) => page.getByTestId('decision-task-chip');

async function openForm(page: Page, title: string) {
  await loginAs(page, 'u-full');
  await page.goto('/#/decisions?new=1');
  await expect(page.getByTestId('decision-form')).toBeVisible();
  await page.getByTestId('decision-title').fill(title);
  await page.locator('.decision-depts input[type=checkbox]').first().check();
}

test('a task is found by its name or number, picked, and shown by number and name in the decision', async ({ page }) => {
  await openForm(page, `合成の決定 ${RUN}`);
  await input(page).click();
  await expect(options(page).first()).toBeVisible();
  const name = (await options(page).first().locator('.suggestion-name').innerText()).trim();
  const number = /^#\d+/.exec(name)![0];

  // By name, with the keyboard.
  await input(page).fill(name.slice(number.length + 1, number.length + 7));
  await expect(options(page).first()).toContainText(name);
  await input(page).press('ArrowDown');
  await input(page).press('Enter');
  await expect(chips(page)).toHaveText([new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))]);
  await expect(input(page)).toHaveValue('');

  // By number, with the mouse: another one.
  await input(page).fill('');
  await input(page).click();
  const second = (await options(page).first().locator('.suggestion-name').innerText()).trim();
  const secondNumber = /^#\d+/.exec(second)![0];
  await input(page).fill(secondNumber);
  await expect(options(page).first()).toContainText(second);
  await page.screenshot({ path: '.tmp/decision-tasks-1.png' });
  await options(page).first().click();
  await expect(chips(page)).toHaveCount(2);
  await chips(page).filter({ hasText: second }).getByRole('button').click();
  await expect(chips(page)).toHaveCount(1);

  // A word left in the field is not dropped unsaid; a number is taken as it is, full-width too.
  await input(page).fill('どれでもない語');
  await page.getByTestId('decision-submit').click();
  await expect(page.getByTestId('decision-form-error')).toContainText('「どれでもない語」は、候補から選ぶか、消してください。');
  await input(page).fill(secondNumber.normalize('NFKC').replace(/[#0-9]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)));
  await input(page).press('Escape');
  await page.getByTestId('decision-submit').click();
  const linked = page.getByTestId('decision-linked-task');
  await expect(linked).toHaveCount(2);
  await expect(linked.nth(0)).toContainText(name);
  await expect(linked.nth(1)).toContainText(second);
  await expect(linked.nth(0).getByRole('link')).toHaveAttribute('href', `#/tasks?task=task-${number.slice(1)}`);
});

test('where the tasks cannot be read, a number is added as typed, and the form fits a phone', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.route('**/api/tasks/**', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable', message: '合成の停止' }) }));
  await openForm(page, `合成の決定（番号）${RUN}`);
  await expect(page.getByTestId('decision-tasks')).toContainText('タスクの一覧を出せません。');
  await input(page).fill('#12');
  await page.getByTestId('decision-task-add').click();
  await expect(chips(page)).toHaveText([/^#12/]);
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
  await page.getByTestId('decision-tasks').scrollIntoViewIfNeeded();
  await page.screenshot({ path: '.tmp/decision-tasks-2.png' });
  await page.getByTestId('decision-submit').click();
  await expect(page.getByTestId('decision-linked-task')).toHaveText(['#12']);
});
