import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSuspenseAccount } from '../../src/shared/books-ledger.js';
import { orgNameKey } from '../../src/shared/organizations.js';
import { financialReport } from '../../src/server/books/ledger/financial.js';
import { balanceSheet, createTx, LedgerStore, listTotals, openItem, surplus } from '../../src/server/books/ledger/index.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks, type DemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// What the bookkeeping test of 2026-12-19 (記帳テストの指摘 v1) found missing from レポート and 帳簿 (2026-12-20):
// - K7: 未収・未払 lists 請求管理's invoices not paid yet, apart from 未収 (the single-entry book takes an invoice in when
//   it is paid): not in receivableYen nor in 貸借対照表, the rest of a part paid, past their deadline first, nothing of
//   振込名義 or the memo, and not twice when the book keeps the invoice as an item of its own.
// - N9: 残高と予算 gives the year's 収入・支出 of each month, as 財務レポート counts its months, adding up to the year;
//   帳簿 is narrowed to a period of 日付 with its totals of that period (to before from: 422).
// Synthetic names and amounts only; the demo's personas (u-viewer-b: 会計を見る, u-editor-c: 会計の確定, u-editor-a: neither).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const W = { actor: EDITOR, now: '2026-10-01T09:00:00.000Z' };

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-gaps-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string) => {
  const a = books.accounts().find((x) => x.name === name && x.sub === '');
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

async function demoApp() {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0, { bookVersion: '2' })!;
  expect(demo).not.toBeNull();
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, url: string, body?: unknown) => {
    const res = await app!.inject({
      method: body === undefined ? 'GET' : 'POST',
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, origin: ORIGIN, ...(body !== undefined ? { 'x-smm-csrf': '1', 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: res.json() as any };
  };
  return { demo, books: demo.ledger, call };
}

/** The demo's invoices of 2026 (300,000 and 5,000), the 5,000 one paid 2,500 of, and one more past its deadline. */
function invoices(demo: DemoBooks) {
  const p = demo.payments;
  const all = p.invoicesOfYear(2026);
  const small = all.find((i) => i.amount_yen === 5_000)!;
  const big = all.find((i) => i.amount_yen === 300_000)!;
  const part = p.deposits().find((d) => d.amount_yen === 2_500)!;
  expect(p.confirm(small.id, small.version, [part.id], null, EDITOR, W.now)).not.toBeNull();
  const org = demo.organizations.allOfYear(2026).find((o) => o.data.name === '合成食品工業')!;
  const late = p.createInvoice({ orgId: org.id, number: '', amountYen: 100_000, issuedOn: '2026-08-20', dueOn: '2026-09-15', payerKana: 'ゴウセイシヨクヒン', memo: '合成のメモ' }, { name: org.data.name, nameKey: orgNameKey(org.data.name), fiscalYear: 2026 }, 'gaps-late-invoice-0001', EDITOR, W.now);
  return { small: p.invoice(small.id)!, big, late };
}

describe('未収・未払 and 請求管理 (K7)', () => {
  it('lists the invoices not paid yet apart from 未収: the rest of each, past their deadline first, the total, and nothing of 振込名義', async () => {
    const { demo, books, call } = await demoApp();
    const { small, big, late } = invoices(demo);
    expect((await call(MEMBER, '/api/books/ledger/open-items?fiscalYear=2026')).status).toBe(403);
    const res = await call(VIEWER, '/api/books/ledger/open-items?fiscalYear=2026&date=2026-10-01');
    expect(res.status).toBe(200);
    const o = res.json;
    expect(o.invoices).toMatchObject({ fiscalYear: 2026, today: '2026-10-01', otherYears: { count: 0, totalYen: 0 } });
    expect(o.invoices.rows.map((r: { invoiceId: string }) => r.invoiceId)).toEqual([late.id, small.id, big.id]);
    expect(o.invoices.rows[0]).toEqual({ invoiceId: late.id, number: late.number, orgName: '合成食品工業', state: 'open', amountYen: 100_000, paidYen: 0, openYen: 100_000, issuedOn: '2026-08-20', dueOn: '2026-09-15', overdue: true });
    expect(o.invoices.rows[1]).toMatchObject({ state: 'partial', amountYen: 5_000, paidYen: 2_500, openYen: 2_500, overdue: false });
    expect(o.invoices.totalYen).toBe(100_000 + 2_500 + 300_000);
    expect(JSON.stringify(o.invoices)).not.toMatch(/ゴウセイ|合成のメモ/);
    // Not 未収 of the book: the figures of 未収 and 貸借対照表 are the book's alone.
    const ledger = LedgerStore.of(books);
    expect(o.receivableYen).toBe(balanceSheet(ledger, '2026-10-01').receivableYen);
    const sheet = (await call(VIEWER, '/api/books/ledger/balance-sheet?fiscalYear=2026&date=2026-10-01')).json;
    expect(sheet.receivableYen).toBe(o.receivableYen);
    // Their state is today's, whatever day the list is of. Another year's invoice is in its own year's list, and counted
    // apart in this one (an invoice of 2026 due in 2027 is not lost when the year shown is 2027).
    expect((await call(VIEWER, '/api/books/ledger/open-items?fiscalYear=2026&date=2026-03-31')).json.invoices.rows).toHaveLength(3);
    const org = demo.organizations.allOfYear(2026).find((x) => x.data.name === '合成後援会')!;
    const next = demo.payments.createInvoice({ orgId: org.id, number: '', amountYen: 30_000, issuedOn: '2027-01-10', dueOn: '2027-01-31', payerKana: '', memo: '' }, { name: org.data.name, nameKey: orgNameKey(org.data.name), fiscalYear: 2027 }, 'gaps-next-year-invoice-1', EDITOR, W.now);
    expect((await call(VIEWER, '/api/books/ledger/open-items?fiscalYear=2026')).json.invoices.otherYears).toEqual({ count: 1, totalYen: 30_000 });
    const of2027 = (await call(VIEWER, '/api/books/ledger/open-items?fiscalYear=2027&date=2027-01-31')).json.invoices;
    expect(of2027).toMatchObject({ fiscalYear: 2027, totalYen: 30_000, otherYears: { count: 3, totalYen: 402_500 } });
    expect(of2027.rows.map((r: { invoiceId: string }) => r.invoiceId)).toEqual([next.id]);
    // A paid one is not listed.
    const rest = demo.payments.deposits().find((d) => d.amount_yen === 300_000)!;
    expect(demo.payments.confirm(big.id, big.version, [rest.id], null, EDITOR, W.now)).not.toBeNull();
    const after = (await call(VIEWER, '/api/books/ledger/open-items?fiscalYear=2026')).json.invoices;
    expect(after.rows.map((r: { invoiceId: string }) => r.invoiceId)).toEqual([late.id, small.id]);
    expect(after.totalYen).toBe(102_500);
  });

  it('does not list an invoice twice once the book keeps it as an item of its own (owner payments)', async () => {
    const { demo, books, call } = await demoApp();
    const { late } = invoices(demo);
    const ledger = LedgerStore.of(books);
    openItem(ledger, { kind: 'receivable', owner: 'payments', ownerRef: late.id, accrualDate: '2026-08-20', dueDate: '2026-09-15', amountYen: 100_000, categoryId: idOf(books, '協賛金'), counterparty: '合成食品工業', memo: '協賛金（合成）', department: '渉外課' }, W);
    const o = (await call(VIEWER, '/api/books/ledger/open-items?fiscalYear=2026&date=2026-10-01')).json;
    expect(o.invoices.rows.map((r: { invoiceId: string }) => r.invoiceId)).not.toContain(late.id);
    expect(o.receivable.some((r: { counterparty: string; openYen: number }) => r.counterparty === '合成食品工業' && r.openYen === 100_000)).toBe(true);
  });
});

describe('where a transaction of 請求の入金 is taken back (U3)', () => {
  it('lists a cash receipt of 請求管理 under 帳簿に登録した入金 of 未記帳の入金, where it is taken back', async () => {
    const { demo, books, call } = await demoApp();
    const { big } = invoices(demo);
    const received = await call(EDITOR, '/api/books/ledger/invoices/receive-cash', { invoiceId: big.id, invoiceVersion: big.version, date: '2026-10-01', amountYen: 300_000, cashAccountId: idOf(books, '現金'), categoryId: idOf(books, '協賛金') });
    expect(received.status, JSON.stringify(received.json)).toBe(200);
    const tx = (await call(VIEWER, `/api/books/ledger/tx/${received.json.txId}`)).json.tx;
    expect(tx.editElsewhere).toContain('未記帳の入金（移行回収）');
    const state = (await call(VIEWER, '/api/books/ledger/deposits')).json;
    const booked = state.booked.find((d: { journalId: string }) => d.journalId === received.json.txId);
    expect(booked).toBeTruthy();
    expect((await call(EDITOR, '/api/books/ledger/deposits/unbook', { depositId: booked.depositId, reason: '試験で取り消す（合成）' })).json).toEqual({ unbooked: 1 });
    expect(LedgerStore.of(books).tx(received.json.txId)).toMatchObject({ voided: true });
  });
});

describe('the months of 残高と予算 and a period of 帳簿 (N9)', () => {
  it('gives each month of the year as 財務レポート counts it, adding up to the year', async () => {
    const { books, call } = await demoApp();
    const ledger = LedgerStore.of(books);
    // A spending of November paid in December, and one of December paid in November (前払).
    const tx = (date: string, accrualDate: string, amountYen: number, category: string) =>
      createTx(ledger, { kind: 'expense', date, accrualDate, amountYen, accountId: idOf(books, '普通預金'), toAccountId: null, categoryId: idOf(books, category), toCategoryId: null, counterparty: '合成商店', memo: '合成の取引', department: '総務課', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
    tx('2026-12-05', '2026-11-20', 3_300, '消耗品費');
    tx('2026-11-25', '2026-12-10', 1_100, '会議費');
    const r = (await call(VIEWER, '/api/books/ledger/report?fiscalYear=2026')).json;
    expect(r.months.map((m: { month: string }) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, '0')}`));
    for (const m of r.months) expect({ incomeYen: m.incomeYen, expenseYen: m.expenseYen, surplusYen: m.surplusYen }, m.month).toEqual(surplus(ledger, 2026, { from: m.from, through: m.through }));
    const sum = (k: 'incomeYen' | 'expenseYen' | 'surplusYen') => r.months.reduce((s: number, m: Record<string, number>) => s + m[k]!, 0);
    expect({ incomeYen: sum('incomeYen'), expenseYen: sum('expenseYen'), surplusYen: sum('surplusYen') }).toEqual(r.surplus);
    // The same as 財務レポート's months.
    const fr = financialReport(ledger, 2026, '2026-12-31');
    expect(r.months.map((m: { incomeYen: number }) => m.incomeYen)).toEqual(fr.income.byMonth);
    expect(r.months.map((m: { expenseYen: number }) => m.expenseYen)).toEqual(fr.expense.byMonth);
    // By 発生日: the November one in November, the December one in December.
    const nov = r.months.find((m: { month: string }) => m.month === '2026-11');
    expect(nov.expenseYen).toBe(surplus(ledger, 2026, { from: '2026-11-01', through: '2026-11-30' }).expenseYen);
    expect(nov.expenseYen).toBeGreaterThanOrEqual(3_300);
  });

  it('narrows 帳簿 to a period of 日付, with the totals of that period', async () => {
    const { books, call } = await demoApp();
    const ledger = LedgerStore.of(books);
    const bank = idOf(books, '普通預金');
    const tx = (kind: 'income' | 'expense', date: string, amountYen: number, category: string) =>
      createTx(ledger, { kind, date, accrualDate: date, amountYen, accountId: bank, toAccountId: null, categoryId: idOf(books, category), toCategoryId: null, counterparty: '合成の相手', memo: '期間の試験（合成）', department: '総務課', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
    tx('expense', '2026-10-31', 1_000, '消耗品費');
    tx('expense', '2026-11-01', 2_000, '消耗品費');
    tx('income', '2026-11-15', 5_000, '協賛金');
    tx('expense', '2026-11-30', 4_000, '会議費');
    tx('expense', '2026-12-01', 8_000, '消耗品費');
    const all = (await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026')).json;
    const res = await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&from=2026-11-01&to=2026-11-30');
    expect(res.status).toBe(200);
    const nov = res.json;
    expect(nov.txs.length).toBeGreaterThanOrEqual(3);
    for (const t of nov.txs) expect(t.date >= '2026-11-01' && t.date <= '2026-11-30', t.number).toBe(true);
    expect(nov.txs.map((t: { id: string }) => t.id)).toEqual(all.txs.filter((t: { date: string }) => t.date >= '2026-11-01' && t.date <= '2026-11-30').map((t: { id: string }) => t.id));
    const suspense = new Set(books.accounts().filter((a) => isSuspenseAccount(a)).map((a) => a.id));
    expect(nov.totals).toEqual(listTotals(nov.txs.map((t: { id: string }) => ledger.tx(t.id)!), undefined, suspense));
    // The words in it narrow the period's list; one day only; one side only.
    const words = (await call(VIEWER, `/api/books/ledger/tx?fiscalYear=2026&from=2026-11-01&to=2026-11-30&q=${encodeURIComponent('期間の試験')}`)).json;
    expect(words.totals).toMatchObject({ inYen: 5_000, outYen: 6_000 });
    expect((await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&from=2026-11-30&to=2026-11-30&q=%E6%9C%9F%E9%96%93')).json.totals).toMatchObject({ inYen: 0, outYen: 4_000 });
    expect((await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&from=2026-12-01&q=%E6%9C%9F%E9%96%93')).json.totals).toMatchObject({ outYen: 8_000 });
    // With one account: its balance on each row stays the 出納帳's.
    const one = (await call(VIEWER, `/api/books/ledger/tx?fiscalYear=2026&accountId=${bank}&from=2026-11-01&to=2026-11-30`)).json;
    const whole = (await call(VIEWER, `/api/books/ledger/tx?fiscalYear=2026&accountId=${bank}`)).json;
    for (const t of one.txs) expect(t.balanceYen, t.number).toBe(whole.txs.find((x: { id: string }) => x.id === t.id).balanceYen);
    // The end before the start is refused with the field; a day of another form is not a day.
    const back = await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&from=2026-11-30&to=2026-11-01');
    expect(back.status).toBe(422);
    expect(back.json.message).toContain('終わりの日');
    expect((await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&from=2026/11/01')).status).toBe(400);
    expect((await call(MEMBER, '/api/books/ledger/tx?fiscalYear=2026&from=2026-11-01')).status).toBe(403);
  });
});
