import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore, moneyBalance, txList } from '../../src/server/books/ledger/index.js';
import { blocking, monthChecks } from '../../src/server/books/month-close/checks.js';
import { BALANCE_DIFFERENCE_STOPS_CLOSE, balancesCloseCheck } from '../../src/server/books/statements/close-check.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import type { StatementReconcileResponse, StatementReconcileRun } from '../../src/shared/books-statements.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 口座：明細から記帳 A-4a 残高照合: one account's statement against its book at the end of every day, on the demo's
// books after the switch (版 '2', 普通預金: 期首 800,000 on 2026-01-01, then 06-10 −55,000, 07-01 +30,000, 07-15 −50,000
// and 09-20 +60,000). The statement's balance of a day is its last line in the bank's order; the difference is split
// into the lines not tied to the book, the book's transactions tied to no bank line, and what neither accounts for;
// 月の締め's 口座ごとに残高が一致 comes from the same comparison. Synthetic names, amounts and days only; the demo's
// personas (u-editor-c: 会計の確定, u-viewer-b: 会計を見る, u-editor-a: neither).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const RECONCILE = '/api/books/ledger/statements/reconcile';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c4-'));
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

type Cells = [date: string, description: string, deposit: string, withdrawal: string, balance: string];
const rowsOf = (cells: Cells[]) => cells.map(([date, description, deposit, withdrawal, balance], i) => ({ line: i + 2, date, description, deposit, withdrawal, balance }));
const n = (yen: number) => yen.toLocaleString('en-US');
/** The run that has a day. */
const runOn = (r: StatementReconcileResponse, day: string): StatementReconcileRun => r.runs.find((x) => x.from <= day && day <= x.to)!;

/** A statement of a day's lines in the bank's order, its balances running on from `from` (in: +, out: −). */
function statementFrom(from: number, lines: [date: string, description: string, signedYen: number][]): Cells[] {
  let balance = from;
  return lines.map(([date, description, signed]) => {
    balance += signed;
    return [date, description, signed > 0 ? n(signed) : '', signed < 0 ? n(-signed) : '', n(balance)];
  });
}

async function demoApp(opts: { version?: '1' | '2'; on?: string[] } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  const books = demo.ledger;
  // The demo's own statement (statements/demo.ts) is taken back: each test starts from an empty statement.
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports(50)) seeded.removeImport(i.id, 'test', T0);
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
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
  const switchOn = async (key: string, enabled = true) => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key, enabled })).status).toBe(200);
  };
  for (const key of opts.on ?? ['statements']) await switchOn(key);
  const statements = new StatementsStore(books);
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const importInto = async (accountId: string, cells: Cells[]) => {
    const rows = rowsOf(cells);
    const preview = await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: true, rows });
    const done = await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: false, rows, planToken: preview.json.planToken });
    expect(done.status).toBe(200);
    return done.json.importId as string;
  };
  const reconcile = async (accountId = bank, persona = VIEWER): Promise<StatementReconcileResponse> => {
    const res = await call(persona, 'GET', `${RECONCILE}?accountId=${accountId}`);
    expect(res.status).toBe(200);
    return res.json;
  };
  const card = async (accountId = bank) => (await call(VIEWER, 'GET', '/api/books/ledger/statements')).json.accounts.find((a: { accountId: string }) => a.accountId === accountId).statementBalance;
  const register = async (line: StatementLineRow, category: string) => {
    const fresh = statements.line(line.id)!;
    const res = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: fresh.id, expectedVersion: fresh.version, categoryId: idOf(books, category), counterparty: '合成', memo: '', department: '' }] });
    expect(res.status).toBe(200);
    return res.json.registered[0].txId as string;
  };
  const handTx = async (token: string, kind: 'income' | 'expense', date: string, amountYen: number, category: string) => {
    const res = await call(EDITOR, 'POST', '/api/books/ledger/tx', {
      clientToken: token,
      tx: { kind, date, accrualDate: date, amountYen, accountId: bank, toAccountId: null, categoryId: idOf(books, category), toCategoryId: null, counterparty: '合成商店', memo: '手入力', department: '' },
    });
    expect(res.status).toBe(201);
    return res.json.tx.id as string;
  };
  return { books, demo, call, switchOn, statements, ledger, bank, importInto, reconcile, card, register, handTx };
}

describe('残高照合 (A-4a)', () => {
  it('reads a day’s balance from its last line in the bank’s order, and splits the difference', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-09');
    expect(base).toBe(725_000);
    // Three lines on 08-10, the last neither the highest nor the lowest balance of the day; one on 08-12.
    await d.importInto(
      d.bank,
      statementFrom(base, [
        ['2026/08/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲｴｲ', 10_000],
        ['2026/08/10', 'ｺﾞｳｾｲ ｼｮｳｼﾞ', -30_000],
        ['2026/08/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾋﾞｰ', 12_000],
        ['2026/08/12', 'ﾌﾘｺﾐﾃｽｳﾘｮｳ', -440],
      ]),
    );
    let r = await d.reconcile();
    expect(r).toMatchObject({ accountId: d.bank, bookStart: '2025-12-31', from: '2026-08-10', to: '2026-08-12', beforeBook: 0 });
    // Every calendar day is compared: 08-11 has no line and keeps 08-10's balance.
    expect(r.counts).toEqual({ ok: 0, explained: 3, unexplained: 0, unknown: 0 });
    expect(runOn(r, '2026-08-10').first).toEqual({ date: '2026-08-10', statementYen: 717_000, bookYen: 725_000, diffYen: -8_000, openYen: -8_000, open: 3, excludedYen: 0, excluded: 0, bookOnlyYen: 0, bookOnly: 0, unexplainedYen: 0 });
    expect(runOn(r, '2026-08-11')).toMatchObject({ from: '2026-08-10', to: '2026-08-11', days: 2, state: 'explained', hasLines: true });
    expect(r.last).toMatchObject({ date: '2026-08-12', statementYen: 716_560, bookYen: 725_000, diffYen: -8_440, openYen: -8_440, unexplainedYen: 0 });
    // The card's 差 is the same comparison's last day.
    expect(await d.card()).toEqual(r.last);

    // Registered, the lines are in the books: every day agrees.
    const lines = d.statements.linesOf(d.bank);
    await d.register(lines[0]!, '学内寄付金');
    await d.register(lines[1]!, '消耗品費');
    await d.register(lines[2]!, '学内寄付金');
    await d.register(lines[3]!, '支払手数料');
    r = await d.reconcile();
    expect(r.counts).toEqual({ ok: 3, explained: 0, unexplained: 0, unknown: 0 });
    expect(r.runs).toEqual([{ from: '2026-08-10', to: '2026-08-12', days: 3, state: 'ok', first: expect.objectContaining({ statementYen: 717_000, bookYen: 717_000, diffYen: 0 }), changeYen: 0, hasLines: true, reason: null }]);
    expect(await d.card()).toMatchObject({ date: '2026-08-12', statementYen: 716_560, bookYen: 716_560, diffYen: 0, unexplainedYen: 0 });
  });

  it('reads a file that lists the newest line first (GMO’s export of 2026-12) as the same statement, oldest first within a day', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-09');
    const oldestFirst = statementFrom(base, [
      ['2026/08/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲｴｲ', 10_000],
      ['2026/08/10', 'ｺﾞｳｾｲ ｼｮｳｼﾞ', -30_000],
      ['2026/08/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾋﾞｰ', 12_000],
      ['2026/08/12', 'ﾌﾘｺﾐﾃｽｳﾘｮｳ', -440],
    ]);
    // The same lines, the file's order turned round (newest first), as the bank gave it in 2026-12.
    await d.importInto(d.bank, [...oldestFirst].reverse());
    const r = await d.reconcile();
    expect(r.counts).toEqual({ ok: 0, explained: 3, unexplained: 0, unknown: 0 });
    expect(runOn(r, '2026-08-10').first).toMatchObject({ statementYen: 717_000, bookYen: 725_000, diffYen: -8_000 });
    expect(r.last).toMatchObject({ date: '2026-08-12', statementYen: 716_560 });
    expect(await d.card()).toEqual(r.last);
    // The lines are kept as the file had them (its line numbers), and read oldest first within each day.
    const lines = d.statements.linesOf(d.bank);
    expect(lines.map((l) => l.balanceYen)).toEqual([735_000, 705_000, 717_000, 716_560]);
    expect(lines.map((l) => l.line)).toEqual([5, 4, 3, 2]);
  });

  it('tells which way a one-day file runs from its balances', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-09');
    const day = statementFrom(base, [
      ['2026/08/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲｴｲ', 10_000],
      ['2026/08/10', 'ｺﾞｳｾｲ ｼｮｳｼﾞ', -30_000],
    ]);
    await d.importInto(d.bank, [...day].reverse());
    const r = await d.reconcile();
    expect(r.last).toMatchObject({ date: '2026-08-10', statementYen: 705_000 });
    expect(d.statements.linesOf(d.bank).map((l) => l.balanceYen)).toEqual([735_000, 705_000]);
  });

  it('does not compare a day whose lines do not follow one another (a split day taken back and imported again), nor one without a balance', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-09');
    const day = statementFrom(base, [
      ['2026/08/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲｴｲ', 10_000],
      ['2026/08/10', 'ｺﾞｳｾｲ ｼｮｳｼﾞ', -30_000],
      ['2026/08/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾋﾞｰ', 12_000],
      ['2026/08/11', 'ﾌﾘｺﾐﾃｽｳﾘｮｳ', -440],
    ]);
    // The day in two imports, in the bank's order: still its last line.
    const first = await d.importInto(d.bank, day.slice(0, 2));
    await d.importInto(d.bank, day);
    let r = await d.reconcile();
    expect(runOn(r, '2026-08-10').first).toMatchObject({ statementYen: 717_000, diffYen: -8_000, unexplainedYen: 0 });
    // The first import taken back and imported again: its two lines now come after the third.
    expect((await d.call(EDITOR, 'POST', `/api/books/ledger/statements/imports/${first}/remove`)).status).toBe(200);
    await d.importInto(d.bank, day.slice(0, 2));
    expect(d.statements.linesOf(d.bank).map((l) => l.balanceYen)).toEqual([717_000, 735_000, 705_000, 716_560]);
    r = await d.reconcile();
    expect(runOn(r, '2026-08-10')).toMatchObject({ from: '2026-08-10', to: '2026-08-10', state: 'unknown', reason: 'order', first: null });
    // The next day's balance is known again.
    expect(runOn(r, '2026-08-11')).toMatchObject({ state: 'explained', first: { statementYen: 716_560, diffYen: -8_440, unexplainedYen: 0 } });
    expect(r.counts).toMatchObject({ unknown: 1, explained: 1 });

    // Lines without a balance (a statement without the column): not compared from that day until a balance is known.
    await d.importInto(d.bank, [
      ['2026/08/13', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｰ', '1,000', '', ''],
      ['2026/08/15', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾃﾞｨｰ', '2,000', '', n(716_560 + 3_000)],
    ]);
    r = await d.reconcile();
    expect(runOn(r, '2026-08-13')).toMatchObject({ from: '2026-08-13', to: '2026-08-14', days: 2, state: 'unknown', reason: 'no_balance', hasLines: true });
    expect(runOn(r, '2026-08-15')).toMatchObject({ state: 'explained', first: { statementYen: 719_560, openYen: -8_000 - 440 + 3_000, unexplainedYen: 0 } });
  });

  it('finds 入金確認’s deposit booked and the same bank line in 口座 under another key, before and after it is booked twice', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-19');
    // 入金確認 reads the statement without its balance column; 口座 with it: two keys for one bank line.
    const payRows = rowsOf([['2026/08/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲ', '7,000', '', '']]);
    const payPreview = await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows: payRows });
    expect((await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows: payRows, planToken: payPreview.json.planToken })).status).toBe(200);
    const deposit = d.demo.payments.deposits().find((x) => x.booked_on === '2026-08-20' && x.amount_yen === 7_000)!;
    const invoice = d.demo.payments.openInvoices()[0]!;
    expect(d.demo.payments.confirm(invoice.id, invoice.version, [deposit.id], { note: '合成の試験' }, EDITOR, T0)).not.toBeNull();
    const income = (await d.call(EDITOR, 'GET', '/api/books/ledger/deposits')).json.incomeAccounts[0].id as string;
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: deposit.id, moneyAccountId: d.bank, accountId: income }] })).json).toEqual({ booked: 1 });
    await d.importInto(d.bank, statementFrom(base, [['2026/08/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲ', 7_000]]));
    const [line] = d.statements.linesOf(d.bank) as [StatementLineRow];

    // (1) The money is in the books once and in the bank once (差 0), but the line is 未処理: its 7,000 is not
    // explained by it. Shown as a day that differs, before anyone books it again.
    let r = await d.reconcile();
    expect(r.last).toEqual({ date: '2026-08-20', statementYen: base + 7_000, bookYen: base + 7_000, diffYen: 0, openYen: 7_000, open: 1, excludedYen: 0, excluded: 0, bookOnlyYen: 0, bookOnly: 0, unexplainedYen: -7_000 });
    expect(runOn(r, '2026-08-20')).toMatchObject({ state: 'unexplained', changeYen: -7_000, hasLines: true });

    // (2) Registered from 口座 as well: two 収入 for one bank line. The day's difference is all unexplained.
    await d.register(line, '学内寄付金');
    r = await d.reconcile();
    expect(r.last).toMatchObject({ statementYen: base + 7_000, bookYen: base + 14_000, diffYen: -7_000, openYen: 0, bookOnlyYen: 0, unexplainedYen: -7_000 });
    expect(runOn(r, '2026-08-20')).toMatchObject({ state: 'unexplained' });
    expect(await d.card()).toMatchObject({ diffYen: -7_000, unexplainedYen: -7_000 });
  });

  it('compares the days without lines too: a difference starts on the day the book moved', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-09');
    await d.importInto(
      d.bank,
      statementFrom(base, [
        ['2026/08/10', 'ﾌﾘｺﾐﾃｽｳﾘｮｳ', -440],
        ['2026/08/14', 'ﾌﾘｺﾐﾃｽｳﾘｮｳ', -220],
      ]),
    );
    for (const l of d.statements.linesOf(d.bank)) await d.register(l, '支払手数料');
    expect((await d.reconcile()).counts).toEqual({ ok: 5, explained: 0, unexplained: 0, unknown: 0 });
    expect((await d.reconcile()).bookOnly).toEqual([]);
    // A transaction by hand on a day the bank has no line (not in the bank): the difference starts that day, as a
    // transaction of the book tied to no bank line.
    const id = await d.handTx('reconcile-c4-hand-0001', 'expense', '2026-08-12', 3_300, '消耗品費');
    // After the statement's last day: nothing the last day compares, so not listed.
    await d.handTx('reconcile-c4-hand-0002', 'expense', '2026-08-15', 100, '消耗品費');
    const r = await d.reconcile();
    // Named, so that one entered twice can be opened (2026-12-28).
    expect(r.bookOnly).toEqual([{ id, number: d.ledger.tx(id)!.number, date: '2026-08-12', flowYen: -3_300, title: '消耗品費', counterparty: '合成商店', memo: '手入力' }]);
    expect(r.runs.map((x) => [x.from, x.to, x.state])).toEqual([
      ['2026-08-10', '2026-08-11', 'ok'],
      ['2026-08-12', '2026-08-14', 'explained'],
    ]);
    expect(runOn(r, '2026-08-12')).toMatchObject({ hasLines: false, changeYen: 0, first: { diffYen: 3_300, openYen: 0, bookOnlyYen: 3_300, bookOnly: 1, unexplainedYen: 0 } });
  });

  it('cancels a line and its transaction both waiting for 照合, and shows what is known to read as unexplained', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-09');
    // 並走中: the book has the transactions (by hand, as from 弥生) before their lines are matched.
    await d.handTx('reconcile-c4-hand-0010', 'expense', '2026-08-10', 1_234, '消耗品費');
    await d.handTx('reconcile-c4-hand-0011', 'expense', '2026-08-13', 550, '支払手数料');
    await d.handTx('reconcile-c4-hand-0012', 'income', '2026-08-15', 2_000, '学内寄付金');
    await d.handTx('reconcile-c4-hand-0013', 'expense', '2026-08-16', 990, '消耗品費');
    await d.importInto(
      d.bank,
      statementFrom(base, [
        ['2026/08/10', 'ｺﾞｳｾｲｼｮｳﾃﾝ', -1_234],
        ['2026/08/14', 'ﾌﾘｺﾐﾃｽｳﾘｮｳ', -550],
        ['2026/08/15', 'ﾌﾘｺﾐ ｺﾞｳｾｲ', 2_000],
        ['2026/08/16', 'ｺﾞｳｾｲﾏｰﾄ', -990],
      ]),
    );
    let r = await d.reconcile();
    // 未処理 lines and untied transactions of the same money: explained; 08-13 the book is a day ahead of the bank.
    expect(r.counts).toEqual({ ok: 6, explained: 1, unexplained: 0, unknown: 0 });
    expect(runOn(r, '2026-08-13')).toMatchObject({ state: 'explained', first: { diffYen: 550, openYen: -1_234, open: 1, bookOnlyYen: 1_234 + 550, bookOnly: 2, unexplainedYen: 0 } });
    expect(runOn(r, '2026-08-10').first).toMatchObject({ diffYen: 0, openYen: -1_234, bookOnlyYen: 1_234, unexplainedYen: 0 });
    expect(runOn(r, '2026-08-10').state).toBe('ok');

    const [l10, l14, l15, l16] = d.statements.linesOf(d.bank) as [StatementLineRow, StatementLineRow, StatementLineRow, StatementLineRow];
    const txOf = (date: string, amount: number) => txList(d.ledger, { from: date, to: date, accountId: d.bank }).find((t) => t.amountYen === amount)!;
    // Matched a day off (照合 ±1 日): the day between reads as unexplained (AI の案: the book a day ahead, tied).
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/match', { lineId: l14.id, expectedVersion: l14.version, txIds: [txOf('2026-08-13', 550).id] })).status).toBe(200);
    // Marked 弥生で記帳済み while its transaction is in the books untied: unexplained until it is matched instead.
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/mark', { lineId: l15.id, expectedVersion: l15.version })).status).toBe(200);
    // Set aside (対象外) while its transaction is in the books by hand: the two cancel.
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: l16.id, expectedVersion: l16.version }], note: '手で記帳済み' })).status).toBe(200);
    // And the first matched on its day.
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/match', { lineId: l10.id, expectedVersion: l10.version, txIds: [txOf('2026-08-10', 1_234).id] })).status).toBe(200);
    r = await d.reconcile();
    expect(runOn(r, '2026-08-13')).toMatchObject({ from: '2026-08-13', to: '2026-08-13', state: 'unexplained', changeYen: 550, first: { diffYen: 550, openYen: 0, bookOnlyYen: 0, unexplainedYen: 550 } });
    expect(runOn(r, '2026-08-14').state).toBe('ok');
    expect(runOn(r, '2026-08-15')).toMatchObject({ state: 'unexplained', changeYen: 2_000, first: { diffYen: 0, bookOnlyYen: -2_000, unexplainedYen: 2_000 } });
    // 08-16: the line set aside and its transaction by hand cancel (nothing moves from 08-15).
    expect(runOn(r, '2026-08-16')).toMatchObject({ from: '2026-08-15', to: '2026-08-16', days: 2 });
    expect(r.last).toMatchObject({ date: '2026-08-16', diffYen: 0, openYen: 0, excludedYen: -990, excluded: 1, bookOnlyYen: -2_000 + 990, bookOnly: 2, unexplainedYen: 2_000 });
  });

  it('answers in the order switch (404), permission (403), version (409); a non-money account is 422', async () => {
    const off = await demoApp({ on: [] });
    expect((await off.call(VIEWER, 'GET', `${RECONCILE}?accountId=${off.bank}`)).status).toBe(404);
    expect((await off.call(MEMBER, 'GET', `${RECONCILE}?accountId=${off.bank}`)).status).toBe(404);
    await off.switchOn('statements');
    expect((await off.call(MEMBER, 'GET', `${RECONCILE}?accountId=${off.bank}`)).status).toBe(403);
    expect((await off.call(VIEWER, 'GET', `${RECONCILE}?accountId=${idOf(off.books, '消耗品費')}`)).status).toBe(422);
    expect(await off.reconcile()).toMatchObject({ from: null, to: null, runs: [], last: null });
    await app!.close();
    app = null;
    const before = await demoApp({ version: '1' });
    expect((await before.call(VIEWER, 'GET', `${RECONCILE}?accountId=${before.bank}`)).status).toBe(409);
  });

  it('opens the book’s 出納帳 of one day without a fiscal year (the day 残高照合 points to)', async () => {
    const d = await demoApp();
    const res = await d.call(VIEWER, 'GET', `/api/books/ledger/cashbook?accountId=${d.bank}&from=2026-06-10&to=2026-06-10`);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ from: '2026-06-10', to: '2026-06-10', openingYen: 800_000, closingYen: 745_000 });
    expect(res.json.rows.map((x: { outYen: number }) => x.outYen)).toEqual([55_000]);
  });
});

describe('月の締め: 口座ごとに残高が一致 from 残高照合', () => {
  const BASE = '/api/books/ledger/month-close';

  it('is 一致 when the month’s end agrees, and 手で確認 with the difference and its day when not (not stopping the close)', async () => {
    expect(BALANCE_DIFFERENCE_STOPS_CLOSE).toBe(false);
    const d = await demoApp({ on: ['month-close', 'statements'] });
    const check = async () => {
      // January alone (K3, 2026-12-20: the first close offers the month before today's unless one is chosen).
      const v = await d.call(VIEWER, 'GET', `${BASE}?month=2026-01`);
      expect(v.status).toBe(200);
      return { view: v.json, balances: v.json.target.checks.find((c: { key: string }) => c.key === 'balances') };
    };
    // No line yet: 手で確認, pointing to 口座's statement.
    let { balances } = await check();
    expect(balances).toMatchObject({ state: 'unknown', section: 'statements' });
    expect(balances.text).toContain('明細をまだ 1 行も取り込んでいない');
    // January (the book's first month): a line of 01-20 not in the books.
    await d.importInto(d.bank, statementFrom(800_000, [['2026/01/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲ', 1_000]]));
    const [line] = d.statements.linesOf(d.bank) as [StatementLineRow];
    // Set aside (対象外), 未処理の明細 is done, but the balance is not the book's: 手で確認 with the difference and the day.
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: line.id, expectedVersion: line.version }], note: '合成' })).status).toBe(200);
    const after = await check();
    const view = after.view;
    balances = after.balances;
    expect(view.target.month).toBe('2026-01');
    expect(balances).toMatchObject({ state: 'unknown', section: 'statements' });
    expect(balances.parts).toContainEqual({ name: '普通預金', state: 'unknown', text: '1/31 の差 +1,000円（帳簿に入れない明細 1 件 +1,000円）。明細は 2026-01-20 まで' });
    expect(balances.text).toContain('締めは止めません');
    expect(view.target.ready).toBe(true);
    // A difference does not stop the close (委員長の決定, 2026-12-12: 手で確認 with the difference and its day).
    expect((await d.call(EDITOR, 'POST', BASE, { month: '2026-01', expected: null })).status).toBe(200);
    const rev = d.ledger.revisions('closed', 'ledger', 1)[0]!;
    expect(rev.reason).toContain('口座ごとに残高が一致');
    // Back, and registered: the month's end agrees.
    expect((await d.call(EDITOR, 'POST', `${BASE}/reopen`, { month: '2026-01', expected: '2026-01-31', reason: '合成の理由' })).status).toBe(200);
    const back = d.statements.line(line.id)!;
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: back.id, expectedVersion: back.version }] })).status).toBe(200);
    await d.register(line, '学内寄付金');
    ({ balances } = await check());
    expect(balances).toMatchObject({ state: 'ok', text: '口座ごとに、1/31 の残高が明細と一致しています。' });
    expect(balances.parts).toContainEqual({ name: '普通預金', state: 'ok', text: '1/31 の残高が一致（明細は 2026-01-20 まで）' });
  });

  it('stops the close on a difference when it is made to (BALANCE_DIFFERENCE_STOPS_CLOSE true): 残りあり, its words, blocking', async () => {
    const d = await demoApp({ on: ['month-close', 'statements'] });
    await d.importInto(d.bank, statementFrom(800_000, [['2026/01/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲ', 1_000]]));
    const month = { from: '2026-01-01', to: '2026-01-31' };
    const on = { store: d.books, featureOn: (key: string) => key === 'statements' };
    const stopping = balancesCloseCheck(on, month, true);
    expect(stopping).toMatchObject({ state: 'open', section: 'statements', parts: [{ name: '普通預金', state: 'open' }] });
    expect(stopping.text).toContain('差がなくなるまで締められません');
    const checks = monthChecks({ store: d.books, ledger: d.ledger, today: '2026-10-01', featureOn: on.featureOn, own: (key) => (key === 'balances' ? (m) => balancesCloseCheck(on, m, true) : undefined) }, month);
    expect(blocking(checks).map((c) => c.key)).toContain('balances');
    // As it is now: the same difference is 手で確認 and does not block.
    const waiting = balancesCloseCheck(on, month);
    expect(waiting).toMatchObject({ state: 'unknown', parts: [{ name: '普通預金', state: 'unknown' }] });
    expect(waiting.text).toContain('締めは止めません');
    const now = monthChecks({ store: d.books, ledger: d.ledger, today: '2026-10-01', featureOn: on.featureOn, own: (key) => (key === 'balances' ? (m) => balancesCloseCheck(on, m) : undefined) }, month);
    expect(blocking(now).map((c) => c.key)).not.toContain('balances');
  });

  it('is 手で確認 for the screen of 出納帳 while 明細 is off', async () => {
    const d = await demoApp({ on: ['month-close'] });
    const v = await d.call(VIEWER, 'GET', BASE);
    expect(v.json.target.checks.find((c: { key: string }) => c.key === 'balances')).toMatchObject({ state: 'unknown', section: 'reports' });
  });
});
