import type { Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, resetSample, test } from './fixtures.js';

// The buttons and selects as drawn on a touch screen: 44px high (docs/ui-guidelines.md §5), on a phone and on a wide touch screen
// (a tablet held sideways, where the rules for narrow screens do not help). Until 2026-12-25, 41 rules with a class kept
// theirs at 24–40px. That no new rule does so is held by tests/unit/client-touch-targets.test.ts, which CI runs;
// this opens the screens where they were. The demo with its full data, as the persona with every permission.

test.use({ server: 'bank' });

/** The × inside a chip stays 32px (24px at least, WCAG 2.5.8). */
const CHIP_X = '.chip-remove, .helper-remove';

/** Every button (links and labels drawn as one included) and select on the screen now, at least 44px high; `has` must be among them. */
async function fingers(page: Page, where: string, has: string[]) {
  for (const selector of has) await expect(page.locator(selector).filter({ visible: true }).first(), `${where}: ${selector}`).toBeVisible();
  const small = await page.evaluate(
    (x) =>
      [...document.querySelectorAll<HTMLElement>('button, a.button, label.button, select')]
        .filter((el) => el.checkVisibility({ visibilityProperty: true }) && el.offsetHeight > 0 && !el.closest('.sr-only'))
        .map((el) => ({ what: `${el.className || el.tagName}: ${(el.getAttribute('aria-label') ?? el.closest('label')?.textContent ?? el.textContent ?? '').trim().slice(0, 20)}`, h: el.offsetHeight, least: el.matches(x) ? 24 : 44 }))
        .filter((b) => b.h < b.least),
    CHIP_X,
  );
  expect.soft(small, `${where}: too low for a finger`).toEqual([]);
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect.soft(size.content, `${where}: no sideways scroll`).toBeLessThanOrEqual(size.viewport);
}

async function open(page: Page, hash: string) {
  await page.goto('about:blank');
  await page.goto(`/${hash}`);
  await expect(page.locator('.global-nav')).toBeVisible();
}

for (const [name, viewport] of [
  ['a phone (375px)', { width: 375, height: 740 }],
  ['a wide touch screen (1366px)', { width: 1366, height: 1024 }],
] as const) {
  test.describe(`on ${name}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });
    const wide = viewport.width > 900;

    test.beforeEach(async ({ page }) => {
      await resetSample(page);
      await loginAs(page, 'u-full');
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'a touch screen').toBe(true);
    });

    test('mail and the official LINE: the list, what is opened and the window to write', async ({ page }) => {
      await open(page, '#/all');
      await expect(page.locator('button.thread').first()).toBeVisible();
      await fingers(page, 'the list', ['.search-row button', '.filter-row select', '.page-size select', ...(wide ? ['.sidebar .nav-item'] : [])]);
      await page.locator('button.thread').first().tap();
      await expect(page.locator('.thread-title')).toBeVisible();
      await fingers(page, 'an opened mail', ['.label-input-row button']);
      await open(page, '#/line');
      await page.locator('.list-pane button.row-open, .list-pane button.thread').first().tap();
      await fingers(page, 'an opened conversation', ['.thread-status .status-button']);

      await open(page, '#/all?compose=1');
      const compose = page.getByTestId('compose-dock');
      await expect(compose.locator('.compose-more-toggle')).toBeVisible();
      await compose.getByText('ラベルで選ぶ').tap();
      await compose.getByTestId('label-pick-chip').first().tap();
      await fingers(page, 'writing', ['.compose-dock-title', '.compose-dock-icon', '.compose-more-toggle']);
    });

    test('tasks: the list, an opened task and the notice with its way back', async ({ page }) => {
      await open(page, '#/tasks');
      await expect(page.locator('[data-task-id]').first()).toBeVisible();
      if (!wide) await page.locator('.filters-toggle').tap(); // the conditions are folded on a phone
      await fingers(page, 'the list', ['.list-bar .quiet', '.sort-field select']);
      await page.locator('[data-task-id]').first().tap();
      await fingers(page, 'an opened task', ['.detail-section .status-button']);
      await open(page, '#/tasks');
      await page.locator('.task-row').filter({ hasNot: page.locator('.task-children-toggle') }).getByRole('button', { name: '完了', exact: true }).first().tap();
      await fingers(page, 'the notice', ['.dock-notice-action', '.dock-notice-close']);
    });

    test('contacts, the board and the settings', async ({ page }) => {
      await open(page, '#/contacts');
      await expect(page.locator('.contacts-switch button').first()).toBeVisible();
      await page.locator('.list-pane .row-open, .list-pane .rows-list button').first().tap();
      await fingers(page, 'an opened contact', ['.contacts-switch button', '.contact-value-actions button']);
      await open(page, '#/contacts?new=1');
      await page.getByRole('button', { name: '＋ メールを追加' }).tap();
      await fingers(page, 'a new contact', ['.contact-multi-row .quiet', '.contact-multi > .quiet']);
      await open(page, '#/board');
      await fingers(page, 'the board', ['.bulletin-tools .view-switch button']);
      await open(page, '#/board/candidates');
      await expect(page.getByTestId('board-candidate').first()).toBeVisible();
      await fingers(page, 'the drafts of notices', ['.bulletin-tools .view-switch button', '.board-candidate .bot-actions > *', '.board-candidate summary']);
      await open(page, '#/board/news');
      await fingers(page, 'News', ['.news-months button', '.news-item-actions a.button']);
      await open(page, wide ? '#/settings/theme' : '#/settings');
      await fingers(page, 'the settings', ['.help-toggle', '.settings-nav-heading > button']);
    });

    test('minutes: the draft with the times it was heard at, and the transcript', async ({ page }) => {
      await open(page, '#/bot/minutes');
      await page.getByTestId('minutes-row').filter({ hasText: '役員会' }).first().tap();
      await expect(page.getByTestId('minutes-transcript')).toBeVisible();
      await fingers(page, 'the draft', ['button.minutes-at', 'button.minutes-quote']);
      await page.getByTestId('minutes-mode-all').tap();
      await fingers(page, 'the transcript', ['button.minutes-play', 'button.minutes-fix']);
    });

    test('books: the settings’ menu and 請求管理', async ({ page }) => {
      await open(page, '#/books');
      await openBooksSection(page, 'settings');
      await fingers(page, 'the settings of the books', ['.books-v2-settings-btn', ...(wide ? ['.books-v2-nav-top select'] : [])]);
      await openBooksSection(page, 'payments');
      await expect(page.getByTestId('accounting-new-invoice')).toBeVisible();
      await fingers(page, '請求管理', []);
      await openBooksSection(page, 'accounts');
      await fingers(page, '口座', []);
    });
  });
}
