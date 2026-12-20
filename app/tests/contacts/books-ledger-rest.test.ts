import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSuspenseAccount } from '../../src/shared/books-ledger.js';
import { compareDepartments } from '../../src/shared/departments.js';
import { createTx, departmentTotals, LedgerStore, openAt, openItem, surplus, voidTx } from '../../src/server/books/ledger/index.js';
import { upcomingOf } from '../../src/server/books/ledger-screens/tx-routes.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// What the bookkeeping test's second run (記帳テスト 再試験 2026-12-20) still found in レポート and 帳簿:
// - C-5: 残高と予算 gives the year's 収入・支出 of each 部局, counted as the year's 収支 (by 発生日, with what is still
//   owed), adding up to it, in the committee's order with 部局なし last; 帳簿 is narrowed to those without a 部局.
// - B-6: each transaction of 帳簿 says whether its money moves after today ('open' when 未収・未払 counts it today,
//   'planned' when it is only to come), and the list is narrowed to those (upcoming=1). 'open' is what openAt counts.
// Synthetic names and amounts only; the demo's personas (u-viewer-b: 会計を見る, u-editor-c: 会計の確定, u-editor-a: neither).
// The clock is T0 (2026-10-01 in Japan): today is 2026-10-01.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const W = { actor: EDITOR, now: '2026-10-01T09:00:00.000Z' };
const TODAY = '2026-10-01';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-rest-'));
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
  const call = async (persona: string, url: string) => {
    const res = await app!.inject({ method: 'GET', url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, origin: ORIGIN } });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: res.json() as any };
  };
  const books = demo.ledger;
  const ledger = LedgerStore.of(books);
  type Kind = 'income' | 'expense' | 'move';
  const tx = (kind: Kind, f: { date: string; accrualDate?: string; amountYen: number; category?: string; account?: string; to?: string; department?: string; memo?: string }) =>
    createTx(
      ledger,
      {
        kind,
        date: f.date,
        accrualDate: f.accrualDate ?? f.date,
        amountYen: f.amountYen,
        accountId: idOf(books, f.account ?? '普通預金'),
        toAccountId: kind === 'move' ? idOf(books, f.to ?? '現金') : null,
        categoryId: kind === 'move' ? null : idOf(books, f.category ?? '消耗品費'),
        toCategoryId: null,
        counterparty: '合成の相手',
        memo: f.memo ?? '残りの直しの試験（合成）',
        department: f.department ?? '',
        source: 'manual',
        sourceRef: null,
      },
      { ...W, by: 'manual' },
    );
  return { books, ledger, call, tx };
}

describe('部局ごとの収支 of 残高と予算 (C-5)', () => {
  it('gives each 部局 counted as the year\'s 収支, in the committee\'s order with 部局なし last, adding up to the year', async () => {
    const { books, ledger, call, tx } = await demoApp();
    // Spending of 広報課 paid, and owed (an item still open counts by its 発生日, as the year's 収支 does).
    tx('expense', { date: '2026-09-10', amountYen: 12_340, department: '広報課' });
    tx('expense', { date: '2026-10-20', accrualDate: '2026-09-25', amountYen: 5_000, department: '広報課' });
    openItem(ledger, { kind: 'payable', owner: 'bill', ownerRef: 'rest-bill-0001', accrualDate: '2026-09-28', dueDate: '2026-10-31', amountYen: 7_700, categoryId: idOf(books, '消耗品費'), counterparty: '合成印刷', memo: '未払の請求（合成）', department: '広報課' }, W);
    tx('income', { date: '2026-09-15', amountYen: 30_000, category: '協賛金', department: '企画課' });
    tx('expense', { date: '2026-09-16', amountYen: 900, department: '' });
    // A 移動 is no 収入・支出 (with its 部局, it adds nothing); a withdrawn one counts nowhere.
    tx('move', { date: '2026-09-17', amountYen: 50_000, department: '会場課' });
    const gone = tx('expense', { date: '2026-09-18', amountYen: 99_999, department: '会場課' });
    voidTx(ledger, gone.id, gone.version, '試験で取り消す（合成）', { ...W, by: 'manual' });

    expect((await call(MEMBER, '/api/books/ledger/report?fiscalYear=2026')).status).toBe(403);
    const res = await call(VIEWER, '/api/books/ledger/report?fiscalYear=2026');
    expect(res.status).toBe(200);
    const rows = res.json.departments as { department: string; incomeYen: number; expenseYen: number; surplusYen: number }[];
    // The figures of departmentTotals (財務レポート's 部局ごとの収支), each with its 収支差, none all 0.
    const expected = departmentTotals(ledger, 2026)
      .filter((d) => d.incomeYen !== 0 || d.expenseYen !== 0)
      .map((d) => ({ department: d.department, incomeYen: d.incomeYen, expenseYen: d.expenseYen, surplusYen: d.incomeYen - d.expenseYen }));
    expect([...rows].sort((x, y) => x.department.localeCompare(y.department))).toEqual([...expected].sort((x, y) => x.department.localeCompare(y.department)));
    expect(rows.map((d) => d.department)).not.toContain('会場課');
    // 広報課: what was paid, what was booked to be paid later, and the bill still owed.
    const pr = rows.find((d) => d.department === '広報課')!;
    expect(pr.expenseYen).toBe(departmentTotals(ledger, 2026).find((d) => d.department === '広報課')!.expenseYen);
    expect(pr.expenseYen).toBeGreaterThanOrEqual(12_340 + 5_000 + 7_700);
    expect(rows.find((d) => d.department === '企画課')).toMatchObject({ incomeYen: 30_000 });
    // In the committee's order, 部局なし last; the rows add up to the year's 収支.
    const named = rows.filter((d) => d.department !== '').map((d) => d.department);
    expect(named).toEqual([...named].sort(compareDepartments));
    expect(rows.at(-1)!.department).toBe('');
    expect(rows.at(-1)!.expenseYen).toBeGreaterThanOrEqual(900);
    const sum = (k: 'incomeYen' | 'expenseYen' | 'surplusYen') => rows.reduce((s, d) => s + d[k], 0);
    expect({ incomeYen: sum('incomeYen'), expenseYen: sum('expenseYen'), surplusYen: sum('surplusYen') }).toEqual(surplus(ledger, 2026));
    expect(res.json.surplus).toEqual(surplus(ledger, 2026));
    // Another year: its own (none here).
    expect((await call(VIEWER, '/api/books/ledger/report?fiscalYear=2027')).json.departments).toEqual([]);
  });

  it('narrows 帳簿 to the transactions without a 部局 (noDepartment=1), and to one 部局 as before', async () => {
    const { call, tx } = await demoApp();
    tx('expense', { date: '2026-09-16', amountYen: 900, department: '' });
    tx('expense', { date: '2026-09-17', amountYen: 800, department: '広報課' });
    const none = (await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&noDepartment=1')).json;
    expect(none.txs.length).toBeGreaterThan(0);
    for (const t of none.txs) expect(t.department, t.number).toBe('');
    const all = (await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026')).json;
    expect(none.txs.map((t: { id: string }) => t.id)).toEqual(all.txs.filter((t: { department: string }) => t.department === '').map((t: { id: string }) => t.id));
    const pr = (await call(VIEWER, `/api/books/ledger/tx?fiscalYear=2026&department=${encodeURIComponent('広報課')}`)).json;
    expect(pr.txs.length).toBeGreaterThan(0);
    for (const t of pr.txs) expect(t.department).toBe('広報課');
    expect((await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&noDepartment=yes')).status).toBe(400);
  });
});

describe('what is still to be paid or received on 帳簿 (B-6)', () => {
  it('says which transactions move their money after today, as 未収・未払 counts them, and narrows to those', async () => {
    const { books, ledger, call, tx } = await demoApp();
    const payLater = tx('expense', { date: '2026-10-02', accrualDate: '2026-09-25', amountYen: 33_000, memo: '後で払う（合成）' });
    const paidToday = tx('expense', { date: TODAY, accrualDate: '2026-09-25', amountYen: 1_100, memo: '今日払った（合成）' });
    const toCome = tx('income', { date: '2026-10-20', accrualDate: TODAY, amountYen: 50_000, category: '協賛金', memo: '後で入る（合成）' });
    const prepaid = tx('expense', { date: '2026-11-01', accrualDate: '2026-10-15', amountYen: 2_200, memo: '先の支出（合成）' });
    const moving = tx('move', { date: '2026-10-05', amountYen: 10_000, memo: '先の移動（合成）' });
    // 預り金 keeps its 発生日 on its 日付 (held_accrual): its money to come is never 未収.
    const held = tx('income', { date: '2026-10-10', amountYen: 5_000, category: '預り金', account: '現金', memo: '先の預り（合成）' });
    const withdrawn = tx('expense', { date: '2026-10-09', accrualDate: '2026-09-30', amountYen: 4_400, memo: '取り消した先の支出（合成）' });
    voidTx(ledger, withdrawn.id, withdrawn.version, '試験で取り消す（合成）', { ...W, by: 'manual' });

    const res = await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&voided=1');
    expect(res.status).toBe(200);
    expect(res.json.today).toBe(TODAY);
    const byId = new Map((res.json.txs as { id: string; upcoming?: string }[]).map((t) => [t.id, t.upcoming]));
    expect(byId.get(payLater.id)).toBe('open');
    expect(byId.get(paidToday.id)).toBeUndefined();
    expect(byId.get(toCome.id)).toBe('open');
    expect(byId.get(prepaid.id)).toBe('planned');
    expect(byId.get(moving.id)).toBe('planned');
    expect(byId.get(held.id)).toBe('planned');
    expect(byId.get(withdrawn.id)).toBeUndefined();
    // The opened one says the same.
    expect((await call(VIEWER, `/api/books/ledger/tx/${payLater.id}`)).json.tx.upcoming).toBe('open');
    expect((await call(VIEWER, `/api/books/ledger/tx/${paidToday.id}`)).json.tx.upcoming).toBeUndefined();

    // 'open' is what 未収・未払 counts today: the transaction itself (openAt's 'tx'), or the item it pays still open.
    const open = openAt(ledger, TODAY);
    const viaTx = new Set(open.filter((r) => r.via === 'tx').map((r) => r.id));
    const viaItem = new Set(open.filter((r) => r.via === 'item').map((r) => r.id));
    for (const t of res.json.txs as { id: string; upcoming?: string; itemId: string | null; number: string }[]) {
      if (t.upcoming !== 'open') continue;
      expect(viaTx.has(t.id) || (t.itemId !== null && viaItem.has(t.itemId)), t.number).toBe(true);
    }
    for (const id of viaTx) if (ledger.tx(id)!.fiscalYear === 2026) expect(byId.get(id), ledger.tx(id)!.number).toBe('open');
    // The other way round on the same rule, for every transaction of the year (the route's own function).
    const suspense = new Set(books.accounts().filter((a) => isSuspenseAccount(a)).map((a) => a.id));
    for (const t of ledger.liveTxs()) {
      if (t.fiscalYear !== 2026 || t.itemId !== null) continue;
      expect(upcomingOf(t, TODAY, suspense) === 'open', t.number).toBe(viaTx.has(t.id));
    }

    // Narrowed to those (日付が明日以降), withdrawn ones left out even when shown, the totals of what is listed.
    const only = (await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&upcoming=1&voided=1')).json;
    const ids = only.txs.map((t: { id: string }) => t.id);
    expect(ids).toEqual(expect.arrayContaining([payLater.id, toCome.id, prepaid.id, moving.id, held.id]));
    expect(ids).not.toContain(paidToday.id);
    expect(ids).not.toContain(withdrawn.id);
    for (const t of only.txs) {
      expect(t.date > TODAY, t.number).toBe(true);
      expect(t.upcoming, t.number).toBeDefined();
    }
    const words = (await call(VIEWER, `/api/books/ledger/tx?fiscalYear=2026&upcoming=1&q=${encodeURIComponent('（合成）')}`)).json;
    expect(words.totals).toMatchObject({ inYen: 50_000, outYen: 33_000 + 2_200 });
    expect((await call(VIEWER, '/api/books/ledger/tx?fiscalYear=2026&upcoming=0')).status).toBe(400);
    expect((await call(MEMBER, '/api/books/ledger/tx?fiscalYear=2026&upcoming=1')).status).toBe(403);
  });

  it('decides by the day alone: today is not after today, a 付け替え never moves money', () => {
    const none = new Set<string>();
    const t = { kind: 'expense' as const, date: '2026-10-02', accrualDate: '2026-10-01', categoryId: 'acc-x', voided: false };
    expect(upcomingOf(t, '2026-10-01', none)).toBe('open');
    expect(upcomingOf(t, '2026-10-02', none)).toBeNull();
    expect(upcomingOf({ ...t, accrualDate: '2026-10-02' }, '2026-10-01', none)).toBe('planned');
    expect(upcomingOf({ ...t, kind: 'reclass' }, '2026-10-01', none)).toBeNull();
    expect(upcomingOf({ ...t, voided: true }, '2026-10-01', none)).toBeNull();
    expect(upcomingOf(t, '2026-10-01', new Set(['acc-x']))).toBe('planned');
  });
});
