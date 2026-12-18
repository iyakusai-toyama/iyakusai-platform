import type { APIRequestContext, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 設定 › 明細のルール (A-4b, 2026-12-12; 委員長の決定 Q4「候補に出すだけ」): a rule added in 設定 makes a line of its 摘要
// show 「ルール」 and what 登録 would write on its row, and nothing is written until a person presses 登録; 「次から同じ
// 摘要は、この科目を候補にする」 on a line's form adds the rule with the registration. On a phone the list reads and fits.
// The single-entry book (版 '2'), 明細から記帳 (statements) switched on for this file and off again after it. The books are
// not reset between the specs of a worker: the lines and rules are this run's own (RUN). Every name and number is
// synthetic.

test.use({ server: 'ledger' });

const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';

/** The days of this run's lines, in the books' year (books-year.ts): set before the tests. */
let { slash } = daysOf(2026);

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function switchStatements(ctx: APIRequestContext, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === 'statements')?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: 'statements', enabled } })).ok()).toBe(true);
  }
}

test.beforeAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  ({ slash } = daysOf(await bookYear(ctx)));
  await switchStatements(ctx, true);
  await ctx.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  await switchStatements(ctx, false);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

async function shot(page: Page, name: string) {
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
}

async function noSidewaysScroll(page: Page) {
  const size = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: innerWidth }));
  expect(size.content, 'no sideways scroll').toBeLessThanOrEqual(size.viewport);
}

async function bankOf(editor: APIRequestContext): Promise<string> {
  const settings = await (await editor.get('/api/books/settings')).json();
  return (settings.accounts as { id: string; name: string; sub: string }[]).find((a) => a.name === '普通預金' && a.sub === '')!.id;
}

/** This run's lines in 普通預金, with balances of their own (the comparison is 残高照合's, not this file's). */
async function importLines(editor: APIRequestContext, bank: string) {
  const rows = [
    [slash('12-05'), `ﾃｽﾄﾃｽｳﾘﾖｳ${RUN}`, '', '330', '200,000'],
    [slash('12-06'), `ｺﾞｳｾｲﾌﾞﾝｸﾞ${RUN}`, '', '1,100', '198,900'],
  ].map(([date, description, deposit, withdrawal, balance], i) => ({ line: i + 2, date: date!, description: description!, deposit: deposit!, withdrawal: withdrawal!, balance: balance! }));
  const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows } })).json();
  expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows, planToken: preview.planToken } })).ok()).toBe(true);
}

/** The state of this run's line of a 摘要 (as the bank wrote it, read as NFKC). */
async function lineState(editor: APIRequestContext, bank: string, description: string): Promise<string> {
  const lines = await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}`)).json();
  return (lines.lines as { description: string; state: string }[]).find((l) => l.description === description)!.state;
}

test('PC: a rule added in 設定 shows on its line, and writes nothing until 登録 is pressed; the form adds a rule too', async ({ page, playwright, baseURL }) => {
  test.setTimeout(150_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const bank = await bankOf(editor);
  await importLines(editor, bank);
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');

  // 会計設定 › 記帳・照合ルール: added with its name, note, the words of the 摘要 and what it offers.
  await openBooksSection(page, 'settings');
  await page.getByTestId('books-settings-cat-rules').click();
  const rules = page.getByTestId('stmt-rules');
  await expect(rules).toBeVisible();
  await rules.getByTestId('stmt-rule-new').click();
  const form = rules.getByTestId('stmt-rule-form');
  await form.getByTestId('stmt-rule-name').fill(`合成の手数料${RUN}`);
  await form.getByTestId('stmt-rule-note').fill('振込の手数料（合成）');
  await form.getByTestId('stmt-rule-text').fill(`ﾃｽｳﾘｮｳ${RUN}`);
  await expect(form.getByTestId('stmt-rule-match')).toHaveValue('contains');
  await form.getByTestId('stmt-rule-category').selectOption({ label: '支払手数料' });
  await form.getByTestId('stmt-rule-counterparty').fill(`合成銀行${RUN}`);
  await form.getByTestId('stmt-rule-department').fill('会計課');
  await shot(page, 'a4b-e2e-pc-1-rule-form');
  await form.getByTestId('stmt-rule-save').click();
  await expect(rules.getByTestId('stmt-rule-notice')).toContainText(`明細のルール「合成の手数料${RUN}」を追加しました`);
  const added = rules.getByTestId('stmt-rule').filter({ hasText: `合成の手数料${RUN}` });
  // The words kept as a 摘要 is read (NFKC: half-width kana to full-width).
  await expect(added).toContainText(`出金の行で、摘要が「テスウリョウ${RUN}」を含む（すべての口座）`);
  await expect(added).toContainText(`候補：支払手数料・合成銀行${RUN}・会計課`);
  await shot(page, 'a4b-e2e-pc-2-rules');

  // 口座: the line of its 摘要 says what 登録 writes, from the rule; nothing is written yet.
  await page.getByTestId('books-section-accounts').click();
  const fee = page.getByTestId('stmt-row').filter({ hasText: `テストテスウリヨウ${RUN}` });
  await expect(fee).toContainText('ルール');
  await expect(fee.getByTestId('stmt-row-register-what')).toHaveText(`登録：支払手数料・合成銀行${RUN}・会計課`);
  expect(await lineState(editor, bank, `テストテスウリヨウ${RUN}`)).toBe('open');
  await fee.getByTestId('stmt-row-register').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('1 件を登録しました');
  expect(await lineState(editor, bank, `テストテスウリヨウ${RUN}`)).toBe('booked');

  // The form of a line: 「次から同じ摘要は、この科目を候補にする」 adds a rule with the registration.
  await page.getByTestId('stmt-row').filter({ hasText: `ゴウセイブング${RUN}` }).click();
  const pane = page.getByTestId('stmt-pane');
  await pane.getByTestId('tx-category').selectOption({ label: '消耗品費' });
  await pane.getByTestId('stmt-make-rule').check();
  await shot(page, 'a4b-e2e-pc-3-make-rule');
  await pane.getByTestId('tx-submit').click();
  await expect(page.getByTestId('stmt-notice')).toContainText('明細のルールに追加しました');
  await openBooksSection(page, 'settings');
  await page.getByTestId('books-settings-cat-rules').click();
  const fromLine = page.getByTestId('stmt-rule').filter({ hasText: `ゴウセイブング${RUN}` });
  await expect(fromLine).toContainText(`出金の行で、摘要が「ゴウセイブング${RUN}」と同じ（すべての口座）`);
  await expect(fromLine).toContainText('候補：消耗品費');
  await noSidewaysScroll(page);
  await editor.dispose();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the rules of 設定 read and fit the width; their buttons are large enough to tap', async ({ page, playwright, baseURL }) => {
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    const made = await editor.post('/api/books/ledger/statements/rules', {
      data: { name: `合成の家賃${RUN}`, note: '長い説明の例：毎月の部室の使用料（合成）。科目と相手先を候補に出します。', match: 'prefix', text: `ﾌﾘｺﾐ ｺﾞｳｾｲﾔﾁﾝ${RUN}`, direction: 'out', accountId: null, categoryId: null, counterparty: `合成不動産${RUN}`, department: '', active: true },
    });
    expect(made.status()).toBe(201);
    await editor.dispose();
    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openBooksSection(page, 'settings');
    await page.getByTestId('books-settings-cat-rules').click();
    const rule = page.getByTestId('stmt-rule').filter({ hasText: `合成の家賃${RUN}` });
    await expect(rule).toBeVisible();
    expect((await page.getByTestId('stmt-rule-new').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect((await rule.getByTestId('stmt-rule-edit').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await noSidewaysScroll(page);
    await rule.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/a4b-e2e-phone-1-rules.png` });
    await rule.getByTestId('stmt-rule-edit').click();
    await expect(page.getByTestId('stmt-rule-form')).toBeVisible();
    await noSidewaysScroll(page);
    await page.getByTestId('stmt-rule-form').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${SHOTS}/a4b-e2e-phone-2-rule-form.png` });
  });
});
