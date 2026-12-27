import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// The tabs' screens load when first opened (2026-12-18, #315, src/client/lazyScreen.tsx): the wait, a file that cannot
// be loaded (the network, or a release that took the old files away), and a screen opened once opening at once.

const PRINT_FILE = /\/assets\/PrintView-[^/]+\.js$/;

const nav = (page: Page) => page.getByRole('navigation', { name: '機能' });
// 印刷 is inside 事務 (2026-12-28), whose tab opens 掲示板 first: its address opens it alone, so the waits counted are its own.
const openTab = (page: Page, name: string) =>
  name === '印刷' ? page.evaluate(() => void (window.location.hash = '#/print')) : nav(page).getByRole('link', { name, exact: true }).click();

/** Counts the times the wait or the failure of a screen was put on the page (watched from the first paint). */
async function watchScreenStates(page: Page) {
  await page.evaluate(() => {
    const seen = { waits: 0 };
    (window as unknown as { screenStates: typeof seen }).screenStates = seen;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) if (node instanceof HTMLElement && node.textContent?.includes('画面を読み込み中…')) seen.waits += 1;
    }).observe(document.body, { childList: true, subtree: true });
  });
}
const waitsSeen = (page: Page) => page.evaluate(() => (window as unknown as { screenStates: { waits: number } }).screenStates.waits);

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('a screen that cannot be loaded says so, leaves the other tabs usable, and opens on 再試行', async ({ page }) => {
  let fail = true;
  let asked = 0;
  await page.route(PRINT_FILE, (route) => {
    asked += 1;
    return fail ? route.abort('failed') : route.continue();
  });
  await loginAs(page, 'u-editor-a');

  await openTab(page, '印刷');
  const failed = page.getByTestId('screen-load-failed');
  await expect(failed).toContainText('画面を読み込めませんでした。通信を確認して、再試行してください。');
  await expect(failed).toHaveAttribute('role', 'alert');
  // The header and the tabs stay; another tab opens as usual.
  await expect(page.getByTestId('current-user')).toBeVisible();
  await openTab(page, 'メール');
  await expect(page.getByTestId('thread-count')).toBeVisible();

  // Back on the tab: tried again (not the failure remembered), failing again while the network still fails.
  await openTab(page, '印刷');
  await expect(failed).toContainText('再試行してください。');
  expect(asked).toBe(2);

  fail = false;
  await failed.getByRole('button', { name: '再試行' }).click();
  await expect(page.getByRole('heading', { name: '印刷', exact: true })).toBeVisible();
  await expect(failed).toHaveCount(0);
  expect(asked).toBe(3);
});

test('after a release, a tab left open offers a reload and never reloads by itself', async ({ page }) => {
  await loginAs(page, 'u-editor-a');
  // The release: the server's page names another entry file, and the old screen's file is gone.
  await page.route(PRINT_FILE, (route) => route.fulfill({ status: 404, body: 'Not Found' }));
  await page.route(
    (url) => url.pathname === '/',
    async (route) => {
      if (route.request().resourceType() !== 'fetch') return route.continue();
      const response = await route.fetch();
      const html = (await response.text()).replace(/\/assets\/index-[^"]+\.js/, '/assets/index-nextrelease.js');
      return route.fulfill({ response, body: html });
    },
  );
  await page.evaluate(() => ((window as unknown as { beforeReload: boolean }).beforeReload = true));

  await openTab(page, '印刷');
  const failed = page.getByTestId('screen-load-failed');
  await expect(failed).toContainText('新しい版が出ています。再読み込みしてください。');
  await openTab(page, 'メール');
  await expect(page.getByTestId('thread-count')).toBeVisible();
  // Still the same page: nothing was reloaded.
  expect(await page.evaluate(() => (window as unknown as { beforeReload?: boolean }).beforeReload)).toBe(true);

  await openTab(page, '印刷');
  await expect(failed).toContainText('新しい版が出ています。');
  await page.unrouteAll({ behavior: 'wait' });
  await failed.getByRole('button', { name: '再読み込み' }).click();
  await expect(page.getByRole('heading', { name: '印刷', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { beforeReload?: boolean }).beforeReload)).toBeUndefined();
});

test('the wait shows under the header and the tabs the first time only; a screen opened once opens at once', async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route(PRINT_FILE, async (route) => {
    await held;
    await route.continue();
  });
  await loginAs(page, 'u-editor-a');
  await watchScreenStates(page);

  await openTab(page, '印刷');
  await expect(page.getByRole('status').filter({ hasText: '画面を読み込み中…' })).toBeVisible();
  await expect(nav(page)).toBeVisible();
  await expect(page.getByTestId('current-user')).toBeVisible();
  release();
  await expect(page.getByRole('heading', { name: '印刷', exact: true })).toBeVisible();
  expect(await waitsSeen(page)).toBe(1);

  await openTab(page, 'メール');
  await expect(page.getByTestId('thread-count')).toBeVisible();
  await openTab(page, '印刷');
  await expect(page.getByRole('heading', { name: '印刷', exact: true })).toBeVisible();
  expect(await waitsSeen(page)).toBe(1);
});
