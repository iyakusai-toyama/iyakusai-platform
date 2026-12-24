import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BankAccountRow } from '../../src/server/bank/client.js';
import { validateBankConfig } from '../../src/server/bank/config.js';
import { BankService } from '../../src/server/bank/service.js';
import { bankAccountOf, bankStatementRows } from '../../src/server/bank/statement.js';
import { setAccountNumber } from '../../src/server/books/accounts/numbers.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import type { DemoBank } from '../../src/server/demo-extras/bank.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 口座：明細から記帳, the rows read from the bank's API (2026-12-24, 要件 v5「GMO の API（照会）で全口座の入出金明細」):
// each account of the books is read from the bank's account with the same 口座番号, with the CSV's preview and import; a
// line the CSV brought is not added again even when the API words its 摘要 another way. The real BankService over a fake
// bank in this process. Synthetic names, numbers and amounts only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const API = '/api/books/ledger/statements/bank';
const CSV = '/api/books/ledger/statements/import';

interface BankRow {
  transactionDate: string;
  transactionType: string;
  amount: string;
  remarks: string;
  balance: string;
}
const bankRow = (date: string, type: string, amount: number, remarks: string, balance: number): BankRow => ({ transactionDate: date, transactionType: type, amount: String(amount), remarks, balance: String(balance) });

let dir: string;
let app: FastifyInstance | null = null;
let accounts: Record<string, string | null>[];
let rowsOf: Record<string, BankRow[]>;
let asked: string[];
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c-bank-'));
  accounts = [
    { accountId: 'a1', branchCode: '101', branchName: '合成支店', accountTypeCode: '01', accountTypeName: '普通預金（有利息）', accountNumber: '1000001' },
    { accountId: 'a2', branchCode: '102', branchName: '合成第二支店', accountTypeCode: '02', accountTypeName: '普通預金（決済用）', accountNumber: '1000002' },
    { accountId: 'a3', branchCode: '101', branchName: '合成支店', accountTypeCode: '11', accountTypeName: '定期預金', accountNumber: '1000003' },
  ];
  rowsOf = {
    a1: [bankRow('2026-06-01', '1', 9_999, 'ﾍﾞﾂﾉｺｳｻﾞ', 9_999)],
    a2: [bankRow('2026-06-01', '1', 30_000, 'ﾌﾘｺﾐ ｺﾞｳｾｲｼﾖｳｼﾞ', 830_000), bankRow('2026-06-02', '2', 440, 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', 829_560)],
  };
  asked = [];
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

/** Done once, while the bank is answering. */
let whileAsked: (() => void) | null = null;

const fakeBank = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname.endsWith('/token')) return answer({ access_token: 'synthetic-access-1', expires_in: 2_592_000, refresh_token: 'synthetic-refresh-1', scope: 'private:account private:virtual-account' });
  if (url.pathname.endsWith('/accounts')) return answer({ accounts });
  if (url.pathname.endsWith('/accounts/transactions')) {
    const [id, from, to] = ['accountId', 'dateFrom', 'dateTo'].map((k) => url.searchParams.get(k)!) as [string, string, string];
    asked.push(`${id} ${from}〜${to}`);
    whileAsked?.();
    whileAsked = null;
    return answer({ hasNext: false, transactions: (rowsOf[id] ?? []).filter((r) => r.transactionDate >= from && r.transactionDate <= to) });
  }
  return answer({}, 404);
}) as typeof fetch;

async function start(opts: { bank?: boolean; version?: '1' | '2'; on?: boolean; number?: string } = {}) {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0, opts.version === '1' ? {} : { bookVersion: '2' })!;
  const books = demo.ledger;
  const statements = new StatementsStore(books);
  for (const i of statements.imports(50)) statements.removeImport(i.id, 'test', T0);
  const account = (name: string) => books.accounts().find((a) => a.name === name && a.sub === '')!.id;
  const number = (accountId: string, value: string) => books.tx(() => setAccountNumber(books, accountId, value, EDITOR, T0));
  const bankAccount = account('普通預金');
  if (opts.number !== '') number(bankAccount, opts.number ?? '1000002');
  let tick = 0;
  const now = () => Date.parse(T0) + ++tick * 1000;
  const clock = () => new Date(now()).toISOString();
  let service: BankService | null = null;
  if (opts.bank !== false) {
    const bankDir = path.join(dir, 'bank');
    mkdirSync(bankDir);
    service = new BankService(validateBankConfig({ version: 1, environment: 'sunabar', clientId: 'synthetic-client-0001', redirectUri: 'https://app.example.invalid/bank/callback' }, bankDir, 'synthetic-secret-0001', randomBytes(32)), { fetch: fakeBank, now, clock });
    demo.bank = { service, registerPages: () => {} } as unknown as DemoBank;
  }
  const connect = async () => service!.complete(EDITOR, { state: new URL(service!.start(EDITOR)).searchParams.get('state')!, code: 'synthetic-code' });
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock, demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, body: res.body, json: res.json() as any };
  };
  if (opts.on !== false) {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'statements', enabled: true })).status).toBe(200);
  }
  /** The preview from the bank, then the import with its token. */
  const read = async (period = { dateFrom: '2026-06-01', dateTo: '2026-06-05' }) => {
    const preview = await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, ...period });
    expect(preview.status, preview.body).toBe(200);
    const done = await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: false, ...period, planToken: preview.json.planToken });
    expect(done.status, done.body).toBe(200);
    return { preview: preview.json, done: done.json };
  };
  return { books, statements, bankAccount, cash: account('現金'), number, connect, call, read };
}

describe('口座: the statement read from the bank', () => {
  it('says whether an account can be read, to 会計の確定 only, and offers the days since its last line', async () => {
    const { call, connect, bankAccount, cash, read, number } = await start({ number: '' });
    const ask = async (accountId = bankAccount) => (await call(EDITOR, 'GET', `${API}?accountId=${accountId}`)).json;
    for (const persona of [VIEWER, MEMBER]) {
      expect((await call(persona, 'GET', `${API}?accountId=${bankAccount}`)).status, persona).toBe(403);
      expect((await call(persona, 'POST', API, { accountId: bankAccount, dryRun: true, dateFrom: '2026-06-01', dateTo: '2026-06-02' })).status, persona).toBe(403);
    }
    expect(await ask()).toMatchObject({ available: false, environmentLabel: expect.stringContaining('sunabar'), message: expect.stringContaining('口座番号が未入力') });
    number(bankAccount, '1000002');
    expect(await ask()).toMatchObject({ available: false, message: expect.stringContaining('まだ接続していません') });
    const refused = await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, dateFrom: '2026-06-01', dateTo: '2026-06-02' });
    expect([refused.status, refused.json.error]).toEqual([409, 'bank_unavailable']);

    await connect();
    const today = (await ask()).today as string;
    const daysBack = (n: number) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
    expect(await ask()).toMatchObject({ available: true, message: null, dateFrom: daysBack(30), dateTo: today });
    expect(await ask(cash)).toMatchObject({ available: false, message: expect.stringContaining('口座番号が未入力') });
    // After a long pause: from the last line for the longest period one reading may have, so no day is skipped.
    rowsOf.a2 = [bankRow(daysBack(400), '1', 1_000, 'ﾘｿｸ', 1_000)];
    await read({ dateFrom: daysBack(400), dateTo: daysBack(395) });
    expect(await ask()).toMatchObject({ dateFrom: daysBack(400), dateTo: daysBack(34) });
    rowsOf.a2 = [bankRow(daysBack(3), '1', 500, 'ﾘｿｸ', 1_500)];
    await read({ dateFrom: daysBack(30), dateTo: today });
    // The last day itself is read again: the bank may have added to it since.
    expect(await ask()).toMatchObject({ dateFrom: daysBack(3), dateTo: today });
    // The period: a year at most, in order, not after today.
    expect((await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, dateFrom: daysBack(367), dateTo: today })).status).toBe(422);
    expect((await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, dateFrom: today, dateTo: daysBack(1) })).status).toBe(422);
    expect((await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, dateFrom: today, dateTo: daysBack(-1) })).status).toBe(422);
  });

  it('is not there while the part is off, and waits for the single-entry book', async () => {
    const off = await start({ on: false });
    expect((await off.call(EDITOR, 'GET', `${API}?accountId=${off.bankAccount}`)).status).toBe(404);
    await app!.close();
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
    const before = await start({ version: '1' });
    expect((await before.call(EDITOR, 'GET', `${API}?accountId=${before.bankAccount}`)).status).toBe(409);
  });

  it('without a bank connection the screen keeps to the CSV (no environment)', async () => {
    const { call, bankAccount } = await start({ bank: false });
    expect((await call(EDITOR, 'GET', `${API}?accountId=${bankAccount}`)).json).toMatchObject({ available: false, environmentLabel: null });
  });

  it('reads the account with the same number, money in and out, once, and stops when the bank has moved since the preview', async () => {
    const { call, connect, bankAccount, books, statements, read } = await start();
    await connect();
    const period = { dateFrom: '2026-06-01', dateTo: '2026-06-05' };
    const { preview, done } = await read(period);
    expect(new Set(asked)).toEqual(new Set(['a2 2026-06-01〜2026-06-05']));
    expect(preview.counts).toEqual({ new: 2, duplicate: 0, unreadable: 0, newIn: 1, newOut: 1, booked: 0, otherAccount: 0, sameAs: 0 });
    expect(preview.bankAccount).toEqual({ branchName: '合成第二支店', accountTypeName: '普通預金（決済用）', accountNumberLast4: '0002' });
    expect(JSON.stringify(preview)).not.toContain('1000002');
    expect(statements.linesOf(bankAccount).map((l) => [l.date, l.direction, l.description, l.amountYen, l.balanceYen])).toEqual([
      ['2026-06-01', 'in', 'フリコミ ゴウセイシヨウジ', 30_000, 830_000],
      ['2026-06-02', 'out', 'フリコミテスウリヨウ', 440, 829_560],
    ]);
    expect(statements.imports(1)[0]).toMatchObject({ id: done.importId, label: '銀行 API 2026-06-01〜2026-06-05', added: 2 });
    expect(books.history('stmt_import', done.importId)[0]).toMatchObject({ action: 'statement_imported', detail: { inCount: 1, outCount: 1 } });

    // A line arrives between the preview and 取り込む: stopped, then read again with only the new line in it.
    const stale = (await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, ...period })).json;
    expect(stale.counts).toMatchObject({ new: 0, duplicate: 2 });
    rowsOf.a2!.push(bankRow('2026-06-02', '2', 1_000, 'ﾃﾞﾋﾞﾂﾄ', 828_560));
    expect((await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: false, ...period, planToken: stale.planToken })).status).toBe(409);
    expect((await call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: false, ...period })).status).toBe(409);
    expect((await read(period)).preview.counts).toMatchObject({ new: 1, duplicate: 2 });
    expect(statements.linesOf(bankAccount)).toHaveLength(3);
  });

  it('takes no account but the one with the number: none, two, and one without a statement are refused in words', async () => {
    const { call, connect, bankAccount, number, statements } = await start({ number: '7777777' });
    await connect();
    const ask = async () => call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, dateFrom: '2026-06-01', dateTo: '2026-06-05' });
    const none = await ask();
    expect([none.status, none.json.error]).toEqual([409, 'bank_account']);
    expect(none.json.message).toContain('末尾が 7777 の口座がありません');
    expect(none.body).not.toContain('7777777');

    accounts.push({ accountId: 'a4', branchCode: '103', branchName: '合成第三支店', accountTypeCode: '01', accountTypeName: '普通預金（有利息）', accountNumber: '1000002' });
    number(bankAccount, '1000002');
    expect((await ask()).json.message).toContain('2 件あります');
    number(bankAccount, '102-1000002');
    expect((await ask()).status).toBe(200);

    number(bankAccount, '1000003');
    expect((await ask()).json.message).toContain('定期預金');
    expect(new Set(asked)).toEqual(new Set(['a2 2026-06-01〜2026-06-05']));
    expect(statements.linesOf(bankAccount)).toHaveLength(0);
  });

  it('does not add a line of the CSV again when the bank words its 摘要 another way, nor the other way round', async () => {
    const { call, connect, bankAccount, statements, read } = await start();
    await connect();
    const rows = [
      { line: 2, date: '2026/06/01', description: '振込 合成商事', deposit: '30,000', withdrawal: '', balance: '830,000' },
      { line: 3, date: '2026/06/02', description: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', deposit: '', withdrawal: '440', balance: '829,560' },
    ];
    const csv = async (list: typeof rows) => {
      const preview = (await call(EDITOR, 'POST', CSV, { accountId: bankAccount, dryRun: true, rows: list })).json;
      expect((await call(EDITOR, 'POST', CSV, { accountId: bankAccount, dryRun: false, rows: list, planToken: preview.planToken })).status).toBe(200);
      return preview;
    };
    await csv(rows);
    const { preview, done } = await read();
    expect(preview.counts).toMatchObject({ new: 0, duplicate: 2, sameAs: 1 });
    expect(preview.rows[0]).toMatchObject({ action: 'duplicate', sameAs: '振込 合成商事', reason: '取り込み済みの行「振込 合成商事」と日付・金額・残高が同じです（摘要だけが違います）' });
    expect(preview.rows[1]).toMatchObject({ action: 'duplicate', sameAs: null });
    expect(done.importId).toBeNull();

    // The balance comes back to the same figure within a day: 3 in, 3 out, 3 in. The two lines in are two lines.
    rowsOf.a2 = [bankRow('2026-06-03', '1', 3, 'ｱ', 829_563), bankRow('2026-06-03', '2', 3, 'ｲ', 829_560), bankRow('2026-06-03', '1', 3, 'ｳ', 829_563)];
    expect((await read()).preview.counts).toMatchObject({ new: 3, duplicate: 0 });
    expect((await read()).preview.counts).toMatchObject({ new: 0, duplicate: 3, sameAs: 0 });
    // The same day from the CSV with other words: each of the two pairs with one of them, and a third one is new.
    const third = [
      { line: 2, date: '2026/06/03', description: 'あ', deposit: '3', withdrawal: '', balance: '829,563' },
      { line: 3, date: '2026/06/03', description: 'ｱ', deposit: '3', withdrawal: '', balance: '829,563' },
      { line: 4, date: '2026/06/03', description: 'え', deposit: '3', withdrawal: '', balance: '829,563' },
      // No balance: nothing says it is one of them.
      { line: 5, date: '2026/06/03', description: 'お', deposit: '3', withdrawal: '', balance: '' },
    ];
    const plan = await csv(third);
    expect(plan.rows.map((r: { action: string; sameAs: string | null }) => [r.action, r.sameAs])).toEqual([
      ['duplicate', 'ウ'],
      ['duplicate', null],
      ['new', null],
      ['new', null],
    ]);
    expect(statements.linesOf(bankAccount)).toHaveLength(7);
  });

  it('knows a line of a CSV read without its balance column, one for one, and takes the row with the same 摘要 first', async () => {
    const { call, connect, bankAccount, statements, read } = await start();
    await connect();
    const csv = async (list: { line: number; date: string; description: string; deposit: string; withdrawal: string; balance: string }[]) => {
      const preview = (await call(EDITOR, 'POST', CSV, { accountId: bankAccount, dryRun: true, rows: list })).json;
      expect((await call(EDITOR, 'POST', CSV, { accountId: bankAccount, dryRun: false, rows: list, planToken: preview.planToken })).status).toBe(200);
      return preview;
    };
    const line = (n: number, description: string, balance = '') => ({ line: n, date: '2026/06/03', description, deposit: '500', withdrawal: '', balance });
    // Two of a day were in the file; the bank has a third of the same payer, and one of another.
    await csv([line(2, 'ﾌﾘｺﾐ ｺﾞｳｾｲ'), line(3, 'ﾌﾘｺﾐ ｺﾞｳｾｲ')]);
    rowsOf.a2 = [bankRow('2026-06-03', '1', 500, 'フリコミ　ゴウセイ', 1_500), bankRow('2026-06-03', '1', 500, 'ﾌﾘｺﾐ ｺﾞｳｾｲ', 2_000), bankRow('2026-06-03', '1', 500, 'ﾌﾘｺﾐ ｺﾞｳｾｲ', 2_500), bankRow('2026-06-03', '1', 500, 'ﾌﾘｺﾐ ﾍﾞﾂ', 3_000)];
    const { preview } = await read();
    expect(preview.rows.map((r: { action: string }) => r.action)).toEqual(['duplicate', 'duplicate', 'new', 'new']);
    expect(preview.rows[0]).toMatchObject({ sameAs: null, reason: 'この口座に取り込み済みの行です（日付・金額・摘要が同じで、どちらかに残高がありません）' });
    expect((await read()).preview.counts).toMatchObject({ new: 0, duplicate: 4 });
    // The other way round: the file without balances after the bank.
    expect((await csv([line(2, 'ﾌﾘｺﾐ ﾍﾞﾂ')])).counts).toMatchObject({ new: 0, duplicate: 1 });
    expect(statements.linesOf(bankAccount)).toHaveLength(4);

    // Part of a day was in: of two rows with the same balance, the one with the line's own 摘要 is the line in the account.
    await csv([{ ...line(2, 'ﾌﾘｺﾐ ｴｰ', '4000'), date: '2026/06/04' }]);
    rowsOf.a2 = [bankRow('2026-06-04', '1', 500, 'ﾌﾘｺﾐ ﾋﾞｰ', 4_000), bankRow('2026-06-04', '2', 500, 'ｼｭｯｷﾝ', 3_500), bankRow('2026-06-04', '1', 500, 'ﾌﾘｺﾐｴｰ', 4_000)];
    const part = await read({ dateFrom: '2026-06-04', dateTo: '2026-06-04' });
    expect(part.preview.rows.map((r: { action: string }) => r.action)).toEqual(['new', 'new', 'duplicate']);
  });

  it('reads nothing while two accounts of the books have the number, and nothing when the number changes while the bank answers', async () => {
    const { books, call, connect, bankAccount, cash, number, statements } = await start();
    await connect();
    const ask = () => call(EDITOR, 'POST', API, { accountId: bankAccount, dryRun: true, dateFrom: '2026-06-01', dateTo: '2026-06-05' });
    number(cash, '102-1000002');
    const state = await call(EDITOR, 'GET', `${API}?accountId=${bankAccount}`);
    expect(state.json).toMatchObject({ available: false });
    expect(state.json.message).toContain('同じ口座番号が入力されている');
    expect(state.body).not.toContain('1000002');
    expect((await ask()).status).toBe(409);
    expect(asked).toEqual([]);
    // Another branch's account with the same seven digits is another account.
    number(bankAccount, '101-1000002');
    expect((await call(EDITOR, 'GET', `${API}?accountId=${bankAccount}`)).json.available).toBe(true);
    number(cash, '');
    number(bankAccount, '1000002');

    whileAsked = () => number(bankAccount, '1000001');
    const moved = await ask();
    expect([moved.status, moved.json.message]).toEqual([409, expect.stringContaining('口座番号が変わりました')]);
    whileAsked = () => void books.db.prepare('UPDATE accounts SET active=0 WHERE id=?').run(bankAccount);
    number(bankAccount, '1000002');
    expect((await ask()).json.message).toContain('無効の口座には取り込めません');
    expect(statements.linesOf(bankAccount)).toHaveLength(0);
  });

  it('leaves out a row that is neither 入金 nor 出金, with the reason', async () => {
    const { connect, read } = await start();
    await connect();
    rowsOf.a2 = [bankRow('2026-06-01', '9', 100, 'ﾌﾒｲ', 100)];
    const { preview } = await read();
    expect(preview.counts).toMatchObject({ new: 0, unreadable: 1 });
    expect(preview.rows[0].reason).toBe('入金額も出金額も空か 0 です');
  });
});

describe('the account of a 口座番号', () => {
  const row = (accountNumber: string | null, branchCode: string | null = '101'): BankAccountRow => ({ accountId: `id-${branchCode}-${accountNumber}`, branchCode, branchName: null, accountTypeCode: '01', accountTypeName: null, accountNumber });

  it('compares seven digits, and the branch when the number was written with it', () => {
    const list = [row('0001234'), row('7654321', '102'), row(null)];
    expect(bankAccountOf(list, '1234').accountNumber).toBe('0001234');
    expect(bankAccountOf(list, '０００１２３４').accountNumber).toBe('0001234');
    expect(bankAccountOf(list, '102-7654321').accountNumber).toBe('7654321');
    expect(bankAccountOf(list, '1027654321').accountNumber).toBe('7654321');
    expect(() => bankAccountOf(list, '101-7654321')).toThrow(/口座がありません/);
    // The end of a longer number is not enough (ゆうちょ's 記号と番号).
    expect(() => bankAccountOf(list, '12345-17654321')).toThrow(/口座がありません/);
    expect(() => bankAccountOf([], '1234567')).toThrow(/口座がありません/);
    // Eight digits are no number of this bank: its end is not read as one.
    expect(() => bankAccountOf(list, '17654321')).toThrow(/口座がありません/);
    // A time deposit with the same number is not the one with the statement.
    expect(bankAccountOf([{ ...row('7654321'), accountTypeCode: '11', accountTypeName: '定期預金' }, row('7654321')], '7654321').accountTypeCode).toBe('01');
    // A bank that names no branch: the number alone.
    expect(bankAccountOf([row('7654321', null)], '102-7654321').accountNumber).toBe('7654321');
  });

  it('gives a row its amount only in the column of its kind', () => {
    const t = { date: '2026-06-01', amount: '100', remarks: 'x', balance: '' };
    expect(bankStatementRows([{ ...t, type: '1' }, { ...t, type: '2' }, { ...t, type: '3' }]).map((r) => [r.line, r.deposit, r.withdrawal])).toEqual([
      [1, '100', ''],
      [2, '', '100'],
      [3, '', ''],
    ]);
  });
});
