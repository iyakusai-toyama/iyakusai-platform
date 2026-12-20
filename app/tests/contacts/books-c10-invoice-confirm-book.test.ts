import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore, setClosedThrough } from '../../src/server/books/ledger/index.js';
import { depositLineRef } from '../../src/server/books/ledger/payments-links.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { stateOf } from '../../src/server/payments/store.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 記帳テスト C-1 (2026-12-20): 請求管理's 確定して帳簿に記帳する (POST /api/books/ledger/invoices/confirm-and-book) on the
// single-entry book (版 '2') — 入金確認's confirmation and the 収入 (and its 支払手数料) in one press, in the order of
// 銀行明細's 請求への照合 (everything checked, then 入金確認, then the books); its defaults (GET …/book-plan); and 請求書の
// 印刷's settings (GET/PUT /api/books/invoice-issuer) and sheet (GET /api/books/invoices/:id/print).
// Synthetic names, amounts and days only; the demo's personas (u-editor-c: 会計の確定, u-viewer-b: 会計を見る,
// u-editor-a: a member without 会計).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const BOOK = '/api/books/ledger/invoices/confirm-and-book';
const W = { actor: 'test', now: T0 };

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c10-'));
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
const n = (yen: number) => yen.toLocaleString('en-US');

async function demoApp(bookVersion: '1' | '2' = '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${bookVersion}`), seed.users, T0, { bookVersion })!;
  const books = demo.ledger;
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
  const payments = demo.payments;
  const ledger = bookVersion === '2' ? LedgerStore.of(books) : null;
  const bank = idOf(books, '普通預金');
  const sponsor = idOf(books, '協賛金');
  const fees = idOf(books, '支払手数料');
  let tokens = 0;
  /** A new invoice of this amount for the demo's first organization (its own payer's name). */
  const invoiceOf = (amountYen: number, payerKana: string, memo = '') => {
    const first = payments.openInvoices()[0]!;
    tokens += 1;
    return payments.createInvoice(
      { orgId: first.org_id, number: '', amountYen, issuedOn: '2026-08-01', dueOn: '2026-10-31', payerKana, memo },
      { name: first.org_name, nameKey: first.org_name_key, fiscalYear: first.fiscal_year },
      `test-invoice-c10-${String(tokens).padStart(6, '0')}`,
      EDITOR,
      T0,
    );
  };
  /** 入金確認's own import of one deposit (by hand: no balance column). */
  const depositOf = async (day: string, yen: number, payer: string) => {
    const rows = [{ line: 2, date: day.replaceAll('-', '/'), description: `ﾌﾘｺﾐ ${payer}`, deposit: n(yen), withdrawal: '', balance: '' }];
    const preview = await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows });
    expect((await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    // The description is kept as the bank writes it (the kana made full-width): found by its day and amount.
    return payments.deposits().filter((x) => x.booked_on === day && x.amount_yen === yen).at(-1)!;
  };
  /** The live transactions booked from a deposit: [its 収入, its 支払手数料 (#2)]. */
  const pairOf = (depositId: string) => [ledger!.txBySource('payments', depositId), ledger!.txBySource('payments', `${depositId}#2`)] as const;
  const book = (persona: string, invoiceId: string, depositIds: string[], extra: Record<string, unknown> = {}) =>
    call(persona, 'POST', BOOK, { invoiceId, expectedVersion: payments.invoice(invoiceId)!.version, depositIds, moneyAccountId: bank, categoryId: sponsor, ...extra });
  const txCount = () => (ledger ? ledger.txs('1=1').length : 0);
  /** Nothing of a refused press was written: the invoice as it was, the deposits on no invoice, no new transaction. */
  const untouched = (invoiceId: string, version: number, depositIds: string[], txs: number) => {
    expect(payments.invoice(invoiceId)!.version).toBe(version);
    for (const id of depositIds) expect(payments.deposit(id)!.invoice_id).toBeNull();
    expect(txCount()).toBe(txs);
  };
  return { books, demo, payments, call, ledger, bank, sponsor, fees, invoiceOf, depositOf, pairOf, book, txCount, untouched };
}

describe('確定して帳簿に記帳する (C-1)', () => {
  it('confirms with the difference accepted and books 収入 100,000 and 支払手数料 440 tied to the deposit’s line, in one press', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(100_000, 'ｺﾞｳｾｲｼｮｸﾋﾝ');
    const deposit = await d.depositOf('2026-09-10', 99_560, 'ｺﾞｳｾｲｼｮｸﾋﾝ');
    // The defaults 請求の詳細 shows (入金から記帳's: 入金確認の入金先 and the 科目 of the organization's kind).
    const plan = await d.call(EDITOR, 'GET', `/api/books/ledger/invoices/${invoice.id}/book-plan`);
    expect(plan.status).toBe(200);
    expect(plan.json).toMatchObject({ moneyAccountId: d.bank, feeAccountId: d.fees, closedThrough: null });
    expect(plan.json.moneyAccounts.map((a: { id: string }) => a.id)).toContain(d.bank);
    expect(plan.json.incomeAccounts.map((a: { id: string }) => a.id)).toContain(d.sponsor);

    const res = await d.book(EDITOR, invoice.id, [deposit.id], { acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    const [income, fee] = d.pairOf(deposit.id);
    expect(res.json).toEqual({
      invoiceNumber: invoice.number,
      state: 'paid',
      remainingYen: 0,
      org: expect.any(String),
      booked: [{ depositId: deposit.id, income: { txId: income!.id, number: income!.number, amountYen: 100_000 }, fee: { txId: fee!.id, number: fee!.number, amountYen: 440 } }],
      feeNote: null,
    });
    // 入金確認: paid, the 440 accepted with its note, the deposit on the invoice.
    const after = d.payments.invoice(invoice.id)!;
    expect(stateOf(after)).toBe('paid');
    expect(after).toMatchObject({ short_accepted: 1, short_note: '振込手数料差し引き', paid_yen: 99_560 });
    expect(d.payments.deposit(deposit.id)!.invoice_id).toBe(invoice.id);
    // The books: 入金から記帳's own writing (deposit-routes.ts bookConfirmedDeposit).
    expect(income).toMatchObject({ kind: 'income', amountYen: 100_000, date: '2026-09-10', accountId: d.bank, categoryId: d.sponsor, source: 'payments', sourceRef: deposit.id, voided: false });
    expect(fee).toMatchObject({ kind: 'expense', amountYen: 440, date: '2026-09-10', accountId: d.bank, categoryId: d.fees, source: 'payments', sourceRef: `${deposit.id}#2`, voided: false });
    const links = d.ledger!.liveLinksOfKey(depositLineRef(d.payments, d.payments.deposit(deposit.id)!).key);
    expect(links.map((l) => l.txId)).toEqual([income!.id, fee!.id]);
    // 入金から記帳 lists it as booked (not waiting); 請求管理's 「帳簿 T-…」 reads both.
    const deposits = (await d.call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    expect(deposits.toBook.map((x: { depositId: string }) => x.depositId)).not.toContain(deposit.id);
    expect(deposits.booked.find((x: { depositId: string }) => x.depositId === deposit.id)).toMatchObject({ journalId: income!.id });
    const booked = (await d.call(VIEWER, 'GET', `/api/books/ledger/invoices/${invoice.id}/booked`)).json;
    expect(booked.deposits[0].txs.map((t: { kind: string; amountYen: number }) => [t.kind, t.amountYen])).toEqual([
      ['income', 100_000],
      ['expense', 440],
    ]);
    // Pressed again (an older screen): refused, nothing more.
    const txs = d.txCount();
    const again = await d.call(EDITOR, 'POST', BOOK, { invoiceId: invoice.id, expectedVersion: invoice.version, depositIds: [deposit.id], moneyAccountId: d.bank, categoryId: d.sponsor, acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(again.status).toBe(409);
    expect(d.txCount()).toBe(txs);
    // 確定を解除 with the books takes both back (the way back is K4's).
    const undo = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: invoice.id, expectedVersion: d.payments.invoice(invoice.id)!.version, depositIds: [deposit.id], voidBooked: true });
    expect(undo.status, JSON.stringify(undo.json)).toBe(200);
    expect(undo.json.voided).toEqual([income!.number, fee!.number]);
  });

  it('books one 収入 of what came in when asked not to split, and says why when there is no 支払手数料', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲﾜｹﾅｲ');
    const deposit = await d.depositOf('2026-09-11', 4_560, 'ｺﾞｳｾｲﾜｹﾅｲ');
    const res = await d.book(EDITOR, invoice.id, [deposit.id], { acceptShortNote: '振込手数料差し引き', feeAsExpense: false });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.booked).toEqual([{ depositId: deposit.id, income: expect.objectContaining({ amountYen: 4_560 }), fee: null }]);
    expect(d.pairOf(deposit.id)[1]).toBeNull();
    expect(stateOf(d.payments.invoice(invoice.id)!)).toBe('paid');

    // Without an active 支払手数料: one 収入 of what came in, and the answer says why (as 銀行明細's 照合).
    const feeAccount = d.books.account(d.fees)!;
    const off = await d.call(EDITOR, 'PUT', `/api/books/accounts/${d.fees}`, { expectedVersion: feeAccount.version, account: { name: feeAccount.name, sub: feeAccount.sub, kind: feeAccount.kind, group: feeAccount.grp, money: false, label: feeAccount.label, taxClass: feeAccount.tax_class, active: false } });
    expect(off.status, JSON.stringify(off.json)).toBe(200);
    const other = d.invoiceOf(5_000, 'ｺﾞｳｾｲｶﾓｸﾅｼ');
    const otherDeposit = await d.depositOf('2026-09-12', 4_560, 'ｺﾞｳｾｲｶﾓｸﾅｼ');
    const plan = await d.call(EDITOR, 'GET', `/api/books/ledger/invoices/${other.id}/book-plan`);
    expect(plan.json.feeAccountId).toBeNull();
    const noFee = await d.book(EDITOR, other.id, [otherDeposit.id], { acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(noFee.status, JSON.stringify(noFee.json)).toBe(200);
    expect(noFee.json.feeNote).toContain('支払手数料');
    expect(d.pairOf(otherDeposit.id)[0]).toMatchObject({ amountYen: 4_560 });
    expect(d.pairOf(otherDeposit.id)[1]).toBeNull();
  });

  it('records a part payment (一部入金) without the note, books what came in; the rest is paid and booked later', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(30_000, 'ｺﾞｳｾｲﾌﾞﾌﾞﾝ');
    const first = await d.depositOf('2026-09-13', 10_000, 'ｺﾞｳｾｲﾌﾞﾌﾞﾝ');
    // A split is asked for a part payment: refused before anything is written (422, the field named).
    const txs = d.txCount();
    const version = d.payments.invoice(invoice.id)!.version;
    const asked = await d.book(EDITOR, invoice.id, [first.id], { feeAsExpense: true });
    expect(asked.status).toBe(422);
    expect(asked.json.details?.field).toBe('feeAsExpense');
    d.untouched(invoice.id, version, [first.id], txs);

    const res = await d.book(EDITOR, invoice.id, [first.id]);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ state: 'partial', remainingYen: 20_000, booked: [{ income: { amountYen: 10_000 }, fee: null }] });
    expect(d.payments.invoice(invoice.id)).toMatchObject({ short_accepted: 0, paid_yen: 10_000 });
    // The rest, with a difference too big for a bank's fee: completed with a note, not split (refused when asked).
    const second = await d.depositOf('2026-09-20', 15_000, 'ｺﾞｳｾｲﾌﾞﾌﾞﾝ');
    const big = await d.book(EDITOR, invoice.id, [second.id], { acceptShortNote: '値引きに合意', feeAsExpense: true });
    expect(big.status).toBe(422);
    expect(big.json.message).toContain('もう入金が充ててあります');
    const done = await d.book(EDITOR, invoice.id, [second.id], { acceptShortNote: '値引きに合意' });
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect(done.json).toMatchObject({ state: 'paid', remainingYen: 0, booked: [{ income: { amountYen: 15_000 }, fee: null }] });
    expect(d.payments.invoice(invoice.id)).toMatchObject({ short_accepted: 1, short_note: '値引きに合意' });
  });

  it('leaves the invoice confirmed and says so when only the books fail (409, details.confirmed); 入金から記帳 books it once', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲｼｮｳｶﾞｲ');
    const deposit = await d.depositOf('2026-09-14', 4_560, 'ｺﾞｳｾｲｼｮｳｶﾞｲ');
    const txs = d.txCount();
    // The books' write fails once (after 入金確認 was written: payments.sqlite3 is another file).
    vi.spyOn(d.books, 'tx').mockImplementationOnce(() => {
      throw new Error('合成の障害');
    });
    const failed = await d.book(EDITOR, invoice.id, [deposit.id], { acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(failed.status).toBe(409);
    expect(failed.json.details).toEqual({ confirmed: true });
    expect(failed.json.message).toContain(`請求 ${invoice.number} の入金を確定しましたが、帳簿への記帳はできませんでした`);
    expect(failed.json.message).toContain('確定はできています');
    expect(failed.json.message).toContain('「未記帳の入金（移行回収）」から記帳できます');
    expect(stateOf(d.payments.invoice(invoice.id)!)).toBe('paid');
    expect(d.txCount()).toBe(txs);
    // Confirmed and not booked: 入金から記帳 lists it (the difference still split-able) and books it.
    const listed = (await d.call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    expect(listed.toBook.find((x: { depositId: string }) => x.depositId === deposit.id)).toMatchObject({ feeYen: 440 });
    const booked = await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: deposit.id, moneyAccountId: d.bank, accountId: d.sponsor, feeAsExpense: true }] });
    expect(booked.status, JSON.stringify(booked.json)).toBe(200);
    expect(d.pairOf(deposit.id).map((t) => t?.amountYen)).toEqual([5_000, 440]);
  });

  it('refuses before anything is written: an older version, a closed period, a deposit already in the books, wrong accounts', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲｺﾄﾜﾙ');
    const deposit = await d.depositOf('2026-09-15', 4_560, 'ｺﾞｳｾｲｺﾄﾜﾙ');
    const version = d.payments.invoice(invoice.id)!.version;
    const txs = d.txCount();
    // An older screen.
    const stale = await d.call(EDITOR, 'POST', BOOK, { invoiceId: invoice.id, expectedVersion: version + 1, depositIds: [deposit.id], moneyAccountId: d.bank, categoryId: d.sponsor });
    expect(stale.status).toBe(409);
    expect(stale.json.message).toContain('ほかの人が先にこの請求を変更しました');
    d.untouched(invoice.id, version, [deposit.id], txs);
    // A money account that is not one, a 科目 that is not 収入.
    const notMoney = await d.book(EDITOR, invoice.id, [deposit.id], { moneyAccountId: d.sponsor });
    expect([notMoney.status, notMoney.json.details?.field]).toEqual([422, 'moneyAccountId']);
    const notIncome = await d.book(EDITOR, invoice.id, [deposit.id], { categoryId: d.fees });
    expect([notIncome.status, notIncome.json.details?.field]).toEqual([422, 'categoryId']);
    // The same deposit twice.
    expect((await d.book(EDITOR, invoice.id, [deposit.id, deposit.id])).status).toBe(422);
    d.untouched(invoice.id, version, [deposit.id], txs);

    // A closed period on the deposit's day.
    setClosedThrough(d.ledger!, '2026-09-15', '合成の締め', W);
    const closed = await d.book(EDITOR, invoice.id, [deposit.id], { acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(closed.status).toBe(409);
    expect(closed.json.message).toContain('2026-09-15 まで締めてある');
    expect(closed.json.message).toContain('［記帳せずに確定］');
    d.untouched(invoice.id, version, [deposit.id], txs);
    const plan = await d.call(EDITOR, 'GET', `/api/books/ledger/invoices/${invoice.id}/book-plan`);
    expect(plan.json.closedThrough).toBe('2026-09-15');
    setClosedThrough(d.ledger!, null, '合成の締めを戻す', W);

    // A deposit whose 収入 stayed in the books (確定だけを解除, K4): not booked twice.
    const other = d.invoiceOf(7_000, 'ｺﾞｳｾｲﾉｺﾘ');
    const left = await d.depositOf('2026-09-16', 7_000, 'ｺﾞｳｾｲﾉｺﾘ');
    expect((await d.book(EDITOR, other.id, [left.id])).status).toBe(200);
    const [income] = d.pairOf(left.id);
    const kept = await d.call(EDITOR, 'POST', '/api/books/ledger/invoices/unconfirm', { invoiceId: other.id, expectedVersion: d.payments.invoice(other.id)!.version, depositIds: [left.id], voidBooked: false });
    expect(kept.status, JSON.stringify(kept.json)).toBe(200);
    const otherVersion = d.payments.invoice(other.id)!.version;
    const txsNow = d.txCount();
    const twice = await d.book(EDITOR, other.id, [left.id]);
    expect(twice.status).toBe(409);
    expect(twice.json.message).toContain(`帳簿にもう取引があります（${income!.number}）`);
    d.untouched(other.id, otherVersion, [left.id], txsNow);
    // 入金確認's own 確定 (［記帳せずに確定］) still takes it.
    const only = await d.call(EDITOR, 'POST', `/api/payments/invoices/${other.id}/confirm`, { expectedVersion: otherVersion, depositIds: [left.id] });
    expect(only.status, JSON.stringify(only.json)).toBe(200);
    expect(d.txCount()).toBe(txsNow);
  });

  it('with 銀行明細 on, refuses a deposit a statement line has (it is confirmed on its line), and takes 入金確認’s own', async () => {
    const d = await demoApp();
    const features = await d.call(EDITOR, 'GET', '/api/books/features');
    expect((await d.call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'statements', enabled: true })).status).toBe(200);
    const seeded = new StatementsStore(d.books);
    for (const i of seeded.imports(50)) seeded.removeImport(i.id, 'test', T0);
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲﾒｲｻｲ');
    const deposit = await d.depositOf('2026-09-17', 4_560, 'ｺﾞｳｾｲﾒｲｻｲ');
    // The bank's statement has the same money (the same day, 摘要 and amount).
    const rows = [{ line: 2, date: '2026/09/17', description: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾒｲｻｲ', deposit: '4,560', withdrawal: '', balance: '' }];
    const preview = await d.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: d.bank, dryRun: true, rows });
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: d.bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    const version = d.payments.invoice(invoice.id)!.version;
    const txs = d.txCount();
    const refused = await d.book(EDITOR, invoice.id, [deposit.id], { acceptShortNote: '振込手数料差し引き', feeAsExpense: true });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('銀行明細にも取り込まれています');
    d.untouched(invoice.id, version, [deposit.id], txs);
    // A deposit only 入金確認 has (移行前の未照合の入金, K5) is confirmed and booked in one press.
    const legacyInvoice = d.invoiceOf(8_000, 'ｺﾞｳｾｲｲｺｳﾏｴ');
    const legacy = await d.depositOf('2026-09-18', 8_000, 'ｺﾞｳｾｲｲｺｳﾏｴ');
    const legacyIds = (await d.call(VIEWER, 'GET', '/api/books/ledger/statements/legacy-deposits')).json.depositIds as string[];
    expect(legacyIds).toContain(legacy.id);
    expect(legacyIds).not.toContain(deposit.id);
    const ok = await d.book(EDITOR, legacyInvoice.id, [legacy.id]);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ state: 'paid', booked: [{ income: { amountYen: 8_000 } }] });
  });

  it('is for 会計の確定 on the single-entry book only; its defaults are for 会計を見る', async () => {
    const d = await demoApp();
    const invoice = d.invoiceOf(5_000, 'ｺﾞｳｾｲｹﾝｹﾞﾝ');
    const deposit = await d.depositOf('2026-09-19', 5_000, 'ｺﾞｳｾｲｹﾝｹﾞﾝ');
    const version = d.payments.invoice(invoice.id)!.version;
    const txs = d.txCount();
    expect((await d.book(VIEWER, invoice.id, [deposit.id])).status).toBe(403);
    expect((await d.book(MEMBER, invoice.id, [deposit.id])).status).toBe(403);
    d.untouched(invoice.id, version, [deposit.id], txs);
    expect((await d.call(VIEWER, 'GET', `/api/books/ledger/invoices/${invoice.id}/book-plan`)).status).toBe(200);
    expect((await d.call(MEMBER, 'GET', `/api/books/ledger/invoices/${invoice.id}/book-plan`)).status).toBe(403);
    await app!.close();
    app = null;

    // 版 '1' (journals): there is nothing to book into this way (409), and nothing is confirmed.
    const j = await demoApp('1');
    const jInvoice = j.invoiceOf(5_000, 'ｺﾞｳｾｲｷｭｳﾊﾞﾝ');
    const jDeposit = await j.depositOf('2026-09-19', 5_000, 'ｺﾞｳｾｲｷｭｳﾊﾞﾝ');
    const refused = await j.book(EDITOR, jInvoice.id, [jDeposit.id]);
    expect(refused.status).toBe(409);
    expect(j.payments.deposit(jDeposit.id)!.invoice_id).toBeNull();
  });
});

describe('請求書の印刷：発行者と振込先 (C-1)', () => {
  it('keeps the lines with a version: 会計を見る reads, 会計の確定 changes, an older screen is refused, the history says it changed', async () => {
    const d = await demoApp();
    const first = await d.call(VIEWER, 'GET', '/api/books/invoice-issuer');
    expect(first.status).toBe(200);
    // taxDefault (2026-12-21): 消費税の書き方の既定, 「表示しない」 until someone sets it.
    expect(first.json.issuer).toEqual({ issuer: '', bank: '', note: '', taxDefault: 'none', version: 1, updatedAt: null, updatedByName: null });
    expect((await d.call(MEMBER, 'GET', '/api/books/invoice-issuer')).status).toBe(403);
    const lines = { issuer: '合成学園祭実行委員会\r\n〒000-0000 合成県合成市1-1  \n\n', bank: '合成銀行 本店営業部\n普通預金 0000000', note: '' };
    expect((await d.call(VIEWER, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 1, issuer: lines })).status).toBe(403);
    const saved = await d.call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 1, issuer: lines });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    // Each line's end and the blank lines at the end are dropped; CRLF becomes LF.
    expect(saved.json.issuer).toMatchObject({ issuer: '合成学園祭実行委員会\n〒000-0000 合成県合成市1-1', bank: '合成銀行 本店営業部\n普通預金 0000000', note: '', version: 2, updatedByName: expect.any(String) });
    expect(saved.json.issuer.updatedAt).toEqual(expect.any(String));
    // An older screen; too long; a control character.
    const stale = await d.call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 1, issuer: lines });
    expect(stale.status).toBe(409);
    const long = await d.call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 2, issuer: { ...lines, note: 'あ'.repeat(501) } });
    expect([long.status, long.json.details?.field]).toEqual([422, 'note']);
    const control = await d.call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 2, issuer: { ...lines, bank: '合成銀行\u0007' } });
    expect([control.status, control.json.details?.field]).toEqual([422, 'bank']);
    expect((await d.call(VIEWER, 'GET', '/api/books/invoice-issuer')).json.issuer.version).toBe(2);
    // The history says it changed, without the lines (a bank account).
    const history = d.books.history('settings', 'invoice-issuer');
    expect(history.map((h) => h.action)).toEqual(['invoice_issuer_updated']);
    expect(history[0]!.detail).toBeNull();
  });

  it('gives the sheet: the record, the 件名 (the memo’s first line, else the kind), and the lines; not for a withdrawn invoice', async () => {
    const d = await demoApp('1');
    const invoice = d.invoiceOf(100_000, 'ｺﾞｳｾｲｲﾝｻﾂ', '2026年度 協賛（合成プラン）\n社内メモ：担当は合成');
    const empty = await d.call(VIEWER, 'GET', `/api/books/invoices/${invoice.id}/print`);
    expect(empty.status, JSON.stringify(empty.json)).toBe(200);
    expect(empty.json).toMatchObject({ number: invoice.number, issuedOn: '2026-08-01', dueOn: '2026-10-31', amountYen: 100_000, subject: '2026年度 協賛（合成プラン）', subjectFrom: 'memo', fiscalYear: invoice.fiscal_year });
    expect(empty.json.orgName).toEqual(expect.any(String));
    expect(empty.json.printedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(empty.json.issuer).toMatchObject({ issuer: '', bank: '', version: 1 });
    const saved = await d.call(EDITOR, 'PUT', '/api/books/invoice-issuer', { expectedVersion: 1, issuer: { issuer: '合成学園祭実行委員会', bank: '合成銀行 本店営業部 普通 0000000', note: '合成の備考' } });
    expect(saved.status).toBe(200);
    const plain = d.invoiceOf(30_000, 'ｺﾞｳｾｲｹﾝﾒｲﾅｼ');
    const sheet = await d.call(VIEWER, 'GET', `/api/books/invoices/${plain.id}/print`);
    expect(sheet.json).toMatchObject({ subjectFrom: 'kind', issuer: { issuer: '合成学園祭実行委員会', bank: '合成銀行 本店営業部 普通 0000000', note: '合成の備考' } });
    expect(sheet.json.subject).toMatch(/（\d{4}年度）$/);
    expect((await d.call(MEMBER, 'GET', `/api/books/invoices/${plain.id}/print`)).status).toBe(403);
    // A withdrawn invoice is not printed; a missing one is 404.
    const voided = await d.call(EDITOR, 'POST', `/api/payments/invoices/${plain.id}/void`, { expectedVersion: d.payments.invoice(plain.id)!.version, note: '合成の取り消し' });
    expect(voided.status, JSON.stringify(voided.json)).toBe(200);
    expect((await d.call(VIEWER, 'GET', `/api/books/invoices/${plain.id}/print`)).status).toBe(409);
    expect((await d.call(VIEWER, 'GET', '/api/books/invoices/iv_0000000000000000/print')).status).toBe(404);
  });
});
