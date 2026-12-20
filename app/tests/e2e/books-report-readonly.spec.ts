import type { APIRequestContext, Page } from '@playwright/test';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 分析・レポート is read only (2026-12-21, the chair: 「分析・レポートに精算系の操作があるのは、設計としてまずい」), on the
// ledger demo (server: 'ledger', SMM_DEMO_BOOKS_VERSION=2): no tab of it has a button or a field that changes a record
// (the fields left choose the day or the account the figures are read for). 清算済にする・取り消す are on 未収・未払
// (books-settle-items.spec.ts), the budget on 会計設定 › 予算, 期首 and 締めの日 on 会計設定 › 期首残高と締め
// (books-p1rep.spec.ts). Each tab says where in one line: a link for 会計の確定, a sentence for 会計を見る.
// The demo's book stays between runs and is shared with the other specs of this port: the budget changed here is read
// first and put back over HTTP whatever happens.

test.use({ server: 'ledger' });

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function openSection(page: Page, key: string, persona = 'u-editor-c') {
  await loginAs(page, persona);
  await openTab(page, 'books');
  await openBooksSection(page, key);
}

/** The controls of 分析・レポート that could change a record (none expected). */
async function writeControls(page: Page): Promise<string[]> {
  return page.getByTestId('ledger-reports').evaluate((root) => {
    const found: string[] = [];
    for (const el of root.querySelectorAll('form, textarea, input')) {
      const type = el instanceof HTMLInputElement ? el.type : '';
      // The days the figures are of, and the print's 明細も印刷する.
      if (el instanceof HTMLInputElement && (type === 'date' || type === 'checkbox')) continue;
      found.push(el.outerHTML.slice(0, 120));
    }
    for (const b of root.querySelectorAll('button')) {
      if (/保存|清算済にする|取り消す|編集|入力する|締める|解除|記帳/.test(b.textContent ?? '')) found.push(b.outerHTML.slice(0, 120));
    }
    return found;
  });
}

const WRITE_TEST_IDS = ['ledger-rep-settle', 'ledger-rep-void', 'ledger-rep-budget-edit', 'ledger-rep-budget-form', 'ledger-rep-opening-edit', 'ledger-rep-closed-edit'];

async function noWriteControls(page: Page, where: string) {
  for (const id of WRITE_TEST_IDS) await expect(page.getByTestId(id), `${where}: ${id}`).toHaveCount(0);
  expect(await writeControls(page), where).toEqual([]);
}

async function noSideScroll(page: Page, where: string) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(over, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/** The visible controls of a section lower than 44px (none expected). */
async function smallControls(page: Page, section: string): Promise<string[]> {
  return page.getByTestId(section).evaluate((root) =>
    [...root.querySelectorAll('button, select, input:not([type="checkbox"]):not([type="radio"]), summary')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.height < 44;
      })
      .map((el) => el.outerHTML.slice(0, 100)),
  );
}

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('every tab of 分析・レポート is read only, for 会計の確定 too; the figures are still there', async ({ page }) => {
  await openSection(page, 'reports');
  await expect(page.getByTestId('ledger-reports')).toBeVisible();

  // 予算と実績: the figures, and the line to 会計設定 › 予算.
  await expect(page.getByTestId('ledger-rep-balances')).toBeVisible();
  await expect(page.getByTestId('ledger-rep-budget-expense')).toBeVisible();
  await expect(page.getByTestId('ledger-rep-to-budget')).toHaveText('予算は「会計設定 › 予算」で入力・変更します ›');
  await noWriteControls(page, '予算と実績');

  // 未収・未払: the lists without the column 片付け, and the line to 未収・未払.
  await page.getByTestId('ledger-rep-view-open').click();
  await expect(page.getByTestId('ledger-rep-open-date')).toBeVisible();
  await expect(page.getByTestId('ledger-rep-open-payable').or(page.getByTestId('ledger-rep-open-receivable')).first()).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '片付け' })).toHaveCount(0);
  await expect(page.getByTestId('ledger-rep-to-open-items')).toHaveText('払った・受け取ったら「未収・未払」で清算済にします ›');
  await noWriteControls(page, '未収・未払');

  // 書類・帳票出力: the hub and each paper.
  await page.getByTestId('ledger-rep-view-docs').click();
  await expect(page.getByTestId('ledger-rep-doc-hub')).toBeVisible();
  await noWriteControls(page, '書類・帳票出力');
  const cards = await page.getByTestId('ledger-rep-doc-hub').locator('button[data-testid^="ledger-rep-view-"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-testid')!));
  expect(cards.length).toBeGreaterThan(0);
  for (const card of cards) {
    await page.getByTestId(card).click();
    await expect(page.getByTestId('ledger-rep-doc-back')).toBeVisible();
    // Wait for the paper's own figures (its day field shows once they are read).
    await expect(page.getByTestId('ledger-reports').locator('input[type="date"]').first()).toBeVisible();
    await noWriteControls(page, card);
    await page.getByTestId('ledger-rep-doc-back').click();
  }
});

test('the lines open 未収・未払 and 会計設定 › 予算; 会計を見る reads where it is done instead', async ({ page }) => {
  await openSection(page, 'reports');
  await page.getByTestId('ledger-rep-to-budget').click();
  await expect(page.getByTestId('books-budget')).toBeVisible();
  await expect(page.getByTestId('books-settings-cat-budget')).toHaveAttribute('aria-current', 'true');
  await expect(page.getByTestId('books-section-settings')).toHaveAttribute('aria-current', 'page');
  // Asked once: 会計設定 opened again from its switch starts at its first part.
  await openBooksSection(page, 'reports');
  await openBooksSection(page, 'settings');
  await expect(page.getByTestId('books-settings-cat-accounts')).toHaveAttribute('aria-current', 'true');

  await openBooksSection(page, 'reports');
  await page.getByTestId('ledger-rep-view-open').click();
  await page.getByTestId('ledger-rep-to-open-items').click();
  await expect(page.getByTestId('books-open-items')).toBeVisible();
  await expect(page.getByTestId('books-section-open-items')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('columnheader', { name: '片付け' }).first()).toBeVisible();

  await openSection(page, 'reports', 'u-viewer-b');
  await expect(page.getByTestId('ledger-rep-to-budget')).toHaveCount(0);
  await expect(page.getByTestId('ledger-rep-to-budget-note')).toHaveText('予算は、会計の確定の権限がある人が「会計設定 › 予算」で入力します。');
  await page.getByTestId('ledger-rep-view-open').click();
  await expect(page.getByTestId('ledger-rep-to-open-items')).toHaveCount(0);
  await expect(page.getByTestId('ledger-rep-to-open-items-note')).toHaveText('清算済にする・取り消すは、会計の確定の権限がある人が「未収・未払」の画面でします。');
  await noWriteControls(page, '未収・未払（会計を見る）');
});

test('未収・未払 has the invoices not paid yet under 未収, as 分析・レポート had', async ({ page }) => {
  await openSection(page, 'open-items');
  const year = await page.getByTestId('books-year').inputValue();
  const o = await (await page.request.get(`/api/books/ledger/open-items?fiscalYear=${year}`)).json();
  await expect(page.getByTestId('ledger-rep-open-payable').or(page.getByTestId('ledger-rep-open-receivable')).first()).toBeVisible();
  // 未払 first on this screen (its name says so).
  const heads = await page.getByTestId('ledger-rep-open').locator('h3').allTextContents();
  const payable = heads.findIndex((h) => h.startsWith('未払（'));
  const receivable = heads.findIndex((h) => h.startsWith('未収（'));
  expect(payable).toBeGreaterThanOrEqual(0);
  expect(payable).toBeLessThan(receivable);
  if (o.invoices) await expect(page.getByTestId('ledger-rep-open-invoices')).toBeVisible();
});

test('会計設定 › 予算: 会計の確定 changes the budget (put back after); 会計を見る reads it without 編集', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const year = (await (await editor.get('/api/books/me')).json()).fiscalYear as number;
  const before = (await (await editor.get(`/api/books/ledger/report?fiscalYear=${year}`)).json()) as { budgetLines: { accountName: string; amountYen: number }[]; budgetNames: { name: string; kind: string; active: boolean }[] };
  const name = before.budgetNames.find((a) => a.kind === 'expense' && a.active && a.name === '消耗品費')?.name ?? before.budgetNames.find((a) => a.kind === 'expense' && a.active)!.name;
  const was = before.budgetLines.find((l) => l.accountName === name)?.amountYen ?? null;
  const next = (was ?? 0) + 1_234;
  try {
    await openSection(page, 'settings');
    await page.getByTestId('books-settings-cat-budget').click();
    const budget = page.getByTestId('books-budget');
    await expect(budget.locator('h3')).toHaveText(`${year}年度の予算`);
    await expect(budget.getByTestId('books-budget-expense')).toContainText(name);
    await budget.getByTestId('books-budget-edit').click();
    const form = budget.getByTestId('books-budget-form');
    const field = form.getByRole('textbox', { name, exact: true });
    await expect(field).toHaveValue(was === null ? '' : String(was));
    // Not a number: said above the buttons, nothing sent.
    await field.fill('十円');
    await form.getByTestId('books-budget-save').click();
    await expect(form.getByRole('alert')).toContainText(`「${name}」の予算は数字で入力してください`);
    await field.fill(next.toLocaleString('ja-JP'));
    await form.getByTestId('books-budget-save').click();
    await expect(budget.getByTestId('books-budget-notice')).toHaveText(`${year}年度の予算を保存しました。`);
    await expect(budget.getByTestId('books-budget-expense').locator('tr', { hasText: name }).first()).toContainText(`${next.toLocaleString('ja-JP')}円`);
    // 分析・レポート › 予算と実績 reads the same budget.
    await openBooksSection(page, 'reports');
    await expect(page.getByTestId('ledger-rep-budget-expense').locator('tr', { hasText: name }).first()).toContainText(`${next.toLocaleString('ja-JP')}円`);
  } finally {
    // Put back for the next run and the other specs of this demo.
    expect((await editor.put('/api/books/budget', { data: { fiscalYear: year, lines: before.budgetLines } })).ok()).toBe(true);
    const after = (await (await editor.get(`/api/books/ledger/report?fiscalYear=${year}`)).json()) as { budgetLines: { accountName: string; amountYen: number }[] };
    expect(after.budgetLines.find((l) => l.accountName === name)?.amountYen ?? null).toBe(was);
    await editor.dispose();
  }

  await openSection(page, 'settings', 'u-viewer-b');
  await page.getByTestId('books-settings-cat-budget').click();
  await expect(page.getByTestId('books-budget-expense')).toBeVisible();
  await expect(page.getByTestId('books-budget-edit')).toHaveCount(0);
});

test.describe('on a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('未収・未払 and 会計設定 › 予算 fit the width, every control 44px high', async ({ page }) => {
    await openSection(page, 'open-items');
    await expect(page.getByTestId('ledger-rep-open-date')).toBeVisible();
    await noSideScroll(page, '未収・未払');
    expect(await smallControls(page, 'books-open-items')).toEqual([]);

    await openBooksSection(page, 'settings');
    await page.getByTestId('books-settings-cat-budget').click();
    await expect(page.getByTestId('books-budget-expense')).toBeVisible();
    await noSideScroll(page, '会計設定 › 予算');
    await page.getByTestId('books-budget-edit').click();
    await expect(page.getByTestId('books-budget-form')).toBeVisible();
    await noSideScroll(page, '会計設定 › 予算（編集）');
    expect(await smallControls(page, 'books-budget')).toEqual([]);
    await page.getByTestId('books-budget-form').getByRole('button', { name: 'キャンセル' }).click();
    await expect(page.getByTestId('books-budget-form')).toHaveCount(0);

    await openBooksSection(page, 'reports');
    await expect(page.getByTestId('ledger-rep-to-budget')).toBeVisible();
    await noSideScroll(page, '分析・レポート（予算への 1 行）');
    expect(await smallControls(page, 'ledger-reports')).toEqual([]);
  });
});
