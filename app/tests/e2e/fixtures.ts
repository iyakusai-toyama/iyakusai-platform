import { test as base, expect, type APIRequestContext, type Page } from '@playwright/test';
import { WorkerServers, type ServerKind } from './servers.js';

// Every browser test records all requests and aborts anything that is not the
// local demo server, then asserts that no such request was even attempted.
//
// The servers (2026-12-11, servers.ts): each worker starts its own on free ports. A test's baseURL is its worker's
// server of the kind it asks for with test.use({ server }) — 'demo' unless it says otherwise ('ledger' for 版 '2' of
// the books, 'account', 'proxy'); null keeps the baseURL given with it. In beforeAll and afterAll, where there is no
// baseURL, `servers.url(kind)` gives the same server.
export const test = base.extend<{ external: string[]; dialogs: string[]; server: ServerKind | null }, { servers: WorkerServers }>({
  server: ['demo', { option: true }],
  servers: [
    // Playwright reads the fixtures a fixture needs from its first parameter: none here.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, workerInfo) => {
      const servers = new WorkerServers(workerInfo.parallelIndex);
      await use(servers);
      await servers.stop();
    },
    { scope: 'worker', timeout: 120_000 },
  ],
  baseURL: async ({ baseURL, server, servers }, use) => {
    await use(server ? await servers.url(server) : baseURL);
  },
  external: [async ({ context }, use) => {
    const external: string[] = [];
    const isLocal = (url: string) => {
      const u = new URL(url);
      // chrome: and chrome-extension: are the browser's own PDF viewer (印刷, print.spec.ts), not the network.
      return u.protocol === 'data:' || u.protocol === 'about:' || u.protocol === 'blob:' || u.protocol === 'chrome:' || u.protocol === 'chrome-extension:' || u.hostname === '127.0.0.1';
    };
    context.on('request', (req) => {
      if (!isLocal(req.url())) external.push(req.url());
    });
    await context.route('**/*', (route) => (isLocal(route.request().url()) ? route.continue() : route.abort()));
    await use(external);
    expect(external, 'no automatic external network requests').toEqual([]);
  }, { auto: true }],
  dialogs: [async ({ page }, use) => {
    const dialogs: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss();
    });
    await use(dialogs);
    expect(dialogs, 'no script-triggered dialogs').toEqual([]);
  }, { auto: true }],
});

export { expect };

/**
 * Opens a module from the tabs (src/client/navLayout.ts). The screens of its OFFICE_LAYOUT are inside 事務 (2026-12-28): the tab,
 * then the row under it. On a narrow screen the tabs scroll sideways, and the click brings the tab into view first.
 */
export async function openTab(page: Page, key: string): Promise<void> {
  const inOffice = ['board', 'news', 'print', 'pass', 'updates', 'ai', 'gchat', 'vault'].includes(key);
  await page.getByTestId(inOffice ? 'nav-office' : `nav-${key}`).click();
  if (inOffice) await page.getByTestId(`office-${key}`).click();
}

/**
 * Opens a section inside 会計. On narrow screens (or when the left sidenav is collapsed), opens the menu drawer first.
 */
export async function openBooksSection(page: Page, key: string): Promise<void> {
  const link = page.getByTestId(`books-section-${key}`);
  const opener = page.getByTestId('books-mobile-menu-open');
  await expect(link.or(opener)).toBeVisible();
  if (!(await link.isVisible())) {
    await opener.click();
  }
  await link.click();
}

/** The row of tabs as shown: each tab's name. */
export async function tabRow(page: Page): Promise<string[]> {
  return page.locator('.global-nav > ul > li').evaluateAll((items) =>
    items
      .filter((li) => !(li as HTMLElement).hidden)
      .map((li) => {
        const label = li.querySelector(':scope > a > span');
        return label ? [...label.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join('') : '';
      }),
  );
}

// Reset and fault injection are demo-administrator controls, so fixtures perform
// them as the administrator before the test switches to its intended persona.
export async function resetSample(page: Page): Promise<void> {
  await page.context().clearCookies();
  expect((await page.request.post('/api/session', { data: { userId: 'u-admin' } })).ok()).toBe(true);
  expect((await page.request.post('/api/demo/reset')).ok()).toBe(true);
  await page.context().clearCookies();
}

/** Arms demo faults from a separate administrator API session, leaving the browser persona unchanged. */
export async function injectFaults(admin: APIRequestContext, faults: Partial<{ failNextRequests: number; delayNextRequests: number; delayMs: number }>): Promise<void> {
  expect((await admin.post('/api/session', { data: { userId: 'u-admin' } })).ok()).toBe(true);
  const current = await (await admin.get('/api/demo/faults')).json();
  expect((await admin.put('/api/demo/faults', { data: { ...current, ...faults } })).ok()).toBe(true);
}

/** Enters the demo as someone, at the mail. The first screen itself opens home; demo-entrance.spec.ts tries it. */
export async function loginAs(page: Page, personaId: string): Promise<void> {
  await page.context().clearCookies();
  await page.goto('about:blank'); // force a full reload even if only the hash would change
  expect((await page.request.post('/api/session', { data: { userId: personaId } })).ok()).toBe(true);
  await page.goto('/#/all');
  await expect(page.getByTestId('demo-auth-banner')).toContainText('架空の見本');
  await expect(page.getByTestId('current-user')).toBeVisible();
}

export function threadButton(page: Page, subject: string) {
  return page.locator('button.thread', { has: page.locator('.subject', { hasText: subject }) });
}

export async function openThread(page: Page, subject: string) {
  await threadButton(page, subject).first().click();
  await expect(page.locator('.thread-title')).toContainText(subject);
}

export async function threadIdOf(page: Page, subject: string): Promise<string> {
  const id = await threadButton(page, subject).first().getAttribute('data-thread-id');
  if (!id) throw new Error(`thread not found: ${subject}`);
  return id;
}
