import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BooksSummary } from '../../src/shared/books.js';
import type { LedgerOpenItems, LedgerReport } from '../../src/shared/books-ledger-reports.js';
import type { TxDetailResponse } from '../../src/shared/books-ledger-tx.js';
import type { StatementUntiedResponse } from '../../src/shared/books-statements.js';
import { LEDGER_REFUSALS, LedgerStore, moneyBalance, setClosedThrough } from '../../src/server/books/ledger/index.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { EDITOR_C, seedState, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// What the people who played 会計の練習場 asked for (2026-12-28): 清算済にする of a まだ払っていない transaction, the
// book's transactions a statement line can be tied to by hand, and the money of days to come said beside the balances.
// The demo's synthetic book (版 '2') only; today is 2026-12-01.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const NOW = '2026-12-01T00:00:00.000Z';
const TODAY = '2026-12-01';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-playtest-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

async function demoApp() {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, NOW, { bookVersion: '2' })!;
  const books = demo.ledger;
  const statements = new StatementsStore(books);
  for (const i of statements.imports(50)) statements.removeImport(i.id, 'test', NOW);
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(NOW) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: res.json() as any };
  };
  const accounts = (await call(EDITOR_C, 'GET', '/api/books/settings')).json.accounts as { id: string; name: string; sub: string }[];
  const id = (name: string) => accounts.find((a) => a.name === name && a.sub === '')!.id;
  let token = 0;
  const make = async (extra: Record<string, unknown>) => {
    const res = await call(EDITOR_C, 'POST', '/api/books/ledger/tx', {
      clientToken: `synthetic-playtest-${String(++token).padStart(6, '0')}`,
      tx: { kind: 'expense', date: '2026-12-25', accrualDate: '2026-11-20', amountYen: 33_000, accountId: id('普通預金'), toAccountId: null, categoryId: id('消耗品費'), toCategoryId: null, counterparty: '合成印刷', memo: '合成の請求書', department: '', ...extra },
    });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return (res.json as TxDetailResponse).tx;
  };
  const settle = (txId: string, body: unknown, persona = EDITOR_C) => call(persona, 'POST', `/api/books/ledger/tx/${txId}/settle`, body);
  return { books, statements, ledger: LedgerStore.of(books), call, id, make, settle };
}

describe('清算済にする of a transaction whose money has not moved', () => {
  it('puts the day paid and the account on the same transaction, with the reason written for it', async () => {
    const d = await demoApp();
    const t = await d.make({});
    expect(t.upcoming).toBe('open');
    const before = Number((d.books.db.prepare('SELECT count(*) AS n FROM ledger_tx').get() as { n: number }).n);
    const cash = moneyBalance(d.ledger, d.id('現金'), TODAY);
    const open = (await d.call(VIEWER_B, 'GET', '/api/books/ledger/open-items')).json as LedgerOpenItems;
    expect(open.payable.find((l) => l.id === t.id)?.tx).toEqual({ version: t.version, number: t.number, plannedDate: '2026-12-25', accountId: d.id('普通預金') });

    const res = await d.settle(t.id, { expectedVersion: t.version, date: '2026-11-30', accountId: d.id('現金') });
    expect(res.status).toBe(200);
    const done = res.json as TxDetailResponse;
    expect(done.tx).toMatchObject({ id: t.id, number: t.number, date: '2026-11-30', accrualDate: '2026-11-20', accountId: d.id('現金'), amountYen: 33_000, counterparty: '合成印刷', memo: '合成の請求書' });
    expect(done.tx.upcoming).toBeUndefined();
    const reason = done.revisions.find((r) => r.reason?.includes('清算済'))?.reason;
    expect(reason).toContain('払った日を 2026-11-30 にしました（予定は 2026-12-25）');
    expect(reason).toContain('口座を「');
    // No second transaction, off the list, and out of the account it was paid from.
    expect(Number((d.books.db.prepare('SELECT count(*) AS n FROM ledger_tx').get() as { n: number }).n)).toBe(before);
    const after = (await d.call(VIEWER_B, 'GET', '/api/books/ledger/open-items')).json as LedgerOpenItems;
    expect(after.payable.some((l) => l.id === t.id)).toBe(false);
    expect(moneyBalance(d.ledger, d.id('現金'), TODAY)).toBe(cash - 33_000);
  });

  it('is for those not paid yet, up to today, of this screen, by 会計の確定, and on the version read', async () => {
    const d = await demoApp();
    const t = await d.make({});
    const bank = d.id('普通預金');
    const tomorrow = await d.settle(t.id, { expectedVersion: t.version, date: '2026-12-02', accountId: bank });
    expect(tomorrow.status).toBe(422);
    expect(tomorrow.json.message).toContain('今日（2026-12-01）まで');
    expect((await d.settle(t.id, { expectedVersion: t.version, date: TODAY, accountId: bank }, VIEWER_B)).status).toBe(403);
    expect((await d.settle(t.id, { expectedVersion: t.version + 1, date: TODAY, accountId: bank })).status).toBe(409);
    // A category is no account to pay from.
    expect((await d.settle(t.id, { expectedVersion: t.version, date: TODAY, accountId: d.id('消耗品費') })).status).toBe(422);
    // Paid already, or a move: the ordinary 編集.
    const paid = await d.make({ date: '2026-11-25' });
    expect((await d.settle(paid.id, { expectedVersion: paid.version, date: TODAY, accountId: bank })).status).toBe(422);
    const move = await d.make({ kind: 'move', accrualDate: '2026-12-25', categoryId: null, toAccountId: d.id('現金'), counterparty: '' });
    expect((await d.settle(move.id, { expectedVersion: move.version, date: TODAY, accountId: bank })).status).toBe(422);
    // Nothing was changed by any of them.
    expect(((await d.call(VIEWER_B, 'GET', `/api/books/ledger/tx/${t.id}`)).json as TxDetailResponse).tx).toMatchObject({ date: '2026-12-25', version: t.version });
    // An income is 受け取った.
    const income = await d.make({ kind: 'income', categoryId: d.id('学内寄付金') });
    const got = await d.settle(income.id, { expectedVersion: income.version, date: TODAY, accountId: bank });
    expect(got.status).toBe(200);
    expect((got.json as TxDetailResponse).revisions.some((r) => r.reason?.includes('受け取った日を 2026-12-01'))).toBe(true);
  });

  it('settles a bill of a closed month from another account than planned, but not on a closed day', async () => {
    const d = await demoApp();
    const t = await d.make({ accrualDate: '2026-10-20' });
    setClosedThrough(d.ledger, '2026-10-31', '試験', { actor: EDITOR_C, now: NOW });
    const closed = await d.settle(t.id, { expectedVersion: t.version, date: '2026-10-25', accountId: d.id('普通預金') });
    expect(closed.json.message).toBe(LEDGER_REFUSALS.closed_period.message);
    expect((await d.settle(t.id, { expectedVersion: t.version, date: '2026-11-05', accountId: d.id('現金') })).status).toBe(200);
  });
});

describe('the balances and the money of days to come', () => {
  it('says beside the summary and the balances what is not in them yet', async () => {
    const d = await demoApp();
    const base = (await d.call(VIEWER_B, 'GET', '/api/books/summary?fiscalYear=2026')).json as BooksSummary;
    await d.make({ kind: 'income', date: '2026-12-28', accrualDate: '2026-12-28', amountYen: 100_000_000, categoryId: d.id('学内寄付金') });
    const s = (await d.call(VIEWER_B, 'GET', '/api/books/summary?fiscalYear=2026')).json as BooksSummary;
    expect(s.incomeYen).toBe(base.incomeYen + 100_000_000);
    expect(s.balances).toEqual(base.balances);
    expect(s.ahead).toEqual({ count: base.ahead!.count + 1, inYen: base.ahead!.inYen + 100_000_000, outYen: base.ahead!.outYen });

    const report = async (asOf: string) => (await d.call(VIEWER_B, 'GET', `/api/books/ledger/report?fiscalYear=2026&asOf=${asOf}`)).json as LedgerReport;
    const today = await report(TODAY);
    expect(today.balancesMoves.sinceThen.count).toBe(0);
    expect(today.balancesMoves.aheadIn.count).toBe(0);
    expect(today.balancesMoves.aheadLeft.inYen).toBeGreaterThanOrEqual(100_000_000);
    const end = await report('2026-12-31');
    expect(end.balancesMoves.aheadIn.inYen).toBeGreaterThanOrEqual(100_000_000);
    // The figures said are the ones between the two totals.
    const past = await report('2026-06-30');
    expect(past.balancesTotalYen + past.balancesMoves.sinceThen.inYen - past.balancesMoves.sinceThen.outYen).toBe(today.balancesTotalYen);
    expect(today.balancesTotalYen + end.balancesMoves.aheadIn.inYen - end.balancesMoves.aheadIn.outYen).toBe(end.balancesTotalYen);
  });
});

describe('the book’s transactions a statement line can be tied to', () => {
  it('lists every one of the same account and direction not tied yet, the same amount first, then the nearest day', async () => {
    const d = await demoApp();
    const features = await d.call(EDITOR_C, 'GET', '/api/books/features');
    expect((await d.call(EDITOR_C, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'statements', enabled: true })).status).toBe(200);
    const bank = d.id('普通預金');
    const far = await d.make({ date: '2026-09-01', accrualDate: '2026-09-01' });
    const near = await d.make({ date: '2026-11-19', accrualDate: '2026-11-19', amountYen: 30_000 });
    const elsewhere = await d.make({ date: '2026-11-20', accountId: d.id('現金') });
    const income = await d.make({ kind: 'income', date: '2026-11-20', categoryId: d.id('学内寄付金') });
    const rows = [{ line: 2, date: '2026/11/20', description: 'ｺﾞｳｾｲｲﾝｻﾂ', deposit: '', withdrawal: '33,000', balance: '700,000' }];
    const preview = await d.call(EDITOR_C, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: true, rows });
    expect((await d.call(EDITOR_C, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    const line = d.statements.linesOf(bank)[0]!;
    const url = `/api/books/ledger/statements/untied?lineId=${line.id}`;
    const res = await d.call(VIEWER_B, 'GET', url);
    expect(res.status).toBe(200);
    const { txs } = res.json as StatementUntiedResponse;
    expect(txs[0]).toMatchObject({ id: far.id, amountYen: 33_000, days: -80 });
    expect(txs[1]).toMatchObject({ id: near.id, amountYen: 30_000, days: -1 });
    const ids = txs.map((t) => t.id);
    expect(ids).not.toContain(elsewhere.id);
    expect(ids).not.toContain(income.id);

    // One not paid yet is offered as well, and says so.
    const later = await d.make({ date: '2026-12-25', accrualDate: '2026-11-20', memo: '後で払う' });
    const offered = ((await d.call(VIEWER_B, 'GET', url)).json as StatementUntiedResponse).txs;
    expect(offered.find((t) => t.id === later.id)?.ahead).toBe(true);
    expect(offered.find((t) => t.id === far.id)?.ahead).toBe(false);

    // Tied, it is no longer offered.
    const tied = await d.call(EDITOR_C, 'POST', '/api/books/ledger/statements/match', { lineId: line.id, expectedVersion: line.version, txIds: [far.id] });
    expect(tied.status, JSON.stringify(tied.json)).toBe(200);
    const after = (await d.call(VIEWER_B, 'GET', url)).json as StatementUntiedResponse;
    expect(after.txs.map((t) => t.id)).not.toContain(far.id);
    // The one paid by a line goes to the line's day, once untied and tied again to it.
    const booked = d.statements.linesOf(bank)[0]!;
    expect((await d.call(EDITOR_C, 'POST', '/api/books/ledger/statements/unlink', { lineId: booked.id, expectedVersion: booked.version, reason: '試験' })).status).toBe(200);
    const free = d.statements.linesOf(bank)[0]!;
    const paid = await d.call(EDITOR_C, 'POST', '/api/books/ledger/statements/match', { lineId: free.id, expectedVersion: free.version, txIds: [later.id], settleAhead: true });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    expect(paid.json.txs).toEqual([{ id: later.id, number: later.number, date: '2026-11-20', amountYen: 33_000 }]);
    expect((await d.call(VIEWER_B, 'GET', '/api/books/ledger/statements/untied?lineId=sl_0123456789abcdef')).status).toBe(404);
    expect((await d.call('u-editor-a', 'GET', url)).status).toBe(403);
  });
});
