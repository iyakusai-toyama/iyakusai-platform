import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore, moneyBalance, txList } from '../../src/server/books/ledger/index.js';
import { FROM_STATEMENT_LABEL } from '../../src/server/books/statements/settle-routes.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { stateOf } from '../../src/server/payments/store.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';
import { recordedNotices } from '../push-helpers.js';

// 口座：明細から記帳 A-2b: a line matched to an invoice of 入金確認 (its own confirmation, then the 収入 tied to the line;
// a failure between the two files leaves the deposit confirmed and not booked, booked later from either side), to
// approved claims (立替精算's own payment, tied to the line; not one's own), 注意 for the hole of two keys, and まとめて照合.
// On the demo's books after the switch (版 '2'). Synthetic names, amounts and days only; the demo's personas
// (u-editor-c: 会計の確定, u-viewer-b: 会計を見る, u-editor-a: a member who files claims).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const OTHER = 'u-admin';
const BASE = '/api/books/ledger/statements';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c6-'));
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

async function demoApp(opts: { version?: '1' | '2'; on?: string[] } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  const books = demo.ledger;
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports(50)) seeded.removeImport(i.id, 'test', T0);
  let tick = 0;
  const push = recordedNotices();
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo, push: push.service });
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
  const switchOn = async (key: string) => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key, enabled: true })).status).toBe(200);
  };
  for (const key of opts.on ?? ['statements']) await switchOn(key);
  // A second member with 会計の確定 (u-admin), to approve and pay back u-editor-c's own claim (not-self.ts).
  demo.payments.setAccess(demo.payments.accessRevision(), { kind: 'user', id: OTHER }, 'accounting.confirm', true, 'test', T0);
  const statements = new StatementsStore(books);
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const importInto = async (cells: Cells[]) => {
    const rows = rowsOf(cells);
    const preview = await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: true, rows });
    expect((await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    return statements.linesOf(bank);
  };
  const candidatesOf = async (line: StatementLineRow, persona = EDITOR) => {
    const res = await call(persona, 'GET', `${BASE}/candidates?accountId=${line.accountId}&lineId=${line.id}`);
    expect(res.status).toBe(200);
    return res.json.lines[0];
  };
  const stateOfLine = async (line: StatementLineRow) => (await call(VIEWER, 'GET', `${BASE}/lines?accountId=${bank}`)).json.lines.find((l: { id: string }) => l.id === line.id).state as string;
  const fresh = (line: StatementLineRow) => statements.line(line.id)!;
  const income = async () => (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json.incomeAccounts[0].id as string;
  let token = 0;
  const fileClaim = async (persona: string, amountYen: number, spentOn = '2026-09-01') => {
    token += 1;
    const res = await call(persona, 'POST', '/api/books/claims', { clientToken: `synthetic-c6-token-${String(token).padStart(4, '0')}`, claim: { spentOn, amountYen, payee: '合成商店', purpose: '合成の買い物', department: '', accountId: null, preapproval: '' } });
    expect(res.status).toBe(201);
    const claim = res.json.claim as { id: string; version: number };
    // One's own claim is approved by another member with 会計の確定.
    const approver = persona === EDITOR ? OTHER : EDITOR;
    expect((await call(approver, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: idOf(books, '消耗品費') })).status).toBe(200);
    return claim.id;
  };
  return { books, demo, call, statements, ledger, bank, importInto, candidatesOf, stateOfLine, fresh, income, fileClaim, told: push.told };
}

describe('請求への照合 (A-2b)', () => {
  it('confirms the invoice by 入金確認’s own confirmation, on a deposit made from the line, and books its 収入 tied to the line', async () => {
    const d = await demoApp();
    const invoice = d.demo.payments.openInvoices()[0]!;
    const remaining = invoice.amount_yen - invoice.paid_yen;
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-02'), [['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｷｮｳｻﾝ', remaining]]))) as [StatementLineRow];
    const c = await d.candidatesOf(line);
    expect(c.candidates[0]).toMatchObject({ kind: 'invoice', source: 'match', invoiceId: invoice.id, invoiceVersion: invoice.version, amountYen: remaining, depositId: null });
    const category = await d.income();
    const txsBefore = txList(d.ledger).length;
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: category });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toMatchObject({ invoiceNumber: invoice.number, org: expect.any(String) });
    // 入金確認: a deposit of the line (its own import), on the invoice, which is paid; the same history as its own screen.
    const after = d.demo.payments.invoice(invoice.id)!;
    expect(stateOf(after)).toBe('paid');
    const made = d.demo.payments.depositsOf(invoice.id).find((x) => x.booked_on === '2026-09-03')!;
    expect(d.demo.payments.imports(50).find((i) => i.id === made.import_id)).toMatchObject({ label: FROM_STATEMENT_LABEL, added: 1 });
    expect(d.demo.payments.history('invoice', invoice.id).map((h) => h.action)).toContain('confirmed');
    // The books: one 収入, as 入金から記帳 makes it, tied to the line.
    expect(txList(d.ledger).length).toBe(txsBefore + 1);
    expect(d.ledger.tx(res.json.txId)).toMatchObject({ kind: 'income', source: 'payments', sourceRef: made.id, accountId: d.bank, categoryId: category, amountYen: remaining, date: '2026-09-03' });
    expect(await d.stateOfLine(line)).toBe('booked');
    const deposits = (await d.call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    expect(deposits.toBook.map((x: { depositId: string }) => x.depositId)).not.toContain(made.id);
    expect(deposits.booked.find((x: { depositId: string }) => x.depositId === made.id)).toMatchObject({ journalNumber: res.json.number });
    // Taken back on 口座: the 収入 is withdrawn, the deposit stays confirmed and goes back to 入金から記帳.
    expect((await d.call(EDITOR, 'POST', `${BASE}/unlink`, { lineId: line.id, expectedVersion: d.fresh(line).version, reason: '合成の取り消し' })).json).toMatchObject({ voided: 1 });
    expect((await d.call(EDITOR, 'GET', '/api/books/ledger/deposits')).json.toBook.map((x: { depositId: string }) => x.depositId)).toContain(made.id);
  });

  it('uses 入金確認’s deposit of the same bank line when it was imported there, and refuses another amount before writing anything', async () => {
    const d = await demoApp();
    const invoice = d.demo.payments.openInvoices()[0]!;
    const remaining = invoice.amount_yen - invoice.paid_yen;
    const cells = statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-02'), [
      ['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｷｮｳｻﾝ', remaining],
      ['2026/09/04', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾃｽｳﾘｮｳﾋｷ', remaining - 440],
    ]);
    const payRows = rowsOf(cells);
    const preview = await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows: payRows });
    expect((await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows: payRows, planToken: preview.json.planToken })).status).toBe(200);
    const imported = d.demo.payments.deposits().find((x) => x.booked_on === '2026-09-03')!;
    const [line, short] = (await d.importInto(cells)) as [StatementLineRow, StatementLineRow];
    expect((await d.candidatesOf(line)).candidates[0]).toMatchObject({ kind: 'invoice', depositId: imported.id });
    // A transfer fee taken off: not offered, and refused before 入金確認 is written (its screen accepts a shortfall).
    expect((await d.candidatesOf(short)).candidates.some((x: { kind: string }) => x.kind === 'invoice')).toBe(false);
    const importsBefore = d.demo.payments.imports(50).length;
    const refused = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: short.id, expectedVersion: short.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: await d.income() });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('「請求」の画面で確定してください');
    expect(d.demo.payments.imports(50).length).toBe(importsBefore);
    expect(stateOf(d.demo.payments.invoice(invoice.id)!)).toBe(invoice.paid_yen > 0 ? 'partial' : 'open');
    // The deposit 入金確認 has is the one confirmed (no second one).
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: await d.income() });
    expect(res.status).toBe(200);
    expect(d.demo.payments.depositsOf(invoice.id).map((x) => x.id)).toContain(imported.id);
    expect(d.demo.payments.imports(50).length).toBe(importsBefore);
  });

  it('leaves the deposit confirmed and not booked when the books fail after 入金確認; either side books it later, once', async () => {
    const d = await demoApp();
    const invoice = d.demo.payments.openInvoices()[0]!;
    const remaining = invoice.amount_yen - invoice.paid_yen;
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-02'), [['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｷｮｳｻﾝ', remaining]]))) as [StatementLineRow];
    const category = await d.income();
    const txsBefore = txList(d.ledger).length;
    // The books' write fails once (after 入金確認 was written: payments.sqlite3 is another file).
    vi.spyOn(d.books, 'tx').mockImplementationOnce(() => {
      throw new Error('合成の障害');
    });
    const failed = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: category });
    expect(failed.status).toBe(409);
    expect(failed.json.message).toContain('入金確認で確定しましたが、帳簿への記帳はできませんでした');
    expect(stateOf(d.demo.payments.invoice(invoice.id)!)).toBe('paid');
    expect(txList(d.ledger).length).toBe(txsBefore);
    expect(await d.stateOfLine(line)).toBe('open');
    // Confirmed and not booked: 入金から記帳 lists it, and the line's candidate is 入金確認's deposit.
    const deposit = d.demo.payments.depositsOf(invoice.id).find((x) => x.booked_on === '2026-09-03')!;
    expect((await d.call(EDITOR, 'GET', '/api/books/ledger/deposits')).json.toBook.map((x: { depositId: string }) => x.depositId)).toContain(deposit.id);
    const c = await d.candidatesOf(line);
    expect(c.candidates[0]).toMatchObject({ kind: 'deposit', depositId: deposit.id });
    expect(c.candidates.some((x: { kind: string }) => x.kind === 'invoice')).toBe(false);
    const booked = await d.call(EDITOR, 'POST', `${BASE}/match-deposit`, { lineId: line.id, expectedVersion: d.fresh(line).version, depositId: deposit.id, categoryId: category });
    expect(booked.status).toBe(200);
    expect(txList(d.ledger).length).toBe(txsBefore + 1);
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: deposit.id, moneyAccountId: d.bank, accountId: category }] })).status).toBe(409);
  });
});

describe('立替の返金への照合 (A-2b)', () => {
  it('pays back one claim or a 総合振込 of several through 立替精算’s own payment, tied to the line; never one’s own; the total must be the line’s', async () => {
    const d = await demoApp();
    const one = await d.fileClaim(MEMBER, 1_230);
    // A 総合振込 of one claimant's two claims (a natural set: settle-sources.ts).
    const two = await d.fileClaim(OTHER, 2_100);
    const three = await d.fileClaim(OTHER, 3_400);
    const mine = await d.fileClaim(EDITOR, 777);
    const [single, bulk, own] = (await d.importInto(
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-09'), [
        ['2026/10/10', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾀﾛｳ', -1_230],
        ['2026/10/11', 'ｿｳｺﾞｳﾌﾘｺﾐ', -(2_100 + 3_400)],
        ['2026/10/12', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼﾞﾛｳ', -777],
      ]),
    )) as [StatementLineRow, StatementLineRow, StatementLineRow];
    // Offered: the one claim of the amount (one press); the claims adding up to the 総合振込 (opened first); one's own, marked.
    expect((await d.candidatesOf(single)).candidates[0]).toMatchObject({ kind: 'claims', source: 'match', totalYen: 1_230, own: false, onePress: true, claims: [{ id: one }] });
    expect((await d.candidatesOf(bulk)).candidates[0]).toMatchObject({ kind: 'claims', totalYen: 5_500, onePress: false, claims: [{ id: two }, { id: three }] });
    const ownCandidate = (await d.candidatesOf(own)).candidates[0];
    expect(ownCandidate).toMatchObject({ kind: 'claims', own: true, claims: [{ id: mine, own: true }] });
    const versionOf = async (id: string) => (await d.call(EDITOR, 'GET', `/api/books/claims/${id}`)).json.claim.version as number;
    // The total must be the line's.
    const wrong = await d.call(EDITOR, 'POST', `${BASE}/match-claims`, { lineId: bulk.id, expectedVersion: bulk.version, claims: [{ id: two, expectedVersion: await versionOf(two) }] });
    expect(wrong.status).toBe(422);
    // One's own claim: refused (not-self.ts), nothing written.
    const refused = await d.call(EDITOR, 'POST', `${BASE}/match-claims`, { lineId: own.id, expectedVersion: own.version, claims: [{ id: mine, expectedVersion: await versionOf(mine) }] });
    expect(refused.status).toBe(403);
    expect(refused.json.message).toContain('ご自身の申請は返金済みにできません');
    expect((await d.call(EDITOR, 'GET', `/api/books/claims/${mine}`)).json.claim.state).toBe('approved');
    // Paid back: 立替精算's payment on the line's day and account, tied to the line.
    const paid = await d.call(EDITOR, 'POST', `${BASE}/match-claims`, { lineId: bulk.id, expectedVersion: bulk.version, claims: [{ id: two, expectedVersion: await versionOf(two) }, { id: three, expectedVersion: await versionOf(three) }] });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    for (const id of [two, three]) expect((await d.call(EDITOR, 'GET', `/api/books/claims/${id}`)).json.claim).toMatchObject({ state: 'paid' });
    expect(paid.json.txs).toHaveLength(2);
    // Told as from 立替精算's own 返金済みにする: one notice for the two claims (2026-12-26).
    expect(d.told.map((t) => [t.userIds, t.kind, t.message.title])).toEqual([[[OTHER], 'claim', '立替が返金されました']]);
    for (const t of paid.json.txs as { id: string }[]) expect(d.ledger.tx(t.id)).toMatchObject({ kind: 'expense', source: 'claim', accountId: d.bank, date: '2026-10-11' });
    expect(await d.stateOfLine(bulk)).toBe('booked');
    const one1 = await d.call(EDITOR, 'POST', `${BASE}/match-claims`, { lineId: single.id, expectedVersion: single.version, claims: [{ id: one, expectedVersion: await versionOf(one) }] });
    expect(one1.status).toBe(200);
    // Another member pays one's own claim back.
    const other = await d.call(OTHER, 'POST', `${BASE}/match-claims`, { lineId: own.id, expectedVersion: own.version, claims: [{ id: mine, expectedVersion: await versionOf(mine) }] });
    expect(other.status, JSON.stringify(other.json)).toBe(200);
    // 残高照合: the lines and their 支出 agree.
    expect((await d.call(VIEWER, 'GET', `${BASE}/reconcile?accountId=${d.bank}`)).json.last).toMatchObject({ diffYen: 0, unexplainedYen: 0 });
  });
});

describe('an invoice chosen by hand (pickInvoice, 2026-12-28)', () => {
  it('says so for money in smaller than an invoice still owing, not for money out or more than any owes', async () => {
    const d = await demoApp();
    const open = d.demo.payments.openInvoices();
    const most = Math.max(...open.map((i) => i.amount_yen - i.paid_yen));
    const [short, out, more] = (await d.importInto(
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-09'), [
        ['2026/10/10', 'ﾌﾘｺﾐ ﾄﾞｺｶﾉﾋﾄ', most - 440],
        ['2026/10/11', 'ﾌﾘｺﾐ ﾄﾞｺｶﾉﾋﾄ', -440],
        ['2026/10/12', 'ﾌﾘｺﾐ ﾄﾞｺｶﾉﾋﾄ', most + 1],
      ]),
    )) as [StatementLineRow, StatementLineRow, StatementLineRow];
    expect((await d.candidatesOf(short)).pickInvoice).toBe(true);
    expect((await d.candidatesOf(out)).pickInvoice).toBe(false);
    expect((await d.candidatesOf(more)).pickInvoice).toBe(false);
  });
});

describe('注意 and まとめて照合 (A-2b)', () => {
  it('warns of 入金から記帳’s 収入 of the same bank line under another key; marked, 残高照合’s first stage is gone', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-19');
    const payRows = rowsOf([['2026/08/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲ', '7,000', '', '']]);
    const preview = await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows: payRows });
    expect((await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows: payRows, planToken: preview.json.planToken })).status).toBe(200);
    const deposit = d.demo.payments.deposits().find((x) => x.booked_on === '2026-08-20' && x.amount_yen === 7_000)!;
    const invoice = d.demo.payments.openInvoices()[0]!;
    expect(d.demo.payments.confirm(invoice.id, invoice.version, [deposit.id], null, EDITOR, T0)).not.toBeNull();
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: deposit.id, moneyAccountId: d.bank, accountId: await d.income() }] })).json).toEqual({ booked: 1 });
    const [line] = (await d.importInto(statementFrom(base, [['2026/08/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲ', 7_000]]))) as [StatementLineRow];
    expect((await d.call(VIEWER, 'GET', `${BASE}/reconcile?accountId=${d.bank}`)).json.last).toMatchObject({ diffYen: 0, unexplainedYen: -7_000 });
    const c = await d.candidatesOf(line);
    const byPayments = d.ledger.txBySource('payments', deposit.id)!;
    expect(c.candidates[0]).toMatchObject({ kind: 'notice', source: 'notice', tx: { id: byPayments.id }, note: `入金から記帳で記帳済み（${byPayments.number}）` });
    // No 登録 from the row: the draft is there, but the strongest candidate is the notice.
    expect((await d.call(EDITOR, 'POST', `${BASE}/mark`, { lineId: line.id, expectedVersion: line.version, note: c.candidates[0].note })).status).toBe(200);
    expect(await d.stateOfLine(line)).toBe('booked');
    expect((await d.call(VIEWER, 'GET', `${BASE}/reconcile?accountId=${d.bank}`)).json.last).toMatchObject({ diffYen: 0, openYen: 0, unexplainedYen: 0 });
  });

  it('matches several lines at once, each to its one transaction, all or nothing', async () => {
    const d = await demoApp();
    const make = async (i: number, date: string, amountYen: number) => {
      const res = await d.call(EDITOR, 'POST', '/api/books/ledger/tx', {
        clientToken: `c6-bulk-${String(i).padStart(10, '0')}`,
        tx: { kind: 'expense', date, accrualDate: date, amountYen, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, '消耗品費'), toCategoryId: null, counterparty: '合成商店', memo: '手入力', department: '' },
      });
      expect(res.status).toBe(201);
      return res.json.tx.id as string;
    };
    const t1 = await make(1, '2026-08-10', 1_100);
    const t2 = await make(2, '2026-08-11', 2_200);
    const t3 = await make(3, '2026-08-12', 3_300);
    const [l1, l2, l3] = (await d.importInto(
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-08-09'), [
        ['2026/08/10', 'ｺﾞｳｾｲｼｮｳﾃﾝ1', -1_100],
        ['2026/08/11', 'ｺﾞｳｾｲｼｮｳﾃﾝ2', -2_200],
        ['2026/08/12', 'ｺﾞｳｾｲｼｮｳﾃﾝ3', -3_300],
      ]),
    )) as [StatementLineRow, StatementLineRow, StatementLineRow];
    // A line already dealt with among them: nothing is matched.
    expect((await d.call(EDITOR, 'POST', `${BASE}/exclude`, { lines: [{ id: l3.id, expectedVersion: l3.version }] })).status).toBe(200);
    const items = [
      { lineId: l1.id, expectedVersion: l1.version, txIds: [t1] },
      { lineId: l2.id, expectedVersion: l2.version, txIds: [t2] },
      { lineId: l3.id, expectedVersion: d.fresh(l3).version, txIds: [t3] },
    ];
    expect((await d.call(EDITOR, 'POST', `${BASE}/match-bulk`, { items })).status).toBe(409);
    expect(await d.stateOfLine(l1)).toBe('open');
    const restore = d.fresh(l3);
    expect((await d.call(EDITOR, 'POST', `${BASE}/restore`, { lines: [{ id: restore.id, expectedVersion: restore.version }] })).status).toBe(200);
    items[2]!.expectedVersion = d.fresh(l3).version;
    expect((await d.call(VIEWER, 'POST', `${BASE}/match-bulk`, { items })).status).toBe(403);
    expect((await d.call(EDITOR, 'POST', `${BASE}/match-bulk`, { items })).json).toEqual({ matched: 3 });
    for (const l of [l1, l2, l3]) expect(await d.stateOfLine(l)).toBe('booked');
    expect((await d.call(VIEWER, 'GET', `${BASE}/reconcile?accountId=${d.bank}`)).json.last).toMatchObject({ unexplainedYen: 0 });
  });

  it('answers the new routes in the order switch (404), permission (403), version (409)', async () => {
    const off = await demoApp({ on: [] });
    const body = { lineId: 'sl_0000000000000000', expectedVersion: 1, invoiceId: 'iv_0000000000000000', invoiceVersion: 1, categoryId: 'ac_0000000000000000' };
    expect((await off.call(EDITOR, 'POST', `${BASE}/match-invoice`, body)).status).toBe(404);
    expect((await off.call(EDITOR, 'POST', `${BASE}/match-claims`, { lineId: body.lineId, expectedVersion: 1, claims: [] })).status).toBe(404);
    await app!.close();
    app = null;
    const on = await demoApp();
    expect((await on.call(VIEWER, 'POST', `${BASE}/match-invoice`, body)).status).toBe(403);
    await app!.close();
    app = null;
    const before = await demoApp({ version: '1' });
    expect((await before.call(EDITOR, 'POST', `${BASE}/match-bulk`, { items: [{ lineId: body.lineId, expectedVersion: 1, txIds: ['tx_0000000000000000'] }] })).status).toBe(409);
  });
});

describe('one press only when the choice is plain (A-2b)', () => {
  it('opens a line whose amount several invoices or claims share, or whose 注意 is not the same bank line; counts the guessed sets', async () => {
    const d = await demoApp();
    const income = await d.income();
    // Two invoices of the same remaining amount, neither in the payer's name: the line is opened.
    const first = d.demo.payments.openInvoices()[0]!;
    const remaining = first.amount_yen - first.paid_yen;
    d.demo.payments.createInvoice(
      { orgId: first.org_id, number: '', amountYen: remaining, issuedOn: '2026-09-01', dueOn: '2026-10-31', payerKana: 'ｺﾞｳｾｲﾍﾞﾂﾉﾀﾞﾝﾀｲ', memo: '' },
      { name: first.org_name, nameKey: first.org_name_key, fiscalYear: first.fiscal_year },
      'test-invoice-c6-0000001',
      EDITOR,
      T0,
    );
    // Two approved claims of the same amount.
    await d.fileClaim(MEMBER, 4_321);
    await d.fileClaim(MEMBER, 4_321);
    const [gift, refund] = (await d.importInto(
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-09'), [
        ['2026/10/10', 'ﾌﾘｺﾐ ﾄﾞｺｶﾉﾋﾄ', remaining],
        ['2026/10/11', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾀﾛｳ', -4_321],
      ]),
    )) as [StatementLineRow, StatementLineRow];
    const invoices = (await d.candidatesOf(gift)).candidates.filter((x: { kind: string }) => x.kind === 'invoice');
    expect(invoices.length).toBeGreaterThanOrEqual(2);
    expect(invoices.every((x: { onePress: boolean }) => !x.onePress)).toBe(true);
    const claims = (await d.candidatesOf(refund)).candidates.filter((x: { kind: string }) => x.kind === 'claims');
    expect(claims).toHaveLength(2);
    expect(claims.every((x: { onePress: boolean }) => !x.onePress)).toBe(true);
    // Still confirmed after a person opens the line and chooses (the same route).
    expect((await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: gift.id, expectedVersion: gift.version, invoiceId: invoices[0].invoiceId, invoiceVersion: invoices[0].invoiceVersion, categoryId: income })).status).toBe(200);
  });

  it('counts the lines a guessed set of claims comes up on: 15 claims waiting, 100 lines of other money out', async () => {
    const d = await demoApp();
    // Amounts as receipts and payments come (any yen), from a fixed seed so the count is the same each time.
    let seed = 20_261_212;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let i = 0; i < 15; i += 1) await d.fileClaim(MEMBER, 500 + Math.floor(random() * 11_500));
    const cells: [string, string, number][] = [];
    for (let i = 0; i < 100; i += 1) cells.push([`2026/10/${String((i % 28) + 2).padStart(2, '0')}`, `ｺﾞｳｾｲｼﾊﾗｲ${i}`, -(300 + Math.floor(random() * 59_700))]);
    const lines = await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-01'), cells));
    const all = (await d.call(EDITOR, 'GET', `${BASE}/candidates?accountId=${d.bank}`)).json.lines as { lineId: string; candidates: { kind: string; claims?: unknown[]; onePress?: boolean }[] }[];
    const ofRun = all.filter((c) => lines.some((l) => l.id === c.lineId));
    const sets = ofRun.filter((c) => c.candidates.some((x) => x.kind === 'claims' && (x.claims?.length ?? 0) > 1));
    const singles = ofRun.filter((c) => c.candidates.some((x) => x.kind === 'claims' && x.claims?.length === 1));
    // Reported (docs/books-statements.md §14.2): only natural sets are offered, never in one press.
    expect(sets.length).toBeLessThanOrEqual(1);
    console.info(`guessed sets of claims on ${sets.length} of 100 lines; single claims on ${singles.length}`);
    expect(ofRun.flatMap((c) => c.candidates).filter((x) => x.kind === 'claims' && (x.claims?.length ?? 0) > 1 && x.onePress)).toHaveLength(0);
  });

  it('marks in one press only the same bank line; a line a day off is opened, and gets no notice when the same line is there', async () => {
    const d = await demoApp();
    const base = moneyBalance(d.ledger, d.bank, '2026-08-19');
    const payRows = rowsOf([['2026/08/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲ', '7,000', '', '']]);
    const preview = await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows: payRows });
    expect((await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows: payRows, planToken: preview.json.planToken })).status).toBe(200);
    const deposit = d.demo.payments.deposits().find((x) => x.booked_on === '2026-08-20' && x.amount_yen === 7_000)!;
    const invoice = d.demo.payments.openInvoices()[0]!;
    expect(d.demo.payments.confirm(invoice.id, invoice.version, [deposit.id], null, EDITOR, T0)).not.toBeNull();
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: deposit.id, moneyAccountId: d.bank, accountId: await d.income() }] })).json).toEqual({ booked: 1 });
    // Only the next day's line of another payer: a notice, opened (not one press).
    const [other] = (await d.importInto(statementFrom(base + 7_000, [['2026/08/21', 'ﾌﾘｺﾐ ﾍﾞﾂﾉﾀﾞﾝﾀｲ', 7_000]]))) as [StatementLineRow];
    expect((await d.candidatesOf(other)).candidates[0]).toMatchObject({ kind: 'notice', exact: false });
    // The same bank line comes in too: it gets the one-press notice, the other line none.
    const lines = await d.importInto(statementFrom(base, [['2026/08/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲ', 7_000]]));
    const same = lines.find((l) => l.date === '2026-08-20')!;
    expect((await d.candidatesOf(same)).candidates[0]).toMatchObject({ kind: 'notice', exact: true });
    expect((await d.candidatesOf(other)).candidates.some((x: { kind: string }) => x.kind === 'notice')).toBe(false);
  });

  it('does not make a second deposit of money 入金確認 has under another key, nor confirm a line before the account’s 期首', async () => {
    const d = await demoApp();
    const invoice = d.demo.payments.openInvoices()[0]!;
    const remaining = invoice.amount_yen - invoice.paid_yen;
    // 入金確認 has it without the balance column, not confirmed yet; 口座 with it.
    const payRows = rowsOf([['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｷｮｳｻﾝ', n(remaining), '', '']]);
    const preview = await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows: payRows });
    expect((await d.call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows: payRows, planToken: preview.json.planToken })).status).toBe(200);
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-09-02'), [['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｷｮｳｻﾝ', remaining]]))) as [StatementLineRow];
    expect((await d.candidatesOf(line)).candidates.some((x: { kind: string }) => x.kind === 'invoice')).toBe(false);
    const importsBefore = d.demo.payments.imports(50).length;
    const refused = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: line.id, expectedVersion: line.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: await d.income() });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('入金確認に、同じ日・同じ摘要・同じ金額の入金があります');
    expect(d.demo.payments.imports(50).length).toBe(importsBefore);
    // A line before the account's 期首 (2026-01-01): refused before 入金確認 is written.
    const [early] = (await d.importInto([['2025/12/20', 'ﾌﾘｺﾐ ｺﾞｳｾｲﾏｴ', n(remaining), '', '']])).filter((l) => l.date === '2025-12-20') as [StatementLineRow];
    const before = await d.call(EDITOR, 'POST', `${BASE}/match-invoice`, { lineId: early.id, expectedVersion: early.version, invoiceId: invoice.id, invoiceVersion: invoice.version, categoryId: await d.income() });
    expect(before.status).toBe(409);
    expect(before.json.message).toContain('期首');
    expect(d.demo.payments.imports(50).length).toBe(importsBefore);
    expect(stateOf(d.demo.payments.invoice(invoice.id)!)).not.toBe('paid');
  });

  it('offers no invoice to a line whose other side is a move between accounts', async () => {
    const d = await demoApp();
    const cash = idOf(d.books, '現金');
    const first = d.demo.payments.openInvoices()[0]!;
    d.demo.payments.createInvoice(
      { orgId: first.org_id, number: '', amountYen: 30_000, issuedOn: '2026-09-01', dueOn: '2026-10-31', payerKana: 'ｺﾞｳｾｲ', memo: '' },
      { name: first.org_name, nameKey: first.org_name_key, fiscalYear: first.fiscal_year },
      'test-invoice-c6-0000002',
      EDITOR,
      T0,
    );
    // Cash put into the bank: registered as a move from 現金's statement line.
    const cashCells = statementFrom(moneyBalance(d.ledger, cash, '2026-10-09'), [['2026/10/10', 'ｱｽﾞｹｲﾚ', -30_000]]);
    const cashRows = rowsOf(cashCells);
    const preview = await d.call(EDITOR, 'POST', `${BASE}/import`, { accountId: cash, dryRun: true, rows: cashRows });
    expect((await d.call(EDITOR, 'POST', `${BASE}/import`, { accountId: cash, dryRun: false, rows: cashRows, planToken: preview.json.planToken })).status).toBe(200);
    const cashLine = d.statements.linesOf(cash)[0]!;
    expect((await d.call(EDITOR, 'POST', `${BASE}/register`, { items: [{ lineId: cashLine.id, expectedVersion: cashLine.version, otherAccountId: d.bank, counterparty: '', memo: '預け入れ', department: '' }] })).status).toBe(200);
    const [line] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-09'), [['2026/10/10', 'ｱｽﾞｹｲﾚ', 30_000]]))) as [StatementLineRow];
    const kinds = (await d.candidatesOf(line)).candidates.map((x: { kind: string }) => x.kind);
    expect(kinds).toContain('transfer');
    expect(kinds).not.toContain('invoice');
  });

  it('opens rather than presses a claim found by its amount on a line its 前例 already names', async () => {
    const d = await demoApp();
    const [first] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-09'), [['2026/10/10', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', -440]]))) as [StatementLineRow];
    expect((await d.call(EDITOR, 'POST', `${BASE}/register`, { items: [{ lineId: first.id, expectedVersion: first.version, categoryId: idOf(d.books, '支払手数料'), counterparty: '合成銀行', memo: '', department: '' }] })).status).toBe(200);
    await d.fileClaim(MEMBER, 440);
    const lines = await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-10-11'), [['2026/10/12', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', -440]]));
    const second = lines.find((l) => l.date === '2026-10-12')!;
    const c = await d.candidatesOf(second);
    expect(c.candidates.find((x: { kind: string }) => x.kind === 'claims')).toMatchObject({ onePress: false });
    expect(c.candidates.some((x: { kind: string }) => x.kind === 'precedent')).toBe(true);
    expect(c.draft.categoryId).toBe(idOf(d.books, '支払手数料'));
  });

  it('refuses まとめて照合 when two lines name one transaction', async () => {
    const d = await demoApp();
    const made = await d.call(EDITOR, 'POST', '/api/books/ledger/tx', {
      clientToken: 'c6-bulk-twice-000001',
      tx: { kind: 'expense', date: '2026-08-10', accrualDate: '2026-08-10', amountYen: 990, accountId: d.bank, toAccountId: null, categoryId: idOf(d.books, '消耗品費'), toCategoryId: null, counterparty: '合成商店', memo: '', department: '' },
    });
    const [a, b] = (await d.importInto(statementFrom(moneyBalance(d.ledger, d.bank, '2026-08-09'), [
      ['2026/08/10', 'ｺﾞｳｾｲA', -990],
      ['2026/08/10', 'ｺﾞｳｾｲB', -990],
    ]))) as [StatementLineRow, StatementLineRow];
    const res = await d.call(EDITOR, 'POST', `${BASE}/match-bulk`, { items: [{ lineId: a.id, expectedVersion: a.version, txIds: [made.json.tx.id] }, { lineId: b.id, expectedVersion: b.version, txIds: [made.json.tx.id] }] });
    expect(res.status).toBe(422);
    expect(await d.stateOfLine(a)).toBe('open');
  });
});
