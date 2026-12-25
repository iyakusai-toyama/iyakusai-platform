import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, resetSample, test } from './fixtures.js';

// 会計 on the app's home (2026-12-26, 会計とUIの見直し §5): 会計課 sees what waits in 会計 and goes to its screen, a member
// how their own 立替 stand; and the address in a notice of a 立替 opens that one claim. The single-entry book (版 '2', as in
// production) of the synthetic demo; the numbers are compared with what the server says, as other files use its books too.

test.use({ server: 'ledger' });

const MEMBER = 'u-noaccess-d';
const TREASURER = 'u-editor-c';
const RUN = Date.now().toString(36);
const YEAR = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 4);

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

type Playwright = { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } };
async function as<T>(playwright: Playwright, baseURL: string, userId: string, work: (ctx: APIRequestContext) => Promise<T>): Promise<T> {
  const ctx = await playwright.request.newContext({ baseURL });
  try {
    expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
    return await work(ctx);
  } finally {
    await ctx.dispose();
  }
}

/** Two claims of the member, the first sent back by 会計課. */
async function twoClaims(playwright: Playwright, baseURL: string, tag: string) {
  const file = (n: number) => ({ clientToken: `synthetic-e2e-home-${RUN}-${tag}-${n}`, claim: { spentOn: `${YEAR}-01-05`, amountYen: 1_000 + n, payee: '合成文具店', purpose: `合成の用途${n} ${tag}`, department: '', accountId: null, preapproval: '' } });
  const [back, waiting] = await as(playwright, baseURL, MEMBER, async (ctx) => {
    const made = [];
    for (const n of [1, 2]) {
      const res = await ctx.post('/api/books/claims', { data: file(n) });
      expect(res.status(), await res.text()).toBe(201);
      made.push((await res.json()).claim as { id: string; version: number; purpose: string });
    }
    return made;
  });
  await as(playwright, baseURL, TREASURER, async (ctx) => {
    expect((await ctx.post(`/api/books/claims/${back!.id}/reject`, { data: { expectedVersion: back!.version, note: '合成の理由：日付が読めません' } })).status()).toBe(200);
  });
  return { back: back!, waiting: waiting! };
}

const homeOf = (page: Page) => page.evaluate(async () => (await fetch('/api/home/books')).json()) as Promise<{ waiting: { section: string; n: number }[]; claims: Record<'submitted' | 'approved' | 'rejected', number> }>;

async function noSidewaysScroll(page: Page) {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
}

test('会計課 sees what waits in 会計 by its screens, and a line opens the screen', async ({ page, playwright, baseURL }) => {
  await twoClaims(playwright, baseURL!, 'a');
  await loginAs(page, TREASURER);
  await page.goto('/#/home');
  const card = page.getByTestId('home-books');
  await expect(card.getByRole('heading', { name: '会計', exact: true })).toBeVisible();
  const { waiting } = await homeOf(page);
  expect(waiting.map((w) => w.section)).toContain('claims-review');
  for (const w of waiting) await expect(card.getByTestId(`home-books-${w.section}`)).toContainText(`${w.n} 件`);
  await expect(page.getByTestId('attention-books')).toContainText(String(waiting.reduce((n, w) => n + w.n, 0)));
  await page.getByTestId('attention-books').click();
  await expect(card).toBeInViewport();
  await card.getByTestId('home-books-claims-review').click();
  await expect(page).toHaveURL(/#\/books\/claims-review$/);
  await expect(page.getByRole('heading', { name: '立替の確認・返金' }).first()).toBeVisible();
});

test('a member sees how their own 立替 stand, on a phone too, and no work of 会計', async ({ page, playwright, baseURL }) => {
  await twoClaims(playwright, baseURL!, 'b');
  await page.setViewportSize({ width: 375, height: 780 });
  await loginAs(page, MEMBER);
  await page.goto('/#/home');
  const card = page.getByTestId('home-books');
  await expect(card.getByRole('heading', { name: '自分の立替' })).toBeVisible();
  const { waiting, claims } = await homeOf(page);
  expect(waiting).toEqual([]);
  await expect(card.getByTestId('home-claims-rejected')).toContainText(`${claims.rejected} 件`);
  await expect(card.getByTestId('home-claims-submitted')).toContainText(`${claims.submitted} 件`);
  await expect(page.getByTestId('attention-books')).toHaveCount(0);
  await noSidewaysScroll(page);
  await page.getByTestId('attention-claims-returned').click();
  await expect(page).toHaveURL(/#\/books\/claims$/);
  await expect(page.getByTestId('claim-new')).toBeVisible();
});

test('the address of a notice opens that claim of one’s own, again and for another; a claim that is not there opens the list', async ({ page, playwright, baseURL }) => {
  const { back, waiting } = await twoClaims(playwright, baseURL!, 'c');
  await loginAs(page, MEMBER);
  const main = page.locator('main');
  await page.goto(`/#/books/claims?c=${back.id}`);
  await expect(main).toContainText('合成の理由：日付が読めません');
  await expect(page).toHaveURL(/#\/books\/claims$/);
  await page.evaluate((id) => (location.hash = `#/books/claims?c=${id}`), waiting.id);
  await expect(main).not.toContainText('合成の理由：日付が読めません');
  await expect(main.locator('[aria-current="true"]')).toContainText(waiting.purpose);
  await page.evaluate((id) => (location.hash = `#/books/claims?c=${id}`), back.id);
  await expect(main).toContainText('合成の理由：日付が読めません');
  await page.goto('/#/home');
  await page.goto(`/#/books/claims?c=cl_${'0'.repeat(16)}`);
  await expect(page).toHaveURL(/#\/books\/claims$/);
  await expect(page.getByTestId('claim-new')).toBeVisible();
});

test('a home without the counts says so and tries again; other parts stay', async ({ page }) => {
  await loginAs(page, MEMBER);
  let broken = true;
  await page.route('**/api/home/books', (route) => (broken ? route.fulfill({ status: 500, json: { error: 'internal', message: '合成のエラー' } }) : route.fallback()));
  await page.goto('/#/home');
  const card = page.getByTestId('home-books');
  await expect(card.getByRole('button', { name: /再試行|再読み込み/ })).toBeVisible();
  await expect(card).not.toContainText('申請中の立替はありません');
  broken = false;
  await card.getByRole('button', { name: /再試行|再読み込み/ }).click();
  await expect(card.getByRole('button', { name: /再試行|再読み込み/ })).toHaveCount(0);
  await expect(card.getByRole('heading', { name: '自分の立替' })).toBeVisible();
});
