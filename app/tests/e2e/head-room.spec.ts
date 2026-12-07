import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// A pane that sticks under the tabs and scrolls on its own (the mail list here) is as tall as the window less the
// tabs, so while the header above still shows its end reached below the window. It now ends with room for that
// (src/client/headRoom.ts, the ::after beside .list-pane in styles.css, 2026-12-07): with the page at the top, the
// list scrolled to its end shows its last thread.

async function start(page: Page, size: { width: number; height: number }) {
  await page.setViewportSize(size);
  await resetSample(page);
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/all');
  await expect(page.locator('.list-pane button.thread').first()).toBeVisible();
}

/** With the page at the top, the list scrolled to its end: its last thread's bottom and the window's height. */
async function endOfList(page: Page) {
  return page.locator('.list-pane').evaluate((pane) => {
    window.scrollTo(0, 0);
    pane.scrollTop = pane.scrollHeight;
    const threads = pane.querySelectorAll('button.thread');
    return {
      overflows: pane.scrollHeight > pane.clientHeight,
      lastBottom: threads[threads.length - 1]!.getBoundingClientRect().bottom,
      window: document.documentElement.clientHeight,
      room: pane.style.getPropertyValue('--head-room'),
    };
  });
}

for (const size of [{ width: 1440, height: 900 }, { width: 1024, height: 700 }]) {
  test(`on a ${size.width}×${size.height} screen the mail list's last thread shows without scrolling the page`, async ({ page }) => {
    await start(page, size);
    await expect.poll(async () => (await endOfList(page)).room).toMatch(/^[1-9]\d*px$/);
    const end = await endOfList(page);
    expect(end.overflows).toBe(true);
    expect(end.lastBottom).toBeLessThanOrEqual(end.window + 0.5);
  });
}

test('the room stays as measured while the page is scrolled far down, and follows a notice above the tabs', async ({ page }) => {
  await start(page, { width: 1440, height: 900 });
  await expect.poll(async () => (await endOfList(page)).room).toMatch(/^[1-9]\d*px$/);
  const atTop = (await endOfList(page)).room;
  // A long reading pane: the page scrolls well past where the list sticks, and something changes on the screen.
  await page.locator('.detail-pane').evaluate((pane) => pane.insertAdjacentHTML('beforeend', '<div data-test-long style="height:3000px"></div>'));
  await page.evaluate(() => window.scrollTo(0, 1500));
  await page.locator('.layout').evaluate((el) => el.classList.add('test-changed'));
  await page.waitForTimeout(200);
  expect(await page.locator('.list-pane').evaluate((pane) => pane.style.getPropertyValue('--head-room'))).toBe(atTop);
  // A notice above the tabs goes (the demo's banner): back at the top, the room is that much less.
  const banner = await page.locator('.demo-banner').evaluate((el) => {
    const height = el.getBoundingClientRect().height;
    el.remove();
    return height;
  });
  await page.evaluate(() => window.scrollTo(0, 0));
  await expect.poll(async () => parseFloat((await endOfList(page)).room)).toBeCloseTo(parseFloat(atTop) - banner, 0);
  const end = await endOfList(page);
  expect(end.lastBottom).toBeLessThanOrEqual(end.window + 0.5);
});

test('on a narrow screen, where the page itself scrolls, the list ends without the room', async ({ page }) => {
  await start(page, { width: 800, height: 800 });
  await expect.poll(() => page.locator('.list-pane').evaluate((pane) => pane.style.getPropertyValue('--head-room'))).toBe('0px');
  expect(await page.locator('.list-pane').evaluate((pane) => getComputedStyle(pane, '::after').content)).toBe('none');
});
