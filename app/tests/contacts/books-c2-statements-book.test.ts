import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileboxStore } from '../../src/server/books/filebox/store.js';
import { createTx, LedgerRefused, LedgerStore, openItem, setClosedThrough, settleItems, voidTx } from '../../src/server/books/ledger/index.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 口座：明細から記帳 A-2a: the candidates of an open line and the ways it goes into the book (登録・照合・弥生で記帳済み・
// 解除) on the demo's books after the switch (版 '2'). First: a bank line is tied once whichever way is taken, 入金確認's
// 入金から記帳 or 口座, and taking it back on either side shows on the other. Then a key held by another account's
// line (a statement without a balance column). Synthetic names, amounts and days only; the demo's personas
// (u-editor-c: 会計の確定, u-viewer-b: 会計を見る).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c2-'));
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

async function demoApp() {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0, { bookVersion: '2' })!;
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
  const switchOn = async (key: string) => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key, enabled: true })).status).toBe(200);
  };
  await switchOn('statements');
  const statements = new StatementsStore(books);
  const importInto = async (accountId: string, cells: Cells[]) => {
    const rows = rowsOf(cells);
    const preview = await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: true, rows });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    return statements.linesOf(accountId);
  };
  const lineView = async (accountId: string, lineId: string) => {
    const res = await call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${accountId}`);
    expect(res.status).toBe(200);
    return res.json.lines.find((l: { id: string }) => l.id === lineId);
  };
  const countsOf = async (accountId: string) => (await call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${accountId}`)).json.counts;
  const candidatesOf = async (accountId: string, lineId: string) => {
    const res = await call(VIEWER, 'GET', `/api/books/ledger/statements/candidates?accountId=${accountId}&lineId=${lineId}`);
    expect(res.status).toBe(200);
    return res.json.lines[0];
  };
  /** The line as stored now (its version moves with each tie). */
  const fresh = (row: StatementLineRow) => statements.line(row.id)!;
  return { books, demo, call, switchOn, importInto, lineView, countsOf, candidatesOf, fresh, statements, ledger: LedgerStore.of(books), bank: idOf(books, '普通預金'), cash: idOf(books, '現金') };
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

describe('口座：明細から記帳 A-2a（候補と登録・照合）', () => {
  it('ties a bank line once whichever way is taken, 入金確認の入金から記帳 or 口座, and taking it back on either side shows on the other', async () => {
    const { books, demo, call, importInto, lineView, candidatesOf, fresh, ledger, bank } = await demoApp();
    const cells: Cells[] = [
      ['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ', '12,000', '', '812,000'],
      ['2026/09/04', 'ﾌﾘｺﾐ ｺﾞｳｾｲｻｰｸﾙ', '5,000', '', '817,000'],
      ['2026/09/05', 'ﾌﾘｺﾐ ｺﾞｳｾｲｹﾝｷｭｳｶｲ', '7,000', '', '824,000'],
    ];
    // 入金確認 imports the statement, and the three deposits are confirmed against three invoices.
    const payRows = rowsOf(cells);
    const payPreview = await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows: payRows });
    expect((await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows: payRows, planToken: payPreview.json.planToken })).status).toBe(200);
    const dep = (amount: number) => demo.payments.deposits().find((d) => d.booked_on.startsWith('2026-09-0') && d.amount_yen === amount)!;
    const [d1, d2, d3] = [dep(12_000), dep(5_000), dep(7_000)];
    const invoices = demo.payments.openInvoices();
    const org = invoices[0]!;
    const third = demo.payments.createInvoice(
      { orgId: org.org_id, number: '', amountYen: 7_000, issuedOn: '2026-09-01', dueOn: '2026-09-30', payerKana: 'ゴウセイ', memo: '' },
      { name: org.org_name, nameKey: org.org_name_key, fiscalYear: org.fiscal_year },
      'test-invoice-c2-0000001',
      EDITOR,
      T0,
    );
    for (const [inv, d] of [
      [invoices[0]!, d1],
      [invoices[1]!, d2],
      [third, d3],
    ] as const) {
      expect(demo.payments.confirm(inv.id, inv.version, [d.id], { note: '合成の試験' }, EDITOR, T0)).not.toBeNull();
    }
    const income = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json.incomeAccounts[0].id as string;

    // The account's statement: three open lines, the first with 入金確認's deposit as its candidate (照合).
    const [l1, l2, l3] = (await importInto(bank, cells)) as [StatementLineRow, StatementLineRow, StatementLineRow];
    const c1 = await candidatesOf(bank, l1.id);
    expect(c1.candidates[0]).toMatchObject({ kind: 'deposit', source: 'match', depositId: d1.id });

    // (1) 口座 → 入金から記帳: the deposit is booked from the line; 入金から記帳 refuses it and lists it as booked.
    const fromLine = await call(EDITOR, 'POST', '/api/books/ledger/statements/match-deposit', { lineId: l1.id, expectedVersion: l1.version, depositId: d1.id, categoryId: income });
    expect(fromLine.status).toBe(200);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: d1.id, moneyAccountId: bank, accountId: income }] })).status).toBe(409);
    let deposits = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    expect(deposits.toBook.map((d: { depositId: string }) => d.depositId)).not.toContain(d1.id);
    expect(deposits.booked.find((d: { depositId: string }) => d.depositId === d1.id)).toMatchObject({ journalId: fromLine.json.txId, journalNumber: fromLine.json.number });
    expect(await lineView(bank, l1.id)).toMatchObject({ state: 'booked', booked: { via: 'statement', sameLine: true, txs: [{ id: fromLine.json.txId }] } });

    // (2) 入金から記帳 → 口座: every way from the line is refused, with words that point to 入金から記帳.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: d2.id, moneyAccountId: bank, accountId: income }] })).json).toEqual({ booked: 1 });
    const byPayments = ledger.txBySource('payments', d2.id)!;
    expect(await lineView(bank, l2.id)).toMatchObject({ state: 'booked', booked: { via: 'payments_deposit', sameLine: false } });
    const v2 = fresh(l2).version;
    for (const [url, extra] of [
      ['register', { items: [{ lineId: l2.id, expectedVersion: v2, categoryId: income, counterparty: '', memo: '', department: '' }] }],
      ['match-deposit', { lineId: l2.id, expectedVersion: v2, depositId: d2.id, categoryId: income }],
      ['mark', { lineId: l2.id, expectedVersion: v2 }],
      ['match', { lineId: l2.id, expectedVersion: v2, txIds: [byPayments.id] }],
    ] as const) {
      const res = await call(EDITOR, 'POST', `/api/books/ledger/statements/${url}`, url === 'register' ? extra : extra);
      expect(res.status, url).toBe(409);
    }
    const untieThere = await call(EDITOR, 'POST', '/api/books/ledger/statements/unlink', { lineId: l2.id, expectedVersion: v2, reason: '合成の取り消し' });
    expect(untieThere.status).toBe(409);
    expect(untieThere.json.message).toContain('入金から記帳');
    // The 収入 made from 口座 is the one 入金から記帳 makes: the same fields from the deposit (source, record, 相手先, 摘要).
    const fromLineTx = ledger.tx(fromLine.json.txId)!;
    const booked = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json.booked as { depositId: string; orgName: string; invoiceNumber: string }[];
    for (const [t, d] of [
      [fromLineTx, d1],
      [byPayments, d2],
    ] as const) {
      const entry = booked.find((b) => b.depositId === d.id)!;
      expect(t).toMatchObject({ kind: 'income', source: 'payments', sourceRef: d.id, accountId: bank, categoryId: income, amountYen: d.amount_yen, date: d.booked_on, accrualDate: d.booked_on, department: '', counterparty: entry.orgName, memo: `入金 ${entry.orgName}（請求 ${entry.invoiceNumber}）` });
    }

    // (3) 口座で普通に登録 → 入金から記帳 refuses the deposit of the same bank line and lists it as booked.
    const reg = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: l3.id, expectedVersion: l3.version, categoryId: income, counterparty: '合成研究会', memo: '協賛金', department: '' }] });
    expect(reg.status).toBe(200);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: d3.id, moneyAccountId: bank, accountId: income }] })).status).toBe(409);
    deposits = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    expect(deposits.booked.find((d: { depositId: string }) => d.depositId === d3.id)).toMatchObject({ journalNumber: reg.json.registered[0].number });
    expect(deposits.toBook).toEqual([]);

    // (4) 解除 on 口座: the 収入 made from the line is withdrawn with it; the deposit is to book again in 入金から記帳.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/unlink', { lineId: l1.id, expectedVersion: fresh(l1).version, reason: '' })).status).toBe(422);
    const untie = await call(EDITOR, 'POST', '/api/books/ledger/statements/unlink', { lineId: l1.id, expectedVersion: fresh(l1).version, reason: '科目の選び間違い' });
    expect(untie.json).toEqual({ unlinked: true, voided: 1, fileboxReturned: 0 });
    expect(ledger.tx(fromLine.json.txId)).toMatchObject({ voided: true, voidReason: '科目の選び間違い' });
    expect(await lineView(bank, l1.id)).toMatchObject({ state: 'open', booked: null });
    deposits = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    expect(deposits.toBook.map((d: { depositId: string }) => d.depositId)).toEqual([d1.id]);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: d1.id, moneyAccountId: bank, accountId: income }] })).json).toEqual({ booked: 1 });
    expect(await lineView(bank, l1.id)).toMatchObject({ state: 'booked', booked: { via: 'payments_deposit' } });

    // (5) 入金から記帳で取り消す → the line is 未処理 again; booked from 口座 and taken back in 入金から記帳, the same.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/unbook', { depositId: d2.id, reason: '合成の取り消し' })).json).toEqual({ unbooked: 1 });
    expect(await lineView(bank, l2.id)).toMatchObject({ state: 'open' });
    const again = await call(EDITOR, 'POST', '/api/books/ledger/statements/match-deposit', { lineId: l2.id, expectedVersion: fresh(l2).version, depositId: d2.id, categoryId: income });
    expect(again.status).toBe(200);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/unbook', { depositId: d2.id, reason: '入金確認の側から取り消す' })).json).toEqual({ unbooked: 1 });
    expect(ledger.tx(again.json.txId)).toMatchObject({ voided: true });
    expect(await lineView(bank, l2.id)).toMatchObject({ state: 'open', booked: null });
    // Never two live transactions for one bank line, whatever happened.
    for (const d of [d1, d2, d3]) expect(ledger.txs("voided=0 AND source IN ('payments','statement') AND amount_yen=? AND date=?", d.amount_yen, d.booked_on).length).toBeLessThanOrEqual(1);
    expect(books.history('stmt_line', l1.id).map((h) => h.action)).toEqual(['statement_unlinked', 'statement_registered']);
  });

  it('registers, matches, marks and unties lines, with their candidates, all or nothing', async () => {
    const { books, call, switchOn, importInto, lineView, candidatesOf, fresh, ledger, bank, cash } = await demoApp();
    const expense = idOf(books, '支払手数料');
    const printing = idOf(books, '消耗品費');
    // An expense put in by hand the day before (弥生から・手入力), and two refunds paid together in 立替精算.
    const W = { actor: EDITOR, now: T0 };
    const manualId = createTx(
      ledger,
      { kind: 'expense', date: '2026-09-09', accrualDate: '2026-09-09', amountYen: 55_000, accountId: bank, toAccountId: null, categoryId: printing, toCategoryId: null, counterparty: '合成印刷', memo: 'チラシ', department: '', source: 'manual', sourceRef: null },
      { by: 'manual', ...W },
    ).id;
    const owed = [2_000, 3_000].map((amountYen, i) => openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: `cl_00000000000000c${i}`, accrualDate: '2026-09-01', dueDate: null, amountYen, categoryId: printing, counterparty: '合成委員', memo: '立替', department: '' }, W));
    const refunds = settleItems(ledger, owed.map((o) => ({ itemId: o.id, expectedVersion: o.version })), { date: '2026-09-20', accountId: bank }, { by: 'claim', ...W });

    const lines = (await importInto(bank, [
      ['2026/09/10', 'ｺﾞｳｾｲｲﾝｻﾂ', '', '55,000', '745,000'],
      ['2026/09/11', 'ﾃｽｳﾘｮｳ', '', '440', '744,560'],
      ['2026/09/12', 'ﾘｿｸ', '12', '', '744,572'],
      ['2026/09/15', 'ｹﾞﾝｷﾝ ﾋｷﾀﾞｼ', '', '30,000', '714,572'],
      ['2026/09/20', 'ｿｳｺﾞｳﾌﾘｺﾐ', '', '5,000', '709,572'],
      ['2026/09/25', 'ｺﾞｳｾｲｲﾝｻﾂ', '', '55,000', '654,572'],
    ])) as StatementLineRow[];
    const [printLine, feeLine, interestLine, cashLine, bulkLine, lateLine] = lines as [StatementLineRow, StatementLineRow, StatementLineRow, StatementLineRow, StatementLineRow, StatementLineRow];

    // 照合: the hand-made expense a day off is offered for the first line, not for the one 15 days later.
    const cPrint = await candidatesOf(bank, printLine.id);
    expect(cPrint.candidates[0]).toMatchObject({ kind: 'tx', source: 'match', dayDiff: 1, txs: [{ id: manualId, sourceLabel: '手入力' }] });
    expect((await candidatesOf(bank, lateLine.id)).candidates.filter((c: { kind: string }) => c.kind === 'tx')).toEqual([]);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/match', { lineId: printLine.id, expectedVersion: printLine.version, txIds: [manualId] })).json).toEqual({ matched: 1, txs: [{ id: manualId, number: ledger.tx(manualId)!.number, date: ledger.tx(manualId)!.date, amountYen: ledger.tx(manualId)!.amountYen }] });
    expect(refusal(() => voidTx(ledger, manualId, ledger.tx(manualId)!.version, '試験', { by: 'manual', ...W }))).toBe('linked');
    // Two refunds of one day adding up to the bulk transfer: one candidate with both.
    const cBulk = await candidatesOf(bank, bulkLine.id);
    expect(cBulk.candidates[0]).toMatchObject({ kind: 'tx', txs: refunds.map((t) => ({ id: t.id, sourceLabel: '立替精算' })) });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/match', { lineId: bulkLine.id, expectedVersion: bulkLine.version, txIds: refunds.map((t) => t.id) })).json).toEqual({ matched: 2, txs: refunds.map((t) => ({ id: t.id, number: t.number, date: t.date, amountYen: t.amountYen })) });

    // 登録 with a 証憑 of the same amount (証憑 on): the 支出 is made from the line and the 証憑 attached to it.
    await switchOn('filebox');
    const box = fileboxStore(books).add({ name: 'receipt.pdf', type: 'application/pdf', data: Buffer.from('%PDF-1.4 synthetic') }, { kind: null, docDate: '2026-09-12', amountYen: 440, partner: '合成銀行', memo: '' }, EDITOR, T0);
    const cFee = await candidatesOf(bank, feeLine.id);
    expect(cFee.candidates.find((c: { kind: string }) => c.kind === 'filebox')).toMatchObject({ source: 'filebox', fileboxId: box.id, dayDiff: 1 });
    expect(cFee.draft).toMatchObject({ kind: 'expense', categoryId: null, counterparty: '合成銀行', memo: 'テスウリョウ', fileboxId: box.id });
    const fee = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', {
      items: [{ lineId: feeLine.id, expectedVersion: feeLine.version, categoryId: expense, counterparty: '合成銀行', memo: '振込手数料', department: '会計課', fileboxId: box.id, fileboxVersion: box.version }],
    });
    expect(fee.json.fileboxFailed).toEqual([]);
    const feeTx = ledger.tx(fee.json.registered[0].txId)!;
    expect(feeTx).toMatchObject({ kind: 'expense', source: 'statement', sourceRef: feeLine.id, amountYen: 440, date: '2026-09-11', accountId: bank, categoryId: expense, counterparty: '合成銀行', department: '会計課' });
    expect(fileboxStore(books).item(box.id)).toMatchObject({ state: 'attached', owner_kind: 'tx', owner_id: feeTx.id });

    // 弥生で記帳済み, and the move to the cash account.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/mark', { lineId: interestLine.id, expectedVersion: interestLine.version })).json).toEqual({ marked: true });
    expect(await lineView(bank, interestLine.id)).toMatchObject({ state: 'booked', booked: { via: 'statement', sameLine: true, txs: [], note: '弥生で記帳済み' } });
    const move = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: cashLine.id, expectedVersion: cashLine.version, otherAccountId: cash, counterparty: '', memo: '小口現金', department: '' }] });
    expect(ledger.tx(move.json.registered[0].txId)).toMatchObject({ kind: 'move', accountId: bank, toAccountId: cash, amountYen: 30_000, categoryId: null });
    // The cash account's own line of the same move: offered as the other side, closed with a note (a transaction is tied to one line).
    const [cashIn] = (await importInto(cash, [['2026/09/15', 'ﾋｷﾀﾞｼ', '30,000', '', '']])) as [StatementLineRow];
    const cCash = await candidatesOf(cash, cashIn.id);
    const transfer = cCash.candidates.find((c: { kind: string }) => c.kind === 'transfer');
    expect(transfer).toMatchObject({ source: 'match', tx: { id: move.json.registered[0].txId }, note: expect.stringContaining('普通預金の明細に結び付け済み') });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/mark', { lineId: cashIn.id, expectedVersion: cashIn.version, note: transfer.note })).json).toEqual({ marked: true });

    // 前例: a later line of the same 摘要 starts from the 科目 the earlier one was registered as; its 相手先・部局 are on the
    // candidate only (N4, 2026-12-20: put in by the candidate's［フォームに入力］, not at the start).
    const [, , , , , , feeAgain] = (await importInto(bank, [['2026/09/30', 'ﾃｽｳﾘｮｳ', '', '440', '654,132']])) as StatementLineRow[];
    const cAgain = await candidatesOf(bank, feeAgain!.id);
    expect(cAgain.candidates.find((c: { kind: string }) => c.kind === 'precedent')).toMatchObject({ source: 'precedent', categoryId: expense, counterparty: '合成銀行', department: '会計課', fromNumber: feeTx.number });
    expect(cAgain.draft).toMatchObject({ categoryId: expense, counterparty: '', department: '' });

    // まとめて登録: one line that cannot (set aside) stops them all, nothing written; then both go in.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: lateLine.id, expectedVersion: lateLine.version }] })).json).toEqual({ excluded: 1 });
    const both = (late: StatementLineRow) => [
      { lineId: feeAgain!.id, expectedVersion: fresh(feeAgain!).version, categoryId: expense, counterparty: '合成銀行', memo: '振込手数料', department: '会計課' },
      { lineId: late.id, expectedVersion: fresh(late).version, categoryId: printing, counterparty: '合成印刷', memo: 'ポスター', department: '' },
    ];
    const txsBefore = ledger.txs('voided=0').length;
    const refused = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: both(lateLine) });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('帳簿に入れない');
    expect(ledger.txs('voided=0')).toHaveLength(txsBefore);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ ...both(lateLine)[0]!, expectedVersion: 99 }] })).status).toBe(409);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: lateLine.id, expectedVersion: fresh(lateLine).version }] })).json).toEqual({ restored: 1 });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: both(lateLine) })).json.registered).toHaveLength(2);
    expect(ledger.txs('voided=0')).toHaveLength(txsBefore + 2);

    // 解除: a matched line leaves its transaction as it was; a registered one withdraws the one made from it, and the
    // line can be registered again.
    // 科目 is changed from 帳簿 on a transaction made from 口座 and tied to its line (the other fields: untie and register again).
    const recat = await call(EDITOR, 'POST', `/api/books/ledger/tx/${feeTx.id}/recategorize`, { expectedVersion: ledger.tx(feeTx.id)!.version, reason: '科目の修正（合成）', categoryId: printing });
    expect(recat.status).toBe(200);
    expect(ledger.tx(feeTx.id)).toMatchObject({ categoryId: printing, voided: false });
    expect(await lineView(bank, feeLine.id)).toMatchObject({ state: 'booked', booked: { txs: [{ id: feeTx.id }] } });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/unlink', { lineId: printLine.id, expectedVersion: fresh(printLine).version, reason: '別の取引だった' })).json).toEqual({ unlinked: true, voided: 0, fileboxReturned: 0 });
    expect(ledger.tx(manualId)).toMatchObject({ voided: false });
    // A registration untied: its 支出 is withdrawn and its 証憑 goes back to the box, to come with the new registration.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/unlink', { lineId: feeLine.id, expectedVersion: fresh(feeLine).version, reason: '部局の間違い' })).json).toEqual({ unlinked: true, voided: 1, fileboxReturned: 1 });
    expect(ledger.tx(feeTx.id)).toMatchObject({ voided: true });
    const backInBox = fileboxStore(books).item(box.id)!;
    expect(backInBox).toMatchObject({ state: 'open', owner_kind: 'box' });
    expect((await candidatesOf(bank, feeLine.id)).candidates.find((c: { kind: string }) => c.kind === 'filebox')).toMatchObject({ fileboxId: box.id, version: backInBox.version });
    const redo = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', {
      items: [{ lineId: feeLine.id, expectedVersion: fresh(feeLine).version, categoryId: expense, counterparty: '合成銀行', memo: '振込手数料', department: '', fileboxId: box.id, fileboxVersion: backInBox.version }],
    });
    expect(redo.json.fileboxFailed).toEqual([]);
    expect(fileboxStore(books).item(box.id)).toMatchObject({ state: 'attached', owner_id: redo.json.registered[0].txId });
    // Only 会計の確定 writes; 会計を見る reads the candidates.
    expect((await call(VIEWER, 'POST', '/api/books/ledger/statements/mark', { lineId: printLine.id, expectedVersion: fresh(printLine).version })).status).toBe(403);
    expect((await call(VIEWER, 'GET', `/api/books/ledger/statements/candidates?accountId=${bank}`)).json.lines.map((l: { lineId: string }) => l.lineId)).toEqual([printLine.id]);
  });

  it('starts a line at 移動 when the latest one of its 摘要 was a move, with the same other account', async () => {
    const { books, call, importInto, candidatesOf, fresh, ledger, bank, cash } = await demoApp();
    const [first, second, back] = (await importInto(bank, [
      ['2026/09/05', 'ATM ﾋｷﾀﾞｼ', '', '30,000', '770,000'],
      ['2026/09/06', 'ATM ﾋｷﾀﾞｼ', '', '12,000', '758,000'],
      ['2026/09/07', 'ATM ｱｽﾞｹｲﾚ', '5,000', '', '763,000'],
    ])) as [StatementLineRow, StatementLineRow, StatementLineRow];
    // Nothing registered yet: nothing to go by.
    expect((await candidatesOf(bank, second.id)).draft.move).toBeNull();
    const register = async (line: StatementLineRow, over: object) =>
      (await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: line.id, expectedVersion: fresh(line).version, counterparty: '', memo: '小口現金', department: '', ...over }] })).json.registered[0].txId as string;
    const moved = ledger.tx(await register(first, { otherAccountId: cash }))!;
    const c = await candidatesOf(bank, second.id);
    expect(c.draft).toMatchObject({ kind: 'expense', categoryId: null, move: { otherAccountId: cash, fromNumber: moved.number, fromDate: '2026-09-05' } });
    expect(c.candidates.some((x: { kind: string }) => x.kind === 'precedent')).toBe(false);
    // Another 摘要: not this one's.
    expect((await candidatesOf(bank, back.id)).draft.move).toBeNull();
    // Taken back: no longer a line registered before.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/unlink', { lineId: first.id, expectedVersion: fresh(first).version, reason: '合成の試験' })).status).toBe(200);
    expect((await candidatesOf(bank, second.id)).draft.move).toBeNull();
    // Registered as a 支出 instead: the 前例 gives its 科目, and no move.
    await register(first, { categoryId: idOf(books, '消耗品費') });
    expect((await candidatesOf(bank, second.id)).draft).toMatchObject({ categoryId: idOf(books, '消耗品費'), move: null });
  });

  it('keeps the tie when the withdrawal of its transaction is refused (a closed period): all or nothing', async () => {
    const { call, importInto, lineView, fresh, books, ledger, bank } = await demoApp();
    const [line] = (await importInto(bank, [['2026/09/11', 'ﾃｽｳﾘｮｳ', '', '440', '799,560']])) as [StatementLineRow];
    const reg = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: line.id, expectedVersion: line.version, categoryId: idOf(books, '支払手数料'), counterparty: '合成銀行', memo: '', department: '' }] });
    expect(reg.status).toBe(200);
    setClosedThrough(ledger, '2026-09-30', '9 月を締める（合成）', { actor: EDITOR, now: T0 });
    const untie = await call(EDITOR, 'POST', '/api/books/ledger/statements/unlink', { lineId: line.id, expectedVersion: fresh(line).version, reason: '試験' });
    expect(untie.status).toBe(409);
    expect(await lineView(bank, line.id)).toMatchObject({ state: 'booked', booked: { sameLine: true, txs: [{ id: reg.json.registered[0].txId }] } });
    expect(ledger.tx(reg.json.registered[0].txId)).toMatchObject({ voided: false });
  });

  it('leaves a line whose key another account’s line holds 未処理, refuses to tie it, and lets it be set aside', async () => {
    const { call, importInto, lineView, countsOf, fresh, books, bank, cash } = await demoApp();
    // A statement without a balance column: the same fee on the same day in two accounts gives the same key.
    const fee: Cells = ['2026/09/11', 'ﾃｽｳﾘｮｳ', '', '440', ''];
    const [inBank] = (await importInto(bank, [fee])) as [StatementLineRow];
    const [inCash] = (await importInto(cash, [fee])) as [StatementLineRow];
    expect(inBank.lineKey).toBe(inCash.lineKey);
    const expense = idOf(books, '支払手数料');
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: inBank.id, expectedVersion: inBank.version, categoryId: expense, counterparty: '合成銀行', memo: '', department: '' }] })).status).toBe(200);

    // The other account's line is not in the books: 未処理, with the account that holds the key.
    expect(await lineView(cash, inCash.id)).toMatchObject({ state: 'open', booked: null, conflict: { lineId: inBank.id, accountId: bank, accountName: '普通預金' } });
    expect(await countsOf(cash)).toEqual({ open: 1, booked: 0, excluded: 0 });
    expect(await countsOf(bank)).toEqual({ open: 0, booked: 1, excluded: 0 });
    const overview = (await call(VIEWER, 'GET', '/api/books/ledger/statements')).json;
    expect(overview.accounts.find((a: { accountId: string }) => a.accountId === cash).counts).toEqual({ open: 1, booked: 0, excluded: 0 });
    // Tying it is refused with its own words (before the write gate); it is not offered candidates.
    const reg = await call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: inCash.id, expectedVersion: inCash.version, categoryId: expense, counterparty: '', memo: '', department: '' }] });
    expect(reg.status).toBe(409);
    expect(reg.json.message).toContain('別の口座（普通預金）');
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/mark', { lineId: inCash.id, expectedVersion: inCash.version })).status).toBe(409);
    expect((await call(VIEWER, 'GET', `/api/books/ledger/statements/candidates?accountId=${cash}`)).json.lines).toEqual([]);
    // The ways out: set aside (allowed), or the import taken back (nothing was done with it).
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: inCash.id, expectedVersion: inCash.version }], note: '手で記帳 T-…' })).json).toEqual({ excluded: 1 });
    expect(await countsOf(cash)).toEqual({ open: 0, booked: 0, excluded: 1 });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: inCash.id, expectedVersion: fresh(inCash).version }] })).json).toEqual({ restored: 1 });
    expect((await call(EDITOR, 'POST', `/api/books/ledger/statements/imports/${inCash.importId}/remove`)).json).toEqual({ removed: true });
  });
});
