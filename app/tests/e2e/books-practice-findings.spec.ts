import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { bookYear, daysOf } from './books-year.js';
import { expect, loginAs, openBooksSection, openTab, resetSample, test } from './fixtures.js';

// What stopped or misled people new to 会計 in the practice (会計の練習場, 2026-12-28), on a laptop (1366×768):
// - the chosen tab stays readable under the mouse (the global button:hover painted it in the button colour);
// - 続けて登録: after an ATM line registered as a move, the next line of the same 摘要 opens at 移動, seen from its top, and
//   the button says which 区分 it registers;
// - 残高の比較 names a transaction the books have twice as the cause, and leads to it (from the bar and from the 出納帳);
// - 証憑: a file whose amount the books have already starts at 既存に添付, or says so beside 記帳して添付.
// 返金待ち's bar is in books-claims-mobile.spec.ts, 月次の報告 in books-month-close.spec.ts.
// The single-entry book (版 '2'), statements and filebox on for this file. The account, lines and files are this run's
// own (the books are shared by the specs of a worker). Synthetic only.

test.use({ server: 'ledger', viewport: { width: 1366, height: 768 } });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
const RUN = Date.now().toString(36).toUpperCase();
const SHOTS = '.tmp';
let { day, slash } = daysOf(2026);
let before: Record<string, boolean> = {};

async function as(playwright: { request: { newContext: (o: { baseURL: string }) => Promise<APIRequestContext> } }, baseURL: string, userId: string): Promise<APIRequestContext> {
  const ctx = await playwright.request.newContext({ baseURL });
  expect((await ctx.post('/api/session', { data: { userId } })).ok()).toBe(true);
  return ctx;
}

async function setSwitch(ctx: APIRequestContext, key: string, enabled: boolean): Promise<boolean> {
  const f = await (await ctx.get('/api/books/features')).json();
  const was = f.features.find((x: { key: string; enabled: boolean }) => x.key === key)?.enabled === true;
  if (was !== enabled) expect((await ctx.put('/api/books/features', { data: { expectedVersion: f.version, key, enabled } })).ok()).toBe(true);
  return was;
}

test.beforeAll(async ({ playwright, servers }) => {
  const url = await servers.url('ledger');
  const ctx = await as(playwright, url, 'u-editor-c');
  ({ day, slash } = daysOf(await bookYear(ctx)));
  before = { statements: await setSwitch(ctx, 'statements', true), filebox: await setSwitch(ctx, 'filebox', true) };
  await ctx.dispose();
  const admin = await as(playwright, url, 'u-admin');
  const access = await (await admin.get('/api/payments/admin/access')).json();
  expect((await admin.put('/api/payments/admin/access', { data: { expectedRevision: access.revision, userId: 'u-editor-c', permission: 'accounting.filebox', on: true } })).ok()).toBe(true);
  await admin.dispose();
});

test.afterAll(async ({ playwright, servers }) => {
  const ctx = await as(playwright, await servers.url('ledger'), 'u-editor-c');
  for (const [key, on] of Object.entries(before)) await setSwitch(ctx, key, on);
  await ctx.dispose();
});

test.beforeEach(async ({ page }) => {
  await resetSample(page);
});

type Account = { id: string; name: string; sub: string; title: string; kind: string; group: string; taxClass: string; version: number };
const accounts = async (editor: APIRequestContext) => (await (await editor.get('/api/books/settings')).json()).accounts as Account[];
const idOf = (all: Account[], name: string) => all.find((a) => a.name === name && a.sub === '')!.id;

/** A bank account of this run's own, its lines taken back and itself turned off afterwards. */
async function withBank(editor: APIRequestContext, sub: string, run: (bank: { id: string }, all: Account[]) => Promise<void>) {
  const all = await accounts(editor);
  const base = all.find((a) => a.name === '普通預金' && a.sub === '')!;
  const input = { name: '普通預金', sub, kind: base.kind, group: base.group, money: true, label: '', taxClass: base.taxClass, active: true };
  const made = await editor.post('/api/books/accounts', { data: { account: input } });
  expect(made.status(), await made.text()).toBe(201);
  const bank = (await made.json()).account as Account;
  try {
    await run(bank, all);
  } finally {
    const now = (await accounts(editor)).find((a) => a.id === bank.id)!;
    expect((await editor.put(`/api/books/accounts/${bank.id}`, { data: { expectedVersion: now.version, account: { ...input, active: false } } })).ok()).toBe(true);
  }
}

/** The lines of the account's statement, the balance going from 0. */
async function importRows(editor: APIRequestContext, bank: string, rows: [date: string, description: string, signed: number][]) {
  let balance = 0;
  const cells = rows.map(([date, description, signed], i) => {
    balance += signed;
    return { line: i + 2, date, description, deposit: signed > 0 ? String(signed) : '', withdrawal: signed < 0 ? String(-signed) : '', balance: String(balance) };
  });
  const preview = await (await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: true, rows: cells } })).json();
  expect((await editor.post('/api/books/ledger/statements/import', { data: { accountId: bank, dryRun: false, rows: cells, planToken: preview.planToken } })).ok()).toBe(true);
  const lines = await (await editor.get(`/api/books/ledger/statements/lines?accountId=${bank}`)).json();
  return lines.lines as { id: string; version: number; description: string }[];
}

let seq = 0;
async function expense(editor: APIRequestContext, over: object): Promise<{ id: string; number: string }> {
  seq += 1;
  const made = await editor.post('/api/books/ledger/tx', {
    data: { clientToken: `practice-tx-${RUN}-${seq}`, tx: { kind: 'expense', accrualDate: null, toAccountId: null, toCategoryId: null, counterparty: '', memo: '', department: '', ...over } },
  });
  expect(made.status(), await made.text()).toBe(201);
  return (await made.json()).tx;
}

/** The contrast of an element's words with what is behind them. */
const contrast = (l: Locator) =>
  l.evaluate((el) => {
    const rgb = (s: string) => (s.match(/[\d.]+/g) ?? []).map(Number);
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    let at: Element | null = el;
    let bg = [255, 255, 255, 1];
    for (; at; at = at.parentElement) {
      const c = rgb(getComputedStyle(at).backgroundColor);
      if (c.length === 3 || (c[3] ?? 0) > 0.99) {
        bg = c;
        break;
      }
    }
    const [a, b] = [lum(rgb(getComputedStyle(el).color).slice(0, 3)), lum(bg.slice(0, 3))].sort((x, y) => y - x) as [number, number];
    return (a + 0.05) / (b + 0.05);
  });

/** The account by its bank's name (the button says it both before and after the names are read). */
const openAccounts = async (page: Page, sub: string) => {
  await openBooksSection(page, 'accounts');
  const pick = page.getByTestId('money-accounts-pick').filter({ hasText: sub });
  await pick.click();
  await expect(pick).toHaveAttribute('aria-pressed', 'true');
};

test('口座: the next ATM line opens at 移動 from its top, and a transaction entered twice is named and opened', async ({ page, playwright, baseURL }) => {
  test.setTimeout(120_000);
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const sub = `合成練習銀行${RUN}`;
  await withBank(editor, sub, async (bank, all) => {
    const lines = await importRows(editor, bank.id, [
      [slash('12-01'), `ﾌﾘｺﾐ ｺﾞｳｾｲ${RUN}`, 50_000],
      [slash('12-02'), `ｺﾞｳｾｲﾌﾞﾝｸﾞ${RUN}`, -1_980],
      [slash('12-03'), `ATM ﾋｷﾀﾞｼ${RUN}`, -10_000],
      [slash('12-04'), `ATM ﾋｷﾀﾞｼ${RUN}`, -5_000],
    ]);
    const registered = await editor.post('/api/books/ledger/statements/register', {
      data: {
        items: [
          { lineId: lines[0]!.id, expectedVersion: lines[0]!.version, categoryId: idOf(all, '学内寄付金'), counterparty: '合成の会', memo: '', department: '' },
          { lineId: lines[1]!.id, expectedVersion: lines[1]!.version, categoryId: idOf(all, '消耗品費'), counterparty: '合成文具店', memo: '', department: '' },
        ],
      },
    });
    expect(registered.ok(), await registered.text()).toBe(true);
    // The same purchase by hand as well: in the books twice.
    const twice = await expense(editor, { date: day('12-02'), amountYen: 1_980, accountId: bank.id, categoryId: idOf(all, '消耗品費'), counterparty: '合成文具店', memo: `二重 ${RUN}` });

    await loginAs(page, 'u-editor-c');
    await openTab(page, 'books');
    await openAccounts(page, sub);
    const rows = page.getByTestId('stmt-row');
    await expect(rows).toHaveCount(2);
    await rows.filter({ hasText: '10,000' }).getByTestId('stmt-row-open').click();
    const pane = page.getByTestId('stmt-pane');
    const form = pane.getByTestId('tx-form');

    // The chosen tab and another under the mouse: read as well as without it.
    for (const tab of ['new', 'other'] as const) {
      const t = pane.getByTestId(`stmt-pane-tab-${tab}`);
      await t.hover();
      await expect.poll(() => contrast(t), { message: `② ③ の字が読める (${tab})` }).toBeGreaterThanOrEqual(4.5);
    }

    // The first one: 支出 as before, the button saying so, and 移動 once chosen.
    const submit = form.getByTestId('tx-submit');
    await expect(submit).toHaveText('「支出」で登録');
    await expect(form.getByTestId('tx-kind-note')).toHaveCount(0);
    await form.getByTestId('tx-kind-move').check();
    await expect(submit).toHaveText('「移動」で登録');
    await submit.click();

    // The next line opens by itself: 移動 already, why, and the pane from its top.
    await expect(pane).toContainText('5,000');
    await expect(form.getByTestId('tx-kind-move')).toBeChecked();
    await expect(form.getByTestId('tx-kind-note')).toContainText('前回の同じ摘要の行');
    await expect(submit).toHaveText('「移動」で登録');
    const head = pane.locator('#stmt-pane-head');
    await expect(head).toBeInViewport({ ratio: 1 });
    await expect(form.getByTestId('tx-kind-move')).toBeInViewport();
    await page.screenshot({ path: `${SHOTS}/practice-4-next-line.png` });
    await submit.click();
    await expect(page.getByTestId('stmt-row')).toHaveCount(0);

    // What is left is the purchase entered twice: named as the cause, and opened from the bar.
    await expect(page.getByTestId('stmt-rec-summary')).toContainText('12/04 の差 1,980円 は、明細と結び付いていない帳簿の取引 1 件のぶんです。');
    await expect(page.getByTestId('stmt-rec-summary')).toContainText('二重の記帳');
    await expect(page.getByTestId('stmt-rec-txs')).toHaveCount(0);
    await page.getByTestId('money-accounts-diff-parts').click();
    const list = page.getByTestId('stmt-rec-txs');
    await expect(list).toBeInViewport();
    await expect(list.getByTestId('stmt-rec-tx')).toHaveCount(1);
    await expect(list).toContainText('出金 1,980円');
    await page.screenshot({ path: `${SHOTS}/practice-3-reconcile.png` });
    await list.getByTestId('stmt-rec-tx-open').click();
    await expect(page.locator('.ledger-tx-pane')).toContainText(twice.number);
    await expect(page.locator('.ledger-tx-pane')).toContainText(`二重 ${RUN}`);

    // And from the 出納帳 of 帳票: a row's number opens its transaction.
    await openBooksSection(page, 'reports');
    await page.getByTestId('ledger-rep-view-docs').click();
    await expect(page.getByTestId('ledger-rep-doc-hub')).toBeVisible();
    // The cards there: the words stay readable under the mouse too.
    const card = page.getByTestId('ledger-rep-view-cashbook');
    await card.hover();
    await expect.poll(() => contrast(card.locator('strong, span').first())).toBeGreaterThanOrEqual(4.5);
    await card.click();
    await page.getByTestId('ledger-rep-cashbook-account').selectOption(bank.id);
    const open = page.getByRole('button', { name: `${twice.number} を帳簿で開く` });
    await expect(open).toBeVisible();
    await page.screenshot({ path: `${SHOTS}/practice-3-cashbook.png` });
    await open.click();
    await expect(page.locator('.ledger-tx-pane')).toContainText(`二重 ${RUN}`);
  });
  await editor.dispose();
});

test('証憑: a file whose amount the books have already starts at 既存に添付, then is warned of beside 記帳して添付', async ({ page, playwright, baseURL }) => {
  const editor = await as(playwright, baseURL!, 'u-editor-c');
  const all = await accounts(editor);
  // An amount no other spec uses.
  const amount = 610_000 + (Date.now() % 90_000);
  const put = async (memo: string, amountYen: number) => {
    const item = (await (await editor.post('/api/books/filebox', { multipart: { file: { name: `IMG_${RUN}_${memo}.png`, mimeType: 'image/png', buffer: PNG } } })).json()).item;
    expect((await editor.put(`/api/books/filebox/${item.id}`, { data: { expectedVersion: item.version, fields: { kind: 'receipt', docDate: day('12-05'), amountYen, partner: '合成文具店', memo: `${memo} ${RUN}` } } })).ok()).toBe(true);
    return item.id as string;
  };
  const tx = await expense(editor, { date: day('12-05'), amountYen: amount, accountId: idOf(all, '普通預金'), categoryId: idOf(all, '消耗品費'), counterparty: '合成文具店', memo: `文具 ${RUN}` });
  const first = await put('一枚目', amount);
  await put('二枚目', amount);
  await put('別の額', amount + 1);
  await loginAs(page, 'u-editor-c');
  await openTab(page, 'books');
  const openFile = async (memo: string) => {
    await openBooksSection(page, 'ledger');
    await openBooksSection(page, 'filebox');
    await page.getByTestId('filebox-filter-open').click();
    await page.getByTestId('filebox-card').filter({ hasText: `${memo} ${RUN}` }).click();
  };

  await openFile('一枚目');
  await expect(page.getByTestId('filebox-how-existing')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('filebox-same')).toContainText(`まだ領収書の付いていない記録が帳簿にあります：${tx.number}`);
  await page.screenshot({ path: `${SHOTS}/practice-2-filebox.png` });
  // Another way stays open, with the record named.
  await page.getByTestId('filebox-how-new').click();
  await expect(page.getByTestId('tx-form')).toBeVisible();
  await expect(page.getByTestId('filebox-same')).toContainText(`同じ金額の記録が帳簿にあります：${tx.number}`);
  await page.getByTestId('filebox-how-existing').click();
  await page.getByTestId('filebox-candidates').getByRole('listitem').filter({ hasText: tx.number }).getByRole('button', { name: /添付/ }).click();
  await expect.poll(async () => (await (await editor.get(`/api/books/filebox/${first}?state=all`)).json()).item.state).toBe('attached');

  // The record has its receipt now: 記帳して添付 as before, with a word about it.
  await openFile('二枚目');
  await expect(page.getByTestId('filebox-how-new')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('filebox-same')).toContainText('領収書は付いています');
  // Nothing of the amount: as before, nothing said.
  await openFile('別の額');
  await expect(page.getByTestId('filebox-how-new')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('tx-form')).toBeVisible();
  await expect(page.getByTestId('filebox-same')).toHaveCount(0);
  await editor.dispose();
});
