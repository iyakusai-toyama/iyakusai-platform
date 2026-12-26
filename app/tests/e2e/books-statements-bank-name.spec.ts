import type { APIRequestContext, Locator } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, test } from './fixtures.js';

// 銀行明細 says which bank (2026-12-26, 委員長「何銀行か書いてないのが致命傷」): an account with a 表示名 (「メインの口座」) and one
// without, on the pills, in the account's bar and over ［明細を取り込む］; the pill stays 44px tall with its two lines,
// and nothing is wider than a phone. The accounts are this file's own, turned off at the end. Synthetic names only.

test.use({ server: 'ledger' });

const SHOTS = '.tmp';
const RUN = Date.now().toString(36).slice(-4).toUpperCase();
const LABELLED = { sub: `ごうせいあおぞら銀行 本店 ${RUN}`, label: `メインの口座${RUN}`, number: '1234567' };
const PLAIN = { sub: `みなと銀行 中央 ${RUN}`, label: '', number: '' };

interface Made {
  id: string;
  version: number;
  account: Record<string, unknown>;
}
const made: Made[] = [];

async function editor(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId: 'u-editor-c' } })).ok()).toBe(true);
  return ctx;
}

async function switchStatements(ctx: APIRequestContext, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'statements')?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'statements', enabled } })).ok()).toBe(true);
  }
}

/** The contrast (WCAG) of an element's words on the background of another, as painted once its transition is over. */
async function contrast(words: Locator, ground: Locator): Promise<number> {
  await ground.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  const [color, back] = [await words.evaluate((el) => getComputedStyle(el).color), await ground.evaluate((el) => getComputedStyle(el).backgroundColor)];
  const light = (rgb: string) => {
    const [r, g, b] = rgb.match(/[\d.]+/g)!.slice(0, 3).map((n) => (Number(n) / 255 <= 0.04045 ? Number(n) / 255 / 12.92 : ((Number(n) / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [a, b] = [light(color), light(back)].sort((x, y) => y - x);
  return (a! + 0.05) / (b! + 0.05);
}

const accountsOf = async (ctx: APIRequestContext) => (await (await ctx.get('/api/books/settings')).json()).accounts as { id: string; sub: string; version: number }[];

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await editor(playwright, await servers.url('ledger'));
  await switchStatements(ctx, true);
  for (const a of [LABELLED, PLAIN]) {
    const account = { name: '普通預金', sub: a.sub, kind: 'asset', group: '現金・預金', money: true, label: a.label, taxClass: '対象外', active: true };
    const answer = await ctx.post('/api/books/accounts', { data: { account, accountNumber: a.number } });
    expect(answer.ok(), await answer.text()).toBe(true);
    const row = (await accountsOf(ctx)).find((x) => x.sub === a.sub)!;
    made.push({ id: row.id, version: row.version, account });
  }
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await editor(playwright, await servers.url('ledger'));
  for (const m of made) expect((await ctx.put(`/api/books/accounts/${m.id}`, { data: { expectedVersion: m.version, account: { ...m.account, active: false } } })).ok()).toBe(true);
  await switchStatements(ctx, false);
  await ctx.dispose();
});

for (const [what, size] of [
  ['a laptop', { width: 1366, height: 768 }],
  ['a phone', { width: 375, height: 812 }],
] as const) {
  test(`銀行名: on the pills, in the bar and over the import, on ${what}`, async ({ page }) => {
    await page.setViewportSize(size);
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'accounts');

    const pills = page.getByTestId('money-accounts-pick');
    const labelled = pills.filter({ hasText: LABELLED.label });
    await expect(labelled.getByTestId('money-accounts-bank')).toHaveText('ごうせいあおぞら銀行');
    await expect(labelled.getByTestId('money-accounts-number')).toHaveText('1234567');
    // Without a 表示名 the bank is on its own line, and not said again in the name.
    const plain = pills.filter({ hasText: `中央 ${RUN}` });
    await expect(plain.getByTestId('money-accounts-bank')).toHaveText('みなと銀行');
    await expect(plain).toHaveText(new RegExp(`^みなと銀行普通預金・中央 ${RUN}`));
    for (const pill of await pills.all()) expect((await pill.boundingBox())!.height, 'a pill of two lines is no taller than one of a line').toBeLessThanOrEqual(45);

    await labelled.click();
    await expect(page.getByTestId('money-accounts-name')).toHaveText(`ごうせいあおぞら銀行 ${LABELLED.label}`);
    // The mouse is still on the pill just pressed: its words must read (the global button:hover painted it dark).
    for (const scheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const pill of [labelled, plain]) {
        await pill.hover();
        for (const word of [pill.getByTestId('money-accounts-bank'), pill.locator('.books-v2-acc-name')]) expect(await contrast(word, pill), scheme).toBeGreaterThanOrEqual(4.5);
      }
    }
    await page.emulateMedia({ colorScheme: null });
    await page.screenshot({ path: `${SHOTS}/bank-name-${size.width}.png` });
    if (size.width > 680) {
      await page.getByRole('button', { name: '明細を取り込む' }).first().click();
      await expect(page.getByRole('heading', { name: `ごうせいあおぞら銀行 ${LABELLED.label}の明細を取り込む` })).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/bank-name-${size.width}-import.png` });
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
  });
}
