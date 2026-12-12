import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LARGE_EXPENSE_YEN, type FinancialStatementRow, type LedgerFinancialReport } from '../../src/shared/books-financial-report.js';
import {
  addDays,
  balanceSheet,
  categoryLines,
  categoryTotals,
  closeItemRemainder,
  createTx,
  LedgerStore,
  openItem,
  recategorizeTx,
  reportMonths,
  setOpening,
  settleItems,
  surplus,
  voidTx,
  yearCheck,
  yearMoney,
} from '../../src/server/books/ledger/index.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 財務レポート of the single-entry book (版 '2', 2026-12-12): GET /api/books/ledger/financial-report. Every figure is
// one ledger/read.ts counts for the same days: the totals are surplus, a 科目's are categoryTotals put together by name,
// a month's are categoryTotals and surplus of its days, 貸借対照表 is balanceSheet at the end of the day before the year
// and of the day, the money is yearMoney, what is owed adds up to balanceSheet's, the check is yearCheck up to the day.
// Synthetic names and amounts only; the demo's personas (u-viewer-b: 会計を見る, u-editor-c: 会計の確定, u-editor-a: a
// member without either).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const W = { actor: EDITOR, now: '2026-10-01T09:00:00.000Z' };
const URL = '/api/books/ledger/financial-report';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-financial-'));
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

/**
 * Every shape the report has to add up: an advance of December paid back in January, a cost paid after it arose and
 * one paid before, money received before the income arises, a withdrawn transaction, an item paid on its day, one
 * whose rest was given up, a payment whose 科目 changed afterwards, an account that starts inside the year, a 補助科目,
 * and money held for others (預り金 taken in and handed over, 仮受金 found to be a fee).
 */
function addRows(books: BooksStore) {
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const cash = idOf(books, '現金');
  const id = (name: string) => idOf(books, name);
  const tx = (kind: 'expense' | 'income', date: string, accrualDate: string, amountYen: number, accountId: string, categoryId: string, counterparty: string) =>
    createTx(ledger, { kind, date, accrualDate, amountYen, accountId, toAccountId: null, categoryId, toCategoryId: null, counterparty, memo: '合成の取引', department: '総務課', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  const item = (kind: 'payable' | 'receivable', owner: 'claim' | 'migration', ref: string, accrualDate: string, amountYen: number, category: string, counterparty: string) =>
    openItem(ledger, { kind, owner, ownerRef: ref, accrualDate, dueDate: null, amountYen, categoryId: id(category), counterparty, memo: '合成の項目', department: '当日運営課' }, W);

  const claim = item('payable', 'claim', 'cl-synthetic-0001', '2026-12-20', 12_000, '消耗品費', '合成の委員');
  settleItems(ledger, [{ itemId: claim.id, expectedVersion: claim.version }], { date: '2027-01-15', accountId: bank }, { ...W, by: 'claim' });
  tx('expense', '2026-06-20', '2026-06-01', 8_800, bank, id('賃借料'), '合成リース');
  tx('expense', '2026-09-25', '2027-02-01', 5_000, bank, id('会議費'), '合成会館');
  tx('income', '2026-11-10', '2027-01-05', 30_000, bank, id('出展料'), '合成物産');
  tx('income', '2026-03-15', '2026-03-15', 50_000, bank, id('協賛金'), '合成商事');
  const wrong = tx('expense', '2026-09-10', '2026-09-10', 7_000, cash, id('雑費'), '合成商店');
  voidTx(ledger, wrong.id, wrong.version, '入力の誤り（合成）', { ...W, by: 'manual' });
  const sameDay = item('payable', 'migration', 'synthetic-same-day', '2026-08-08', 4_400, '通信費', '合成通信');
  settleItems(ledger, [{ itemId: sameDay.id, expectedVersion: sameDay.version }], { date: '2026-08-08', accountId: bank }, { ...W, by: 'manual' });
  const short = item('receivable', 'migration', 'synthetic-short', '2026-07-01', 20_000, '協賛金', '合成工業');
  settleItems(ledger, [{ itemId: short.id, expectedVersion: short.version, amountYen: 15_000 }], { date: '2026-07-20', accountId: bank }, { ...W, by: 'manual' });
  const left = ledger.item(short.id)!;
  closeItemRemainder(ledger, left.id, left.version, '振込手数料を引かれた（合成）', W);
  const moved = item('payable', 'migration', 'synthetic-moved', '2026-05-10', 6_600, '雑費', '合成運輸');
  const [paid] = settleItems(ledger, [{ itemId: moved.id, expectedVersion: moved.version }], { date: '2026-05-30', accountId: bank }, { ...W, by: 'manual' });
  recategorizeTx(ledger, paid!.id, paid!.version, { categoryId: id('荷造運賃') }, '科目の誤り（合成）', W);
  // Still owed at the year's end: a cost of December paid in February.
  item('payable', 'claim', 'cl-synthetic-0002', '2026-12-05', 3_300, '事務用品費', '合成の委員');
  // A 補助科目: its 科目 name holds both.
  const sub = books.createAccount({ name: '通信費', sub: '合成の回線', kind: 'expense', group: '支出', money: false, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
  tx('expense', '2026-04-30', '2026-04-30', 2_200, bank, sub, '合成回線');
  // An account that starts inside the year.
  const second = books.createAccount({ name: '普通預金', sub: '合成の口座', kind: 'asset', group: '現金・預金', money: true, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
  setOpening(ledger, second, '2026-04-01', 40_000, 0, '', W);
  createTx(ledger, { kind: 'move', date: '2026-04-10', accrualDate: '2026-04-10', amountYen: 10_000, accountId: second, toAccountId: bank, categoryId: null, toCategoryId: null, counterparty: '', memo: '口座の移動（合成）', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  // Money held for others: no 収支 until the 付け替え, and then the fee only.
  const suspense = books.createAccount({ name: '仮受金', sub: '', kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
  tx('income', '2026-10-18', '2026-10-18', 3_000, cash, id('預り金'), '合成の拾得物');
  tx('expense', '2026-11-05', '2026-11-05', 1_000, cash, id('預り金'), '合成の持ち主');
  tx('income', '2026-10-20', '2026-10-20', 1_500, bank, suspense, '合成の振込人');
  createTx(ledger, { kind: 'reclass', date: '2026-11-20', accrualDate: '2026-11-20', amountYen: 1_500, accountId: null, toAccountId: null, categoryId: suspense, toCategoryId: id('出展料'), counterparty: '合成の振込人', memo: '出展料と分かった（合成）', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  // Money handed out to be settled (仮払金): an 資産 until the receipts come; then only what was spent is 支出.
  const advance = books.createAccount({ name: '仮払金', sub: '', kind: 'asset', group: 'その他の資産', money: false, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
  tx('expense', '2026-09-01', '2026-09-01', 5_000, cash, advance, '合成の委員');
  createTx(ledger, { kind: 'reclass', date: '2026-09-15', accrualDate: '2026-09-15', amountYen: 3_700, accountId: null, toAccountId: null, categoryId: advance, toCategoryId: id('消耗品費'), counterparty: '合成の委員', memo: '仮払の精算（合成）', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  tx('income', '2026-09-15', '2026-09-15', 1_300, cash, advance, '合成の委員');
  // Spending above 5 万円, one with a receipt and one without; a receipt on the 立替精算 of December (paid in 2027).
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
  const stage = tx('expense', '2026-07-10', '2026-07-10', 80_000, bank, id('賃借料'), '合成ステージ');
  books.addReceipt('tx', stage.id, { name: 'stage.png', type: 'image/png', data: PNG }, 5, EDITOR, W.now);
  const tent = tx('expense', '2026-07-12', '2026-07-12', 60_000, bank, id('賃借料'), '合成テント');
  books.addReceipt('claim', 'cl-synthetic-0001', { name: 'claim.png', type: 'image/png', data: PNG }, 5, EDITOR, W.now);
  return { ledger, suspense, advance, stage, tent };
}

async function demoApp(opts: { version?: '1' | '2'; on?: boolean } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // not JSON
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: json as any };
  };
  const switchOn = async () => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'financial-report', enabled: true })).status).toBe(200);
  };
  if (opts.on !== false) await switchOn();
  const report = async (fiscalYear: number, date?: string): Promise<LedgerFinancialReport> => {
    const res = await call(VIEWER, 'GET', `${URL}?fiscalYear=${fiscalYear}${date ? `&date=${date}` : ''}`);
    expect(res.status, `${fiscalYear} ${date ?? ''}`).toBe(200);
    return res.json as LedgerFinancialReport;
  };
  return { books, call, switchOn, report };
}

const sum = (xs: number[]) => xs.reduce((s, n) => s + n, 0);

describe('the order of the checks', () => {
  it('answers 404 while the part is off, 403 without the permission, 409 before the switch', async () => {
    const off = await demoApp({ on: false });
    expect((await off.call(VIEWER, 'GET', `${URL}?fiscalYear=2026`)).status).toBe(404);
    expect((await off.call(VIEWER, 'GET', '/api/books/me')).json.features).toMatchObject({ 'financial-report': false });
    await off.switchOn();
    expect((await off.call(MEMBER, 'GET', `${URL}?fiscalYear=2026`)).status).toBe(403);
    expect((await off.call(VIEWER, 'GET', `${URL}?fiscalYear=2026`)).status).toBe(200);
    await app?.close();
    app = null;
    const before = await demoApp({ version: '1' });
    const res = await before.call(VIEWER, 'GET', `${URL}?fiscalYear=2026`);
    expect(res.status).toBe(409);
    expect(res.json.message).toContain('まだ単式に切り替わっていません');
  });

  it('takes a day of the fiscal year only, and today kept inside the year without one', async () => {
    const { call, report } = await demoApp();
    expect((await call(VIEWER, 'GET', `${URL}?fiscalYear=2026&date=2025-12-31`)).status).toBe(422);
    expect((await call(VIEWER, 'GET', `${URL}?fiscalYear=2026&date=2027-01-01`)).status).toBe(422);
    expect((await call(VIEWER, 'GET', `${URL}?fiscalYear=2026&date=2026-02-30`)).status).toBe(422);
    // A parameter the report does not take is refused as the other routes refuse it.
    expect((await call(VIEWER, 'GET', `${URL}?fiscalYear=2026&from=2026-01-01`)).status).toBe(400);
    // The clock is 2026-10-01 (T0): this year up to today, a year that is over to its last day, a year to come its first.
    expect((await report(2026)).date).toBe('2026-10-01');
    expect((await report(2025)).date).toBe('2025-12-31');
    const next = await report(2027);
    expect(next.date).toBe('2027-01-01');
    expect(next.months.map((m) => [m.from, m.through])).toEqual([['2027-01-01', '2027-01-01']]);
  });
});

describe('the report against what the book counts', () => {
  it('picks read.ts figures on any day of the year', async () => {
    const { books, report } = await demoApp();
    const { ledger } = addRows(books);
    const days = ['2026-01-01', '2026-03-31', '2026-04-10', '2026-06-15', '2026-08-08', '2026-10-19', '2026-11-30', '2026-12-31', '2027-01-15', '2027-03-31', '2027-12-31'];
    for (const day of days) {
      const year = ledger.yearOf(day);
      const r = await report(year, day);
      const label = `${year} up to ${day}`;
      expect(r.date, label).toBe(day);
      expect(r.months, label).toEqual(reportMonths(r.yearFrom, day));

      // The totals: surplus of the same days, and each month's of its days.
      const whole = surplus(ledger, year, { through: day });
      expect([r.income.actualYen, r.expense.actualYen, r.surplus.actualYen], label).toEqual([whole.incomeYen, whole.expenseYen, whole.surplusYen]);
      r.months.forEach((m, i) => {
        const s = surplus(ledger, year, { from: m.from, through: m.through });
        expect([r.income.byMonth[i], r.expense.byMonth[i], r.surplus.byMonth[i]], `${label} ${m.month}`).toEqual([s.incomeYen, s.expenseYen, s.surplusYen]);
      });
      expect(sum(r.income.byMonth), label).toBe(r.income.actualYen);
      expect(sum(r.expense.byMonth), label).toBe(r.expense.actualYen);

      // Each 科目 name: categoryTotals of its 科目 (補助科目 together), its months adding up to it; the rows to the totals.
      const byName = new Map<string, number>();
      for (const c of categoryTotals(ledger, year, { through: day })) byName.set(`${c.kind}:${c.name}`, (byName.get(`${c.kind}:${c.name}`) ?? 0) + c.actualYen);
      for (const row of r.statement) {
        expect(row.actualYen, `${label} ${row.name}`).toBe(byName.get(`${row.kind}:${row.name}`) ?? 0);
        expect(sum(row.byMonth), `${label} ${row.name} by month`).toBe(row.actualYen);
      }
      const rowsOf = (kind: FinancialStatementRow['kind']) => r.statement.filter((s) => s.kind === kind);
      expect(sum(rowsOf('income').map((s) => s.actualYen)), label).toBe(r.income.actualYen);
      expect(sum(rowsOf('expense').map((s) => s.actualYen)), label).toBe(r.expense.actualYen);
      r.months.forEach((m, i) => {
        expect(sum(rowsOf('income').map((s) => s.byMonth[i]!)), `${label} ${m.month}`).toBe(r.income.byMonth[i]);
        expect(sum(rowsOf('expense').map((s) => s.byMonth[i]!)), `${label} ${m.month}`).toBe(r.expense.byMonth[i]);
      });

      // 貸借対照表 at the end of the day before the year and of the day.
      const start = balanceSheet(ledger, r.startDate);
      const end = balanceSheet(ledger, day);
      expect(r.startDate, label).toBe(addDays(r.yearFrom, -1));
      const line = (key: string) => r.sheet.find((l) => l.key === key)!;
      for (const [key, field] of [
        ['money', 'moneyYen'],
        ['receivable', 'receivableYen'],
        ['prepaid', 'prepaidYen'],
        ['assets', 'assetsYen'],
        ['payable', 'payableYen'],
        ['deferred', 'deferredYen'],
        ['liabilities', 'liabilitiesYen'],
        ['net', 'netYen'],
      ] as const) {
        expect([line(key).startYen, line(key).endYen, line(key).changeYen], `${label} ${key}`).toEqual([start[field], end[field], end[field] - start[field]]);
      }
      // 仮払 and 預り, when the book has such an account.
      for (const [key, field] of [
        ['advance', 'advanceYen'],
        ['held', 'heldYen'],
      ] as const) {
        const l = r.sheet.find((x) => x.key === key);
        if (l) expect([l.startYen, l.endYen], `${label} ${key}`).toEqual([start[field], end[field]]);
        else expect([start[field], end[field]], `${label} ${key}`).toEqual([0, 0]);
      }
      for (const a of end.byAccount) expect(line(`money:${a.accountId}`).endYen, `${label} ${a.title}`).toBe(a.balanceYen);
      for (const a of start.byAccount) expect(line(`money:${a.accountId}`).startYen, `${label} ${a.title}`).toBe(a.balanceYen);
      expect(sum(r.sheet.filter((l) => l.key.startsWith('money:')).map((l) => l.endYen)), label).toBe(end.moneyYen);

      // The trend chart: 貸借対照表 at the end of each month's last day counted, the last one the report's day.
      expect(r.monthEnds.map((e) => e.date), label).toEqual(r.months.map((m) => m.through));
      for (const e of r.monthEnds) {
        const s = balanceSheet(ledger, e.date);
        expect([e.moneyYen, e.netYen], `${label} ${e.month}`).toEqual([s.moneyYen, s.netYen]);
      }
      expect(r.monthEnds.at(-1), label).toMatchObject({ moneyYen: end.moneyYen, netYen: end.netYen });
      // The money of the year, what is owed by kind, and the check.
      expect(r.money, label).toEqual(yearMoney(ledger, year, day));
      const owed = (kind: string) => sum(r.open.filter((g) => g.kind === kind).map((g) => g.amountYen));
      expect([owed('receivable'), owed('payable'), owed('prepaid'), owed('deferred')], label).toEqual([end.receivableYen, end.payableYen, end.prepaidYen, end.deferredYen]);
      const check = yearCheck(ledger, year, day);
      expect(r.check, label).toEqual({ netStartYen: check.netStartYen, netEndYen: check.netEndYen, surplusYen: check.surplusYen, openingsAddedYen: check.openingsAddedYen, differenceYen: check.differenceYen, unexplainedYen: check.unexplainedYen });
      expect(r.check.unexplainedYen, label).toBe(0);
      expect(r.check.netStartYen + r.check.surplusYen + r.check.openingsAddedYen, label).toBe(r.check.netEndYen);
      expect(r.check.netEndYen, label).toBe(end.netYen);
    }
  });

  it('counts by 発生日: what arose in a month is in that month, wherever its money moved', async () => {
    const { books, report } = await demoApp();
    addRows(books);
    const r = await report(2026, '2026-12-31');
    const month = (m: string) => r.months.findIndex((x) => x.month === m);
    const row = (name: string) => r.statement.find((s) => s.name === name)!;
    // 賃借料 arose in June (paid on the 20th), the advance of December is spending of December though paid in 2027.
    expect(row('賃借料').byMonth[month('2026-06')]).toBe(8_800);
    expect(row('消耗品費').byMonth[month('2026-12')]).toBeGreaterThanOrEqual(12_000);
    // Money received in November for an income of 2027 is not 2026's income: it is 前受 on the sheet.
    expect(r.sheet.find((l) => l.key === 'deferred')!.endYen).toBeGreaterThanOrEqual(30_000);
    // The 補助科目 is inside its 科目 name, in April.
    expect(row('通信費').byMonth[month('2026-04')]).toBeGreaterThanOrEqual(2_200);
    // The withdrawn transaction counts nowhere; the given-up rest of 協賛金 neither.
    expect(r.statement.find((s) => s.name === '雑費')?.byMonth[month('2026-09')] ?? 0).toBe(0);
    expect(row('協賛金').byMonth[month('2026-07')]).toBe(15_000);
    // 2027: the 前受 of November arises in January, the 前払 of September in February.
    const next = await report(2027, '2027-03-31');
    expect(next.statement.find((s) => s.name === '出展料')!.byMonth[0]).toBeGreaterThanOrEqual(30_000);
    expect(next.statement.find((s) => s.name === '会議費')!.byMonth[1]).toBeGreaterThanOrEqual(5_000);
  });

  it('keeps 仮払金 out of the 収支 and in the assets until it is settled', async () => {
    const { books, report } = await demoApp();
    const { ledger, advance } = addRows(books);
    const handed = await report(2026, '2026-09-10');
    expect(handed.statement.map((s) => s.name)).not.toContain('仮払金');
    expect(handed.sheet.find((l) => l.key === 'advance')).toMatchObject({ section: 'assets', endYen: 5_000 });
    expect(handed.sheet.find((l) => l.key === `advance:${advance}`)!.endYen).toBe(5_000);
    expect(handed.check.unexplainedYen).toBe(0);
    // Settled on the 15th: 3,700 of 消耗品費 in September, the change back in the cash, nothing left.
    const settled = await report(2026, '2026-09-30');
    expect(settled.sheet.find((l) => l.key === 'advance')!.endYen).toBe(0);
    const supplies = settled.statement.find((s) => s.name === '消耗品費')!;
    expect(supplies.byMonth[settled.months.findIndex((m) => m.month === '2026-09')]).toBe(3_700);
    expect(balanceSheet(ledger, '2026-09-30').advanceYen).toBe(0);
    expect(settled.check.unexplainedYen).toBe(0);
  });

  it('keeps money held for others out of the 収支 and in the liabilities', async () => {
    const { books, report } = await demoApp();
    const { ledger, suspense } = addRows(books);
    const r = await report(2026, '2026-12-31');
    expect(r.statement.map((s) => s.name)).not.toContain('預り金');
    expect(r.statement.map((s) => s.name)).not.toContain('仮受金');
    const held = r.sheet.find((l) => l.key === 'held')!;
    expect(held.section).toBe('liabilities');
    expect(held.endYen).toBe(balanceSheet(ledger, '2026-12-31').heldYen);
    expect(held.endYen).toBe(2_000);
    // 仮受金 is empty again after the 付け替え; the fee is 出展料 of November.
    expect(r.sheet.find((l) => l.key === `held:${suspense}`)!.endYen).toBe(0);
    const fee = r.statement.find((s) => s.name === '出展料')!;
    expect(fee.byMonth[r.months.findIndex((m) => m.month === '2026-11')]).toBeGreaterThanOrEqual(1_500);
    // In October the 仮受金 was still a liability, not income.
    const october = await report(2026, '2026-10-31');
    expect(october.sheet.find((l) => l.key === `held:${suspense}`)!.endYen).toBe(1_500);
    expect(october.check.unexplainedYen).toBe(0);
  });

  it('joins the budget by 科目 name, with what is left', async () => {
    const { books, report } = await demoApp();
    addRows(books);
    books.setBudget(
      2026,
      [
        { accountName: '協賛金', amountYen: 100_000 },
        { accountName: '通信費', amountYen: 10_000 },
        { accountName: '保険料', amountYen: 5_000 },
      ],
      EDITOR,
      W.now,
    );
    const r = await report(2026, '2026-12-31');
    expect(r.budgetSet).toBe(true);
    const row = (name: string) => r.statement.find((s) => s.name === name)!;
    expect(row('協賛金')).toMatchObject({ kind: 'income', budgetYen: 100_000 });
    expect(row('協賛金').remainingYen).toBe(100_000 - row('協賛金').actualYen);
    expect(row('通信費').remainingYen).toBe(10_000 - row('通信費').actualYen);
    // A budget without anything spent yet is a row of its own.
    expect(row('保険料')).toMatchObject({ kind: 'expense', budgetYen: 5_000, actualYen: 0, remainingYen: 5_000 });
    // A 科目 without a budget: no budget, nothing left to show.
    expect(row('賃借料')).toMatchObject({ budgetYen: null, remainingYen: null });
    expect(r.income.budgetYen).toBe(100_000);
    expect(r.expense.budgetYen).toBe(15_000);
    expect(r.surplus.budgetYen).toBe(85_000);
    expect(r.income.remainingYen).toBe(100_000 - r.income.actualYen);
    // Another year without a budget.
    const next = await report(2027, '2027-12-31');
    expect(next.budgetSet).toBe(false);
    expect([next.income.budgetYen, next.expense.budgetYen, next.surplus.budgetYen]).toEqual([null, null, null]);
  });

  it('sorts what is owed by kind and where it is kept, adding up to the sheet', async () => {
    const { books, report } = await demoApp();
    const { ledger } = addRows(books);
    const r = await report(2026, '2026-12-31');
    const kinds = r.open.map((g) => g.kind);
    expect(kinds).toEqual([...kinds].sort((x, y) => ['receivable', 'payable', 'prepaid', 'deferred'].indexOf(x) - ['receivable', 'payable', 'prepaid', 'deferred'].indexOf(y)));
    const claims = r.open.find((g) => g.kind === 'payable' && g.source === 'claim')!;
    expect(claims).toMatchObject({ kindLabel: '未払', sourceLabel: '立替精算' });
    expect(claims.count).toBeGreaterThanOrEqual(2);
    expect(r.open.find((g) => g.kind === 'prepaid')).toMatchObject({ source: 'tx', amountYen: balanceSheet(ledger, '2026-12-31').prepaidYen });
    for (const g of r.open) expect(g.count, `${g.kind}:${g.source}`).toBeGreaterThan(0);
  });
});

describe('the parts for the monthly report and the statements (明細・部局・これからの入金と支払・今月と前の月)', () => {
  it('lists every part of each 科目, adding up to 収支計算書, the 部局 and the sheet', async () => {
    const { books, report } = await demoApp();
    const { ledger } = addRows(books);
    for (const day of ['2026-03-31', '2026-07-31', '2026-10-19', '2026-12-31', '2027-01-15', '2027-03-31']) {
      const year = ledger.yearOf(day);
      const r = await report(year, day);
      const label = `${year} up to ${day}`;
      // categoryLines are the parts of categoryTotals.
      const sums = new Map<string, number>();
      for (const l of categoryLines(ledger, year, { through: day })) sums.set(l.categoryId, (sums.get(l.categoryId) ?? 0) + l.amountYen);
      for (const c of categoryTotals(ledger, year, { through: day })) expect(sums.get(c.categoryId) ?? 0, `${label} ${c.title}`).toBe(c.actualYen);
      // A group a row of 収支計算書 with something in it; its lines add up to the row's 実績.
      for (const g of r.details) {
        const row = r.statement.find((s) => s.kind === g.kind && s.name === g.name)!;
        expect(row, `${label} ${g.name}`).toBeDefined();
        expect(g.totalYen, `${label} ${g.name}`).toBe(row.actualYen);
        expect(sum(g.lines.map((l) => l.amountYen)), `${label} ${g.name}`).toBe(g.totalYen);
      }
      for (const s of r.statement.filter((x) => x.actualYen !== 0)) expect(r.details.some((g) => g.kind === s.kind && g.name === s.name), `${label} ${s.name}`).toBe(true);
      // The 部局 add up to the totals.
      expect(sum(r.departments.map((d) => d.incomeYen)), label).toBe(r.income.actualYen);
      expect(sum(r.departments.map((d) => d.expenseYen)), label).toBe(r.expense.actualYen);
      for (const d of r.departments) expect(d.surplusYen, `${label} ${d.department}`).toBe(d.incomeYen - d.expenseYen);
      // The large spending: every spending line above the line, and no other.
      const above = r.details.filter((g) => g.kind === 'expense').flatMap((g) => g.lines).filter((l) => l.amountYen > LARGE_EXPENSE_YEN);
      expect(r.large.map((l) => l.key).sort(), label).toEqual(above.map((l) => l.key).sort());
      // What is to come in or go out adds up to the sheet of the day, by the day due (those without one last).
      const end = balanceSheet(ledger, day);
      expect(sum(r.upcoming.filter((u) => u.kind === 'receivable').map((u) => u.amountYen)), label).toBe(end.receivableYen);
      expect(sum(r.upcoming.filter((u) => u.kind === 'payable').map((u) => u.amountYen)), label).toBe(end.payableYen);
      const dues = r.upcoming.map((u) => u.due);
      const firstNone = dues.indexOf(null);
      if (firstNone >= 0) expect(dues.slice(firstNone).every((d) => d === null), label).toBe(true);
      const set = dues.filter((d): d is string => d !== null);
      expect(set, label).toEqual([...set].sort());
    }
  });

  it('counts the receipts of a transaction and of the 立替精算 it belongs to, and lists the spending above 5 万円', async () => {
    const { books, report } = await demoApp();
    const { stage, tent } = addRows(books);
    const r = await report(2026, '2026-12-31');
    const line = (txId: string) => r.details.flatMap((g) => g.lines).find((l) => l.key.startsWith(`tx:${txId}:`))!;
    expect(line(stage.id)).toMatchObject({ amountYen: 80_000, receipts: 1, kindLabel: '支出', title: '賃借料', date: '2026-07-10' });
    expect(line(tent.id)).toMatchObject({ amountYen: 60_000, receipts: 0 });
    expect(r.large.map((l) => l.amountYen)).toEqual(expect.arrayContaining([80_000, 60_000]));
    expect(r.large.every((l) => l.amountYen > LARGE_EXPENSE_YEN)).toBe(true);
    // The advance of December paid back in January: 2026's spending (its 発生日), its payment the line, with the claim's receipt.
    const claim = r.details.flatMap((g) => g.lines).find((l) => l.counterparty === '合成の委員' && l.amountYen === 12_000)!;
    expect(claim).toMatchObject({ via: 'tx', kindLabel: '支出', receipts: 1, accrualDate: '2026-12-20', date: '2027-01-15' });
    // One still owed (the other advance): an item line, its claim without a receipt.
    expect(r.details.flatMap((g) => g.lines).find((l) => l.via === 'item' && l.amountYen === 3_300)).toMatchObject({ kindLabel: '未払', receipts: 0, date: null, sourceLabel: '立替精算' });
    // A 付け替え has no receipts; it is a line in each 科目 it touches.
    const reclass = r.details.flatMap((g) => g.lines).filter((l) => l.kindLabel === '付け替え');
    expect(reclass.length).toBeGreaterThan(0);
    for (const l of reclass) expect(l.receipts).toBeNull();
    // Paid back in 2027: in 2027 its payment counts the claim's receipt too (it is 2026's spending, so not in 2027's 明細).
    const next = await report(2027, '2027-01-31');
    expect(next.details.flatMap((g) => g.lines).some((l) => l.counterparty === '合成の委員' && l.amountYen === 12_000)).toBe(false);
  });

  it('compares the month of the day with the whole month before, also across the year\'s start', async () => {
    const { books, report } = await demoApp();
    const { ledger } = addRows(books);
    const figures = (year: number, from: string, through: string) => {
      const s = surplus(ledger, year, { from, through });
      const b = balanceSheet(ledger, through);
      return { from, through, incomeYen: s.incomeYen, expenseYen: s.expenseYen, surplusYen: s.surplusYen, moneyYen: b.moneyYen, netYen: b.netYen };
    };
    const july = await report(2026, '2026-07-20');
    expect(july.compare.current).toMatchObject({ label: '2026年7月', ...figures(2026, '2026-07-01', '2026-07-20') });
    expect(july.compare.previous).toMatchObject({ label: '2026年6月', ...figures(2026, '2026-06-01', '2026-06-30') });
    const january = await report(2027, '2027-01-15');
    expect(january.compare.current).toMatchObject({ label: '2027年1月', ...figures(2027, '2027-01-01', '2027-01-15') });
    expect(january.compare.previous).toMatchObject({ label: '2026年12月', ...figures(2026, '2026-12-01', '2026-12-31') });
  });
});