import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LineRef } from '../../src/shared/books-ledger.js';
import { readStatementLine, STATEMENT_LIMITS } from '../../src/shared/books-statements.js';
import { decodeCsvBytes, parseCsvRecords } from '../../src/shared/organizations.js';
import { guessHeaderRow, guessStatementMapping, readStatementRow } from '../../src/shared/payments.js';
import { encodeShiftJis } from '../../src/server/books/yayoi.js';
import { createTx, LedgerRefused, LedgerStore, linkLine } from '../../src/server/books/ledger/index.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 口座：明細から記帳 (第 2 弾 A-1): the bank statement's lines kept per money account, read from a CSV (money in and
// out), with their state (未処理・登録済み・対象外) on the demo's books after the switch (版 '2'). First: a bank line
// 入金確認 imported and booked is 登録済み when the account's statement brings it again, is not counted as work twice,
// and cannot be tied twice, either way round. Synthetic names, amounts and days only; the demo's personas
// (u-editor-c: 会計の確定, u-viewer-b: 会計を見る, u-editor-a: a member without either).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const W = { actor: 'u-editor-c', now: T0 };

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c-'));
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

/** The cells of a statement's rows as the screen sends them (only the mapped columns), the header being line 1. */
type Cells = [date: string, description: string, deposit: string, withdrawal: string, balance: string];
const rowsOf = (cells: Cells[]) => cells.map(([date, description, deposit, withdrawal, balance], i) => ({ line: i + 2, date, description, deposit, withdrawal, balance }));

async function demoApp(opts: { version?: '1' | '2'; on?: boolean } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  // The demo's own statement (statements/demo.ts) is taken back: each test starts from an empty statement.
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
  if (opts.on !== false) {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'statements', enabled: true })).status).toBe(200);
  }
  /** The preview, then the import of the same rows with its token. */
  const importInto = async (accountId: string, cells: Cells[], persona = EDITOR) => {
    const rows = rowsOf(cells);
    const preview = await call(persona, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: true, rows });
    expect(preview.status).toBe(200);
    const done = await call(persona, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: false, rows, planToken: preview.json.planToken });
    expect(done.status).toBe(200);
    return { preview: preview.json, done: done.json };
  };
  const linesOf = async (accountId: string, state = 'all') => {
    const res = await call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${accountId}&state=${state}`);
    expect(res.status).toBe(200);
    return res.json;
  };
  return { books, demo, call, importInto, linesOf, bank: idOf(books, '普通預金'), cash: idOf(books, '現金'), statements: new StatementsStore(books), ledger: LedgerStore.of(books) };
}

/** A stored line as the book's write gate takes it (A-2 will tie lines the same way). */
const statementLine = (row: StatementLineRow): LineRef => ({ kind: 'statement', id: row.id, accountId: row.accountId, date: row.date, direction: row.direction, amountYen: row.amountYen, key: row.lineKey });

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof LedgerRefused) return err.reason;
    throw err;
  }
  throw new Error('not refused');
};

describe('口座：明細の取り込み（A-1）', () => {
  it('入金確認で取り込み・記帳した銀行の行は、口座で取り込み直しても登録済みで、二重に数えず、二重に結べない', async () => {
    const { books, demo, call, importInto, linesOf, bank, statements, ledger } = await demoApp();
    // A statement without a balance column (so the two equal deposits of the 3rd are told apart by their order),
    // half-width kana as banks write it, and a fee paid out.
    const cells: Cells[] = [
      ['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ', '12,000', '', ''],
      ['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ', '12,000', '', ''],
      ['2026/09/05', 'ﾌﾘｺﾐﾃｽｳﾘｮｳ', '', '440', ''],
      ['2026/09/10', 'ﾌﾘｺﾐ ｻﾝﾌﾟﾙﾃﾝ', '8,000', '', ''],
    ];

    // 入金確認 imports the same statement (its own route), and three of its deposits are confirmed against invoices.
    const payRows = rowsOf(cells);
    const payPreview = await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: true, rows: payRows });
    expect(payPreview.json.counts).toEqual({ new: 3, duplicate: 0, withdrawal: 1, unreadable: 0 });
    expect((await call(EDITOR, 'POST', '/api/payments/statements/import', { dryRun: false, rows: payRows, planToken: payPreview.json.planToken })).status).toBe(200);
    const ours = demo.payments
      .deposits()
      .filter((d) => d.booked_on.startsWith('2026-09-') && d.description.startsWith('フリコミ'))
      .sort((x, y) => x.line - y.line);
    expect(ours.map((d) => [d.line, d.amount_yen])).toEqual([
      [2, 12_000],
      [3, 12_000],
      [5, 8_000],
    ]);
    const [first, second, other] = ours as [(typeof ours)[number], (typeof ours)[number], (typeof ours)[number]];
    const invoices = demo.payments.openInvoices();
    for (const [i, d] of [first, other].entries()) {
      const inv = invoices[i]!;
      expect(demo.payments.confirm(inv.id, inv.version, [d.id], { note: '合成の試験' }, EDITOR, T0)).not.toBeNull();
    }

    // 入金から記帳: the first is booked as income, the other is marked as booked elsewhere (弥生).
    const deposits = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    const income = (deposits.incomeAccounts[0] as { id: string }).id;
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: first.id, moneyAccountId: bank, accountId: income }] })).json).toEqual({ booked: 1 });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/mark', { depositId: other.id, note: '' })).json).toEqual({ marked: true });
    const booked = ledger.txBySource('payments', first.id)!;
    expect(booked).not.toBeNull();

    // The account's statement brings the same four lines: all new, two of them already in the books.
    const { preview, done } = await importInto(bank, cells);
    expect(preview.counts).toEqual({ new: 4, duplicate: 0, unreadable: 0, newIn: 3, newOut: 1, booked: 2, otherAccount: 0, sameAs: 0 });
    expect(preview.rows.map((r: { line: number; booked: boolean }) => [r.line, r.booked])).toEqual([
      [2, true],
      [3, false],
      [4, false],
      [5, true],
    ]);
    expect(done.importId).toMatch(/^sm_[0-9a-f]{16}$/);

    // 登録済み (from 入金確認) is not 未処理: the work is counted once.
    const list = await linesOf(bank);
    expect(list.counts).toEqual({ open: 2, booked: 2, excluded: 0 });
    const byLine = new Map(list.lines.map((l: { line: number }) => [l.line, l]));
    expect(byLine.get(2)).toMatchObject({ state: 'booked', direction: 'in', amountYen: 12_000, description: 'フリコミ ゴウセイショウジ', booked: { via: 'payments_deposit', sameLine: false, txs: [{ id: booked.id, number: booked.number }] } });
    expect(byLine.get(5)).toMatchObject({ state: 'booked', booked: { via: 'payments_deposit', txs: [], note: '別に記帳済み（弥生など）' } });
    expect(byLine.get(3)).toMatchObject({ state: 'open', booked: null });
    expect(byLine.get(4)).toMatchObject({ state: 'open', direction: 'out', amountYen: 440, description: 'フリコミテスウリョウ' });
    expect((await linesOf(bank, 'open')).lines.map((l: { line: number }) => l.line)).toEqual([3, 4]);
    const overview = (await call(VIEWER, 'GET', '/api/books/ledger/statements')).json;
    expect(overview.accounts.find((a: { accountId: string }) => a.accountId === bank).counts).toEqual({ open: 2, booked: 2, excluded: 0 });

    // The keys are the ones 入金確認's deposits have: the stored line cannot be tied again, nor set aside.
    const rows = statements.linesOf(bank);
    const line2 = rows.find((r) => r.line === 2)!;
    expect(refusal(() => linkLine(ledger, statementLine(line2), [], '口座から', W))).toBe('line_duplicate');
    expect(refusal(() => linkLine(ledger, statementLine(rows.find((r) => r.line === 5)!), [], '口座から', W))).toBe('line_duplicate');
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: line2.id, expectedVersion: line2.version }], note: '試験' })).status).toBe(409);

    // Imported again: nothing new.
    const again = await importInto(bank, cells);
    expect(again.preview.counts).toMatchObject({ new: 0, duplicate: 4 });
    expect(again.done.importId).toBeNull();
    expect(statements.linesOf(bank)).toHaveLength(4);

    // The other way round: the account's line of the second deposit is tied first (as A-2 will), then 入金確認's
    // deposit of the same bank line is confirmed: 入金から記帳 refuses it and lists it as in the books already.
    const line3 = rows.find((r) => r.line === 3)!;
    const mine = createTx(
      ledger,
      { kind: 'income', date: line3.date, accrualDate: line3.date, amountYen: line3.amountYen, accountId: bank, toAccountId: null, categoryId: income, toCategoryId: null, counterparty: '合成商事', memo: '明細から', department: '', source: 'statement', sourceRef: line3.id },
      { ...W, by: 'statement', line: statementLine(line3) },
    );
    // The demo has two invoices, both paid above: a third one of the same synthetic organization.
    const org = invoices[0]!;
    const inv = demo.payments.createInvoice(
      { orgId: org.org_id, number: '', amountYen: 12_000, issuedOn: '2026-09-01', dueOn: '2026-09-30', payerKana: 'ゴウセイシヨウジ', memo: '' },
      { name: org.org_name, nameKey: org.org_name_key, fiscalYear: org.fiscal_year },
      'test-invoice-000000003',
      EDITOR,
      T0,
    );
    expect(demo.payments.confirm(inv.id, inv.version, [second.id], null, EDITOR, T0)).not.toBeNull();
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/book', { items: [{ depositId: second.id, moneyAccountId: bank, accountId: income }] })).status).toBe(409);
    const after = (await call(EDITOR, 'GET', '/api/books/ledger/deposits')).json;
    expect(after.toBook.map((d: { depositId: string }) => d.depositId)).not.toContain(second.id);
    expect(after.booked.find((d: { depositId: string }) => d.depositId === second.id)).toMatchObject({ journalId: mine.id, journalNumber: mine.number });
    expect(ledger.txs("voided=0 AND source='payments'").map((t) => t.sourceRef)).toEqual([first.id]);
    expect((await linesOf(bank)).lines.find((l: { line: number }) => l.line === 3)).toMatchObject({ state: 'booked', booked: { via: 'statement', sameLine: true, txs: [{ id: mine.id }] } });
    expect((await linesOf(bank)).counts).toEqual({ open: 1, booked: 3, excluded: 0 });

    // 登録済み is read from the book, not kept: 入金から記帳 taken back, the account's line is 未処理 again at once.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/deposits/unbook', { depositId: first.id, reason: '合成の取り消し' })).json).toEqual({ unbooked: 1 });
    const back = await linesOf(bank);
    expect(back.counts).toEqual({ open: 2, booked: 2, excluded: 0 });
    expect(back.lines.find((l: { line: number }) => l.line === 2)).toMatchObject({ state: 'open', booked: null });
    const fresh2 = statements.line(line2.id)!;
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: fresh2.id, expectedVersion: fresh2.version }], note: '試験' })).json).toEqual({ excluded: 1 });
    expect(books.meta('schema')).toBe('2');
  });

  it('checks the switch (404), the permission (403) and the book’s version (409), in that order', async () => {
    const off = await demoApp({ on: false });
    expect((await off.call(EDITOR, 'GET', '/api/books/ledger/statements')).status).toBe(404);
    expect((await off.call(MEMBER, 'GET', '/api/books/ledger/statements')).status).toBe(404);
    expect((await off.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: off.bank, dryRun: true, rows: rowsOf([['2026/09/01', 'ﾌﾘｺﾐ', '1', '', '']]) })).status).toBe(404);
    await app!.close();
    app = null;

    const on = await demoApp();
    const rows = rowsOf([['2026/09/01', 'ﾌﾘｺﾐ ｺﾞｳｾｲ', '1,000', '', '101,000']]);
    expect((await on.call(MEMBER, 'GET', '/api/books/ledger/statements')).status).toBe(403);
    expect((await on.call(VIEWER, 'GET', '/api/books/ledger/statements')).status).toBe(200);
    expect((await on.call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${on.bank}`)).status).toBe(200);
    expect((await on.call(VIEWER, 'POST', '/api/books/ledger/statements/import', { accountId: on.bank, dryRun: true, rows })).status).toBe(403);
    expect((await on.call(MEMBER, 'POST', '/api/books/ledger/statements/import', { accountId: on.bank, dryRun: true, rows })).status).toBe(403);
    await on.importInto(on.bank, [['2026/09/01', 'ﾌﾘｺﾐ ｺﾞｳｾｲ', '1,000', '', '101,000']]);
    const line = on.statements.linesOf(on.bank)[0]!;
    expect((await on.call(VIEWER, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: line.id, expectedVersion: 1 }] })).status).toBe(403);
    expect((await on.call(VIEWER, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: line.id, expectedVersion: 1 }] })).status).toBe(403);
    expect((await on.call(VIEWER, 'POST', `/api/books/ledger/statements/imports/${line.importId}/remove`)).status).toBe(403);
    // Not a money account, or one turned off: 422.
    const income = on.books.accounts().find((a) => a.money !== 1 && a.kind === 'income')!;
    expect((await on.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: income.id, dryRun: true, rows })).status).toBe(422);
    expect((await on.call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${income.id}`)).status).toBe(422);
    await app!.close();
    app = null;

    const before = await demoApp({ version: '1' });
    expect((await before.call(EDITOR, 'GET', '/api/books/ledger/statements')).status).toBe(409);
    expect((await before.call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: before.bank, dryRun: true, rows })).status).toBe(409);
  });

  it('reads money in and out with the balance, adds nothing twice, and stops an import whose preview changed', async () => {
    const { call, importInto, linesOf, bank, statements, books } = await demoApp();
    const cells: Cells[] = [
      ['2026/09/01', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ', '30,000', '', '830,000'],
      ['2026/09/02', 'ﾃｽｳﾘｮｳ', '', '440', '829,560'],
      ['R8.9.3', 'ｶ) ｺﾞｳｾｲｲﾝｻﾂ', '-55,000', '', '774,560'],
      ['2026年9月4日', 'ﾘｿｸ', '１２', '', '774,572'],
      // unreadable: both columns, a negative withdrawal, none, a day that is not one, a word for an amount
      ['2026/09/05', 'ﾌﾘｺﾐ ﾘｮｳﾎｳ', '100', '100', ''],
      ['2026/09/05', 'ﾋｷｵﾄｼ', '', '-300', ''],
      ['2026/09/05', 'ｶﾗ', '', '', ''],
      ['2026/09/31', 'ﾌﾘｺﾐ', '100', '', ''],
      ['2026/09/06', 'ﾌﾘｺﾐ', 'ｾﾝｴﾝ', '', ''],
    ];
    const rows = rowsOf(cells);
    const preview = (await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: true, rows })).json;
    expect(preview.counts).toEqual({ new: 4, duplicate: 0, unreadable: 5, newIn: 2, newOut: 2, booked: 0, otherAccount: 0, sameAs: 0 });
    expect(preview.rows.slice(0, 4)).toEqual([
      { line: 2, action: 'new', direction: 'in', date: '2026-09-01', description: 'フリコミ ゴウセイショウジ', amountYen: 30_000, balanceYen: 830_000, reason: '', booked: false, otherAccount: null, sameAs: null },
      { line: 3, action: 'new', direction: 'out', date: '2026-09-02', description: 'テスウリョウ', amountYen: 440, balanceYen: 829_560, reason: '', booked: false, otherAccount: null, sameAs: null },
      { line: 4, action: 'new', direction: 'out', date: '2026-09-03', description: 'カ) ゴウセイインサツ', amountYen: 55_000, balanceYen: 774_560, reason: '', booked: false, otherAccount: null, sameAs: null },
      { line: 5, action: 'new', direction: 'in', date: '2026-09-04', description: 'リソク', amountYen: 12, balanceYen: 774_572, reason: '', booked: false, otherAccount: null, sameAs: null },
    ]);
    expect(preview.rows.slice(4).map((r: { action: string; reason: string }) => [r.action, r.reason])).toEqual([
      ['unreadable', '入金額と出金額の両方に金額があります'],
      ['unreadable', '出金額の列に負の数があります（出金は正の数で読みます）'],
      ['unreadable', '入金額も出金額も空か 0 です'],
      ['unreadable', '日付「2026/09/31」が読めません（2026/11/05 や R8.11.5 の形）'],
      ['unreadable', '入金額「ｾﾝｴﾝ」が数字になっていません'],
    ]);
    // A preview writes nothing; an import without the preview's token, or with another's, is refused.
    expect(statements.linesOf(bank)).toHaveLength(0);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: false, rows })).status).toBe(409);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: false, rows, planToken: 'f'.repeat(64) })).status).toBe(409);
    expect(statements.linesOf(bank)).toHaveLength(0);

    // Someone imports an overlapping statement between the preview and the import: the import stops, nothing is added.
    await importInto(bank, [cells[0]!, cells[1]!]);
    const stale = await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: false, rows, planToken: preview.planToken });
    expect(stale.status).toBe(409);
    expect(statements.linesOf(bank)).toHaveLength(2);
    const fresh = await importInto(bank, cells);
    expect(fresh.preview.counts).toMatchObject({ new: 2, duplicate: 2, unreadable: 5 });
    const list = await linesOf(bank);
    expect(list.lines.map((l: { date: string; direction: string; amountYen: number; balanceYen: number | null; state: string }) => [l.date, l.direction, l.amountYen, l.balanceYen, l.state])).toEqual([
      ['2026-09-01', 'in', 30_000, 830_000, 'open'],
      ['2026-09-02', 'out', 440, 829_560, 'open'],
      ['2026-09-03', 'out', 55_000, 774_560, 'open'],
      ['2026-09-04', 'in', 12, 774_572, 'open'],
    ]);
    expect((await call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${bank}&from=2026-09-02&to=2026-09-03`)).json.lines).toHaveLength(2);
    // The history keeps the account, the counts and the days, not the descriptions nor the amounts.
    const imports = ((await call(VIEWER, 'GET', '/api/books/ledger/statements')).json.imports as { id: string; added: number; label: string; removed: boolean }[]).filter((i) => !i.removed);
    expect(imports.map((i) => [i.added, i.label])).toEqual([
      [2, '入出金明細'],
      [2, '入出金明細'],
    ]);
    const history = books.history('stmt_import', imports[0]!.id);
    expect(history[0]).toMatchObject({ action: 'statement_imported', detail: { accountName: '普通預金', inCount: 1, outCount: 1, firstDate: '2026-09-03', lastDate: '2026-09-04' } });
    expect(JSON.stringify(history)).not.toContain('ゴウセイ');
  });

  it('shows the same lines in another account, and takes back an import nothing was done with', async () => {
    const { call, importInto, linesOf, bank, cash, statements } = await demoApp();
    const cells: Cells[] = [
      ['2026/09/01', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ', '30,000', '', '830,000'],
      ['2026/09/02', 'ﾃｽｳﾘｮｳ', '', '440', '829,560'],
    ];
    await importInto(bank, cells);
    // The same statement chosen for another account: the preview says where the lines are already.
    const wrong = await importInto(cash, cells);
    expect(wrong.preview.counts).toMatchObject({ new: 2, otherAccount: 2 });
    expect(wrong.preview.rows.map((r: { otherAccount: string | null }) => r.otherAccount)).toEqual(['普通預金', '普通預金']);
    let overview = (await call(VIEWER, 'GET', '/api/books/ledger/statements')).json;
    const wrongImport = overview.imports.find((i: { id: string }) => i.id === wrong.done.importId);
    expect(wrongImport).toMatchObject({ accountName: '現金', added: 2, removed: false, removable: true });
    expect((await call(EDITOR, 'POST', `/api/books/ledger/statements/imports/${wrong.done.importId}/remove`)).json).toEqual({ removed: true });
    expect((await call(EDITOR, 'POST', `/api/books/ledger/statements/imports/${wrong.done.importId}/remove`)).status).toBe(409);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/imports/sm_0000000000000000/remove')).status).toBe(404);
    expect((await linesOf(cash)).lines).toEqual([]);
    overview = (await call(VIEWER, 'GET', '/api/books/ledger/statements')).json;
    expect(overview.imports.find((i: { id: string }) => i.id === wrong.done.importId)).toMatchObject({ removed: true, removable: false });
    expect(overview.accounts.find((a: { accountId: string }) => a.accountId === cash).counts).toEqual({ open: 0, booked: 0, excluded: 0 });

    // An import with a line set aside cannot be taken back until the line is put back.
    const line = statements.linesOf(bank)[1]!;
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines: [{ id: line.id, expectedVersion: line.version }], note: '手数料は別に記帳' })).json).toEqual({ excluded: 1 });
    const bankImport = line.importId;
    overview = (await call(VIEWER, 'GET', '/api/books/ledger/statements')).json;
    expect(overview.imports.find((i: { id: string }) => i.id === bankImport).removable).toBe(false);
    expect((await call(EDITOR, 'POST', `/api/books/ledger/statements/imports/${bankImport}/remove`)).status).toBe(409);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: line.id, expectedVersion: line.version + 1 }] })).json).toEqual({ restored: 1 });
    expect((await call(EDITOR, 'POST', `/api/books/ledger/statements/imports/${bankImport}/remove`)).json).toEqual({ removed: true });
    // Taken back, the statement can come in again.
    expect((await importInto(bank, cells)).preview.counts).toMatchObject({ new: 2, duplicate: 0 });
  });

  it('numbers a repeated line with the first free number after an import is taken back (no balance column)', async () => {
    const { call, importInto, bank, statements } = await demoApp();
    const k: Cells = ['2026/09/07', 'ﾃｽｳﾘｮｳ', '', '440', ''];
    const once = await importInto(bank, [k]);
    const twice = await importInto(bank, [k, k]);
    expect(twice.preview.counts).toMatchObject({ new: 1, duplicate: 1 });
    expect((await call(EDITOR, 'POST', `/api/books/ledger/statements/imports/${once.done.importId}/remove`)).json).toEqual({ removed: true });
    // One of the two is left (#2): the next import of the two adds one, numbered #1, not #2 again.
    const again = await importInto(bank, [k, k]);
    expect(again.preview.counts).toMatchObject({ new: 1, duplicate: 1 });
    const keys = statements.linesOf(bank).map((l) => l.lineKey);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
    expect(keys.filter((key) => key.endsWith('\u001f#2'))).toHaveLength(1);
  });

  it('sets lines aside and back, all or nothing, with the version and a note', async () => {
    const { call, importInto, linesOf, bank, statements, books } = await demoApp();
    await importInto(bank, [
      ['2026/09/01', 'ﾘｿｸ', '12', '', '800,012'],
      ['2026/09/02', 'ﾃｽｳﾘｮｳ', '', '440', '799,572'],
      ['2026/09/03', 'ﾌﾘｺﾐ ｺﾞｳｾｲ', '5,000', '', '804,572'],
    ]);
    const [a, b, c] = statements.linesOf(bank) as [StatementLineRow, StatementLineRow, StatementLineRow];
    const exclude = (lines: { id: string; expectedVersion: number }[], note?: string) => call(EDITOR, 'POST', '/api/books/ledger/statements/exclude', { lines, ...(note !== undefined ? { note } : {}) });

    // One stale version stops the whole set; so do the same line twice and a note too long.
    expect((await exclude([{ id: a.id, expectedVersion: 1 }, { id: b.id, expectedVersion: 2 }])).status).toBe(409);
    expect((await exclude([{ id: a.id, expectedVersion: 1 }, { id: a.id, expectedVersion: 1 }])).status).toBe(422);
    expect((await exclude([{ id: a.id, expectedVersion: 1 }], 'あ'.repeat(STATEMENT_LIMITS.note + 1))).status).toBe(422);
    expect((await linesOf(bank)).counts).toEqual({ open: 3, booked: 0, excluded: 0 });

    expect((await exclude([{ id: a.id, expectedVersion: 1 }, { id: b.id, expectedVersion: 1 }], '利息と手数料は月末にまとめて記帳')).json).toEqual({ excluded: 2 });
    const list = await linesOf(bank);
    expect(list.counts).toEqual({ open: 1, booked: 0, excluded: 2 });
    expect(list.lines[0]).toMatchObject({ state: 'excluded', version: 2, excluded: { note: '利息と手数料は月末にまとめて記帳', byName: expect.any(String) } });
    expect((await linesOf(bank, 'excluded')).lines.map((l: { id: string }) => l.id)).toEqual([a.id, b.id]);
    expect((await exclude([{ id: a.id, expectedVersion: 2 }])).status).toBe(409);

    // Put back: only lines set aside, with their version.
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: c.id, expectedVersion: 1 }] })).status).toBe(409);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: a.id, expectedVersion: 1 }] })).status).toBe(409);
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/restore', { lines: [{ id: a.id, expectedVersion: 2 }] })).json).toEqual({ restored: 1 });
    expect((await linesOf(bank)).lines[0]).toMatchObject({ state: 'open', version: 3, excluded: null });
    expect(books.history('stmt_line', a.id).map((h) => h.action)).toEqual(['statement_restored', 'statement_excluded']);
  });

  it('reads a statement in the shape of GMO あおぞらネット銀行’s 入出金明細 CSV (cp932, quoted, CRLF, YYYYMMDD) from the preview to the import', async () => {
    // The shape only (2026-12-12, checked on the bank's own export by the chair's leave; no value of it is here):
    // "日付","摘要","入金金額","出金金額","残高","メモ"; the day as 8 digits; amounts without commas, in one of the two
    // columns, the other empty; the balance on every row; メモ empty. Every name and amount below is made up.
    const { call, linesOf, bank } = await demoApp();
    const rows = [
      ['日付', '摘要', '入金金額', '出金金額', '残高', 'メモ'],
      ['20260901', 'ﾌﾘｺﾐ ｺﾞｳｾｲｼｮｳｼﾞ(ｶ', '30000', '', '830000', ''],
      ['20260902', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', '', '440', '829560', ''],
      ['20260903', 'ﾌﾞﾝｸﾞ ｺﾞｳｾｲﾄﾞｳ', '', '1980', '827580', ''],
      ['20260904', 'ﾘｿｸ', '12', '', '827592', ''],
    ];
    const bytes = encodeShiftJis(rows.map((r) => r.map((c) => `"${c}"`).join(',')).join('\r\n') + '\r\n');
    // What the screen does with the file (StatementsImport.tsx): decode, the header row and the columns guessed.
    const { text, encoding } = decodeCsvBytes(new Uint8Array(bytes));
    expect(encoding).toBe('shift_jis');
    const records = parseCsvRecords(text);
    const head = guessHeaderRow(records.map((r) => r.cells));
    expect(head).toBe(0);
    const mapping = guessStatementMapping(records[head]!.cells);
    expect(mapping).toEqual({ date: 0, description: 1, deposit: 2, withdrawal: 3, balance: 4 });
    const cell = (cells: string[], i: number | null | undefined) => (i === undefined || i === null ? '' : (cells[i] ?? ''));
    const sent = records
      .slice(head + 1)
      .map((r) => ({ line: r.line, date: cell(r.cells, mapping.date), description: cell(r.cells, mapping.description), deposit: cell(r.cells, mapping.deposit), withdrawal: cell(r.cells, mapping.withdrawal), balance: cell(r.cells, mapping.balance) }))
      .filter((r) => `${r.date}${r.description}${r.deposit}${r.withdrawal}${r.balance}`.trim() !== '');
    expect(sent).toHaveLength(4);
    const preview = await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: true, label: 'gmo-synthetic.csv', rows: sent });
    expect(preview.json.counts).toEqual({ new: 4, duplicate: 0, unreadable: 0, newIn: 2, newOut: 2, booked: 0, otherAccount: 0, sameAs: 0 });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId: bank, dryRun: false, label: 'gmo-synthetic.csv', rows: sent, planToken: preview.json.planToken })).status).toBe(200);
    expect((await linesOf(bank)).lines.map((l: { date: string; direction: string; description: string; amountYen: number; balanceYen: number }) => [l.date, l.direction, l.description, l.amountYen, l.balanceYen])).toEqual([
      ['2026-09-01', 'in', 'フリコミ ゴウセイショウジ(カ', 30_000, 830_000],
      ['2026-09-02', 'out', 'フリコミテスウリヨウ', 440, 829_560],
      ['2026-09-03', 'out', 'ブング ゴウセイドウ', 1_980, 827_580],
      ['2026-09-04', 'in', 'リソク', 12, 827_592],
    ]);
  });
});

describe('口座：明細の行の読み方', () => {
  it('reads a line of money in exactly as 入金確認 reads the deposit (the same key from both imports)', () => {
    const rows = [
      { date: '2026/11/05', description: 'ﾌﾘｺﾐ ｺﾞｳｾｲ  ｼｮｳｼﾞ', deposit: '¥1,000', withdrawal: '', balance: '10,000' },
      { date: 'R8.11.5', description: '　ゴウセイ　', deposit: '１，０００円', withdrawal: '0', balance: '' },
      { date: '令和8年11月5日 10:30', description: 'ｶ)ｺﾞｳｾｲ', deposit: '+500', withdrawal: '', balance: '△100' },
      { date: '20261105', description: 'ﾘｿｸ', deposit: '3', withdrawal: '', balance: '(2,000)' },
      { date: '2026-11-05', description: 'ﾌﾘｺﾐ', deposit: '700', withdrawal: '', balance: 'ｻﾞﾝﾀﾞｶ' },
      { date: '2026-11-31', description: 'ﾌﾘｺﾐ', deposit: '700', withdrawal: '', balance: '' },
      { date: '2026-11-05', description: '', deposit: '700', withdrawal: '', balance: '' },
    ];
    for (const row of rows) {
      const ours = readStatementLine(row);
      const theirs = readStatementRow(row);
      if (theirs.kind === 'deposit') {
        expect(ours).toEqual({ kind: 'line', direction: 'in', date: theirs.bookedOn, description: theirs.description, amountYen: theirs.amountYen, balanceYen: theirs.balanceYen });
      } else {
        expect(theirs.kind).toBe('unreadable');
        expect(ours).toEqual(theirs);
      }
    }
  });

  it('reads money out from the withdrawal column or a negative deposit, and guesses nothing else', () => {
    expect(readStatementLine({ date: '2026/11/05', description: 'ﾃｽｳﾘｮｳ', deposit: '', withdrawal: '440', balance: '9,560' })).toEqual({ kind: 'line', direction: 'out', date: '2026-11-05', description: 'テスウリョウ', amountYen: 440, balanceYen: 9_560 });
    expect(readStatementLine({ date: '2026/11/05', description: 'ﾃｽｳﾘｮｳ', deposit: '▲440', withdrawal: '', balance: '' })).toEqual({ kind: 'line', direction: 'out', date: '2026-11-05', description: 'テスウリョウ', amountYen: 440, balanceYen: null });
    expect(readStatementLine({ date: '2026/11/05', description: 'ﾃｽｳﾘｮｳ', deposit: '0', withdrawal: '440', balance: '' })).toMatchObject({ kind: 'line', direction: 'out', amountYen: 440 });
    // The same bank line read as money in and as money out never has the same key (the way is in front).
    expect(readStatementLine({ date: '2026/11/05', description: 'ﾃｽｳﾘｮｳ', deposit: '', withdrawal: '-440', balance: '' }).kind).toBe('unreadable');
    expect(readStatementLine({ date: '2026/11/05', description: 'ﾃｽｳﾘｮｳ', deposit: '-440', withdrawal: '440', balance: '' }).kind).toBe('unreadable');
    expect(readStatementLine({ date: '2026/11/05', description: 'ﾃｽｳﾘｮｳ', deposit: '0', withdrawal: '0', balance: '' }).kind).toBe('unreadable');
    expect(readStatementLine({ date: '2026/11/05', description: 'ﾃｽｳﾘｮｳ', deposit: '', withdrawal: 'ﾖﾝﾋｬｸ', balance: '' })).toEqual({ kind: 'unreadable', reason: '出金額「ﾖﾝﾋｬｸ」が数字になっていません' });
    expect(readStatementLine({ date: '2026/13/05', description: 'ﾃｽｳﾘｮｳ', deposit: '', withdrawal: '440', balance: '' })).toEqual({ kind: 'unreadable', reason: '日付「2026/13/05」が読めません（2026/11/05 や R8.11.5 の形）' });
  });
});
