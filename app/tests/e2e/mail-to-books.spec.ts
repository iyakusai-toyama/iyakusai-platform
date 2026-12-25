import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// 会計に渡す on a mail's attachment (2026-12-26, 会計とUIの見直し §5): a PDF that came by mail goes into 証憑 in one press.
// The synthetic demo with its full data, whose mail of a printer carries a PDF and a CSV; 証憑 is switched on for this file.

test.use({ server: 'bank' });

const FULL = 'u-full';
const READER = 'u-editor-a';
const SUBJECT = 'パンフレット印刷代のご請求';

async function switchBox(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, enabled: boolean) {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: FULL } })).ok()).toBe(true);
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'filebox')?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'filebox', enabled } })).ok()).toBe(true);
  }
  await ctx.dispose();
}
test.beforeAll(async ({ playwright, servers }) => switchBox(playwright, await servers.url('bank'), true));
test.afterAll(async ({ playwright, servers }) => switchBox(playwright, await servers.url('bank'), false));

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

async function openMail(page: Page) {
  const threadId = await page.evaluate(async (subject) => ((await (await fetch('/api/threads?pageSize=100')).json()).items as { threadId: string; subject: string }[]).find((t) => t.subject === subject)!.threadId, SUBJECT);
  await page.goto(`/#/inbox?thread=${threadId}`);
  const part = page.locator('.attachments').first();
  await expect(part.getByRole('link', { name: 'seikyusho-insatsu.pdf' })).toBeVisible();
  return part;
}

test('a failure is said beside the file and the button stays; then one press hands it over, and 証憑 has it with the mail in its memo', async ({ page }) => {
  await loginAs(page, FULL);
  const part = await openMail(page);
  const button = part.getByRole('button', { name: 'seikyusho-insatsu.pdf を会計に渡す' });
  // Only the PDF: a CSV is not a receipt.
  await expect(button).toBeVisible();
  await expect(part.getByTestId('attachment-to-books')).toHaveCount(1);

  let broken = true;
  await page.route('**/api/receipts/*/filebox', (route) => (broken && route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: 'internal', message: '合成のエラー' } }) : route.fallback()));
  await button.click();
  await expect(part.getByRole('alert')).toContainText('会計に渡せませんでした：合成のエラー');
  broken = false;
  await button.click();
  await expect(part.getByRole('alert')).toHaveCount(0);
  await expect(part.getByTestId('attachment-sent')).toContainText(/会計に渡しました（証憑 No\.\d+）/);
  await expect(button).toHaveCount(0);
  const no = (await part.getByTestId('attachment-sent').innerText()).match(/No\.\d+/)![0];

  await part.getByRole('link', { name: '証憑を開く' }).click();
  await expect(page).toHaveURL(/#\/books\/filebox$/);
  await expect(page.locator('main')).toContainText(no);
  await expect(page.locator('main')).toContainText(`メール「${SUBJECT}」`);
});

test('another reader of the mail sees who handed it over, without a button; on a phone nothing scrolls sideways', async ({ page }) => {
  await loginAs(page, FULL);
  let part = await openMail(page);
  const button = part.getByTestId('attachment-to-books');
  await expect(button.or(part.getByTestId('attachment-sent'))).toBeVisible();
  if (await button.count()) await button.click();
  await expect(part.getByTestId('attachment-sent')).toBeVisible();

  await page.setViewportSize({ width: 375, height: 780 });
  await loginAs(page, READER);
  part = await openMail(page);
  await expect(part.getByTestId('attachment-sent')).toContainText('会計に渡し済み（証憑 No.');
  await expect(part.getByTestId('attachment-to-books')).toHaveCount(0);
  await expect(part.getByRole('link', { name: '証憑を開く' })).toHaveCount(0);
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content).toBeLessThanOrEqual(size.viewport);
});
