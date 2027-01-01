import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { expect, loginAs, resetSample, tabRow, test } from './fixtures.js';

// Where the modules sit (src/client/navLayout.ts, 2026-12-05): a row of tabs, on one line at every width.
// Narrower screens close the gaps, then drop the icons, then (900px and narrower) put the label under its icon and
// let the row scroll sideways. Every tab is a plain link; nothing opens or closes. Eleven screens share the tab 事務, and a
// row under the tabs moves between them (2026-12-28). The password book's, the chat logs' and the site's answers are
// stand-ins, so the rows hold all twelve and all ten.
// Where the row is wider than the nav, ‹ and › buttons at its ends move it about a screen (2026-12-20, 記帳テストの再試験
// B-1: the drawn › of 2026-12-19 did nothing when pressed); where every tab fits there are none.

async function start(page: Page, o: { rentalStopped?: boolean } = {}) {
  await resetSample(page);
  await page.route('**/api/vault/meta', (route) => route.fulfill({ json: { enabled: true, canOpen: true, canAdminister: false, revealMinutes: 10, freshUntil: null } }));
  await page.route('**/api/archives/meta', (route) => route.fulfill({ json: { imported: true, canRead: true, canManage: false, period: null } }));
  await page.route('**/api/oidc/launchers', (route) => route.fulfill({ json: { launchers: [], role: 'writer', mfaEnrolled: true, manageRoles: false, registerSites: false } }));
  if (o.rentalStopped) await page.route('**/api/rental/me', (route) => route.fulfill({ json: { enabled: false, permissions: [] } }));
  await loginAs(page, 'u-editor-a');
}

const ALL = ['ホーム', 'タスク', 'カレンダー', 'メール', '公式LINE', '連絡先', 'Webサイト', '会計', '物品貸出', 'Bot', '事務', '設定'];
const OFFICE = ['お知らせ', 'お知らせの候補', 'News', '印刷', '白パス', 'Bot の依頼', 'システムの更新', 'AI の使用量', 'Webサイトの閲覧数', 'Google Chat', 'パスワード帳'];
/** The links of the row of 事務 by their names (without their counts). */
const officeRow = (page: Page) => page.locator('.office-nav a').evaluateAll((els) => els.map((el) => el.firstChild!.textContent));

/** How far the row has scrolled, and how wide it shows. */
async function scrollOf(page: Page) {
  return page.locator('.global-nav > ul').evaluate((ul) => ({ left: ul.scrollLeft, width: ul.clientWidth, max: ul.scrollWidth - ul.clientWidth }));
}

/** Waits until the row stops moving (‹ › scroll it smoothly). */
async function settled(page: Page) {
  let last = -1;
  for (let i = 0; i < 25; i++) {
    const now = (await scrollOf(page)).left;
    if (now === last) return;
    last = now;
    await page.waitForTimeout(80);
  }
}

/** Whether a tab is wholly inside the row's view (not cut at an edge, not under ‹ ›). */
async function inRow(page: Page, testId: string) {
  return page.getByTestId(testId).evaluate((a) => {
    const row = a.closest('ul')!.getBoundingClientRect();
    const box = a.getBoundingClientRect();
    return box.left >= row.left - 1 && box.right <= row.right + 1;
  });
}

/** The row's own scroll (none when every tab fits), and each tab's box and icon. */
async function rowOf(page: Page) {
  return page.locator('.global-nav > ul').evaluate((ul) => ({
    overflow: ul.scrollWidth - ul.clientWidth,
    navHeight: Math.round(ul.parentElement!.getBoundingClientRect().height),
    tabs: [...ul.querySelectorAll<HTMLElement>(':scope > li:not([hidden]) > a')].map((a) => {
      const box = a.getBoundingClientRect();
      const icon = a.querySelector('svg')!;
      return { top: Math.round(box.top), height: box.height, width: box.width, icon: getComputedStyle(icon).display !== 'none', font: getComputedStyle(a).fontSize };
    }),
  }));
}

for (const [width, icons] of [[1440, true], [1366, true], [1280, true], [1100, true], [1024, false], [920, false]] as const) {
  test(`on a screen ${width}px wide the tabs are on one line, ${icons ? 'with' : 'without'} its icon, one press away`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await start(page);
    await page.goto('/#/all');
    await expect.poll(() => tabRow(page)).toEqual(ALL);
    const nav = page.getByRole('navigation', { name: '機能', exact: true });
    await expect(nav.getByRole('link')).toHaveCount(12);
    // Nothing opens or closes, and there is no second row outside 事務.
    await expect(nav.getByRole('button')).toHaveCount(0);
    await expect(page.locator('.office-nav, .global-subnav, [data-testid="nav-sub"], .nav-group')).toHaveCount(0);
    const row = await rowOf(page);
    expect(row.overflow, 'nothing past the edge').toBeLessThanOrEqual(0);
    // One line: every tab at the same height, and the row as tall as --tabs-h (53px) says.
    expect(new Set(row.tabs.map((t) => t.top)).size).toBe(1);
    expect(row.navHeight).toBe(53);
    for (const tab of row.tabs) {
      expect(tab.height).toBeGreaterThanOrEqual(44);
      expect(tab.icon).toBe(icons);
      expect(tab.font).toBe('16px');
    }
    // 事務 opens お知らせ, and the others are one press from there.
    await page.getByTestId('nav-office').click();
    await expect(page).toHaveURL(/#\/board$/);
    await expect(page.getByTestId('nav-office')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('office-board')).toHaveAttribute('aria-current', 'page');
    await page.getByTestId('office-vault').click();
    await expect(page).toHaveURL(/#\/vault$/);
    await expect(page.getByTestId('nav-office')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('office-vault')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('office-board')).not.toHaveAttribute('aria-current', 'page');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('the tabs stay at the top while the page scrolls, and what sticks under them starts where they end', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await start(page);
  await page.goto('/#/all');
  expect(await page.locator('.global-nav').evaluate((el) => getComputedStyle(el).position)).toBe('sticky');
  const tabsH = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tabs-h').trim());
  expect(tabsH).toBe('53px');
  expect(Math.round((await page.locator('.global-nav').boundingBox())!.height)).toBe(53);
  // A screen's least height leaves out the header (60px with its line), the tabs and the row of 事務 (45px), and nothing else.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/board');
  await expect(page.getByTestId('nav-office')).toHaveAttribute('aria-current', 'page');
  // The board's screen comes as a file of its own (2026-12-18, #315): measured once it is in.
  await expect(page.getByRole('heading', { name: 'お知らせ', exact: true })).toBeVisible();
  expect(await page.locator('.layout').evaluate((el) => parseFloat(getComputedStyle(el).minHeight))).toBe(800 - 60 - 53 - 45);
  expect((await page.locator('.office-nav').boundingBox())!.height).toBe(45);
});

test('by keyboard: the tabs in their order, each opened with Enter, the focus drawn inside the row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/home');
  await page.getByTestId('nav-inbox').focus();
  for (const key of ['line', 'contacts', 'site', 'books', 'rental', 'bot', 'office', 'settings']) {
    await page.keyboard.press('Tab');
    await expect(page.getByTestId(`nav-${key}`)).toBeFocused();
  }
  // The ring sits inside the tab: the row clips what is drawn outside it.
  expect(await page.getByTestId('nav-settings').evaluate((a) => getComputedStyle(a).outlineOffset)).toBe('-3px');
  // Back past Bot, 事務 and 物品貸出 to 会計.
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('nav-books')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/books$/);
  await expect(page.getByTestId('nav-books')).toBeFocused();
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the row scrolls sideways at 14px, and the module shown is brought into view`, async ({ page }) => {
    await page.setViewportSize({ width, height: 760 });
    await start(page);
    await page.goto('/#/all');
    await expect.poll(() => tabRow(page)).toEqual(ALL);
    const row = await rowOf(page);
    expect(row.overflow, 'the row goes on past the edge').toBeGreaterThan(0);
    expect(row.navHeight).toBe(61);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--tabs-h').trim())).toBe('61px');
    for (const tab of row.tabs) {
      expect(tab.height).toBeGreaterThanOrEqual(44);
      expect(tab.width).toBeGreaterThanOrEqual(44);
      expect(tab.icon).toBe(true);
      expect(tab.font).toBe('14px');
    }
    // A label breaks only at its set break (公式|LINE), never inside a word.
    const lines = await page.locator('.global-nav > ul > li > a > span').evaluateAll((els) =>
      els.map((el) => [el.textContent, Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))] as const),
    );
    for (const [label, count] of lines) expect(count, `${label}`).toBeLessThanOrEqual(label === '公式LINE' || label === 'Webサイト' || label === '物品貸出' ? 2 : 1);
    // The page itself never scrolls sideways: only the row does.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // Where the row goes on past an edge, ‹ and › say so and are buttons (2026-12-20): at the start only › moves it,
    // at the end only ‹. Each is large enough to press (44px), beside the row and never over a tab.
    const nav = page.locator('.global-nav');
    const prev = page.getByTestId('nav-scroll-prev');
    const next = page.getByTestId('nav-scroll-next');
    await page.locator('.global-nav > ul').evaluate((ul) => ul.scrollTo({ left: 0 }));
    await expect(nav).toHaveAttribute('data-more-right', '');
    await expect(nav).not.toHaveAttribute('data-more-left', '');
    await expect(prev).toBeVisible();
    await expect(next).toBeVisible();
    await expect(prev).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toHaveAttribute('aria-disabled', 'false');
    await expect(next).toHaveAccessibleName('次の機能を表示');
    for (const b of [prev, next]) {
      const box = (await b.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    expect((await prev.boundingBox())!.x).toBeLessThanOrEqual(1);
    expect(Math.round((await next.boundingBox())!.x + (await next.boundingBox())!.width)).toBeGreaterThanOrEqual(width - 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    // ›: about a screen at a press, the tab cut at the right edge coming to the left edge (B-1: 会計 was past the right
    // edge), until 会計's tab is in the row. Every tab is wholly in the row at one of the presses.
    const start0 = await scrollOf(page);
    await next.click();
    await settled(page);
    expect((await scrollOf(page)).left).toBeGreaterThanOrEqual(Math.min(start0.max, start0.width * 0.5));
    for (let i = 0; i < 5 && !(await inRow(page, 'nav-books')); i++) {
      await next.click();
      await settled(page);
    }
    expect(await inRow(page, 'nav-books')).toBe(true);
    await expect(prev).toHaveAttribute('aria-disabled', 'false');
    const navBox = (await nav.boundingBox())!;
    await page.screenshot({ path: `.tmp/nav-tabs-phone-${width}.png`, clip: { x: 0, y: navBox.y, width, height: navBox.height } });
    // ‹ back to the start.
    for (let i = 0; i < 8 && (await scrollOf(page)).left > 2; i++) {
      await prev.click();
      await settled(page);
    }
    await expect.poll(async () => (await scrollOf(page)).left).toBeLessThanOrEqual(2);
    await expect(prev).toHaveAttribute('aria-disabled', 'true');

    // By keyboard: Enter on › moves the row; at the end it is dimmed and keeps the focus.
    await next.focus();
    for (let i = 0; i < 10 && (await next.getAttribute('aria-disabled')) !== 'true'; i++) {
      await page.keyboard.press('Enter');
      await settled(page);
    }
    await expect(next).toHaveAttribute('aria-disabled', 'true');
    await expect(next).toBeFocused();
    await expect(nav).toHaveAttribute('data-more-left', '');
    await expect(nav).not.toHaveAttribute('data-more-right', '');
    await page.keyboard.press('Enter');
    await expect(next).toBeFocused();
    await page.locator('.global-nav > ul').evaluate((ul) => ul.scrollTo({ left: 0 }));

    // A module past the edge: the tap scrolls it in, and once shown it stays in view, with its neighbour peeking.
    await page.getByTestId('nav-office').click();
    await expect(page).toHaveURL(/#\/board$/);
    await page.reload();
    await expect(page.getByTestId('nav-office')).toHaveAttribute('aria-current', 'page');
    // In the row between ‹ and ›, not under either (2026-12-20).
    await expect.poll(() => inRow(page, 'nav-office')).toBe(true);
    // 会計 opened from 事務: its own tab is brought into the row too.
    await page.getByTestId('nav-books').click();
    await expect(page).toHaveURL(/#\/books/);
    await page.reload();
    await expect(page.getByTestId('nav-books')).toHaveAttribute('aria-current', 'page');
    await expect.poll(() => inRow(page, 'nav-books')).toBe(true);
    expect(await page.evaluate(() => window.scrollX)).toBe(0);
    await page.getByTestId('nav-home').click();
    await expect(page).toHaveURL(/#\/home$/);
  });
}

// 事務 (2026-12-28): the row under the tabs. On a computer everything fits; on a phone it scrolls sideways as the tabs do.
const SCREENS = [
  ['news', 'board/news', 'News'],
  ['candidates', 'board/candidates', 'お知らせの候補'],
  ['print', 'print', '印刷'],
  ['pass', 'pass', '白パス'],
  ['bot', 'logs', 'Bot の依頼'],
  ['updates', 'logs/updates', 'システムの更新'],
  ['ai', 'logs/ai', 'AI の使用量'],
  ['site', 'logs/site', 'Webサイトの閲覧数'],
  ['gchat', 'logs/gchat', 'Google Chat'],
  ['vault', 'vault', 'パスワード帳'],
  ['board', 'board', 'お知らせ'],
] as const;
for (const width of [1440, 1024, 920, 375, 320]) {
  test(`事務 on a screen ${width}px wide: its eleven screens in one row under the tabs, each at its own address`, async ({ page }) => {
    const fits = width >= 1024;
    await page.setViewportSize({ width, height: 800 });
    await start(page);
    // From another screen: the tab, then the row. Nothing else has the row.
    await page.goto('/#/home');
    await expect(page.getByTestId('nav-office')).toBeVisible();
    await expect(page.getByTestId('office-nav')).toHaveCount(0);
    await page.getByTestId('nav-office').click();
    const row = page.getByRole('navigation', { name: '事務の画面' });
    await expect.poll(() => officeRow(page)).toEqual(OFFICE);
    await expect(row.getByRole('button')).toHaveCount(fits ? 0 : 2);
    for (const [key, address, title] of SCREENS) {
      await page.getByTestId(`office-${key}`).click();
      await expect(page).toHaveURL(new RegExp(`#/${address}$`));
      await expect(page).toHaveTitle(`${title}｜医薬祭 委員会アプリ`);
      await expect(row.locator('a[aria-current="page"]')).toHaveAttribute('data-testid', `office-${key}`);
      await expect(page.getByTestId('nav-office')).toHaveAttribute('aria-current', 'page');
      // The screen's own heading says the same name where it has one of its own, and no second row of links follows.
      await expect(page.locator('.board-sections, .logs .bot-sections')).toHaveCount(0);
      // The one shown is in the row's view, clear of ‹ and ›.
      const seen = await row.evaluate((nav) => {
        const ul = nav.querySelector('ul')!.getBoundingClientRect();
        const a = nav.querySelector('a[aria-current="page"]')!.getBoundingClientRect();
        return a.left >= ul.left - 1 && a.right <= ul.right + 1;
      });
      expect(seen, `${key} in view`).toBe(true);
      const boxes = await row.locator('a').evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).map((b) => ({ top: b.top, left: b.left, right: b.right, height: b.height, width: b.width })));
      expect(new Set(boxes.map((b) => b.top)).size, 'one line').toBe(1);
      for (const b of boxes) {
        expect(b.height).toBeGreaterThanOrEqual(44);
        expect(b.width).toBeGreaterThanOrEqual(44);
        if (fits) expect(b.right).toBeLessThanOrEqual(width);
      }
      expect((await row.boundingBox())!.height).toBe(45);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    }
    // The tab again, from any of them: お知らせ. Back returns to the one before.
    await page.getByTestId('office-updates').click();
    await page.getByTestId('nav-office').click();
    await expect(page).toHaveURL(/#\/board$/);
    await page.goBack();
    await expect(page).toHaveURL(/#\/logs\/updates$/);
    // An address opened as it is (a link in a message): marked in both rows.
    await page.goto('/#/logs/gchat?space=demo-space-board');
    await expect(page.getByTestId('office-gchat')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('nav-office')).toHaveAttribute('aria-current', 'page');
  });
}

test('事務 on a phone: › shows more of the row, up to its end', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 760 });
  await start(page);
  await page.goto('/#/board');
  await expect.poll(() => officeRow(page)).toEqual(OFFICE);
  const [prev, next] = [page.getByTestId('office-scroll-prev'), page.getByTestId('office-scroll-next')];
  await expect(prev).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('office-vault')).not.toBeInViewport();
  for (let i = 0; i < 5 && (await next.getAttribute('aria-disabled')) !== 'true'; i++) {
    await next.click();
    await page.waitForTimeout(500);
  }
  await expect(next).toHaveAttribute('aria-disabled', 'true');
  await expect(page.getByTestId('office-vault')).toBeInViewport({ ratio: 0.99 });
  await expect(page).toHaveURL(/#\/board$/);
});

test('事務: the screens not everyone has come together, last, once the server has answered about all of them', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await start(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route('**/api/archives/meta', async (route) => {
    await held;
    await route.fulfill({ json: { imported: true, canRead: true, canManage: false, period: null } });
  });
  await page.goto('/#/board');
  await expect(page.getByTestId('bulletin-list-current')).toBeVisible();
  await page.waitForTimeout(500);
  expect(await officeRow(page)).toEqual(OFFICE.slice(0, 8));
  const at = () => page.locator('.office-nav a').evaluateAll((els) => els.slice(0, 8).map((el) => el.getBoundingClientRect().left));
  const before = await at();
  answer();
  await expect.poll(() => officeRow(page)).toEqual(OFFICE);
  expect(await at(), 'none of the others moved').toEqual(before);
});

test('事務: another person in the same tab gets their own row', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 800 });
  await start(page);
  // The chat logs are for the first person alone; the second one's answer is slow, and nothing of the first is shown.
  let mine = true;
  await page.route('**/api/archives/meta', async (route) => {
    const canRead = mine;
    if (!canRead) await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.fulfill({ json: { imported: true, canRead, canManage: false, period: null } });
  });
  await page.goto('/#/logs/updates');
  await expect(page.getByTestId('office-gchat')).toBeVisible();
  mine = false;
  await page.getByRole('button', { name: '見る人を切り替える' }).click();
  await expect(page.getByTestId('current-user')).toHaveCount(0);
  await page.locator('button[data-persona="u-editor-c"]').click();
  await expect(page.getByTestId('current-user')).toBeVisible();
  await page.getByTestId('nav-office').click();
  await expect(page.getByTestId('office-updates')).toBeVisible();
  await expect(page.getByTestId('office-gchat')).toHaveCount(0);
  await expect(page.getByTestId('office-vault')).toBeVisible();
  await expect(page.getByTestId('office-gchat')).toHaveCount(0);
});

test('事務 by keyboard: after the tabs, in its order, with the focus drawn inside the row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/board');
  await expect(page.getByTestId('office-vault')).toBeVisible();
  await page.getByTestId('nav-settings').focus();
  for (const key of ['board', 'candidates', 'news', 'print', 'pass', 'bot', 'updates', 'ai', 'site', 'gchat', 'vault']) {
    await page.keyboard.press('Tab');
    await expect(page.getByTestId(`office-${key}`)).toBeFocused();
  }
  expect(await page.getByTestId('office-vault').evaluate((a) => getComputedStyle(a).outlineOffset)).toBe('-3px');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/logs\/gchat$/);
  await expect(page.getByTestId('office-gchat')).toBeFocused();
});

test('rental stopped and no password book: their links go and the rest keep their order', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await resetSample(page);
  await page.route('**/api/vault/meta', (route) => route.fulfill({ json: { enabled: true, canOpen: false, canAdminister: false, revealMinutes: 10, freshUntil: null } }));
  await page.route('**/api/rental/me', (route) => route.fulfill({ json: { enabled: false, permissions: [] } }));
  await loginAs(page, 'u-editor-a');
  await page.goto('/#/home');
  await expect.poll(() => tabRow(page)).toEqual(['ホーム', 'タスク', 'カレンダー', 'メール', '公式LINE', '連絡先', '会計', 'Bot', '事務', '設定']);
  await expect(page.getByTestId('nav-rental')).toHaveCount(0);
  await page.getByTestId('nav-office').click();
  // The demo's member reads no chat logs either.
  await expect.poll(() => officeRow(page)).toEqual(OFFICE.filter((label) => label !== 'パスワード帳' && label !== 'Google Chat'));
});

// The rental screens are plain HTML with their own CSS and nav.js. This test server does not serve them, so the
// files are answered as they are at an address of the same origin, without the rental screen's own script.
async function rentalScreen(page: Page): Promise<Page> {
  const html = readFileSync('src/rental-web/index.html', 'utf8')
    .replace('<link rel="stylesheet" href="/rental/styles.css">', `<style>${readFileSync('src/rental-web/styles.css', 'utf8')}</style>`)
    .replace('<link rel="stylesheet" href="/rental/dayof.css">', '')
    .replace('<link rel="manifest" href="/rental/manifest.webmanifest">', '')
    .replace('<script src="/rental/nav.js" defer></script>', '')
    .replace('<script src="/rental/app.js" defer></script>', '')
    .replace('<script src="/rental/dayof.js" defer></script>', '')
    .replace('</body>', `<script>${readFileSync('src/rental-web/nav.js', 'utf8')}</script></body>`);
  const rental = await page.context().newPage();
  await rental.route('**/rental-screen-as-files', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
  await rental.goto('/rental-screen-as-files');
  return rental;
}

test('the rental screen: the same row of tabs, its own marked, and on a phone its tab brought into view', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await start(page);
  await page.goto('/#/home');
  const rental = await rentalScreen(page);
  await rental.setViewportSize({ width: 1280, height: 800 });
  // Webサイト waits for the server's word (app.js, not loaded here).
  const shown = ALL.filter((label) => label !== 'Webサイト');
  expect(await tabRow(rental)).toEqual(shown);
  const nav = rental.getByRole('navigation', { name: '機能' });
  await expect(nav.getByRole('link')).toHaveText(shown);
  await expect(rental.locator('.global-nav a[aria-current="page"]')).toHaveText('物品貸出');
  let row = await rowOf(rental);
  expect(row.overflow).toBeLessThanOrEqual(0);
  expect(new Set(row.tabs.map((t) => t.top)).size).toBe(1);
  // With the one the server may add, still one line.
  await rental.evaluate(() => document.querySelectorAll('[data-site-tab]').forEach((li) => li.removeAttribute('hidden')));
  row = await rowOf(rental);
  expect(row.tabs).toHaveLength(12);
  expect(row.overflow).toBeLessThanOrEqual(0);
  expect(new Set(row.tabs.map((t) => t.top)).size).toBe(1);
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1280);

  // A phone: the row scrolls sideways, and nav.js brings this screen's tab (9th of 12) into view.
  await rental.setViewportSize({ width: 375, height: 760 });
  await rental.reload();
  await rental.evaluate(() => document.querySelectorAll('[data-site-tab]').forEach((li) => li.removeAttribute('hidden')));
  row = await rowOf(rental);
  expect(row.overflow).toBeGreaterThan(0);
  for (const tab of row.tabs) expect(tab.font).toBe('14px');
  await expect.poll(async () => {
    const box = (await rental.locator('.global-nav a[aria-current="page"]').boundingBox())!;
    return box.x >= 0 && box.x + box.width <= 375 - 20;
  }).toBe(true);
  expect(await rental.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  // The row goes on past an edge there too: ‹ and › are buttons (nav.js makes them), as on the common screens.
  expect(await rental.locator('.global-nav').evaluate((el) => el.hasAttribute('data-more-left') || el.hasAttribute('data-more-right'))).toBe(true);
  const rprev = rental.getByTestId('nav-scroll-prev');
  const rnext = rental.getByTestId('nav-scroll-next');
  await expect(rprev).toBeVisible();
  await expect(rnext).toBeVisible();
  for (const b of [rprev, rnext]) expect((await b.boundingBox())!.width).toBeGreaterThanOrEqual(44);
  expect(await rental.locator('.global-nav a[aria-current="page"]').evaluate((a) => {
    const row = a.closest('ul')!.getBoundingClientRect();
    const box = a.getBoundingClientRect();
    return box.left >= row.left - 1 && box.right <= row.right + 1;
  })).toBe(true);
  await rental.locator('.global-nav > ul').evaluate((ul) => ul.scrollTo({ left: 0 }));
  await expect(rprev).toHaveAttribute('aria-disabled', 'true');
  const before = await scrollOf(rental);
  await rnext.click();
  await settled(rental);
  expect((await scrollOf(rental)).left).toBeGreaterThanOrEqual(Math.min(before.max, before.width * 0.5));
  await expect(rprev).toHaveAttribute('aria-disabled', 'false');
  // Back on a wide screen every tab fits again: no buttons.
  await rental.setViewportSize({ width: 1280, height: 800 });
  await expect(rnext).toBeHidden();
  await expect(rental.getByRole('navigation', { name: '機能' }).getByRole('button')).toHaveCount(0);
  await rental.close();
});
