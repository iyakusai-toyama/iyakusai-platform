import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTx, LedgerRefused, LedgerStore, linkLine, moneyBalance, setClosedThrough, txList } from '../../src/server/books/ledger/index.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import { statementLineRef } from '../../src/server/books/statements/state.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { stateOf } from '../../src/server/payments/store.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 記帳テストの指摘 (2026-12-20) on 口座 › 銀行明細 and 請求管理, on the demo's books after the switch (版 '2'):
// - K4: a deposit 入金確認 confirmed on another day is offered to the bank's line and booked from it once (入金から記帳
//   no longer lists it); 請求管理's 確定を解除 withdraws the transactions booked from the deposit with it (or keeps them);
//   入金から記帳 is told of a line of the same amount.
// - K5: 入金確認's deposits on no invoice that no statement line has.
// - N4: a 前例 starts the form with its 科目 only.
// - N10: the open lines and invoices ranked for an invoice and a line.
// - N11: a payment with the bank's fee taken off booked as its 収入 and its 支払手数料, tied to the line together.
// Synthetic names, amounts and days only; the demo's personas (u-editor-c: 会計の確定, u-viewer-b: 会計を見る).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const BASE = '/api/books/ledger/statements';
const W = { actor: 'test', now: T0 };

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c8-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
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
function statementFrom(from: number, lines: [date: string, description: string, signedYen: number][]): Cells[] {
  let balance = from;
  return lines.map(([date, description, signed]) => {
    balance += signed;
    return [date, description, signed > 0 ? n(signed) : '', signed < 0 ? n(-signed) : '', n(balance)];
  });
}

async function demoApp() {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo2'), seed.users, T0, { bookVersion: '2' })!;
  const books = demo.ledger;
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports()) seeded.removeImport(i.id, 'test', T0);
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
  const features = await call(EDITOR, 'GET', '/api/books/features');
  expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'statements', enabled: true })).status).toBe(200);
  const statements = new StatementsStore(books);
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const importInto = async (cells: Cells[]) => {
    const rows = rowsOf(cells);
    const preview = await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: true, rows });
    expect((await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    return statements.linesOf(bank);
  };
  /** 入金確認's own import (no balance column, as by hand). */
  const importPayments = async (cells: [date: string, description: string, yen: number][]) => {
    const rows = rowsOf(cells.map(([date, description, yen]) => [date, description, n(yen), '', ''] as Cells));
    const preview = await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows });
    expect((await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
  };
  const candidatesOf = async (line: StatementLineRow) => {
    const res = await call(EDITOR, 'GET', `${BASE}/candidates?accountId=${line.accountId}&lineId=${line.id}`);
    expect(res.status).toBe(200);
    return res.json.lines[0];
  };
  const stateOfLine = async (line: StatementLineRow) => (await call(VIEWER, 'GET', `${BASE}/lines?accountId=${bank}`)).json.lines.find((l: { id: string }) => l.id === line.id).state as string;
  const fresh = (line: StatementLineRow) => statements.line(line.id)!;
  const income = async () => (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json.incomeAccounts[0].id as string;
  const deposits = async () => (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json as { toBook: { depositId: string }[]; booked: { depositId: string; journalNumber: string }[]; takenBack: { depositId: string; journalNumber: string }[] };
  /** A new invoice of this amount for the demo's first organization (its own payer's name). */
  let tokens = 0;
  const invoiceOf = (amountYen: number, payerKana: string) => {
    const first = d0().openInvoices()[0]!;
    tokens += 1;
    return d0().createInvoice(
      { orgId: first.org_id, number: '', amountYen, issuedOn: '2026-08-01', dueOn: '2026-10-31', payerKana, memo: '' },
      { name: first.org_name, nameKey: first.org_name_key, fiscalYear: first.fiscal_year },
      `test-invoice-c8-${String(tokens).padStart(6, '0')}`,
      EDITOR,
      T0,
    );
  };
  const d0 = () => demo.payments;
  return { books, demo, call, statements, ledger, bank, importInto, importPayments, candidatesOf, stateOfLine, fresh, income, deposits, invoiceOf };
}

describe('K4: a deposit 入金確認 confirmed on another day', () => {
  it('is offered to the bank line of its amount and payer, booked on the line’s day once, and leaves 入金から記帳', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(4_560, 'ｺﾞｳｾｲｹﾝｷｭｳｶｲC8');
    await d.importPayments([['2026/08/23', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲC8', 4_560]]);
    const deposit = d.demo.payments.deposits().find((x) => x.booked_on === '2026-08-23' && x.amount_yen === 4_560)!;
    expect(d.demo.payments.confirm(invoice.id, invoice.version, [deposit.id], null, EDITOR, T0)).not.toBeNull();
    expect((await d.deposits()).toBook.map((x) => x.depositId)).toContain(deposit.id);
    // The bank's statement has it 21 days later; another payer's 4,560 and one 70 days off are not it.
    const lines = await d.importInto(
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-12'), [
        ['2026/09/13', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲC8', 4_560],
        ['2026/09/14', 'ﾌﾘｺﾐ ﾍﾞﾂﾉﾋﾄ', 4_560],
        ['2026/11/01', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲC8', 4_560],
      ]),
    );
    const [line, other, late] = ['2026-09-13', '2026-09-14', '2026-11-01'].map((day) => lines.find((l) => l.date === day)!) as [StatementLineRow, StatementLineRow, StatementLineRow];
    const c = await d.candidatesOf(line);
    expect(c.candidates[0]).toMatchObject({ kind: 'deposit', source: 'match', depositId: deposit.id, invoiceNumber: invoice.number, apart: { bookedOn: '2026-08-23', dayDiff: 21 } });
    expect((await d.candidatesOf(other)).candidates.some((x: { kind: string }) => x.kind === 'deposit')).toBe(false);
    expect((await d.candidatesOf(late)).candidates.some((x: { kind: string }) => x.kind === 'deposit')).toBe(false);
    // 入金から記帳 is told of the lines of its amount before booking.
    const twins = (await d.call(VIEWER, 'GET', `${BASE}/deposit-twins`)).json.twins;
    expect(twins[deposit.id].map((t: { lineId: string }) => t.lineId)).toEqual(expect.arrayContaining([line.id, other.id]));
    // Not for another line, and not as a deposit of the same bank line.
    const category = await d.income();
    expect((await d.call(EDITOR, 'POST', `${BASE}/match-deposit`, { lineId: other.id, expectedVersion: other.version, depositId: deposit.id, categoryId: category })).status).toBe(409);
    const txsBefore = txList(d.ledger).length;
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-deposit`, { lineId: line.id, expectedVersion: line.version, depositId: deposit.id, categoryId: category });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(txList(d.ledger).length).toBe(txsBefore + 1);
    expect(d.ledger.tx(res.json.txId)).toMatchObject({ kind: 'income', source: 'payments', sourceRef: deposit.id, date: '2026-09-13', accountId: d.bank, amountYen: 4_560, categoryId: category });
    expect(await d.stateOfLine(line)).toBe('booked');
    // 入金から記帳: booked (under the line's transaction), not waiting; booking it again is refused.
    const after = await d.deposits();
    expect(after.toBook.map((x) => x.depositId)).not.toContain(deposit.id);
    expect(after.booked.find((x) => x.depositId === deposit.id)).toMatchObject({ journalNumber: res.json.number });
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: deposit.id, moneyAccountId: d.bank, accountId: category }] })).status).toBe(409);
    expect((await d.call(VIEWER, 'GET', `${BASE}/deposit-twins`)).json.twins[deposit.id]).toBeUndefined();
    // Taken back from 入金から記帳: the line is open again and the deposit waits again.
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/unbook', { depositId: deposit.id, reason: '合成の取り消し' })).status).toBe(200);
    expect(await d.stateOfLine(line)).toBe('open');
    expect((await d.deposits()).toBook.map((x) => x.depositId)).toContain(deposit.id);
  });

  it('not yet confirmed, is the deposit 請求への照合 confirms from the line (no second deposit of the same money)', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(6_543, 'ｺﾞｳｾｲﾐｶｸﾃｲ');
    await d.importPayments([['2026/08/21', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾐｶｸﾃｲ', 6_543]]);
    const deposit = d.demo.payments.deposits().find((x) => x.booked_on === '2026-08-21' && x.amount_yen === 6_543)!;
    expect((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds).toContain(deposit.id);
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-09'), [['2026/09/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾐｶｸﾃｲ', 6_543]]))) as [StatementLineRow];
    const c = await d.candidatesOf(line);
    expect(c.candidates[0]).toMatchObject({ kind: 'invoice', invoiceId: invoice.id, depositId: deposit.id });
    expect(c.candidates[0].reasons.join('')).toContain('2026-08-21 の日付で取り込んだ入金');
    const importsBefore = d.demo.payments.imports().length;
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: await d.income() });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(d.demo.payments.imports().length).toBe(importsBefore);
    expect(d.demo.payments.depositsOf(invoice.id).map((x) => x.id)).toEqual([deposit.id]);
    expect(d.ledger.tx(res.json.txId)).toMatchObject({ sourceRef: deposit.id, date: '2026-09-10' });
    expect((await d.deposits()).booked.find((x) => x.depositId === deposit.id)).toMatchObject({ journalNumber: res.json.number });
    expect((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds).not.toContain(deposit.id);
  });

  it('is offered only on the account 入金から記帳 starts with, when one is set', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(7_770, 'ｺﾞｳｾｲｺｳｻﾞ');
    await d.importPayments([['2026/08/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲｺｳｻﾞ', 7_770]]);
    const deposit = d.demo.payments.deposits().find((x) => x.amount_yen === 7_770)!;
    expect(d.demo.payments.confirm(invoice.id, invoice.version, [deposit.id], null, EDITOR, T0)).not.toBeNull();
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-08-29'), [['2026/08/30', 'ﾌﾘｺﾐ ｺﾞｳｾｲｺｳｻﾞ', 7_770]]))) as [StatementLineRow];
    expect((await d.candidatesOf(line)).candidates[0]).toMatchObject({ kind: 'deposit', depositId: deposit.id });
    d.books.setSetting('depositMoneyAccountId', idOf(d.books, '現金'));
    expect((await d.candidatesOf(line)).candidates.some((x: { kind: string }) => x.kind === 'deposit')).toBe(false);
  });
});

describe('K4: 請求管理’s 確定を解除 with the books', () => {
  it('withdraws the 収入 booked from the deposit and puts its line back to 未処理 (the default), in this order', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(12_340, 'ｺﾞｳｾｲｶｲｼﾞﾖ');
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-04'), [['2026/09/05', 'ﾌﾘｺﾐ ｺﾞｳｾｲｶｲｼﾞﾖ', 12_340]]))) as [StatementLineRow];
    const category = await d.income();
    const matched = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: category });
    expect(matched.status, JSON.stringify(matched.json)).toBe(200);
    const paid = d.demo.payments.invoice(invoice.id)!;
    const depositId = d.demo.payments.depositsOf(invoice.id)[0]!.id;
    const booked = await d.call(VIEWER, 'GET', `/api/books/ledger/invoices/${invoice.id}/booked`);
    expect(booked.json.deposits).toEqual([{ depositId, txs: [expect.objectContaining({ id: matched.json.txId, number: matched.json.number, kind: 'income', amountYen: 12_340, closed: false, onLine: true })] }]);
    const body = { invoiceId: invoice.id, expectedVersion: paid.version, depositIds: [depositId], voidBooked: true, reason: '合成：別の請求の入金だった' };
    expect((await d.call(VIEWER, 'POST', '/api/books/ledger/invoices/unconfirm', body)).status).toBe(403);
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { ...body, expectedVersion: paid.version - 1 })).status).toBe(409);
    const res = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', body);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ voided: [matched.json.number], linesReopened: 1 });
    expect(stateOf(d.demo.payments.invoice(invoice.id)!)).toBe('open');
    expect(d.ledger.tx(matched.json.txId)).toMatchObject({ voided: true });
    expect(await d.stateOfLine(line)).toBe('open');
    // Nothing left behind: not waiting in 入金から記帳, not "taken back but booked".
    const after = await d.deposits();
    expect(after.toBook.map((x) => x.depositId)).not.toContain(depositId);
    expect(after.takenBack.map((x) => x.depositId)).not.toContain(depositId);
    // The line is offered the invoice again, on 入金確認's deposit made from it (no second deposit; not a legacy one).
    expect((await d.candidatesOf(d.fresh(line))).candidates[0]).toMatchObject({ kind: 'invoice', invoiceId: invoice.id, depositId });
    expect((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds).not.toContain(depositId);
  });

  it('withdraws the 収入 入金から記帳 made (the way of the test): no bank line is said to be put back', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(4_321, 'ｺﾞｳｾｲﾐｷﾞｷ');
    await d.importPayments([['2026/08/23', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾐｷﾞｷ', 4_321]]);
    const deposit = d.demo.payments.deposits().find((x) => x.booked_on === '2026-08-23' && x.amount_yen === 4_321)!;
    expect(d.demo.payments.confirm(invoice.id, invoice.version, [deposit.id], null, EDITOR, T0)).not.toBeNull();
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: deposit.id, moneyAccountId: d.bank, accountId: await d.income() }] })).json).toEqual({ booked: 1 });
    const tx = d.ledger.txBySource('payments', deposit.id)!;
    const booked = (await d.call(VIEWER, 'GET', `/api/books/ledger/invoices/${invoice.id}/booked`)).json;
    expect(booked.deposits[0].txs[0]).toMatchObject({ id: tx.id, onLine: false });
    const res = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: invoice.id, expectedVersion: d.demo.payments.invoice(invoice.id)!.version, depositIds: [deposit.id], voidBooked: true });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ voided: [tx.number], linesReopened: 0 });
    expect(d.ledger.tx(tx.id)).toMatchObject({ voided: true });
    expect(stateOf(d.demo.payments.invoice(invoice.id)!)).toBe('open');
    const after = await d.deposits();
    expect([...after.toBook, ...after.booked, ...after.takenBack].map((x) => x.depositId)).not.toContain(deposit.id);
    // Back on no invoice, with no statement line: 請求管理 lists it among 移行前の未照合の入金.
    expect((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds).toContain(deposit.id);
  });

  it('keeps the transactions when asked, and refuses before writing when one is in a closed period', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(23_450, 'ｺﾞｳｾｲﾉｺｽ');
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-05'), [['2026/09/06', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾉｺｽ', 23_450]]))) as [StatementLineRow];
    const matched = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: await d.income() });
    expect(matched.status).toBe(200);
    const depositId = d.demo.payments.depositsOf(invoice.id)[0]!.id;
    setClosedThrough(d.ledger, '2026-09-30', '合成の締め', W);
    const refused = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: invoice.id, expectedVersion: d.demo.payments.invoice(invoice.id)!.version, depositIds: [depositId], voidBooked: true });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('締めた期間');
    expect(stateOf(d.demo.payments.invoice(invoice.id)!)).toBe('paid');
    // Kept: the confirmation alone is taken back; 入金から記帳 shows the 収入 left in the books.
    const kept = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: invoice.id, expectedVersion: d.demo.payments.invoice(invoice.id)!.version, depositIds: [depositId], voidBooked: false });
    expect(kept.status, JSON.stringify(kept.json)).toBe(200);
    expect(kept.json).toMatchObject({ voided: [], linesReopened: 0 });
    expect(d.ledger.tx(matched.json.txId)).toMatchObject({ voided: false });
    expect((await d.deposits()).takenBack.map((x) => x.depositId)).toContain(depositId);
  });
});

describe('N11: a payment with the bank’s fee taken off', () => {
  it('is booked as its 収入 of the invoice’s amount and a 支払手数料 of the difference, tied to the line together', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲｼﾕﾂﾃﾝ');
    const start = moneyBalance(d.ledger, d.bank, '2026-09-06');
    const [line] = (await d.importInto(statementFrom(start, [['2026/09/07', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼﾕﾂﾃﾝ', 4_560]]))) as [StatementLineRow];
    const category = await d.income();
    const fees = idOf(d.books, '支払手数料');
    // Splitting a difference still requires the operator to accept the shortfall before 入金確認 is written.
    const big = d.invoiceOf(9_000, 'ｺﾞｳｾｲｵｵｷｲ');
    const importsBefore = d.demo.payments.imports().length;
    const unaccepted = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: big.id, invoiceVersion: big.version, categoryId: category, feeAsExpense: true });
    expect(unaccepted.status).toBe(409);
    expect(unaccepted.json.message).toContain('請求の残りの金額と違います');
    expect(d.demo.payments.imports().length).toBe(importsBefore);
    expect(stateOf(d.demo.payments.invoice(big.id)!)).toBe('open');
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: category, acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ invoiceNumber: invoice.number, incomeYen: 5_000, fee: { amountYen: 440 }, feeNote: null });
    expect(stateOf(d.demo.payments.invoice(invoice.id)!)).toBe('paid');
    const depositId = d.demo.payments.depositsOf(invoice.id)[0]!.id;
    expect(d.ledger.tx(res.json.txId)).toMatchObject({ kind: 'income', amountYen: 5_000, categoryId: category, date: '2026-09-07', accountId: d.bank, source: 'payments', sourceRef: depositId });
    expect(d.ledger.tx(res.json.fee.txId)).toMatchObject({ kind: 'expense', amountYen: 440, categoryId: fees, date: '2026-09-07', accountId: d.bank, source: 'payments', sourceRef: `${depositId}#2` });
    expect(await d.stateOfLine(line)).toBe('booked');
    const view = (await d.call(VIEWER, 'GET', `${BASE}/lines?accountId=${d.bank}`)).json.lines.find((l: { id: string }) => l.id === line.id);
    expect(view.booked.txs.map((t: { id: string }) => t.id)).toEqual([res.json.txId, res.json.fee.txId]);
    // The pair moves the line's money (4,560): 残高照合 has nothing unexplained.
    expect((await d.call(VIEWER, 'GET', `${BASE}/reconcile?accountId=${d.bank}`)).json.last).toMatchObject({ unexplainedYen: 0 });
    // 結び付けを解除 withdraws both; the deposit stays confirmed and waits in 入金から記帳.
    const unlinked = await d.call(EDITOR, 'POST', `${BASE}/unlink`, { lineId: line.id, expectedVersion: d.fresh(line).version, reason: '合成の取り消し' });
    expect(unlinked.json).toMatchObject({ voided: 2 });
    expect([d.ledger.tx(res.json.txId)!.voided, d.ledger.tx(res.json.fee.txId)!.voided]).toEqual([true, true]);
    expect((await d.deposits()).toBook.map((x) => x.depositId)).toContain(depositId);
  });

  it('is withdrawn whole by 請求管理’s 確定を解除; without 支払手数料 it is booked as one 収入 and says why', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(3_000, 'ｺﾞｳｾｲﾃｽｳﾘﾖｳ');
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-07'), [['2026/09/08', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾃｽｳﾘﾖｳ', 2_670]]))) as [StatementLineRow];
    const category = await d.income();
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: category, acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(res.status).toBe(200);
    const depositId = d.demo.payments.depositsOf(invoice.id)[0]!.id;
    const undo = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: invoice.id, expectedVersion: d.demo.payments.invoice(invoice.id)!.version, depositIds: [depositId], voidBooked: true });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json.voided).toEqual([res.json.number, res.json.fee.number]);
    expect(await d.stateOfLine(line)).toBe('open');
    // No 支払手数料 (turned off): one 収入 of the line's amount, and the answer says why.
    d.books.db.prepare('UPDATE accounts SET active=0 WHERE id=?').run(idOf(d.books, '支払手数料'));
    const again = d.demo.payments.invoice(invoice.id)!;
    const one = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: d.fresh(line).version, invoiceId: invoice.id, invoiceVersion: again.version, categoryId: category, acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(one.status, JSON.stringify(one.json)).toBe(200);
    expect(one.json).toMatchObject({ incomeYen: 2_670, fee: null, feeNote: expect.stringContaining('支払手数料') });
  });

  it('is booked as one 収入 of the line’s amount when the fee is not asked for (as before)', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(6_000, 'ｺﾞｳｾｲﾌﾞﾝｹﾅｲ');
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-08'), [['2026/09/09', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾌﾞﾝｹﾅｲ', 5_670]]))) as [StatementLineRow];
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: await d.income(), acceptShortNote: '振込手数料差し引き' });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ incomeYen: 5_670, fee: null, feeNote: null });
  });

  it('ties a mixed pair to a line only when the write asks for the net (ledger/write.ts LinkHow)', async () => {
    const d = await demoApp();
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-09'), [['2026/09/10', 'ｺﾞｳｾｲﾈﾂﾄ', 1_560]]))) as [StatementLineRow];
    const make = (kind: 'income' | 'expense', amountYen: number, category: string) =>
      createTx(d.ledger, { kind, date: '2026-09-10', accrualDate: '2026-09-10', amountYen, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, category), toCategoryId: null, counterparty: '', memo: '', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
    const inc = make('income', 2_000, '協賛金');
    const fee = make('expense', 440, '支払手数料');
    const stop = (fn: () => void) => {
      try {
        fn();
        return 'ok';
      } catch (err) {
        if (err instanceof LedgerRefused) return err.reason;
        throw err;
      }
    };
    expect(stop(() => linkLine(d.ledger, statementLineRef(line), [inc.id, fee.id], '', W))).toBe('line_direction');
    expect(stop(() => linkLine(d.ledger, statementLineRef(line), [fee.id], '', W, { net: true }))).toBe('line_direction');
    expect(stop(() => linkLine(d.ledger, statementLineRef(line), [inc.id], '', W, { net: true }))).toBe('line_amount');
    expect(stop(() => linkLine(d.ledger, statementLineRef(line), [inc.id, fee.id], '', W, { net: true }))).toBe('ok');
  });
});

describe('K5, N4, N10: the lists the screens read', () => {
  it('lists 入金確認’s deposits on no invoice that no statement line has', async () => {
    const d = await demoApp();
    const before = new Set((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds as string[]);
    await d.importPayments([
      ['2026/07/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾏｴﾉ', 98_765],
      ['2026/09/11', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾒｲｻｲﾆｱﾙ', 8_801],
    ]);
    const old = d.demo.payments.deposits().find((x) => x.amount_yen === 98_765)!;
    const inBoth = d.demo.payments.deposits().find((x) => x.amount_yen === 8_801)!;
    // The same bank line in the statement (read there with its balance: the same day, 摘要 and amount).
    expect(((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds as string[]).filter((id) => !before.has(id)).sort()).toEqual([old.id, inBoth.id].sort());
    await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-10'), [['2026/09/11', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾒｲｻｲﾆｱﾙ', 8_801]]));
    const listed = ((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds as string[]).filter((id) => !before.has(id));
    expect(listed).toEqual([old.id]);
    // Set aside there: no longer listed.
    expect((await d.call(EDITOR, 'POST', `/api/payments/deposits/${old.id}/exclude`, { excluded: true, note: '合成の利息' })).status).toBe(200);
    expect((await d.call(VIEWER, 'GET', `${BASE}/legacy-deposits`)).json.depositIds).not.toContain(old.id);
  });

  it('starts the form of a line with its 前例’s 科目 only; the 前例 still says its 相手先 and 部局', async () => {
    const d = await demoApp();
    const fees = idOf(d.books, '支払手数料');
    const [first] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-09'), [['2026/10/10', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳC8', -440]]))) as [StatementLineRow];
    expect((await d.call(EDITOR, 'POST', `${BASE}/register`, { items: [{ lineId: first.id, expectedVersion: first.version, categoryId: fees, counterparty: '合成音響サービス', memo: '', department: '当日運営課' }] })).status).toBe(200);
    const lines = await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-11'), [['2026/10/12', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳC8', -440]]));
    const second = lines.find((l) => l.date === '2026-10-12')!;
    const c = await d.candidatesOf(second);
    expect(c.candidates.find((x: { kind: string }) => x.kind === 'precedent')).toMatchObject({ categoryId: fees, counterparty: '合成音響サービス', department: '当日運営課' });
    expect(c.draft).toMatchObject({ categoryId: fees, counterparty: '', department: '' });
  });

  it('ranks the open lines for an invoice and the open invoices for a line (金額・名義), with why', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲﾅﾗﾋﾞ');
    await d.importInto(
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-14'), [
        ['2026/09/15', 'ﾌﾘｺﾐ ﾍﾞﾂﾉﾀﾞﾝﾀｲ', 30_000],
        ['2026/09/16', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾅﾗﾋﾞ', 4_560],
        ['2026/09/17', 'ﾌﾘｺﾐ ﾏﾀﾍﾞﾂ', 12_000],
      ]),
    );
    const ranked = (await d.call(VIEWER, 'GET', `${BASE}/open-deposits?invoiceId=${invoice.id}`)).json.deposits as { description: string; amountFit: string; reasons: string[] }[];
    expect(ranked[0]).toMatchObject({ description: 'フリコミ ゴウセイナラビ', amountFit: 'fee' });
    expect(ranked[0]!.reasons.join('')).toContain('振込手数料');
    const fee = d.statements.linesOf(d.bank).find((l) => l.amountYen === 4_560)!;
    const invoices = (await d.call(VIEWER, 'GET', `${BASE}/open-invoices?lineId=${fee.id}`)).json.invoices as { invoiceId: string; reasons: string[] }[];
    expect(invoices[0]).toMatchObject({ invoiceId: invoice.id });
    expect(invoices[0]!.reasons.length).toBeGreaterThan(0);
  });
});
