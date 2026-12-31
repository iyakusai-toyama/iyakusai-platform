import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerRefused, LedgerStore, moneyBalance, updateTx, voidTx } from '../../src/server/books/ledger/index.js';
import { depositLineRef } from '../../src/server/books/ledger/payments-links.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { depositFee } from '../../src/server/payments/fee.js';
import { stateOf } from '../../src/server/payments/store.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 記帳テストの指摘 N11 の残り (2026-12-20): a deposit 入金確認 confirmed with its shortfall accepted (請求 5,000円・入金
// 4,560円), booked later on the single-entry book (版 '2'):
// - (A) 入金から記帳 (POST /api/books/ledger/deposits/book, `feeAsExpense` on an item): its 収入 of the invoice's amount
//   and a 支払手数料 of the difference, both tied to the deposit's line (net); the ways back (取り消す, 請求管理's
//   確定を解除 with or without the transactions) and the refusals while tied.
// - (B) a bank line's candidate 「確定済みで帳簿に無い入金」 (match-deposit, `feeAsExpense`): the same bank line and a line
//   of another day.
// - 「不足の承認を取り消す」 refused while the books keep the difference as a fee.
// - When it is not split: several deposits, the shortfall not accepted, no difference, more than a bank's fee.
// Synthetic names, amounts and days only; the demo's personas (u-editor-c: 会計の確定, u-viewer-b: 会計を見る).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const BASE = '/api/books/ledger/statements';
const DEPOSITS = '/api/books/ledger/deposits';
const W = { actor: 'test', now: T0 };

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c9-'));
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

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof LedgerRefused) return err.reason;
    throw err;
  }
  throw new Error('not refused');
};

interface ToBook {
  depositId: string;
  amountYen: number;
  feeYen: number | null;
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
  const sponsor = idOf(books, '協賛金');
  const fees = idOf(books, '支払手数料');
  const payments = demo.payments;
  const importInto = async (cells: Cells[]) => {
    const rows = rowsOf(cells);
    const preview = await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: true, rows });
    expect((await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    return statements.linesOf(bank);
  };
  /** 入金確認's own import of these cells (by hand, or the bank's CSV with its balance column). */
  const importPayments = async (cells: Cells[]) => {
    const rows = rowsOf(cells);
    const preview = await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows });
    expect((await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
  };
  let tokens = 0;
  /** A new invoice of this amount for the demo's first organization (its own payer's name). */
  const invoiceOf = (amountYen: number, payerKana: string) => {
    const first = payments.openInvoices()[0]!;
    tokens += 1;
    return payments.createInvoice(
      { orgId: first.org_id, number: '', amountYen, issuedOn: '2026-08-01', dueOn: '2026-10-31', payerKana, memo: '' },
      { name: first.org_name, nameKey: first.org_name_key, fiscalYear: first.fiscal_year },
      `test-invoice-c9-${String(tokens).padStart(6, '0')}`,
      EDITOR,
      T0,
    );
  };
  const depositOf = (day: string, yen: number) => payments.deposits().find((x) => x.booked_on === day && x.amount_yen === yen)!;
  /** 入金確認's 確定 (its own route), with the shortfall accepted when a note is given. */
  const confirm = async (invoiceId: string, depositIds: string[], shortNote: string | null) => {
    const res = await call(EDITOR, 'POST', `/api/payments/invoices/${invoiceId}/confirm`, { expectedVersion: payments.invoice(invoiceId)!.version, depositIds, ...(shortNote ? { acceptShort: { note: shortNote } } : {}) });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
  };
  /** An invoice of 5,000 paid 4,560 on 入金確認 (by hand, no balance), its 440 accepted as the bank's fee. */
  const paidWithFee = async (day: string, payer: string, invoiceYen = 5_000, depositYen = 4_560) => {
    const invoice = invoiceOf(invoiceYen, payer);
    await importPayments([[day.replaceAll('-', '/'), `ﾌﾘｺﾐ ${payer}`, n(depositYen), '', '']]);
    const deposit = depositOf(day, depositYen);
    await confirm(invoice.id, [deposit.id], '振込手数料差し引き');
    return { invoice, deposit };
  };
  const deposits = async () => (await call(EDITOR, 'GET', DEPOSITS)).json as { toBook: ToBook[]; booked: { depositId: string; journalId: string; journalNumber: string }[]; takenBack: { depositId: string }[]; feeAccountId: string | null };
  const toBookOf = async (depositId: string) => (await deposits()).toBook.find((x) => x.depositId === depositId);
  const book = (depositId: string, feeAsExpense?: boolean) => call(EDITOR, 'POST', `${DEPOSITS}/book`, { items: [{ depositId, moneyAccountId: bank, accountId: sponsor, ...(feeAsExpense !== undefined ? { feeAsExpense } : {}) }] });
  /** The live transactions booked from a deposit: [its 収入, its 支払手数料 (#2)]. */
  const pairOf = (depositId: string) => [ledger.txBySource('payments', depositId), ledger.txBySource('payments', `${depositId}#2`)] as const;
  const report = async () => {
    const r = (await call(VIEWER, 'GET', '/api/books/ledger/report?fiscalYear=2026')).json;
    const category = (id: string) => (r.categories as { categoryId: string; actualYen: number }[]).find((c) => c.categoryId === id)?.actualYen ?? 0;
    const budget = (name: string) => (r.budget as { accountName: string; actualYen: number }[]).find((b) => b.accountName === name)?.actualYen ?? 0;
    return { sponsor: category(sponsor), fees: category(fees), budgetSponsor: budget('協賛金'), budgetFees: budget('支払手数料'), incomeYen: r.surplus.incomeYen as number, expenseYen: r.surplus.expenseYen as number };
  };
  const candidatesOf = async (line: StatementLineRow) => {
    const res = await call(EDITOR, 'GET', `${BASE}/candidates?accountId=${line.accountId}&lineId=${line.id}`);
    expect(res.status).toBe(200);
    return res.json.lines[0];
  };
  const stateOfLine = async (line: StatementLineRow) => (await call(VIEWER, 'GET', `${BASE}/lines?accountId=${bank}`)).json.lines.find((l: { id: string }) => l.id === line.id) as { state: string; booked: { txs: { id: string }[] } | null };
  const fresh = (line: StatementLineRow) => statements.line(line.id)!;
  return { books, demo, payments, call, ledger, statements, bank, sponsor, fees, importInto, importPayments, invoiceOf, depositOf, confirm, paidWithFee, deposits, toBookOf, book, pairOf, report, candidatesOf, stateOfLine, fresh };
}

describe('N11 (A): 入金から記帳 books a deposit with its fee taken off as its 収入 and its 支払手数料', () => {
  it('splits it when asked: 5,000 and 440 tied to the deposit’s line, counted by the invoice’s amount; refused to change while tied', async () => {
    const d = await demoApp();
    const { invoice, deposit } = await d.paidWithFee('2026-09-03', 'ｺﾞｳｾｲﾌﾞﾝｶﾂ');
    expect(stateOf(d.payments.invoice(invoice.id)!)).toBe('paid');
    // The list says the difference, from the one place that says it.
    const listed = await d.deposits();
    expect(listed.feeAccountId).toBe(d.fees);
    expect(listed.toBook.find((x) => x.depositId === deposit.id)).toMatchObject({ amountYen: 4_560, feeYen: 440 });
    expect(depositFee(d.payments, deposit.id)).toEqual({ feeYen: 440, why: null });
    const before = await d.report();

    const res = await d.book(deposit.id, true);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const [income, fee] = d.pairOf(deposit.id);
    expect(res.json).toEqual({ booked: 1, fees: [{ depositId: deposit.id, number: fee!.number, amountYen: 440 }], feeNote: null });
    expect(income).toMatchObject({ kind: 'income', amountYen: 5_000, date: '2026-09-03', accrualDate: '2026-09-03', accountId: d.bank, categoryId: d.sponsor, source: 'payments', sourceRef: deposit.id, voided: false });
    expect(fee).toMatchObject({ kind: 'expense', amountYen: 440, date: '2026-09-03', accountId: d.bank, categoryId: d.fees, source: 'payments', sourceRef: `${deposit.id}#2`, voided: false });
    expect(fee!.memo).toContain('振込手数料');
    // Both tied to the deposit's line (入金確認's deposit, no account), whose money in is the 4,560 that came.
    const links = d.ledger.liveLinksOfKey(depositLineRef(d.payments, d.payments.deposit(deposit.id)!).key);
    expect(links.map((l) => l.txId)).toEqual([income!.id, fee!.id]);
    expect(links.every((l) => l.lineKind === 'payments_deposit' && l.accountId === null && l.lineAmountYen === 4_560)).toBe(true);
    // 予算と実績 and 収支: the 協賛金 by the invoice's amount, the fee as spending; the bank got 4,560.
    const after = await d.report();
    expect({ sponsor: after.sponsor - before.sponsor, fees: after.fees - before.fees }).toEqual({ sponsor: 5_000, fees: 440 });
    expect({ sponsor: after.budgetSponsor - before.budgetSponsor, fees: after.budgetFees - before.budgetFees }).toEqual({ sponsor: 5_000, fees: 440 });
    expect({ income: after.incomeYen - before.incomeYen, expense: after.expenseYen - before.expenseYen }).toEqual({ income: 5_000, expense: 440 });
    expect(moneyBalance(d.ledger, d.bank, '2026-09-03') - moneyBalance(d.ledger, d.bank, '2026-09-02')).toBe(4_560);
    // 入金から記帳: booked under its 収入 (not the fee), not waiting; once only.
    const listedAfter = await d.deposits();
    expect(listedAfter.toBook.map((x) => x.depositId)).not.toContain(deposit.id);
    expect(listedAfter.booked.find((x) => x.depositId === deposit.id)).toMatchObject({ journalId: income!.id, journalNumber: income!.number });
    expect((await d.book(deposit.id, true)).status).toBe(409);

    // 帳簿 refuses the fee withdrawn alone and the 収入's amount changed: by its screen (made elsewhere), and while tied
    // even for the way that made them.
    const voided = await d.call(EDITOR, 'POST', `/api/books/ledger/tx/${fee!.id}/void`, { expectedVersion: fee!.version, reason: '合成：手数料だけ取り消す' });
    expect(voided.status).toBe(409);
    expect(refusal(() => voidTx(d.ledger, fee!.id, fee!.version, '合成：手数料だけ取り消す', { ...W, by: 'payments' }))).toBe('linked');
    expect(refusal(() => updateTx(d.ledger, income!.id, income!.version, { ...income!, amountYen: 4_560 }, '合成：収入を入金の額に', { ...W, by: 'payments' }))).toBe('linked');
    expect(d.ledger.tx(fee!.id)!.voided).toBe(false);
    expect(d.ledger.tx(income!.id)!.amountYen).toBe(5_000);

    // 入金確認's 「不足の承認を取り消す」 is refused while the books keep the 440 as a fee, before anything is written.
    const version = d.payments.invoice(invoice.id)!.version;
    const shortBack = await d.call(EDITOR, 'POST', `/api/payments/invoices/${invoice.id}/unconfirm`, { expectedVersion: version, depositIds: [] });
    expect(shortBack.status).toBe(409);
    expect(shortBack.json.message).toContain(`支払手数料（${fee!.number}）`);
    expect(shortBack.json.message).toContain('［確定を解除…］');
    expect(d.payments.invoice(invoice.id)).toMatchObject({ version, short_accepted: 1 });
    // A new amount would take the accepted shortfall off too (store.updateInvoice): refused the same way; other edits pass.
    const row = d.payments.invoice(invoice.id)!;
    const edit = (amountYen: number, memo: string) => ({ expectedVersion: d.payments.invoice(invoice.id)!.version, invoice: { orgId: row.org_id, number: row.number, amountYen, issuedOn: row.issued_on, dueOn: row.due_on, payerKana: row.payer_kana, memo } });
    const amountChanged = await d.call(EDITOR, 'PUT', `/api/payments/invoices/${invoice.id}`, edit(4_560, row.memo));
    expect(amountChanged.status).toBe(409);
    expect(amountChanged.json.message).toContain('請求の額を変えると不足の承認が外れ');
    expect(d.payments.invoice(invoice.id)).toMatchObject({ amount_yen: 5_000, short_accepted: 1 });
    const memoOnly = await d.call(EDITOR, 'PUT', `/api/payments/invoices/${invoice.id}`, edit(5_000, '合成のメモ'));
    expect(memoOnly.status, JSON.stringify(memoOnly.json)).toBe(200);
    expect(d.payments.invoice(invoice.id)).toMatchObject({ memo: '合成のメモ', short_accepted: 1 });

    // 取り消す: both withdrawn; the deposit waits again (still split-able) and is booked again without splitting.
    const undone = await d.call(EDITOR, 'POST', `${DEPOSITS}/unbook`, { depositId: deposit.id, reason: '合成の取り消し' });
    expect(undone.json).toEqual({ unbooked: 2 });
    expect([d.ledger.tx(income!.id)!.voided, d.ledger.tx(fee!.id)!.voided]).toEqual([true, true]);
    expect(d.ledger.liveLinksOfKey(links[0]!.lineKey)).toEqual([]);
    expect(await d.toBookOf(deposit.id)).toMatchObject({ feeYen: 440 });
    // With the fee withdrawn, 「不足の承認を取り消す」 is not stopped by it.
    expect((await d.book(deposit.id)).json).toEqual({ booked: 1 });
    const plain = d.pairOf(deposit.id);
    expect(plain[0]).toMatchObject({ amountYen: 4_560, voided: false });
    expect(plain[1]).toBeNull();
    const passed = await d.call(EDITOR, 'POST', `/api/payments/invoices/${invoice.id}/unconfirm`, { expectedVersion: d.payments.invoice(invoice.id)!.version, depositIds: [] });
    expect(passed.status, JSON.stringify(passed.json)).toBe(200);
    expect(d.payments.invoice(invoice.id)!.short_accepted).toBe(0);
  });

  it('books one 収入 of the deposit’s amount when not asked (as before), and says why when there is no 支払手数料', async () => {
    const d = await demoApp();
    const { deposit } = await d.paidWithFee('2026-09-04', 'ｺﾞｳｾｲｷﾃｲ');
    expect((await d.book(deposit.id)).json).toEqual({ booked: 1 });
    const [income, fee] = d.pairOf(deposit.id);
    expect(income).toMatchObject({ kind: 'income', amountYen: 4_560, categoryId: d.sponsor });
    expect(fee).toBeNull();
    // Asked for, without an active 支払手数料: one 収入 as before, and the answer says why.
    const other = await d.paidWithFee('2026-09-05', 'ｺﾞｳｾｲｶﾓｸﾅｼ');
    d.books.db.prepare('UPDATE accounts SET active=0 WHERE id=?').run(d.fees);
    expect((await d.deposits()).feeAccountId).toBeNull();
    const res = await d.book(other.deposit.id, true);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ booked: 1, fees: [], feeNote: expect.stringContaining('支払手数料') });
    expect(d.pairOf(other.deposit.id)[0]).toMatchObject({ amountYen: 4_560 });
    expect(d.pairOf(other.deposit.id)[1]).toBeNull();
  });

  it('is withdrawn whole by 請求管理’s 確定を解除 (or kept, then listed once and withdrawn whole); 不足の承認を取り消す passes after', async () => {
    const d = await demoApp();
    const { invoice, deposit } = await d.paidWithFee('2026-09-06', 'ｺﾞｳｾｲｶｲｼﾞﾖ');
    expect((await d.book(deposit.id, true)).status).toBe(200);
    const [income, fee] = d.pairOf(deposit.id);
    const booked = (await d.call(VIEWER, 'GET', `/api/books/ledger/invoices/${invoice.id}/booked`)).json;
    expect(booked.deposits).toEqual([
      {
        depositId: deposit.id,
        txs: [expect.objectContaining({ id: income!.id, kind: 'income', amountYen: 5_000, onLine: false }), expect.objectContaining({ id: fee!.id, kind: 'expense', amountYen: 440, onLine: false })],
      },
    ]);
    const undo = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: invoice.id, expectedVersion: d.payments.invoice(invoice.id)!.version, depositIds: [deposit.id], voidBooked: true });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json).toMatchObject({ voided: [income!.number, fee!.number], linesReopened: 0 });
    expect([d.ledger.tx(income!.id)!.voided, d.ledger.tx(fee!.id)!.voided]).toEqual([true, true]);
    expect(stateOf(d.payments.invoice(invoice.id)!)).toBe('open');
    const after = await d.deposits();
    expect([...after.toBook, ...after.booked, ...after.takenBack].map((x) => x.depositId)).not.toContain(deposit.id);
    // Confirmed again with the shortfall accepted (not booked): 「不足の承認を取り消す」 is not stopped.
    await d.confirm(invoice.id, [deposit.id], '振込手数料差し引き');
    const passed = await d.call(EDITOR, 'POST', `/api/payments/invoices/${invoice.id}/unconfirm`, { expectedVersion: d.payments.invoice(invoice.id)!.version, depositIds: [] });
    expect(passed.status, JSON.stringify(passed.json)).toBe(200);

    // Kept: the confirmation alone is taken back; the pair is listed once as left in the books, and withdrawn whole.
    const kept = await d.paidWithFee('2026-09-07', 'ｺﾞｳｾｲﾉｺｽ');
    expect((await d.book(kept.deposit.id, true)).status).toBe(200);
    const [keptIncome, keptFee] = d.pairOf(kept.deposit.id);
    const keep = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: kept.invoice.id, expectedVersion: d.payments.invoice(kept.invoice.id)!.version, depositIds: [kept.deposit.id], voidBooked: false });
    expect(keep.status, JSON.stringify(keep.json)).toBe(200);
    expect(keep.json).toMatchObject({ voided: [] });
    expect([d.ledger.tx(keptIncome!.id)!.voided, d.ledger.tx(keptFee!.id)!.voided]).toEqual([false, false]);
    expect((await d.deposits()).takenBack.filter((x) => x.depositId === kept.deposit.id)).toHaveLength(1);
    expect((await d.call(EDITOR, 'POST', `${DEPOSITS}/unbook`, { depositId: kept.deposit.id, reason: '合成の取り消し' })).json).toEqual({ unbooked: 2 });
    expect((await d.deposits()).takenBack.map((x) => x.depositId)).not.toContain(kept.deposit.id);
  });

  it('notices the split 収入 on a bank line of the same money under another key (no second registration)', async () => {
    const d = await demoApp();
    const { deposit } = await d.paidWithFee('2026-09-08', 'ｺﾞｳｾｲﾁﾕｳｲ');
    expect((await d.book(deposit.id, true)).status).toBe(200);
    const [income] = d.pairOf(deposit.id);
    // The bank's CSV (with its balance column) has the same day, 摘要 and amount: another key than 入金確認's.
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-07'), [['2026/09/08', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾁﾕｳｲ', 4_560]]))) as [StatementLineRow];
    const c = await d.candidatesOf(line);
    expect(c.candidates[0]).toMatchObject({ kind: 'notice', exact: true, tx: { id: income!.id } });
    expect(c.candidates[0].reasons.join('')).toContain('差額を支払手数料に分けた');
  });

  it('does not notice the split 収入 on a line of the invoice’s amount that is other money (another payer’s 5,000)', async () => {
    const d = await demoApp();
    const { deposit } = await d.paidWithFee('2026-09-09', 'ｺﾞｳｾｲﾍﾞﾂｶﾞｸ');
    expect((await d.book(deposit.id, true)).status).toBe(200);
    const [income] = d.pairOf(deposit.id);
    expect(income!.amountYen).toBe(5_000);
    // Only another payer's 5,000 on the same day (no line of the deposit's own 摘要 and amount).
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-08'), [['2026/09/09', 'ﾌﾘｺﾐ ﾍﾞﾂﾉｼﾕﾂﾃﾝｼﾔ', 5_000]]))) as [StatementLineRow];
    const c = await d.candidatesOf(line);
    expect(c.candidates.some((x: { kind: string }) => x.kind === 'notice')).toBe(false);
  });
});

describe('N11: when the difference is not split', () => {
  it('refuses ambiguous fees and books a larger difference when explicitly selected', async () => {
    const d = await demoApp();
    // Two deposits on one invoice (10,000 = 5,000 + 4,560 and 440 accepted).
    const two = d.invoiceOf(10_000, 'ｺﾞｳｾｲﾌﾀﾂ');
    await d.importPayments([
      ['2026/09/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾌﾀﾂ', n(5_000), '', ''],
      ['2026/09/11', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾌﾀﾂ', n(4_560), '', ''],
    ]);
    const [a, b] = [d.depositOf('2026-09-10', 5_000), d.depositOf('2026-09-11', 4_560)];
    await d.confirm(two.id, [a.id, b.id], '振込手数料差し引き');
    // Not accepted: a part payment (5,000 of 6,000 left open).
    const part = d.invoiceOf(6_000, 'ｺﾞｳｾｲｲﾁﾌﾞ');
    await d.importPayments([['2026/09/12', 'ﾌﾘｺﾐ ｺﾞｳｾｲｲﾁﾌﾞ', n(5_440), '', '']]);
    const partDeposit = d.depositOf('2026-09-12', 5_440);
    await d.confirm(part.id, [partDeposit.id], null);
    // No difference, though accepted.
    const full = d.invoiceOf(4_321, 'ｺﾞｳｾｲｻﾅｼ');
    await d.importPayments([['2026/09/13', 'ﾌﾘｺﾐ ｺﾞｳｾｲｻﾅｼ', n(4_321), '', '']]);
    const fullDeposit = d.depositOf('2026-09-13', 4_321);
    await d.confirm(full.id, [fullDeposit.id], '合成');
    // 1,440: more than a bank's fee (990).
    const big = await d.paidWithFee('2026-09-14', 'ｺﾞｳｾｲｵｵｷｲ', 6_000, 4_560);

    const list = await d.deposits();
    for (const id of [a.id, b.id, partDeposit.id, fullDeposit.id]) expect(list.toBook.find((x) => x.depositId === id), id).toMatchObject({ feeYen: null });
    expect(list.toBook.find((x) => x.depositId === big.deposit.id)).toMatchObject({ feeYen: 1_440 });
    expect(depositFee(d.payments, a.id).why).toContain('入金が 2 件');
    expect(depositFee(d.payments, partDeposit.id).why).toContain('不足を認めて確定していません');
    expect(depositFee(d.payments, fullDeposit.id).why).toContain('差額がありません');
    expect(depositFee(d.payments, big.deposit.id)).toEqual({ feeYen: 1_440, why: null });
    const txs = d.ledger.txs('1=1').length;
    for (const id of [a.id, partDeposit.id, fullDeposit.id]) {
      const res = await d.book(id, true);
      expect(res.status, id).toBe(422);
      expect(res.json.message).toContain('印を外してください');
    }
    // All or nothing: one item that cannot be split stops the others (nothing booked).
    const ok = await d.paidWithFee('2026-09-15', 'ｺﾞｳｾｲﾏﾄﾒﾃ');
    const mixed = await d.call(EDITOR, 'POST', `${DEPOSITS}/book`, {
      items: [
        { depositId: ok.deposit.id, moneyAccountId: d.bank, accountId: d.sponsor, feeAsExpense: true },
        { depositId: fullDeposit.id, moneyAccountId: d.bank, accountId: d.sponsor, feeAsExpense: true },
      ],
    });
    expect(mixed.status).toBe(422);
    expect(d.ledger.txs('1=1').length).toBe(txs);
    // まとめて記帳 with each row's own choice.
    const both = await d.call(EDITOR, 'POST', `${DEPOSITS}/book`, {
      items: [
        { depositId: ok.deposit.id, moneyAccountId: d.bank, accountId: d.sponsor, feeAsExpense: true },
        { depositId: big.deposit.id, moneyAccountId: d.bank, accountId: d.sponsor, feeAsExpense: true },
      ],
    });
    expect(both.status, JSON.stringify(both.json)).toBe(200);
    expect(both.json).toMatchObject({ booked: 2, fees: [{ depositId: ok.deposit.id, amountYen: 440 }, { depositId: big.deposit.id, amountYen: 1_440 }] });
    expect(d.pairOf(ok.deposit.id).map((t) => t?.amountYen)).toEqual([5_000, 440]);
    expect(d.pairOf(big.deposit.id).map((t) => t?.amountYen)).toEqual([6_000, 1_440]);
  });
});

describe('N11 (B): a bank line’s candidate 「確定済みで帳簿に無い入金」', () => {
  it('splits on the same bank line: the line’s 4,560 as 収入 5,000 and 支払手数料 440, tied together; 結び付けを解除 withdraws both', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲｵﾅｼﾞｷﾞﾖｳ');
    // 入金確認 and the books read the same CSV (the balance column): the same key.
    const cells = statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-15'), [['2026/09/16', 'ﾌﾘｺﾐ ｺﾞｳｾｲｵﾅｼﾞｷﾞﾖｳ', 4_560]]);
    await d.importPayments(cells);
    const deposit = d.depositOf('2026-09-16', 4_560);
    await d.confirm(invoice.id, [deposit.id], '振込手数料差し引き');
    const [line] = (await d.importInto(cells)) as [StatementLineRow];
    const c = await d.candidatesOf(line);
    expect(c.candidates[0]).toMatchObject({ kind: 'deposit', depositId: deposit.id, apart: null, feeYen: 440 });
    expect(c.candidates[0].reasons.join('')).toContain('差額 440円');
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-deposit`, { lineId: line.id, expectedVersion: line.version, depositId: deposit.id, categoryId: d.sponsor, feeAsExpense: true });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const [income, fee] = d.pairOf(deposit.id);
    expect(res.json).toEqual({ txId: income!.id, number: income!.number, incomeYen: 5_000, fee: { txId: fee!.id, number: fee!.number, amountYen: 440 }, feeNote: null });
    expect(income).toMatchObject({ amountYen: 5_000, date: '2026-09-16', accountId: d.bank, categoryId: d.sponsor });
    expect(fee).toMatchObject({ kind: 'expense', amountYen: 440, date: '2026-09-16', accountId: d.bank, categoryId: d.fees, sourceRef: `${deposit.id}#2` });
    const view = await d.stateOfLine(line);
    expect(view.state).toBe('booked');
    expect(view.booked!.txs.map((t) => t.id)).toEqual([income!.id, fee!.id]);
    expect((await d.call(VIEWER, 'GET', `${BASE}/reconcile?accountId=${d.bank}`)).json.last).toMatchObject({ unexplainedYen: 0 });
    // 「不足の承認を取り消す」 is refused here too.
    expect((await d.call(EDITOR, 'POST', `/api/payments/invoices/${invoice.id}/unconfirm`, { expectedVersion: d.payments.invoice(invoice.id)!.version, depositIds: [] })).status).toBe(409);
    const unlinked = await d.call(EDITOR, 'POST', `${BASE}/unlink`, { lineId: line.id, expectedVersion: d.fresh(line).version, reason: '合成の取り消し' });
    expect(unlinked.json).toMatchObject({ voided: 2 });
    expect(await d.toBookOf(deposit.id)).toMatchObject({ feeYen: 440 });
    // Not asked: one 収入 of the line's amount (as before).
    const plain = await d.call(EDITOR, 'POST', `${BASE}/match-deposit`, { lineId: line.id, expectedVersion: d.fresh(line).version, depositId: deposit.id, categoryId: d.sponsor });
    expect(plain.status).toBe(200);
    expect(plain.json).toMatchObject({ incomeYen: 4_560, fee: null, feeNote: null });
  });

  it('splits on a line of another day (apartFits), on the line’s day and account; a deposit with no fee is refused (422)', async () => {
    const d = await demoApp();
    const { invoice, deposit } = await d.paidWithFee('2026-08-25', 'ｺﾞｳｾｲﾍﾞﾂﾉﾋ');
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-09'), [['2026/09/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾍﾞﾂﾉﾋ', 4_560]]))) as [StatementLineRow];
    const c = await d.candidatesOf(line);
    expect(c.candidates[0]).toMatchObject({ kind: 'deposit', depositId: deposit.id, apart: { bookedOn: '2026-08-25' }, feeYen: 440 });
    // A deposit confirmed in full (no difference) cannot be split.
    const whole = d.invoiceOf(3_210, 'ｺﾞｳｾｲｾﾞﾝｶﾞｸ');
    await d.importPayments([['2026/08/26', 'ﾌﾘｺﾐ ｺﾞｳｾｲｾﾞﾝｶﾞｸ', n(3_210), '', '']]);
    const wholeDeposit = d.depositOf('2026-08-26', 3_210);
    await d.confirm(whole.id, [wholeDeposit.id], null);
    const [wholeLine] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-10'), [['2026/09/11', 'ﾌﾘｺﾐ ｺﾞｳｾｲｾﾞﾝｶﾞｸ', 3_210]]))).filter((l) => l.amountYen === 3_210) as [StatementLineRow];
    expect((await d.candidatesOf(wholeLine)).candidates[0]).toMatchObject({ kind: 'deposit', depositId: wholeDeposit.id, feeYen: null });
    const refused = await d.call(EDITOR, 'POST', `${BASE}/match-deposit`, { lineId: wholeLine.id, expectedVersion: wholeLine.version, depositId: wholeDeposit.id, categoryId: d.sponsor, feeAsExpense: true });
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain('不足を認めて確定していません');

    const res = await d.call(EDITOR, 'POST', `${BASE}/match-deposit`, { lineId: line.id, expectedVersion: d.fresh(line).version, depositId: deposit.id, categoryId: d.sponsor, feeAsExpense: true });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const [income, fee] = d.pairOf(deposit.id);
    expect(income).toMatchObject({ amountYen: 5_000, date: '2026-09-10', accountId: d.bank });
    expect(fee).toMatchObject({ amountYen: 440, date: '2026-09-10', accountId: d.bank, categoryId: d.fees });
    expect((await d.stateOfLine(line)).booked!.txs.map((t) => t.id)).toEqual([income!.id, fee!.id]);
    // 入金から記帳 lists it as booked (under its 収入), and 請求管理's 確定を解除 withdraws both and opens the line.
    expect((await d.deposits()).booked.find((x) => x.depositId === deposit.id)).toMatchObject({ journalId: income!.id });
    const undo = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: invoice.id, expectedVersion: d.payments.invoice(invoice.id)!.version, depositIds: [deposit.id], voidBooked: true });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json).toMatchObject({ voided: [income!.number, fee!.number], linesReopened: 1 });
    expect((await d.stateOfLine(line)).state).toBe('open');
  });
});
