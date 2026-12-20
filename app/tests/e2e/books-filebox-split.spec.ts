import type { APIRequestContext, Page } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { expect, loginAs, openTab, resetSample, test } from './fixtures.js';

// ページで分ける (2026-12-14): a scan of three receipts in one PDF, put in from the screen; the screen names it, the
// pages are shown small, the second receipt's card slip is kept with it, and the PDF is cut into two files that open
// in page order. The books stay in the e2e data folder between runs, so each run makes files of its own. Synthetic
// words only.

const RUN = Date.now().toString(36);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

/** The part on, and 証憑を入れる for 編集担当C, given by the permission administrator. */
async function switchOn(ctx: APIRequestContext, admin: APIRequestContext) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (!f.features.find((x: { key: string; enabled: boolean }) => x.key === 'filebox')?.enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'filebox', enabled: true } })).ok()).toBe(true);
  }
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId: 'u-editor-c', permission: 'accounting.filebox', on: true } })).ok()).toBe(true);
}

/** Three pages of large words, as a scan of three papers would be (a receipt, another, its card slip). */
async function scanOfThree(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const [i, words] of [['RECEIPT A', 'Synthetic Shop A', '1,100 JPY'], ['RECEIPT B', 'Synthetic Shop B', '2,200 JPY'], ['CARD SLIP B', 'Synthetic Shop B', '2,200 JPY']].entries()) {
    const page = doc.addPage([300, 520]);
    words.forEach((w, k) => page.drawText(w, { x: 30, y: 460 - k * 50, size: 30 - k * 4, font }));
    page.drawRectangle({ x: 30, y: 60, width: 240, height: 120 - i * 20, borderWidth: 3 });
  }
  return Buffer.from(await doc.save());
}

async function openFilebox(page: Page) {
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  await page.getByTestId('books-section-filebox').click();
  await expect(page.getByTestId('filebox')).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('証憑: a PDF of several receipts is named when put in, cut by its pages (two kept together), and the files open in page order', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, 'u-editor-c');
  await switchOn(api, await as(playwright, baseURL!, 'u-admin'));
  await openFilebox(page);

  // Put the scan in: the screen says it has 3 pages and offers to open it.
  const name = `スキャン_${RUN}.pdf`;
  await page.getByTestId('filebox-input').setInputFiles({ name, mimeType: 'application/pdf', buffer: await scanOfThree() });
  const many = page.getByTestId('filebox-many-pages');
  await expect(many).toContainText('複数ページの PDF があります');
  await expect(page.getByTestId('filebox-card').first()).toContainText('PDF・3 ページ');
  await many.getByRole('button', { name: new RegExp(`${name}・3 ページ`) }).click();

  // Opened: 3 pages, ページで分ける.
  const detail = page.getByTestId('filebox-detail');
  const no = (await detail.locator('#filebox-detail-title').innerText()).match(/No\.(\d+)/)![1]!;
  await expect(page.getByTestId('filebox-split-offer')).toContainText('3 ページの PDF です。');
  await page.getByTestId('filebox-split-open').click();
  const split = page.getByTestId('filebox-split');
  await expect(split.getByTestId('filebox-split-page')).toHaveCount(3);
  // Every page drawn on this device (pdf.js, under the app's CSP).
  for (const n of [1, 2, 3]) await expect(split.getByRole('img', { name: `${n} ページ目` })).toBeVisible();
  // By default a file a page; page 3 (the card slip) kept with page 2.
  await expect(page.getByTestId('filebox-split-summary')).toHaveText('3 件の証憑に分けます：1 ページ／2 ページ／3 ページ');
  await page.getByTestId('filebox-split-join-3').check();
  await expect(page.getByTestId('filebox-split-summary')).toHaveText('2 件の証憑に分けます：1 ページ／2〜3 ページ');
  await expect(page.getByTestId('filebox-split-page').nth(2)).toContainText('2 件目');
  await page.getByTestId('filebox-split-submit').click();

  // The first page's file opens, saying what was done and where it came from; › goes to pages 2–3.
  // The result line only: the next 証憑 opened after it may show its own status (科目を読み込み中…) at the same time.
  await expect(detail.getByRole('status').filter({ hasText: '分けました' })).toContainText(`No.${no} を 2 件に分けました`);
  await expect(page.getByTestId('filebox-split-from')).toContainText(`No.${no} の PDF の 1 ページから作った証憑です。`);
  await expect(page.getByTestId('filebox-split-offer')).toHaveCount(0);
  await page.getByTestId('filebox-next').click();
  await expect(page.getByTestId('filebox-split-from')).toContainText(`No.${no} の PDF の 2〜3 ページから作った証憑です。`);

  // The PDF it came from: 対象外, its files named, and no way back as a whole.
  await page.getByTestId('filebox-split-from').getByRole('button', { name: `元の PDF（No.${no}）を開く` }).click();
  const into = page.getByTestId('filebox-split-into');
  await expect(into).toContainText('ページで 2 件に分けたため');
  await expect(into.getByRole('button')).toHaveCount(2);
  await expect(page.getByTestId('filebox-restore')).toHaveCount(0);

  // Back on the list: the files read in page order, and the message no longer names the PDF that was cut.
  await page.getByTestId('filebox-back').click();
  await expect(page.getByTestId('filebox-many-pages')).toHaveCount(0);
  await page.getByTestId('filebox-filter-open').click();
  await expect(page.getByTestId('filebox-card').nth(0)).toContainText(`No.${no} の 1 ページ`);
  await expect(page.getByTestId('filebox-card').nth(1)).toContainText(`No.${no} の 2〜3 ページ`);

  // On the server: two open files of 1 and 2 pages, the scan set aside.
  const all = (await (await api.get('/api/books/filebox?state=all')).json()).items as { no: number; state: string; pages: number | null; splitFrom: { no: number } | null }[];
  const made = all.filter((i) => i.splitFrom?.no === Number(no));
  expect(made.map((i) => [i.state, i.pages])).toEqual([
    ['open', 1],
    ['open', 2],
  ]);
  expect(all.find((i) => i.no === Number(no))?.state).toBe('ignored');
});

test('証憑: ページで分ける fits a phone’s width', async ({ page, playwright, baseURL }) => {
  const api = await as(playwright, baseURL!, 'u-editor-c');
  await switchOn(api, await as(playwright, baseURL!, 'u-admin'));
  const item = (await (await api.post('/api/books/filebox', { multipart: { file: { name: `スキャン_${RUN}_phone.pdf`, mimeType: 'application/pdf', buffer: await scanOfThree() } } })).json()).item;
  expect(item).toMatchObject({ pages: 3, canSplit: true });
  await page.setViewportSize({ width: 375, height: 800 });
  await openFilebox(page);
  await page.getByTestId('filebox-card').filter({ hasText: 'PDF・3 ページ' }).first().click();
  await page.getByTestId('filebox-split-open').click();
  await expect(page.getByRole('img', { name: '3 ページ目' })).toBeVisible();
  // No sideways scroll; the boxes to keep pages together are big enough for a finger.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const box = await page.getByTestId('filebox-split-join-2').locator('xpath=..').boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  await page.getByRole('button', { name: 'キャンセル' }).click();
  await expect(page.getByTestId('filebox-split-offer')).toBeVisible();
});
