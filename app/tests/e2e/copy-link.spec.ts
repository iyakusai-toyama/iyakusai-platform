import type { Page } from '@playwright/test';
import { expect, loginAs, openTab, openThread, resetSample, test } from './fixtures.js';

// リンクをコピー (2027-01-01): the address of what is open, to paste in Discord. Each test follows what was copied, as
// the person who reads the message would.

const copied = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

async function copyLink(page: Page): Promise<string> {
  const button = page.getByTestId('copy-link');
  await expect(button).toHaveText('リンクをコピー');
  await button.click();
  await expect(button).toHaveText('コピーしました');
  return copied(page);
}

test.describe('mail and the official LINE', () => {
  test.beforeEach(async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await resetSample(page);
  });

  test('the link of a mail opens the same thread for someone who may read it, and nothing for someone who may not', async ({ page, baseURL }) => {
    await loginAs(page, 'u-editor-a');
    const subject = (await page.locator('button.thread .subject').first().innerText()).trim();
    await openThread(page, subject);
    const link = await copyLink(page);
    // Only the address: the subject is not copied with it.
    expect(link).toMatch(new RegExp(`^${baseURL}/#/all\\?thread=th_[0-9a-f]{16}$`));
    // It says so for a moment, then can be pressed again.
    await expect(page.getByTestId('copy-link')).toHaveText('リンクをコピー', { timeout: 6_000 });

    await page.goto('about:blank');
    await page.goto(link);
    await expect(page.locator('.thread-title')).toHaveText(subject);

    // The demo administrator manages the grants and reads no mail.
    await loginAs(page, 'u-admin');
    await page.goto('about:blank');
    await page.goto(link);
    await expect(page.locator('.thread-title')).toHaveCount(0);
    await expect(page.getByText(subject)).toHaveCount(0);
  });

  test('the link of a LINE conversation opens that conversation', async ({ page, baseURL }) => {
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'line');
    const row = page.locator('button.thread[data-conversation-id]').first();
    const id = await row.getAttribute('data-conversation-id');
    const name = (await row.locator('.subject').innerText()).trim();
    await row.click();
    const link = await copyLink(page);
    expect(link.startsWith(`${baseURL}/#/line/`)).toBe(true);
    expect(link.endsWith(`?conv=${id}`)).toBe(true);

    await page.goto('about:blank');
    await page.goto(link);
    await expect(page.locator('.thread-title')).toContainText(name);
  });

  test('where the browser does not copy, the address is there to copy by hand', async ({ page, baseURL }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: () => Promise.reject(new Error('refused')) } });
    });
    await page.setViewportSize({ width: 375, height: 740 });
    await loginAs(page, 'u-editor-a');
    await page.locator('button.thread').first().click();
    await page.getByTestId('copy-link').click();
    await expect(page.getByRole('alert')).toContainText('コピーできませんでした');
    const field = page.getByTestId('copy-link-by-hand');
    await expect(field).toHaveValue(new RegExp(`^${baseURL}/#/all\\?thread=`));
    // Touching it selects the whole address.
    await field.click();
    expect(await field.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0))).toBe(await field.inputValue());
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
});

test('followed while signed out, the link still opens its mail after signing in', async ({ page }) => {
  let signed = false;
  const signedOut = { demoAuthentication: false, authMode: 'discord', user: null, account: null, degraded: false, passwordPolicy: { minLength: 12, maxLength: 128 }, sessionDays: 14, emailLogin: false };
  const signedIn = {
    ...signedOut,
    user: { id: 'iy-00000002', displayName: '合成 太郎', roleLabel: '企画部', canManageAccess: false },
    account: { initialLoginId: 'iy-00000002', studentId: '21110002', temporaryStaff: false, departments: ['企画部'], signIn: { previousLoginAt: null, failedSince: 0 }, loginEmail: null },
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/session') return route.fulfill({ json: signed ? signedIn : signedOut });
    if (path === '/api/auth/login') {
      signed = true;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ status: 404, json: { error: 'not_found', message: 'API が見つかりません。' } });
  });
  await page.goto('/#/all?thread=th_0123456789abcdef');
  await page.getByLabel('学籍番号', { exact: true }).fill('21110002');
  await page.getByLabel('パスワード', { exact: true }).fill('synthetic passphrase');
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await expect(page.getByTestId('discord-login')).toHaveCount(0);
  await expect(page.getByTestId('nav-inbox')).toHaveAttribute('aria-current', 'page');
  expect(new URL(page.url()).hash).toBe('#/all?thread=th_0123456789abcdef');
});

test.describe('the other records', () => {
  // The demo's full data: organizations, decisions, notices and the rest are there.
  test.use({ server: 'bank' });

  test.beforeEach(async ({ context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  });

  const SCREENS: [name: string, hash: string, row: string, title: string][] = [
    ['a mail that waits for an approval', '#/all?approval=list', '[data-testid="approval-row"]', '[data-testid="approval-detail"] .thread-title'],
    ['a task', '#/tasks', 'button.task-list-item', '[data-testid="task-detail"] .thread-title'],
    ['a decision', '#/decisions', 'a[href*="decisions?d="]', '[data-testid="decision-detail"] .thread-title'],
    ['a notice', '#/board', '[data-testid="bulletin-row"]', '[data-testid="bulletin-detail"] .thread-title'],
    ['a contact', '#/contacts', '[data-testid="contact-row"], .contact-rows .row-open', '#contact-title'],
    ['an organization', '#/contacts?section=organizations', '.orgs-row button', '.orgs-detail h2'],
    ['the minutes of a meeting', '#/bot/minutes', '[data-testid="minutes-row"]', '[data-testid="minutes-detail"] .pane-title'],
    ['a space of the past chats', '#/logs/gchat', '.gchat-space-list a', '#gchat-space-title'],
  ];
  for (const [name, hash, row, title] of SCREENS) {
    test(`the link of ${name} opens it`, async ({ page }) => {
      await loginAs(page, 'u-full');
      await page.goto(`/${hash}`);
      await page.locator(row).first().click();
      const link = await copyLink(page);
      const text = await page.locator(title).innerText();
      await page.goto('about:blank');
      await page.goto(link);
      await expect(page.locator(title)).toHaveText(text, { useInnerText: true });
    });
  }

  test('a chat opened at a message from the search is copied with that message', async ({ page }) => {
    await loginAs(page, 'u-full');
    await page.goto('/#/logs/gchat?space=demo-space-all&at=2');
    await expect(page.locator('.gchat-highlight')).toHaveAttribute('data-seq', '2');
    expect(await copyLink(page)).toMatch(/#\/logs\/gchat\?space=demo-space-all&at=2$/);
  });

  test('an organization’s link followed in the same tab, and going back to it from its contact, open it', async ({ page }) => {
    await loginAs(page, 'u-full');
    await page.goto('/#/contacts?section=organizations');
    await page.locator('.orgs-row button').first().click();
    const heading = page.locator('.orgs-detail h2');
    await expect(heading).toBeVisible();
    const name = await heading.innerText();
    const link = await copyLink(page);
    // The people of the same tab are shown, then the link is pasted in the address bar.
    await page.getByRole('group', { name: '連絡先の種類' }).getByRole('button', { name: '連絡先' }).click();
    await expect(heading).toHaveCount(0);
    await page.goto(link);
    await expect(heading).toHaveText(name);
    // Over to a contact by its address and back.
    await page.evaluate(() => {
      window.location.hash = '#/contacts?c=ct_0123456789abcdef';
    });
    await expect(heading).toHaveCount(0);
    await page.goBack();
    await expect(heading).toHaveText(name);
  });
});
