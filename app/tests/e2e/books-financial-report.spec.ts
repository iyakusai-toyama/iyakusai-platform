import { mkdirSync, readFileSync } from 'node:fs';
import type { APIRequestContext, Page } from '@playwright/test';
import type { LedgerFinancialReport } from '../../src/shared/books-financial-report.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// 財務レポート (2026-12-12) on the demo after the switch to the single-entry book (版 '2', server: 'ledger'). The view is
// in レポート only while the switch 'financial-report' is on; it shows what the server made, follows the day chosen,
// prints its sheet alone (the months by 科目 on paper only) and saves two CSV files. On a phone's width nothing scrolls
// sideways and every control is 44px high. The demo's book is shared with the other specs of this worker: no amount is
// assumed (each is read from the API), nothing of the book is written, and the switch is put back as it was.

test.use({ server: 'ledger' });

const SWITCH = 'financial-report';
const SHOTS = '.tmp/books-financial-report';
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
const signed = (n: number) => (n > 0 ? `＋${money(n)}` : money(n));

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

test('財務レポート: hidden while the switch is off; shown, followed to a day, printed and saved while it is on', async ({ page, playwright, baseURL }) => {
  mkdirSync(SHOTS, { recursive: true });
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const was = await switchIs(editor);
  try {
    await setSwitch(editor, false);
    await openReports(page);
    await expect(page.getByTestId('ledger-rep-view-sheet')).toBeVisible();
    await expect(page.getByTestId('ledger-rep-view-financial')).toHaveCount(0);
    expect((await page.request.get('/api/books/ledger/financial-report')).status()).toBe(404);

    await setSwitch(editor, true);
    await openReports(page);
    const year = await page.getByTestId('books-year').inputValue();
    const r: LedgerFinancialReport = await (await page.request.get(`/api/books/ledger/financial-report?fiscalYear=${year}`)).json();
    expect(r.statement.length).toBeGreaterThan(2);

    await page.getByTestId('ledger-rep-view-financial').click();
    await expect(page.getByTestId('ledger-rep-financial')).toBeVisible();
    await expect(page.getByTestId('ledger-rep-fin-date')).toHaveValue(r.date);
    await expect(page.getByTestId('ledger-rep-fin-meta')).toContainText(`${r.yearFrom} 〜 ${r.date}`);
    // The figures as the server made them: the totals, each 科目, the months, the sheet, the money, the check.
    await expect(page.getByTestId('ledger-rep-fin-summary')).toContainText(money(r.income.actualYen));
    await expect(page.getByTestId('ledger-rep-fin-summary')).toContainText(money(r.expense.actualYen));
    await expect(page.getByTestId('ledger-rep-fin-income-total')).toContainText(money(r.income.actualYen));
    await expect(page.getByTestId('ledger-rep-fin-expense-total')).toContainText(money(r.expense.actualYen));
    await expect(page.getByTestId('ledger-rep-fin-surplus')).toContainText(signed(r.surplus.actualYen));
    await expect(page.getByTestId('ledger-rep-fin-row')).toHaveCount(r.statement.length);
    for (const s of r.statement) await expect(page.getByTestId('ledger-rep-fin-row').filter({ has: page.getByRole('rowheader', { name: s.name, exact: true }) })).toContainText(money(s.actualYen));
    await expect(page.getByTestId('ledger-rep-fin-month')).toHaveCount(r.months.length);
    const net = r.sheet.find((l) => l.key === 'net')!;
    await expect(page.getByTestId('ledger-rep-fin-sheet')).toContainText(money(net.endYen));
    await expect(page.getByTestId('ledger-rep-fin-net')).toContainText(money(r.check.netEndYen));
    expect(r.check.unexplainedYen).toBe(0);
    await expect(page.getByTestId('ledger-rep-fin-check')).toContainText('合っています');
    await expect(page.getByTestId('ledger-rep-fin-money')).toContainText(r.money[0]!.title);

    // The charts: a pair of columns a month, a point at the year's start and at each month's end, a meter a 科目 with
    // a budget, the spending by 科目 (seven, then その他).
    await expect(page.getByTestId('ledger-rep-fin-chart-month')).toHaveCount(r.months.length);
    await expect(page.getByTestId('ledger-rep-fin-chart-point')).toHaveCount(r.months.length + 1);
    await expect(page.getByTestId('ledger-rep-fin-meter')).toHaveCount(r.statement.filter((s) => s.budgetYen !== null && s.budgetYen > 0).length);
    const spent = r.statement.filter((s) => s.kind === 'expense' && s.actualYen > 0).length;
    await expect(page.getByTestId('ledger-rep-fin-rank')).toHaveCount(Math.min(spent, 7) + (spent > 7 ? 1 : 0));
    // Hovering a month shows its figures; keyboard focus on a month's end shows the money and 正味財産 of that day.
    const busiest = r.income.byMonth.indexOf(Math.max(...r.income.byMonth));
    await page.getByTestId('ledger-rep-fin-chart-month').nth(busiest).hover();
    const monthTip = page.getByTestId('ledger-rep-fin-chart-months').getByTestId('ledger-rep-fin-tip');
    await expect(monthTip).toContainText(money(r.income.byMonth[busiest]!));
    await expect(monthTip).toContainText(money(r.expense.byMonth[busiest]!));
    await page.getByTestId('ledger-rep-fin-chart-point').last().focus();
    const pointTip = page.getByTestId('ledger-rep-fin-chart-balance').getByTestId('ledger-rep-fin-tip');
    await expect(pointTip).toContainText(money(r.monthEnds.at(-1)!.moneyYen));
    await expect(pointTip).toContainText(money(r.monthEnds.at(-1)!.netYen));
    await page.mouse.move(0, 0);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await expect(page.getByTestId('ledger-rep-fin-tip')).toHaveCount(0);

    // The parts for the monthly report and the statements: this month and the one before, the 部局, what is to come
    // in or go out, the spending above 5 万円, and 明細 folded until opened.
    await expect(page.getByTestId('ledger-rep-fin-compare')).toContainText(r.compare.previous.label);
    await expect(page.getByTestId('ledger-rep-fin-compare')).toContainText(money(r.compare.current.incomeYen));
    await expect(page.getByTestId('ledger-rep-fin-department')).toHaveCount(r.departments.length);
    await expect(page.getByTestId('ledger-rep-fin-upcoming-row')).toHaveCount(r.upcoming.length);
    if (r.large.length > 0) await expect(page.getByTestId('ledger-rep-fin-large').getByTestId('ledger-rep-fin-detail-line')).toHaveCount(r.large.length);
    const incomeDetails = page.getByTestId('ledger-rep-fin-details-income');
    expect(await incomeDetails.evaluate((d) => (d as HTMLDetailsElement).open)).toBe(false);
    await incomeDetails.locator('summary').click();
    const linesOf = (kind: 'income' | 'expense') => r.details.filter((g) => g.kind === kind).reduce((n, g) => n + g.lines.length, 0);
    await expect(incomeDetails.getByTestId('ledger-rep-fin-detail-line')).toHaveCount(linesOf('income'));
    await incomeDetails.locator('summary').click();
    // The contents take the reader to a part.
    await page.getByRole('navigation', { name: '財務レポートの目次' }).getByRole('button', { name: '貸借対照表', exact: true }).click();
    await expect(page.locator('#fin-sec-sheet')).toBeInViewport();
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: `${SHOTS}/financial-1280.png`, fullPage: true });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.getByTestId('ledger-rep-fin-charts').screenshot({ path: `${SHOTS}/financial-charts-1440.png` });
    // The dark theme takes the palette's dark steps (a picture to look at; the colours were checked with the palette's validator).
    const theme = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'));
    await page.getByTestId('ledger-rep-fin-charts').screenshot({ path: `${SHOTS}/financial-charts-1440-dark.png` });
    await page.evaluate((t) => (t === null ? document.documentElement.removeAttribute('data-theme') : document.documentElement.setAttribute('data-theme', t)), theme);
    await page.setViewportSize({ width: 1280, height: 720 });

    // 印刷する prints the report alone: the months by 科目 on paper, not on screen.
    await countPrints(page);
    await page.getByTestId('ledger-rep-fin-print').click();
    expect(await prints(page)).toBe(1);
    const paper = page.getByTestId('ledger-rep-fin-paper');
    await expect(paper).toHaveCount(1);
    await expect(paper).toBeHidden();
    await page.emulateMedia({ media: 'print' });
    await expect(paper).toBeVisible();
    await expect(paper.locator('h1')).toHaveText(`財務レポート（${year}年度）`);
    // A cover with the contents and the boxes to sign; 明細 only when asked for.
    await expect(paper.locator('.fin-cover')).toContainText('目次');
    await expect(paper.locator('.fin-cover-sign th')).toHaveCount(4);
    await expect(paper.locator('.fin-cover-toc')).not.toContainText('収入明細・支出明細');
    await expect(paper.locator('.fin-print-details')).toHaveCount(0);
    // The charts on paper too: the two SVG charts, the meters and the spending.
    await expect(paper.locator('.fin-charts-paper svg')).toHaveCount(2);
    await expect(paper.locator('.fin-charts-paper .fin-rank')).toHaveCount(Math.min(spent, 7) + (spent > 7 ? 1 : 0));
    const months = paper.locator('.fin-print-months');
    await expect(months).toBeVisible();
    await expect(months.locator('thead th')).toHaveCount(r.months.length + 2);
    await expect(months.locator('tbody tr')).toHaveCount(r.statement.length + 3);
    await expect(page.getByTestId('books')).toBeHidden();
    await expect(page.locator('.global-nav')).toBeHidden();
    await page.screenshot({ path: `${SHOTS}/financial-print.png`, fullPage: true });
    // The PDF the browser makes: A4 upright, with the months by 科目 on a landscape page of their own.
    const pdf = await page.pdf({ path: `${SHOTS}/financial.pdf`, preferCSSPageSize: true, format: 'A4' });
    const pages = [...pdf.toString('latin1').matchAll(/\/MediaBox\s*\[\s*[\d.]+\s+[\d.]+\s+([\d.]+)\s+([\d.]+)\s*\]/g)].map((m) => (Number(m[1]) > Number(m[2]) ? 'landscape' : 'upright'));
    expect(pages[0]).toBe('upright');
    expect(pages.filter((p) => p === 'landscape').length).toBeGreaterThanOrEqual(1);
    await page.emulateMedia({ media: 'screen' });
    await expect(paper).toBeHidden();
    // Asked for: 明細 on paper too, a line each.
    await page.getByTestId('ledger-rep-fin-with-details').check();
    await page.emulateMedia({ media: 'print' });
    await expect(paper.locator('.fin-print-details')).toHaveCount(2);
    await expect(paper.locator('.fin-print-details tbody tr')).toHaveCount(linesOf('income') + linesOf('expense'));
    await expect(paper.locator('.fin-cover-toc')).toContainText('収入明細・支出明細');
    await page.pdf({ path: `${SHOTS}/financial-with-details.pdf`, preferCSSPageSize: true, format: 'A4' });
    await page.emulateMedia({ media: 'screen' });
    await page.getByTestId('ledger-rep-fin-with-details').uncheck();

    // Two CSV files: 収支計算書 (a column a month, the totals last) and 貸借対照表 (a line a row).
    const statement = await savedCsv(page, 'ledger-rep-fin-csv', /^財務レポート_収支計算書_\d{4}年度_\d{4}-\d{2}-\d{2}まで\.csv$/, '"区分","グループ","科目","予算","実績","残り（予算 − 実績）"');
    expect(statement.length).toBe(1 + r.statement.length + 3);
    expect(statement.at(-1)).toContain('"収支差額（収入 − 支出）"');
    const sheet = await savedCsv(page, 'ledger-rep-fin-sheet-csv', /^財務レポート_貸借対照表_\d{4}年度_\d{4}-\d{2}-\d{2}まで\.csv$/, '"区分","項目"');
    expect(sheet.length).toBe(1 + r.sheet.length);
    const detailCsv = await savedCsv(page, 'ledger-rep-fin-detail-csv', /^財務レポート_明細_\d{4}年度_\d{4}-\d{2}-\d{2}まで\.csv$/, '"区分","科目","科目（補助科目まで）","発生日"');
    expect(detailCsv.length).toBe(1 + linesOf('income') + linesOf('expense'));

    // A day chosen: the report up to it.
    const day = r.months[0]!.through;
    await page.getByTestId('ledger-rep-fin-date').fill(day);
    const early: LedgerFinancialReport = await (await page.request.get(`/api/books/ledger/financial-report?fiscalYear=${year}&date=${day}`)).json();
    await expect(page.getByTestId('ledger-rep-fin-meta')).toContainText(`${early.yearFrom} 〜 ${day}`);
    await expect(page.getByTestId('ledger-rep-fin-month')).toHaveCount(1);
    await expect(page.getByTestId('ledger-rep-fin-income-total')).toContainText(money(early.income.actualYen));
    await expect(page.getByTestId('ledger-rep-fin-check')).toContainText('合っています');
  } finally {
    await setSwitch(editor, was);
    await editor.dispose();
  }
});

test.describe('a phone (375px, touch)', () => {
  test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });

  test('the report fits the width and every control is 44px high', async ({ page, playwright, baseURL }) => {
    mkdirSync(SHOTS, { recursive: true });
    const editor = await as(playwright, baseURL!, 'u-editor-c');
    const was = await switchIs(editor);
    try {
      await setSwitch(editor, true);
      await openReports(page);
      await page.getByTestId('ledger-rep-view-financial').click();
      await expect(page.getByTestId('ledger-rep-fin-row').first()).toBeVisible();
      await noSideScroll(page, '財務レポート');
      expect(await smallControls(page)).toEqual([]);
      await page.screenshot({ path: `${SHOTS}/financial-375.png`, fullPage: true });
      // The charts fit the phone's width too (the SVG charts are drawn at the pane's width).
      await expect(page.getByTestId('ledger-rep-fin-chart-month')).toHaveCount(await page.getByTestId('ledger-rep-fin-month').count());
      await page.getByTestId('ledger-rep-fin-charts').screenshot({ path: `${SHOTS}/financial-charts-375.png` });
      // The year's first day (usually nothing to draw yet), then the day shown before: the columns are drawn at the
      // phone's width, not at a width taken before there was a chart (the width is measured on the chart's frame).
      const shown = await page.getByTestId('ledger-rep-fin-date').inputValue();
      await page.getByTestId('ledger-rep-fin-date').fill(`${shown.slice(0, 4)}-01-01`);
      await expect(page.getByTestId('ledger-rep-fin-month')).toHaveCount(1);
      await page.getByTestId('ledger-rep-fin-date').fill(shown);
      await expect(page.getByTestId('ledger-rep-fin-month').first()).toBeVisible();
      await expect(page.getByTestId('ledger-rep-fin-chart-month').first()).toBeVisible();
      const fits = await page.getByTestId('ledger-rep-fin-chart-months').evaluate((fig) => Number(fig.querySelector('svg')?.getAttribute('width') ?? 0) <= fig.clientWidth);
      expect(fits).toBe(true);
      await noSideScroll(page, '財務レポート（日を変えたあと）');
    } finally {
      await setSwitch(editor, was);
      await editor.dispose();
    }
  });
});
