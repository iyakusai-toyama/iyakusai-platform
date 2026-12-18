import { mkdirSync, readFileSync } from 'node:fs';
import type { APIRequestContext, Page } from '@playwright/test';
import type { LedgerGeneral, LedgerJournal } from '../../src/shared/books-double-entry.js';
import type { LedgerCashbook } from '../../src/shared/books-ledger-reports.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 仕訳帳・総勘定元帳 and the 出納帳's CSV file (2026-12-12) on the demo after the switch to the single-entry book
// (版 '2', server: 'ledger'). The two views are in レポート only while the switch 'double-entry' is on; each shows what
// the server made, prints its sheet alone and saves a CSV file; 総勘定元帳 opens an account from its list. On a phone's
// width nothing scrolls sideways and every control is 44px high. The demo's book is shared with the other specs of
// this worker: no amount is assumed (each is read from the API), nothing of the book is written, and the switch is put
// back as it was, even when a test fails.

test.use({ server: 'ledger' });

const SWITCH = 'double-entry';
const SHOTS = '.tmp/books-double-entry';
const VIEWER = 'u-viewer-b';

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function switchIs(ctx: APIRequestContext): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  return f.features.find((x: { key: string; enabled: boolean }) => x.key === SWITCH)?.enabled === true;
}

async function setSwitch(ctx: APIRequestContext, enabled: boolean) {
  const f = await (await ctx.get('/api/books/features')).json();
  if (f.features.find((x: { key: string; enabled: boolean }) => x.key === SWITCH)?.enabled !== enabled) {
    expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key: SWITCH, enabled } })).ok()).toBe(true);
  }
}

/** Runs a test with the switch on, and puts it back as it was. */
async function withSwitch(editor: APIRequestContext, run: () => Promise<void>) {
  const was = await switchIs(editor);
  try {
    await setSwitch(editor, true);
    await run();
  } finally {
    await setSwitch(editor, was);
  }
}

async function openReports(page: Page, persona = VIEWER) {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await openBooksSection(page, 'reports');
  await expect(page.getByTestId('ledger-reports')).toBeVisible();
  await page.getByTestId('ledger-rep-view-docs').click();
}

async function noSideScroll(page: Page, where: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/** The visible controls of レポート lower than 44px (none expected). */
async function smallControls(page: Page): Promise<string[]> {
  return page.getByTestId('ledger-reports').evaluate((root) =>
    [...root.querySelectorAll('button, select, input:not([type="checkbox"]):not([type="radio"]), summary')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 44;
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );
}

/** Replaces window.print with a counter (the print dialog would stop the test). */
async function countPrints(page: Page) {
  await page.evaluate(() => {
    const w = window as Window & { __prints?: number };
    w.__prints = 0;
    w.print = () => {
      w.__prints = (w.__prints ?? 0) + 1;
    };
  });
}
const prints = (page: Page) => page.evaluate(() => (window as Window & { __prints?: number }).__prints);

/** The lines of a CSV file saved by a button (the BOM and the header checked). */
async function savedCsv(page: Page, button: string, name: RegExp, header: string): Promise<string[]> {
  const download = page.waitForEvent('download');
  await page.getByTestId(button).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(name);
  const text = readFileSync((await file.path())!, 'utf8');
  expect(text.startsWith(`\ufeff${header}`)).toBe(true);
  return text.trimEnd().split('\r\n');
}

const money = (n: number) => (n < 0 ? `−${(-n).toLocaleString('ja-JP')}円` : `${n.toLocaleString('ja-JP')}円`);

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('仕訳帳・総勘定元帳: hidden while the switch is off; shown, printed and saved while it is on', async ({ page, playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const was = await switchIs(editor);
  try {
    // Off: no view of either, and the API is not there.
    await setSwitch(editor, false);
    await openReports(page);
    await expect(page.getByTestId('ledger-rep-view-cashbook')).toBeVisible();
    await expect(page.getByTestId('ledger-rep-view-journal')).toHaveCount(0);
    await expect(page.getByTestId('ledger-rep-view-general')).toHaveCount(0);
    expect((await page.request.get('/api/books/ledger/journal')).status()).toBe(404);

    await setSwitch(editor, true);
    await openReports(page);
    const year = await page.getByTestId('books-year').inputValue();
    const journal: LedgerJournal = await (await page.request.get(`/api/books/ledger/journal?fiscalYear=${year}`)).json();
    const general: LedgerGeneral = await (await page.request.get(`/api/books/ledger/general-ledger?fiscalYear=${year}`)).json();
    expect(journal.rows.length).toBeGreaterThan(5);

    // 仕訳帳: every journal of the year, the two sides named, the total.
    await page.getByTestId('ledger-rep-view-journal').click();
    await expect(page.getByTestId('ledger-rep-journal-row')).toHaveCount(journal.rows.length);
    await expect(page.getByTestId('ledger-rep-journal-from')).toHaveValue(journal.yearFrom);
    await expect(page.getByTestId('ledger-rep-journal-to')).toHaveValue(journal.yearTo);
    const first = journal.rows[0]!;
    const firstRow = page.getByTestId('ledger-rep-journal-row').first();
    await expect(firstRow).toContainText(first.date);
    await expect(firstRow).toContainText(first.debit.title);
    await expect(firstRow).toContainText(first.credit.title);
    await expect(firstRow).toContainText(money(first.amountYen));
    await expect(page.getByTestId('ledger-rep-journal-total')).toHaveText(money(journal.totalYen));
    // A 発生 and its 決済 are two rows; what is left of an item has no number.
    const split = journal.rows.find((r) => r.piece === 'accrual')!;
    await expect(page.getByTestId('ledger-rep-journal-row').filter({ hasText: `${split.number}・発生` })).toHaveCount(1);
    await expect(page.getByTestId('ledger-rep-journal-row').filter({ hasText: `${split.number}・決済` })).toHaveCount(1);
    expect(journal.rows.some((r) => r.piece === 'open' && r.number === '')).toBe(true);
    await page.screenshot({ path: `${SHOTS}/journal-1280.png`, fullPage: true });

    // 印刷する prints the sheet alone.
    await countPrints(page);
    await page.getByTestId('ledger-rep-journal-print').click();
    expect(await prints(page)).toBe(1);
    const sheet = page.getByTestId('ledger-rep-print');
    await expect(sheet).toHaveCount(1);
    await expect(sheet).toBeHidden();
    await page.emulateMedia({ media: 'print' });
    await expect(sheet).toBeVisible();
    await expect(sheet.locator('h1')).toHaveText('仕訳帳');
    await expect(sheet.locator('tbody tr')).toHaveCount(journal.rows.length);
    await expect(page.getByTestId('books')).toBeHidden();
    await expect(page.locator('.global-nav')).toBeHidden();
    await page.screenshot({ path: `${SHOTS}/journal-print.png`, fullPage: true });
    await page.emulateMedia({ media: 'screen' });
    await expect(sheet).toBeHidden();

    // The CSV file: a line a journal.
    const journalLines = await savedCsv(page, 'ledger-rep-journal-csv', /^仕訳帳_\d{4}年度_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv$/, '"日付","番号","種別","借方科目","借方補助科目","借方金額","貸方科目","貸方補助科目","貸方金額"');
    expect(journalLines.length).toBe(journal.rows.length + 1);
    expect(journalLines[1]).toContain(`"${first.debit.name}"`);

    // A shorter period: its days only (the day chosen is kept inside the year).
    const day = journal.rows[Math.floor(journal.rows.length / 2)]!.date;
    await page.getByTestId('ledger-rep-journal-from').fill(day);
    const part: LedgerJournal = await (await page.request.get(`/api/books/ledger/journal?fiscalYear=${year}&from=${day}&to=${journal.yearTo}`)).json();
    await expect(page.getByTestId('ledger-rep-journal-row')).toHaveCount(part.rows.length);
    await expect(page.getByTestId('ledger-rep-journal-total')).toHaveText(money(part.totalYen));

    // 総勘定元帳: the list of the accounts, the sums of both sides, the check against the book.
    await page.getByTestId('ledger-rep-doc-back').click();
    await page.getByTestId('ledger-rep-view-general').click();
    await expect(page.getByTestId('ledger-rep-general-list-row')).toHaveCount(general.accounts.length);
    await expect(page.getByTestId('ledger-rep-general-debit')).toHaveText(money(general.debitYen));
    await expect(page.getByTestId('ledger-rep-general-credit')).toHaveText(money(general.creditYen));
    expect(general.debitYen).toBe(general.creditYen);
    expect(general.differences).toEqual([]);
    await expect(page.getByTestId('ledger-rep-general-check')).toContainText('合っています');
    for (const a of general.accounts) await expect(page.getByTestId('ledger-rep-general-list-row').filter({ has: page.getByRole('button', { name: `${a.title}の元帳を開く`, exact: true }) })).toContainText(money(a.closingYen));
    await page.screenshot({ path: `${SHOTS}/general-list-1280.png`, fullPage: true });

    // Printed from the list: the list and every account's ledger.
    await countPrints(page);
    await page.getByTestId('ledger-rep-general-print').click();
    expect(await prints(page)).toBe(1);
    await expect(sheet).toHaveCount(1);
    await page.emulateMedia({ media: 'print' });
    await expect(sheet.locator('h1')).toHaveText('総勘定元帳');
    await expect(sheet.getByTestId('ledger-rep-print-account')).toHaveCount(general.accounts.length);
    await expect(page.getByTestId('books')).toBeHidden();
    await page.screenshot({ path: `${SHOTS}/general-print.png`, fullPage: true });
    await page.emulateMedia({ media: 'screen' });
    const allLines = await savedCsv(page, 'ledger-rep-general-csv', /^総勘定元帳_\d{4}年度_.*\.csv$/, '"科目","補助科目","区分","日付","番号","種別","相手科目"');
    expect(allLines.length).toBe(1 + general.accounts.reduce((s, a) => s + 1 + a.rows.length, 0));
    const listLines = await savedCsv(page, 'ledger-rep-general-trial-csv', /^科目の一覧_\d{4}年度_.*\.csv$/, '"区分","科目","補助科目","前の残高","借方","貸方","残高"');
    expect(listLines.length).toBe(general.accounts.length + 1);

    // An account's name opens its ledger: 前の残高, its rows with the other side, the balance at the end.
    const bank = general.accounts.find((a) => a.title === '普通預金')!;
    await page.getByRole('button', { name: '普通預金の元帳を開く', exact: true }).click();
    await expect(page.getByTestId('ledger-rep-general-title')).toContainText('普通預金');
    await expect(page.getByTestId('ledger-rep-general-title')).toContainText('借方の側');
    await expect(page.getByTestId('ledger-rep-general-opening')).toContainText(money(bank.openingYen));
    await expect(page.getByTestId('ledger-rep-general-row')).toHaveCount(bank.rows.length);
    await expect(page.getByTestId('ledger-rep-general-row').first()).toContainText(bank.rows[0]!.counter);
    await expect(page.getByTestId('ledger-rep-general-closing')).toHaveText(money(bank.closingYen));
    // The bank account's ledger ends where its 出納帳 ends.
    const book: LedgerCashbook = await (await page.request.get(`/api/books/ledger/cashbook?fiscalYear=${year}&accountId=${bank.key}&from=${general.from}&to=${general.to}`)).json();
    expect(bank.closingYen).toBe(book.closingYen);
    expect(bank.rows.map((r) => r.balanceYen)).toEqual(book.rows.map((r) => r.balanceYen));
    await page.screenshot({ path: `${SHOTS}/general-account-1280.png`, fullPage: true });
    // Printed and saved from an account: that account only.
    await page.emulateMedia({ media: 'print' });
    await expect(sheet.getByTestId('ledger-rep-print-account')).toHaveCount(1);
    await page.emulateMedia({ media: 'screen' });
    const oneLines = await savedCsv(page, 'ledger-rep-general-csv', /^総勘定元帳_普通預金_\d{4}年度_.*\.csv$/, '"科目","補助科目","区分"');
    expect(oneLines.length).toBe(bank.rows.length + 2);
    await page.getByTestId('ledger-rep-general-back').click();
    await expect(page.getByTestId('ledger-rep-general-list')).toBeVisible();

    // 出納帳's CSV file: 前の残高, then every row.
    await page.getByTestId('ledger-rep-doc-back').click();
    await page.getByTestId('ledger-rep-view-cashbook').click();
    await page.getByTestId('ledger-rep-cashbook-account').selectOption(bank.key);
    const shown = ((await (await page.request.get(`/api/books/ledger/cashbook?fiscalYear=${year}&accountId=${bank.key}`)).json()) as LedgerCashbook).rows.length;
    await expect(page.getByTestId('ledger-rep-cashbook-row')).toHaveCount(shown);
    const cashLines = await savedCsv(page, 'ledger-rep-cashbook-csv', /^出納帳_普通預金_\d{4}-\d{2}-\d{2}_\d{4}-\d{2}-\d{2}\.csv$/, '"日付","発生日","番号","区分","科目","相手先","摘要","部局","入金","出金","残高","出どころ"');
    expect(cashLines.length).toBe(shown + 2);
    expect(cashLines[1]).toContain('"前の残高"');
    // One sheet for paper at a time: the 出納帳's own.
    await expect(sheet).toHaveCount(1);
    await expect(sheet.locator('h1')).toHaveText('出納帳 普通預金');
  } finally {
    await setSwitch(editor, was);
    await editor.dispose();
  }
});

test.describe('a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('both views fit the width and every control is 44px high', async ({ page, playwright, baseURL }) => {
    mkdirSync(SHOTS, { recursive: true });
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    await withSwitch(editor, async () => {
      await openReports(page);
      await page.getByTestId('ledger-rep-view-journal').click();
      await expect(page.getByTestId('ledger-rep-journal-row').first()).toBeVisible();
      await noSideScroll(page, '仕訳帳');
      expect(await smallControls(page)).toEqual([]);
      await page.screenshot({ path: `${SHOTS}/journal-375.png`, fullPage: true });

      await page.getByTestId('ledger-rep-doc-back').click();
      await page.getByTestId('ledger-rep-view-general').click();
      await expect(page.getByTestId('ledger-rep-general-list-row').first()).toBeVisible();
      await noSideScroll(page, '総勘定元帳（一覧）');
      expect(await smallControls(page)).toEqual([]);
      await page.screenshot({ path: `${SHOTS}/general-list-375.png`, fullPage: true });
      await page.getByRole('button', { name: '普通預金の元帳を開く', exact: true }).click();
      await expect(page.getByTestId('ledger-rep-general-row').first()).toBeVisible();
      await noSideScroll(page, '総勘定元帳（普通預金）');
      expect(await smallControls(page)).toEqual([]);
      await page.screenshot({ path: `${SHOTS}/general-account-375.png`, fullPage: true });
    });
    await editor.dispose();
  });
});
