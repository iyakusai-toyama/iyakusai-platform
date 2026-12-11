import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GeneralLedgerAccount, JournalLine, LedgerGeneral, LedgerJournal } from '../../src/shared/books-double-entry.js';
import {
  addDays,
  balanceSheet,
  cashbook,
  categoryTotals,
  closeItemRemainder,
  createTx,
  doubleEntries,
  generalLedger,
  LedgerStore,
  moneyBalances,
  openItem,
  recategorizeTx,
  setOpening,
  settleItems,
  sideInfo,
  voidTx,
} from '../../src/server/books/ledger/index.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { bridgeSource } from '../../src/server/books/yayoi-ledger/bridge-source.js';
import { planLedgerExport } from '../../src/server/books/yayoi-ledger/index.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 仕訳帳・総勘定元帳 of the single-entry book (版 '2', 2026-12-12). The journals are made from the book each time; what
// they add up to must be what ledger/read.ts counts on every day: the money accounts are 出納帳's, the accounts between
// a 発生 and its 決済 are together 貸借対照表's 未収＋前払−未払−前受, a year's 科目 are 残高と予算's. The accounts named are
// the ones the export to 弥生 names. Synthetic names and amounts only; the demo's personas (u-viewer-b: 会計を見る,
// u-editor-c: 会計の確定, u-editor-a: a member without either).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const W = { actor: EDITOR, now: '2026-10-01T09:00:00.000Z' };
const JOURNAL = '/api/books/ledger/journal';
const GENERAL = '/api/books/ledger/general-ledger';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-double-entry-'));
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

/**
 * The demo after the switch, with every shape a journal takes: an advance of December paid back in January (立替金), a
 * cost paid weeks after it arose and one paid before (未払金・前払金), money received before the income arises (前受金,
 * which the demo's accounts do not have), an item paid on the day it arose, one whose rest was given up, a payment whose
 * 科目 was changed afterwards, an account that starts inside the year, and a withdrawn transaction.
 */
function addRows(books: BooksStore) {
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const cash = idOf(books, '現金');
  const id = (name: string) => idOf(books, name);
  const tx = (kind: 'expense' | 'income', date: string, accrualDate: string, amountYen: number, accountId: string, category: string, counterparty: string) =>
    createTx(ledger, { kind, date, accrualDate, amountYen, accountId, toAccountId: null, categoryId: id(category), toCategoryId: null, counterparty, memo: '合成の取引', department: '総務課', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  const item = (kind: 'payable' | 'receivable', owner: 'claim' | 'migration', ref: string, accrualDate: string, amountYen: number, category: string, counterparty: string) =>
    openItem(ledger, { kind, owner, ownerRef: ref, accrualDate, dueDate: null, amountYen, categoryId: id(category), counterparty, memo: '合成の項目', department: '当日運営課' }, W);

  const claim = item('payable', 'claim', 'cl-synthetic-0001', '2026-12-20', 12_000, '消耗品費', '合成の委員');
  const [refund] = settleItems(ledger, [{ itemId: claim.id, expectedVersion: claim.version }], { date: '2027-01-15', accountId: bank }, { ...W, by: 'claim' });
  const late = tx('expense', '2026-06-20', '2026-06-01', 8_800, bank, '賃借料', '合成リース');
  const prepaid = tx('expense', '2026-09-25', '2027-02-01', 5_000, bank, '会議費', '合成会館');
  const early = tx('income', '2026-11-10', '2027-01-05', 30_000, bank, '出展料', '合成物産');
  const wrong = tx('expense', '2026-09-10', '2026-09-10', 7_000, cash, '雑費', '合成商店');
  voidTx(ledger, wrong.id, wrong.version, '入力の誤り（合成）', { ...W, by: 'manual' });
  // Paid on the day it arose: one journal, no account in between.
  const sameDay = item('payable', 'migration', 'synthetic-same-day', '2026-08-08', 4_400, '通信費', '合成通信');
  settleItems(ledger, [{ itemId: sameDay.id, expectedVersion: sameDay.version }], { date: '2026-08-08', accountId: bank }, { ...W, by: 'manual' });
  // Half received, the rest given up.
  const short = item('receivable', 'migration', 'synthetic-short', '2026-07-01', 20_000, '協賛金', '合成工業');
  settleItems(ledger, [{ itemId: short.id, expectedVersion: short.version, amountYen: 15_000 }], { date: '2026-07-20', accountId: bank }, { ...W, by: 'manual' });
  const left = ledger.item(short.id)!;
  closeItemRemainder(ledger, left.id, left.version, '振込手数料を引かれた（合成）', W);
  // Paid later, and its 科目 changed after that.
  const moved = item('payable', 'migration', 'synthetic-moved', '2026-05-10', 6_600, '雑費', '合成運輸');
  const [paid] = settleItems(ledger, [{ itemId: moved.id, expectedVersion: moved.version }], { date: '2026-05-30', accountId: bank }, { ...W, by: 'manual' });
  recategorizeTx(ledger, paid!.id, paid!.version, { categoryId: id('荷造運賃') }, '科目の誤り（合成）', W);
  // An account that starts inside the year.
  const second = books.createAccount({ name: '普通預金', sub: '合成の口座', kind: 'asset', group: '現金・預金', money: true, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
  setOpening(ledger, second, '2026-04-01', 40_000, 0, '', W);
  createTx(ledger, { kind: 'move', date: '2026-04-10', accrualDate: '2026-04-10', amountYen: 10_000, accountId: second, toAccountId: bank, categoryId: null, toCategoryId: null, counterparty: '', memo: '口座の移動（合成）', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
  return { ledger, bank, cash, second, claim, refund: refund!, late, prepaid, early, wrong, sameDay, short, paid: paid! };
}

async function demoApp(opts: { version?: '1' | '2'; on?: boolean } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  expect(demo).not.toBeNull();
  const books = demo.ledger;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT', url: string, body?: unknown) => {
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
  const switchOn = async () => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'double-entry', enabled: true })).status).toBe(200);
  };
  if (opts.on !== false) await switchOn();
  return { books, call, switchOn };
}

const PERIODS = [
  { fiscalYear: 2026, from: '2026-01-01', to: '2026-12-31' },
  { fiscalYear: 2026, from: '2026-04-01', to: '2026-09-30' },
  { fiscalYear: 2026, from: '2026-04-11', to: '2026-04-30' },
  { fiscalYear: 2026, from: '2026-10-01', to: '2026-12-31' },
  { fiscalYear: 2027, from: '2027-01-01', to: '2027-12-31' },
  { fiscalYear: 2027, from: '2027-01-16', to: '2027-03-31' },
];

describe('the order of the checks', () => {
  it('answers 404 while the part is off, 403 without the permission, 409 before the switch', async () => {
    const off = await demoApp({ on: false });
    for (const url of [JOURNAL, GENERAL]) expect((await off.call(VIEWER, 'GET', `${url}?fiscalYear=2026`)).status, url).toBe(404);
    expect((await off.call(VIEWER, 'GET', '/api/books/me')).json.features).toMatchObject({ 'double-entry': false });
    await off.switchOn();
    for (const url of [JOURNAL, GENERAL]) {
      expect((await off.call(MEMBER, 'GET', `${url}?fiscalYear=2026`)).status, url).toBe(403);
      expect((await off.call(VIEWER, 'GET', `${url}?fiscalYear=2026`)).status, url).toBe(200);
    }
    await app?.close();
    app = null;
    const before = await demoApp({ version: '1' });
    for (const url of [JOURNAL, GENERAL]) {
      const res = await before.call(VIEWER, 'GET', `${url}?fiscalYear=2026`);
      expect(res.status, url).toBe(409);
      expect(res.json.message).toContain('まだ単式に切り替わっていません');
    }
  });

  it('takes days of one fiscal year only, in order', async () => {
    const { call } = await demoApp();
    for (const url of [JOURNAL, GENERAL]) {
      expect((await call(VIEWER, 'GET', `${url}?fiscalYear=2026&from=2026-05-01&to=2026-04-01`)).status, url).toBe(422);
      expect((await call(VIEWER, 'GET', `${url}?fiscalYear=2026&from=2025-12-31&to=2026-04-01`)).status, url).toBe(422);
      expect((await call(VIEWER, 'GET', `${url}?fiscalYear=2026&from=2026-12-01&to=2027-01-31`)).status, url).toBe(422);
      expect((await call(VIEWER, 'GET', `${url}?fiscalYear=2026&from=2026-02-30`)).status, url).toBe(422);
      const whole = (await call(VIEWER, 'GET', `${url}?fiscalYear=2026`)).json;
      expect(whole).toMatchObject({ fiscalYear: 2026, yearFrom: '2026-01-01', yearTo: '2026-12-31', from: '2026-01-01', to: '2026-12-31' });
    }
  });
});

describe('the journals against what the book counts', () => {
  it('adds up to 出納帳, 貸借対照表 and 残高と予算 on every day', async () => {
    const { books } = await demoApp();
    const { ledger } = addRows(books);
    const entries = doubleEntries(ledger, bridgeSource(books));
    // Every journal has an account on both sides and a positive amount.
    for (const e of entries) {
      expect(e.amountYen, e.key).toBeGreaterThan(0);
      expect(e.debit.key, e.key).not.toBe('unknown');
      expect(e.credit.key, e.key).not.toBe('unknown');
    }
    const signed = (accountKey: string, upTo: string) => entries.filter((e) => e.date <= upTo).reduce((s, e) => s + (e.debit.key === accountKey ? e.amountYen : 0) - (e.credit.key === accountKey ? e.amountYen : 0), 0);
    const openings = ledger.openings();
    for (let d = '2025-12-31'; d <= '2027-03-31'; d = addDays(d, d.endsWith('-15') ? 5 : 10)) {
      const sheet = balanceSheet(ledger, d);
      // Money: the journals' movements on top of the 期首 that is in the balance by that day.
      for (const m of moneyBalances(ledger, d)) {
        const opening = openings.find((o) => o.accountId === m.accountId && addDays(o.onDate, -1) <= d)?.amountYen ?? 0;
        expect(opening + signed(m.accountId, d), `${m.title} on ${d}`).toBe(m.balanceYen);
      }
      // What is owed, together: 未収＋前払−未払−前受.
      const lists = new Set(entries.flatMap((e) => [e.debit, e.credit]).filter((s) => sideInfo(s).role === 'list').map((s) => s.key));
      const listsYen = [...lists].reduce((s, key) => s + signed(key, d), 0);
      expect(listsYen, `lists on ${d}`).toBe(sheet.receivableYen + sheet.prepaidYen - sheet.payableYen - sheet.deferredYen);
      // The same as the ledgers check it: everything of the balance sheet that is not money.
      expect(listsYen, `lists on ${d}`).toBe(sheet.netYen - sheet.moneyYen);
    }
    // A year's 科目: 残高と予算's figures.
    for (const year of [2026, 2027]) {
      for (const c of categoryTotals(ledger, year)) {
        const sum = entries.filter((e) => ledger.yearOf(e.date) === year).reduce((s, e) => s + (e.debit.key === c.categoryId ? e.amountYen : 0) - (e.credit.key === c.categoryId ? e.amountYen : 0), 0);
        expect(c.kind === 'expense' ? sum : -sum, `${c.title} of ${year}`).toBe(c.actualYen);
      }
    }
  });

  it('builds the ledgers of any period without a difference from the book', async () => {
    const { books } = await demoApp();
    const { ledger, bank, second } = addRows(books);
    const entries = doubleEntries(ledger, bridgeSource(books));
    for (const period of PERIODS) {
      const label = `${period.from}〜${period.to}`;
      const g = generalLedger(ledger, entries, period);
      expect(g.differences, label).toEqual([]);
      expect(g.debitYen, label).toBe(g.creditYen);
      expect(g.debitYen, label).toBe(entries.filter((e) => period.from <= e.date && e.date <= period.to).reduce((s, e) => s + e.amountYen, 0));
      // 正味財産 grows by the period's 収支差額.
      expect(g.net.endYen - g.net.startYen, label).toBe(g.net.surplusYen);
      // A money account's ledger is its 出納帳, row by row.
      for (const accountId of [bank, second]) {
        const book = cashbook(ledger, accountId, period.from, period.to);
        const a = g.accounts.find((x) => x.info.key === accountId);
        if (!a) {
          expect(book.rows.length, label).toBe(0);
          expect(book.openingYen, label).toBe(0);
          continue;
        }
        expect(a.opening, label).toBe(book.openingYen);
        expect(a.closing, label).toBe(book.closingYen);
        expect(a.rows.map((r) => [r.entry.tx!.id, r.side === 'debit' ? r.entry.amountYen : -r.entry.amountYen, r.balance]), label).toEqual(book.rows.map((r) => [r.tx.id, r.changeYen, r.balanceYen]));
      }
      // Every account: opening + debit − credit = closing, and no account is listed without a balance or a row.
      for (const a of g.accounts) {
        expect(a.opening + a.debitYen - a.creditYen, `${a.info.title} ${label}`).toBe(a.closing);
        expect(a.opening !== 0 || a.rows.length > 0, `${a.info.title} ${label}`).toBe(true);
      }
    }
    // A 科目 starts from 0 with the year, and from the year's earlier days inside it.
    const rent = idOf(books, '賃借料');
    expect(generalLedger(ledger, entries, PERIODS[0]!).accounts.find((a) => a.info.key === rent)).toMatchObject({ opening: 0, closing: 8_800 });
    expect(generalLedger(ledger, entries, PERIODS[3]!).accounts.find((a) => a.info.key === rent)).toMatchObject({ opening: 8_800, closing: 8_800, rows: [] });
    expect(generalLedger(ledger, entries, PERIODS[4]!).accounts.find((a) => a.info.key === rent)).toBeUndefined();
    // The account that starts inside the period starts with its 期首, as its 出納帳 does.
    expect(generalLedger(ledger, entries, PERIODS[0]!).accounts.find((a) => a.info.key === second)).toMatchObject({ opening: 40_000, closing: 30_000 });
  });

  it('names the accounts the export to 弥生 names', async () => {
    const { books } = await demoApp();
    const { ledger } = addRows(books);
    const entries = new Map(doubleEntries(ledger, bridgeSource(books)).map((e) => [e.key, e]));
    let compared = 0;
    for (const year of [2026, 2027]) {
      for (const p of planLedgerExport(books, { fiscalYear: year, to: null }).pieces) {
        const e = entries.get(`${p.state.tx.id}:${p.piece}`);
        expect(e, `${p.journal.number} ${p.piece}`).toBeDefined();
        const [debit, credit] = p.journal.lines;
        // The export leaves the bridge's name empty while the books have no such account; the journals here name it.
        if (p.bridge !== null || p.role === null) {
          expect([sideInfo(e!.debit).name, sideInfo(e!.debit).sub], p.journal.number).toEqual([debit!.account, debit!.sub]);
          expect([sideInfo(e!.credit).name, sideInfo(e!.credit).sub], p.journal.number).toEqual([credit!.account, credit!.sub]);
        }
        expect(e!.date).toBe(p.entry.date);
        expect(e!.amountYen).toBe(p.entry.amountYen);
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(10);
  });
});

describe('GET /api/books/ledger/journal', () => {
  it('lists the journals of the period by day, each half on its own day', async () => {
    const { books, call } = await demoApp();
    const { refund, late, prepaid, early, wrong, sameDay, short, paid } = addRows(books);
    const year = (await call(VIEWER, 'GET', `${JOURNAL}?fiscalYear=2026`)).json as LedgerJournal;
    const next = (await call(VIEWER, 'GET', `${JOURNAL}?fiscalYear=2027`)).json as LedgerJournal;
    const of = (j: LedgerJournal, txId: string) => j.rows.filter((r) => r.txId === txId).map((r: JournalLine) => [r.date, r.pieceLabel, r.debit.title, r.credit.title, r.amountYen]);

    expect(year.rows.map((r) => r.date)).toEqual([...year.rows.map((r) => r.date)].sort());
    expect(year.totalYen).toBe(year.rows.reduce((s, r) => s + r.amountYen, 0));
    // An advance of December paid back in January: the cost in 2026 through 立替金, the money in 2027.
    expect(of(year, refund.id)).toEqual([['2026-12-20', '発生', '消耗品費', '立替金', 12_000]]);
    expect(of(next, refund.id)).toEqual([['2027-01-15', '決済', '立替金', '普通預金', 12_000]]);
    expect(year.rows.find((r) => r.txId === refund.id)).toMatchObject({ number: refund.number, counterparty: '合成の委員', sourceLabel: '立替精算', department: '当日運営課' });
    // Paid weeks after it arose: 未払金 in between.
    expect(of(year, late.id)).toEqual([
      ['2026-06-01', '発生', '賃借料', '未払金', 8_800],
      ['2026-06-20', '決済', '未払金', '普通預金', 8_800],
    ]);
    // Paid before it arises: 前払金; received before: 前受金, which the books do not have (named all the same).
    expect(of(year, prepaid.id)).toEqual([['2026-09-25', '決済', '前払金', '普通預金', 5_000]]);
    expect(of(next, prepaid.id)).toEqual([['2027-02-01', '発生', '会議費', '前払金', 5_000]]);
    expect(of(year, early.id)).toEqual([['2026-11-10', '決済', '普通預金', '前受金', 30_000]]);
    expect(year.rows.find((r) => r.txId === early.id)!.credit).toEqual({ key: 'bridge:deferred', name: '前受金', sub: '', title: '前受金' });
    // Once the books have the account, the journals use it.
    const deferred = books.createAccount({ name: '前受金', sub: '', kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true }, EDITOR, W.now).id;
    const again = (await call(VIEWER, 'GET', `${JOURNAL}?fiscalYear=2026&from=2026-11-10&to=2026-11-10`)).json as LedgerJournal;
    expect(again.rows.find((r) => r.txId === early.id)!.credit.key).toBe(deferred);
    // Paid on the day it arose: one journal.
    const same = year.rows.filter((r) => r.date === '2026-08-08' && r.amountYen === 4_400);
    expect(same.map((r) => [r.pieceLabel, r.debit.title, r.credit.title])).toEqual([['', '通信費', '普通預金']]);
    expect(sameDay.amountYen).toBe(4_400);
    // Half received and the rest given up: only what was received.
    expect(year.rows.filter((r) => r.counterparty === '合成工業').map((r) => [r.date, r.pieceLabel, r.debit.title, r.credit.title, r.amountYen])).toEqual([
      ['2026-07-01', '発生', '未収入金', '協賛金', 15_000],
      ['2026-07-20', '決済', '普通預金', '未収入金', 15_000],
    ]);
    expect(short.amountYen).toBe(20_000);
    // The 科目 changed after the payment: the 発生 names the new one.
    expect(of(year, paid.id)).toEqual([
      ['2026-05-10', '発生', '荷造運賃', '未払金', 6_600],
      ['2026-05-30', '決済', '未払金', '普通預金', 6_600],
    ]);
    // What is left of an item: on its 発生日, without a number; the demo's 未収 (half received) and 未払.
    const open = year.rows.filter((r) => r.piece === 'open');
    expect(open.map((r) => [r.pieceLabel, r.number, r.txId, r.debit.title, r.credit.title, r.amountYen, r.sourceLabel]).sort()).toEqual(
      [
        ['未収', '', null, '未収入金', '協賛金', 40_000, '前の帳簿から移したもの'],
        ['未払', '', null, '消耗品費', '未払金', 2_400, '前の帳簿から移したもの'],
      ].sort(),
    );
    // A 移動 and a 付け替え are one journal; a withdrawn transaction is not there.
    expect(year.rows.filter((r) => r.memo === '小口現金の補充').map((r) => [r.pieceLabel, r.debit.title, r.credit.title])).toEqual([['', '現金', '普通預金']]);
    expect(year.rows.filter((r) => r.memo === '科目の付け替え（デモ）').map((r) => [r.debit.title, r.credit.title])).toEqual([['事務用品費', '消耗品費']]);
    expect(year.rows.some((r) => r.txId === wrong.id)).toBe(false);
    // A period inside the year: its days only.
    const june = (await call(VIEWER, 'GET', `${JOURNAL}?fiscalYear=2026&from=2026-06-01&to=2026-06-30`)).json as LedgerJournal;
    expect(june.rows.length).toBeGreaterThan(0);
    expect(june.rows.every((r) => r.date >= '2026-06-01' && r.date <= '2026-06-30')).toBe(true);
    expect(june.rows.map((r) => r.key)).toEqual(year.rows.filter((r) => r.date >= '2026-06-01' && r.date <= '2026-06-30').map((r) => r.key));
  });
});

describe('GET /api/books/ledger/general-ledger', () => {
  it('gives each account its rows with the other side and the balance, on the side it grows on', async () => {
    const { books, call } = await demoApp();
    const { ledger, bank, refund } = addRows(books);
    const res = await call(VIEWER, 'GET', `${GENERAL}?fiscalYear=2026`);
    expect(res.status).toBe(200);
    const g = res.json as LedgerGeneral;
    expect(g.differences).toEqual([]);
    expect(g.debitYen).toBe(g.creditYen);
    expect(g.debitYen).toBe(g.accounts.reduce((s, a) => s + a.debitYen, 0));
    expect(g.net.endYen - g.net.startYen).toBe(g.net.surplusYen);
    expect(g.net.endYen).toBe(balanceSheet(ledger, '2026-12-31').netYen);
    const account = (title: string): GeneralLedgerAccount => {
      const a = g.accounts.find((x) => x.title === title);
      if (!a) throw new Error(`no ledger of ${title}`);
      return a;
    };
    // 資産・負債・収入・支出, the money accounts first.
    const kinds = g.accounts.map((a) => a.kind);
    expect(kinds).toEqual([...kinds].sort((x, y) => ['asset', 'liability', 'equity', 'income', 'expense'].indexOf(x) - ['asset', 'liability', 'equity', 'income', 'expense'].indexOf(y)));
    expect(g.accounts.filter((a) => a.kind === 'asset').map((a) => a.role)[0]).toBe('money');
    // The bank account: 出納帳's balances, the other side named.
    const book = cashbook(ledger, bank, '2026-01-01', '2026-12-31');
    const b = account('普通預金');
    expect(b).toMatchObject({ kind: 'asset', kindLabel: '資産', role: 'money', side: 'debit', openingYen: book.openingYen, closingYen: book.closingYen });
    expect(b.rows.map((r) => r.balanceYen)).toEqual(book.rows.map((r) => r.balanceYen));
    expect(b.rows.find((r) => r.memo === '小口現金の補充')).toMatchObject({ counter: '現金', debitYen: 0, creditYen: 50_000 });
    // 未払金 grows on the credit side: what is still owed at the year's end is above zero.
    const payable = account('未払金');
    expect(payable).toMatchObject({ kind: 'liability', role: 'list', side: 'credit', openingYen: 0, closingYen: 2_400 });
    expect(payable.rows.find((r) => r.date === '2026-06-01')).toMatchObject({ counter: '賃借料', debitYen: 0, creditYen: 8_800, balanceYen: 8_800 + payable.rows.filter((r) => r.date < '2026-06-01').reduce((s, r) => s + r.creditYen - r.debitYen, 0) });
    // 立替金 is an asset in these books: what the committee owes its member shows below zero.
    expect(account('立替金')).toMatchObject({ kind: 'asset', side: 'debit', closingYen: -12_000 });
    // A 科目 of income grows on the credit side.
    expect(account('協賛金')).toMatchObject({ kind: 'income', role: 'category', side: 'credit', openingYen: 0 });
    expect(account('協賛金').closingYen).toBe(categoryTotals(ledger, 2026).find((c) => c.title === '協賛金')!.actualYen);
    // The next year starts from what was carried: 立替金 until the advance is paid back, no 科目 of 2026.
    const next = (await call(VIEWER, 'GET', `${GENERAL}?fiscalYear=2027`)).json as LedgerGeneral;
    expect(next.differences).toEqual([]);
    const advance = next.accounts.find((a) => a.title === '立替金')!;
    expect(advance).toMatchObject({ openingYen: -12_000, closingYen: 0 });
    expect(advance.rows.map((r) => [r.date, r.number, r.pieceLabel, r.counter, r.debitYen])).toEqual([['2027-01-15', refund.number, '決済', '普通預金', 12_000]]);
    expect(next.accounts.find((a) => a.title === '賃借料')).toBeUndefined();
    expect(next.accounts.find((a) => a.title === '普通預金')!.openingYen).toBe(book.closingYen);
  });
});
