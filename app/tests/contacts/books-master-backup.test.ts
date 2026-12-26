import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTx, LedgerStore, openItem, settleItems, updateTx } from '../../src/server/books/ledger/index.js';
import { BACKUP_TITLES, backupSheets } from '../../src/server/books/master/backup.js';
import { ENTRY_FIRST, ENTRY_LAST, ENTRY_ROWS } from '../../src/server/books/master/entry.js';
import { MASTER_PROTECTION_NOTE, MasterWriter, type MasterSheet } from '../../src/server/books/master/grid.js';
import type { WaitingInvoice } from '../../src/server/books/master/invoices.js';
import { originalSheets } from '../../src/server/books/master/original.js';
import { sheetDate, SheetsClient } from '../../src/server/books/sheets.js';
import { depositIncomeInput } from '../../src/server/books/statements/line-writes.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { accountTitle } from '../../src/shared/books.js';
import { seedState, T0 } from '../helpers.js';
import { addRows, idOf, W } from './books-ledger-shapes.js';
import { blankFile, FakeGoogle, fakeKey, SERVICE_ACCOUNT, typeInto } from './books-master-google.js';
import { parseFormula, refsOf, SheetCalc } from './books-sheet-calc.js';

// 会計帳簿（控え） (2026-12-25): the workbook people keep the books in while the app is down. Its formulas are worked out
// here (books-sheet-calc.ts): with nothing on 「記帳」 it says what the original says, and an entry comes to what the app
// says once the same is booked there. Synthetic data only.

vi.setConfig({ testTimeout: 60_000 });

const ID = 'synthetic_spreadsheet_id_0000000002';
const key = fakeKey();
let dir: string;
let books: BooksStore;
let close: () => void;
let google: FakeGoogle;
let writer: MasterWriter;
let invoices: WaitingInvoice[];
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-backup-'));
  const demo = openDemoBooks(path.join(dir, 'demo'), (await seedState()).users, T0, { bookVersion: '2' })!;
  books = demo.ledger;
  close = () => [demo.contacts, demo.organizations, demo.payments, demo.ledger].forEach((s) => s.close());
  google = new FakeGoogle();
  google.files.set(ID, blankFile());
  writer = new MasterWriter(new SheetsClient(key, google.fetch));
  invoices = [];
});
afterEach(() => {
  close();
  rmSync(dir, { recursive: true, force: true });
});

type Title = (typeof BACKUP_TITLES)[number];
const build = (fiscalYear: number, today: string) => backupSheets(books, { fiscalYear, today, invoices, originalUrl: 'https://docs.google.com/spreadsheets/d/synthetic/edit' });
const write = async (fiscalYear: number, today: string) => {
  await writer.write(ID, `backup:${fiscalYear}`, build(fiscalYear, today)!, '2026/12/25 14:05');
  expect(google.refusals).toEqual([]);
};
const file = () => google.files.get(ID)!;
/** The sheets as people see them. */
const seen = () => {
  const calc = new SheetCalc(file());
  const rows = (title: Title) => calc.rows(title);
  return { rows, find: (title: Title, text: unknown, column = 0) => rows(title).find((r) => r[column] === text), check: (n: number) => rows('記帳')[ENTRY_FIRST + n - 2]?.[12] ?? null };
};

interface Entry {
  date?: string | number;
  way?: string;
  money?: string;
  category?: string;
  yen?: string | number;
  memo?: string;
  who?: string;
  number?: string;
  accrual?: string | number;
  writer?: string;
}
/** Types an entry on its line (from 1), as a person does. */
function type(line: number, e: Entry) {
  const row = ENTRY_FIRST + line - 1;
  const day = (d: string | number | undefined) => (typeof d === 'string' ? sheetDate(d) : d);
  const cells = [day(e.date), e.way, e.money, e.category, e.yen, 'memo' in e ? e.memo : `合成の記帳 ${line}`, e.who, e.number, day(e.accrual), '有', 'writer' in e ? e.writer : '合成 花子'];
  cells.forEach((v, i) => {
    if (v !== undefined) expect(typeInto(file(), '記帳', row, i + 2, v)).toBe(true);
  });
}
const BANK = '普通預金';
const CASH = '現金';

/** Of the evaluated sheets: every amount by its name, without the ones of nothing. */
const amounts = (rows: (string | number | boolean | null)[][], name: number, yen: number) => {
  const out: Record<string, number> = {};
  for (const r of rows) if (typeof r[name] === 'string' && typeof r[yen] === 'number' && r[yen] !== 0) out[r[name]] = (out[r[name]] ?? 0) + (r[yen] as number);
  return out;
};
const plain = (s: MasterSheet) => s.rows.map((r) => r.cells.map((c) => (typeof c === 'object' ? null : c)));

/** What the two workbooks must agree on, whatever the way there: 収支, 貸借, every account's balance. */
const figuresOf = (s: ReturnType<typeof seen>) => ({
  income: amounts(s.rows('収支計算書'), 0, 2),
  assets: amounts(s.rows('貸借対照表').slice(2), 0, 1),
  debts: amounts(s.rows('貸借対照表').slice(2), 2, 3),
  accounts: amounts(s.rows('勘定科目表').slice(2), 0, 5),
});
const evenOf = (s: ReturnType<typeof seen>) => {
  const [, assets, , net] = s.rows('貸借対照表').at(-1)!;
  expect(assets).toBe(net);
  const trial = s.rows('合計残高試算表').at(-1)!;
  expect(trial[1]).toBe(trial[3]);
  expect(trial[0]).toBe(trial[4]);
  expect(s.find('はじめに', '借方と貸方')![1]).toBe('一致しています');
};

const DAYS: [number, string][] = [
  [2026, '2026-01-01'],
  [2026, '2026-05-15'],
  [2026, '2026-07-10'],
  [2026, '2026-10-01'],
  [2026, '2026-12-25'],
  [2026, '2027-02-10'],
  [2027, '2027-01-01'],
  [2027, '2027-01-10'],
  [2027, '2027-02-10'],
];

describe('会計帳簿（控え） with nothing on 「記帳」 says what the original says', () => {
  for (const [year, today] of DAYS) {
    it(`${year}年度, written on ${today}`, async () => {
      addRows(books);
      const original = new Map(originalSheets(books, { fiscalYear: year, today, nameOf: () => '合成' })!.map((s) => [s.title, plain(s)]));
      await write(year, today);
      const s = seen();
      evenOf(s);
      const income = original.get('収支計算書')!;
      expect(amounts(s.rows('収支計算書'), 0, 2)).toEqual(amounts(income, 0, 2));
      expect(amounts(s.rows('収支計算書'), 0, 1)).toEqual(amounts(income, 0, 1));
      const balance = original.get('貸借対照表')!;
      expect(amounts(s.rows('貸借対照表'), 0, 1)).toEqual(amounts(balance, 0, 1));
      expect(amounts(s.rows('貸借対照表'), 2, 3)).toEqual(amounts(balance, 2, 3));
      const trial = original.get('合計残高試算表')!;
      for (const c of [0, 1, 3, 4]) expect(amounts(s.rows('合計残高試算表'), 2, c)).toEqual(amounts(trial, 2, c));
      // 仕訳帳, line by line (the last of the original is its sum).
      const journals = s.rows('仕訳帳').slice(2).filter((r) => r[8] === 'システム');
      expect(journals.map((r) => r.slice(2, 6))).toEqual(original.get('仕訳帳')!.slice(0, -1).map((r) => r.slice(2, 6)));
      expect(s.rows('未収・未払帳').find((r) => r[4] === '未収の残高の合計')![9]).toBe(original.get('未収・未払帳')!.find((r) => r[4] === '未収の残高の合計')![8]);
      expect(s.rows('未収・未払帳').find((r) => r[4] === '未払の残高の合計')![9]).toBe(original.get('未収・未払帳')!.find((r) => r[4] === '未払の残高の合計')![8]);
      // No formula ends in an error anywhere.
      for (const t of BACKUP_TITLES) expect(s.rows(t).flat().filter((v) => typeof v === 'string' && v.startsWith('#')), t).toEqual([]);
    });
  }

  it('has the sheets in order, one of them hidden, and nothing before the first day of the year', async () => {
    await write(2026, '2026-12-25');
    expect(file().sheets.map((s) => s.title)).toEqual([...BACKUP_TITLES, 'シート1']);
    expect(file().sheets.filter((s) => s.hidden).map((s) => s.title)).toEqual(['リスト']);
    expect(build(2027, '2026-12-31')).toBeNull();
  });

  it('is whole for a year with no rows at all', async () => {
    await write(2030, '2030-01-01');
    type(1, { date: '2030-01-01', way: '入金', money: CASH, category: '雑収入', yen: 500 });
    const s = seen();
    expect(s.check(1)).toBe('OK');
    evenOf(s);
    expect(s.find('収支計算書', '収入合計')![2]).toBe(500);
  });

  it('shows the ledger of whatever account is chosen, the same as the original has it', async () => {
    addRows(books);
    const rows = plain(originalSheets(books, { fiscalYear: 2026, today: '2026-12-25', nameOf: () => '合成' })!.find((s) => s.title === '総勘定元帳')!);
    await write(2026, '2026-12-25');
    const titles = seen().rows('勘定科目表').slice(2).map((r) => String(r[0]));
    let compared = 0;
    for (const title of titles) {
      expect(typeInto(file(), '元帳・出納帳', 2, 2, title)).toBe(true);
      const s = seen();
      const shown = s.rows('元帳・出納帳').slice(4).filter((r) => r[8]);
      const entries = s.rows('仕訳帳').slice(2).filter((r) => r[8] && (r[2] === title || r[4] === title));
      expect(shown.map((r) => [r[0], r[1], (r[5] as number) ?? null, (r[6] as number) ?? null])).toEqual(entries.map((r) => [r[0], r[1], r[2] === title ? r[3] : null, r[4] === title ? r[5] : null]));
      const balance = s.find('勘定科目表', title)![5];
      expect((shown.at(-1) ?? s.rows('元帳・出納帳')[3]!)[7]).toBe(balance);
      expect(s.rows('元帳・出納帳')[1]![7]).toBe(balance);
      compared += shown.length;
    }
    expect(compared).toBe(rows.filter((r) => r[3]).length);
  });
});

describe('会計帳簿（控え）: an entry comes to what the app says of the same', () => {
  /** The backup written on 12/25 with the entries on it, and the app's figures at the end of the year once it has them. */
  async function same(entries: Entry[], book: () => void) {
    await write(2026, '2026-12-25');
    entries.forEach((e, i) => type(i + 1, e));
    const typed = seen();
    expect(entries.map((_, i) => typed.check(i + 1))).toEqual(entries.map(() => 'OK'));
    evenOf(typed);
    book();
    google.files.set(ID, blankFile());
    invoices = [];
    await write(2026, '2026-12-31');
    const booked = seen();
    evenOf(booked);
    expect(figuresOf(typed)).toEqual(figuresOf(booked));
    return { typed, booked };
  }
  const tx = (kind: 'income' | 'expense' | 'move', date: string, accrualDate: string, amountYen: number, account: string, other: string) =>
    createTx(
      LedgerStore.of(books),
      { kind, date, accrualDate, amountYen, accountId: idOf(books, account), toAccountId: kind === 'move' ? idOf(books, other) : null, categoryId: kind === 'move' ? null : idOf(books, other), toCategoryId: null, counterparty: '', memo: '合成', department: '', source: 'manual', sourceRef: null },
      { ...W, by: 'manual' },
    );
  const item = (kind: 'payable' | 'receivable', accrualDate: string, amountYen: number, category: string, ref: string, owner: 'migration' | 'claim' = 'migration') =>
    openItem(LedgerStore.of(books), { kind, owner, ownerRef: ref, accrualDate, dueDate: null, amountYen, categoryId: idOf(books, category), counterparty: '合成', memo: '合成', department: '' }, W);
  const settle = (id: string, date: string, account: string, amountYen: number, by: 'manual' | 'claim' = 'manual') => {
    const ledger = LedgerStore.of(books);
    settleItems(ledger, [{ itemId: id, expectedVersion: ledger.item(id)!.version, amountYen }], { date, accountId: idOf(books, account) }, { ...W, by });
  };

  it('nothing of the demo happens between the two days that are compared', async () => {
    addRows(books);
    await same([], () => undefined);
  });

  it('income, a cost, money given back, and a move between accounts', async () => {
    addRows(books);
    const { typed } = await same(
      [
        { date: '2026-12-26', way: '出金', money: CASH, category: '消耗品費', yen: 1_100 },
        { date: '2026-12-26', way: '入金', money: BANK, category: '協賛金', yen: 50_000 },
        { date: '2026-12-27', way: '入金', money: CASH, category: '消耗品費', yen: 300 },
        { date: '2026-12-27', way: '振替', money: BANK, category: CASH, yen: 20_000 },
        { date: '2026-12-28', way: '出金', money: CASH, category: '預り金', yen: 500 },
      ],
      () => {
        tx('expense', '2026-12-26', '2026-12-26', 1_100, CASH, '消耗品費');
        tx('income', '2026-12-26', '2026-12-26', 50_000, BANK, '協賛金');
        tx('income', '2026-12-27', '2026-12-27', 300, CASH, '消耗品費');
        tx('move', '2026-12-27', '2026-12-27', 20_000, BANK, CASH);
        tx('expense', '2026-12-28', '2026-12-28', 500, CASH, '預り金');
      },
    );
    // The journals, as an ordinary book has them.
    const of = (n: string) => typed.find('仕訳帳', n, 1)!;
    expect(of('H-001').slice(2, 6)).toEqual(['消耗品費', 1_100, CASH, 1_100]);
    expect(of('H-002').slice(2, 6)).toEqual([BANK, 50_000, '協賛金', 50_000]);
    expect(of('H-004').slice(2, 6)).toEqual([CASH, 20_000, BANK, 20_000]);
    expect(of('H-001')[8]).toBe('控え');
    expect(typed.find('はじめに', '集計に入っている控えの記帳')![1]).toBe('5 件');
  });

  it('a cost of the year before, one of the next, and money taken in before it arises', async () => {
    addRows(books);
    await same(
      [
        { date: '2026-12-26', way: '出金', money: BANK, category: '会議費', yen: 4_000, accrual: '2025-12-20' },
        { date: '2026-12-26', way: '出金', money: BANK, category: '会議費', yen: 5_000, accrual: '2027-01-10' },
        { date: '2026-12-26', way: '入金', money: BANK, category: '出展料', yen: 30_000, accrual: '2027-02-01' },
        { date: '2026-12-26', way: '出金', money: BANK, category: '賃借料', yen: 600, accrual: '2026-11-30' },
      ],
      () => {
        tx('expense', '2026-12-26', '2025-12-20', 4_000, BANK, '会議費');
        tx('expense', '2026-12-26', '2027-01-10', 5_000, BANK, '会議費');
        tx('income', '2026-12-26', '2027-02-01', 30_000, BANK, '出展料');
        tx('expense', '2026-12-26', '2026-11-30', 600, BANK, '賃借料');
      },
    );
  });

  it('what is owed is paid under its number: whole, in parts, from any account, no 科目 needed', async () => {
    addRows(books);
    const debt = item('payable', '2026-12-10', 9_000, '雑費', 'J-000501');
    const credit = item('receivable', '2026-12-11', 40_000, '協賛金', 'J-000502');
    const coming = item('payable', '2026-12-29', 2_500, '通信費', 'J-000503');
    await same(
      [
        { date: '2026-12-26', way: '出金', money: BANK, yen: 4_000, number: 'J-000501' },
        { date: '2026-12-27', way: '出金', money: CASH, yen: 5_000, number: 'J-000501' },
        { date: '2026-12-27', way: '入金', money: BANK, yen: 15_000, number: 'J-000502' },
        { date: '2026-12-28', way: '出金', money: CASH, yen: 2_500, number: 'J-000503' },
      ],
      () => {
        settle(debt.id, '2026-12-26', BANK, 4_000);
        settle(debt.id, '2026-12-27', CASH, 5_000);
        settle(credit.id, '2026-12-27', BANK, 15_000);
        settle(coming.id, '2026-12-28', CASH, 2_500);
      },
    );
  });

  it('a member is paid back under the number of the claim: off what the committee owes, on no other line', async () => {
    addRows(books);
    const claim = (n: number, amountYen: number) =>
      openItem(LedgerStore.of(books), { kind: 'payable', owner: 'claim', ownerRef: `cl-synthetic-1${n}`, accrualDate: '2026-12-15', dueDate: null, amountYen, categoryId: idOf(books, '消耗品費'), counterparty: '合成の委員', memo: '合成の立替', department: '' }, W);
    const [whole, part] = [claim(1, 3_300), claim(2, 8_000)];
    await write(2026, '2026-12-25');
    const [first, second] = [3_300, 8_000].map((yen) => String(seen().rows('未収・未払帳').find((r) => r[6] === yen)![2]));
    const owes = (s: ReturnType<typeof seen>) => amounts(s.rows('貸借対照表').slice(2), 2, 3)['未払金']!;
    const before = owes(seen());
    google.files.set(ID, blankFile());
    const { typed } = await same(
      [
        { date: '2026-12-26', way: '出金', money: CASH, yen: 3_300, number: first },
        { date: '2026-12-26', way: '出金', money: BANK, yen: 5_000, number: second },
      ],
      () => {
        settle(whole!.id, '2026-12-26', CASH, 3_300, 'claim');
        settle(part!.id, '2026-12-26', BANK, 5_000, 'claim');
      },
    );
    expect(typed.find('仕訳帳', 'H-001', 1)!.slice(2, 6)).toEqual(['立替金', 3_300, CASH, 3_300]);
    expect(amounts(typed.rows('貸借対照表').slice(2), 0, 1)['立替金']).toBeUndefined();
    expect(owes(typed)).toBe(before - 8_300);
  });

  it('a payment put in for a day to come, made meanwhile; an invoice, under its 科目 or another', async () => {
    addRows(books);
    const ledger = LedgerStore.of(books);
    const planned = tx('expense', '2027-01-20', '2026-12-28', 7_700, BANK, '荷造運賃');
    const waiting = tx('expense', '2027-01-20', '2026-12-01', 1_700, BANK, '荷造運賃');
    const invoice = (n: number, categoryId: string | null): WaitingInvoice => ({ id: `inv-${n}`, number: `2026-SK-00${n}`, orgName: '合成物産', memo: '合成の請求', issuedOn: '2026-12-01', dueOn: '2026-12-31', amountYen: 30_000, paidYen: 0, categoryId });
    invoices = [invoice(1, idOf(books, '出展料')), invoice(2, idOf(books, '出展料')), invoice(3, null)];
    const { typed } = await same(
      [
        { date: '2026-12-27', way: '出金', money: BANK, yen: 7_700, number: planned.number },
        { date: '2026-12-27', way: '出金', money: CASH, yen: 1_700, number: waiting.number },
        { date: '2026-12-27', way: '入金', money: BANK, yen: 30_000, number: '2026-SK-001' },
        { date: '2026-12-27', way: '入金', money: BANK, yen: 10_000, number: '2026-SK-002', category: '協賛金' },
        { date: '2026-12-27', way: '入金', money: CASH, yen: 5_000, number: '2026-SK-003', category: '雑収入' },
      ],
      () => {
        for (const [t, account] of [[planned, BANK], [waiting, CASH]] as const) updateTx(ledger, t.id, t.version, { ...t, date: '2026-12-27', accountId: idOf(books, account) }, '控えの記帳（合成）', { ...W, by: 'manual' });
        const deposit = (n: number, account: string, category: string, yen: number) => {
          const input = depositIncomeInput({ date: '2026-12-27', accountId: idOf(books, account) }, { depositId: `dep-${n}`, amountYen: yen, invoiceNumber: `2026-SK-00${n}`, orgName: '合成物産' } as never, idOf(books, category), yen);
          createTx(ledger, input, { ...W, by: input.source as 'payments' });
        };
        deposit(1, BANK, '出展料', 30_000);
        deposit(2, BANK, '協賛金', 10_000);
        deposit(3, CASH, '雑収入', 5_000);
      },
    );
    // What is left of each is on 未収・未払帳, the paid part in the column of the entries.
    const line = (n: string) => typed.find('未収・未払帳', n, 2)!;
    expect(line('2026-SK-002').slice(6, 10)).toEqual([30_000, null, 10_000, 20_000]);
    expect(line(waiting.number).slice(6, 10)).toEqual([1_700, null, 1_700, 0]);
  });

  it('forty entries of every kind at once, in the order they were written', async () => {
    addRows(books);
    // A small fixed sequence of numbers: the same entries each time.
    let seed = 20_261_225;
    const next = (n: number) => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed % n;
    };
    const owed = Array.from({ length: 6 }, (_, i) => item(i % 2 ? 'receivable' : 'payable', `2026-12-1${i}`, 10_000, i % 2 ? '協賛金' : '雑費', `J-00060${i}`, i === 4 ? 'claim' : 'migration'));
    await write(2026, '2026-12-25');
    const numbers = owed.map((o) => (o.owner === 'claim' ? String(seen().rows('未収・未払帳').find((r) => r[1] === sheetDate(o.accrualDate) && r[6] === 10_000)![2]) : o.ownerRef));
    expect(numbers[4]).toMatch(/^未払-[0-9A-F]{6}$/);
    google.files.set(ID, blankFile());
    const left = owed.map(() => 10_000);
    const out: { entry: Entry; book: () => void }[] = [];
    while (out.length < 40) {
      const date = `2026-12-${26 + next(5)}`;
      const money = next(2) ? BANK : CASH;
      const yen = 1 + next(3_000);
      const shape = next(4);
      if (shape === 0) out.push({ entry: { date, way: '振替', money, category: money === BANK ? CASH : BANK, yen }, book: () => tx('move', date, date, yen, money, money === BANK ? CASH : BANK) });
      else if (shape === 1) {
        const k = next(owed.length);
        if (left[k]! < yen) continue;
        left[k]! -= yen;
        out.push({ entry: { date, way: k % 2 ? '入金' : '出金', money, yen, number: numbers[k]! }, book: () => settle(owed[k]!.id, date, money, yen, owed[k]!.owner === 'claim' ? 'claim' : 'manual') });
      } else {
        const income = shape === 2;
        const category = income ? ['協賛金', '出展料', '雑収入'][next(3)]! : ['消耗品費', '通信費', '雑費', '会議費'][next(4)]!;
        const accrual = ['2025-11-30', '2026-06-01', '2027-03-01', undefined][next(4)];
        out.push({ entry: { date, way: income ? '入金' : '出金', money, category, yen, ...(accrual ? { accrual } : {}) }, book: () => tx(income ? 'income' : 'expense', date, accrual ?? date, yen, money, category) });
      }
    }
    await same(out.map((o) => o.entry), () => out.forEach((o) => o.book()));
  });
});

describe('会計帳簿（控え）: 「確認」', () => {
  const good: Entry = { date: '2026-12-26', way: '出金', money: CASH, category: '消耗品費', yen: 100 };
  const set = (more: Entry): Entry => ({ ...good, ...more });

  it('says what is missing or wrong, and such an entry is in no sum', async () => {
    addRows(books);
    openItem(LedgerStore.of(books), { kind: 'payable', owner: 'migration', ownerRef: 'J-000501', accrualDate: '2026-12-10', dueDate: null, amountYen: 9_000, categoryId: idOf(books, '雑費'), counterparty: '合成', memo: '合成', department: '' }, W);
    invoices = [{ id: 'inv-9', number: '2026-SK-009', orgName: '合成', memo: '', issuedOn: null, dueOn: null, amountYen: 1_000, paidYen: 0, categoryId: null }];
    await write(2026, '2026-12-25');
    const before = figuresOf(seen());
    const cases: [Entry, string][] = [
      [set({ date: undefined }), '日付を書いてください'],
      [set({ way: undefined }), '入金・出金・振替を選んでください'],
      [set({ money: undefined }), '口座を選んでください'],
      [set({ money: '消耗品費' }), '口座を一覧から選んでください'],
      [set({ category: 'どこにもない科目' }), '科目を一覧から選んでください'],
      [set({ yen: undefined }), '金額を 1 以上の整数で書いてください'],
      [set({ yen: -5 }), '金額を 1 以上の整数で書いてください'],
      [set({ yen: 1.5 }), '金額を 1 以上の整数で書いてください'],
      [set({ yen: '百円' }), '金額を 1 以上の整数で書いてください'],
      [set({ way: '振替', category: undefined }), '移した先の口座を選んでください'],
      [set({ way: '振替' }), '移した先の口座を選んでください'],
      [set({ way: '振替', category: CASH }), '移した先が同じ口座です'],
      [set({ way: '振替', category: BANK, number: 'J-000501' }), '振替に番号は付けません'],
      [set({ category: BANK }), '口座どうしの移動は「振替」です'],
      [set({ number: 'J-999999' }), 'この番号は「未収・未払帳」に残っていません'],
      [set({ category: undefined }), '科目か番号を選んでください'],
      [set({ number: 'J-000501', way: '入金' }), '番号と入金・出金が合いません'],
      [set({ number: 'J-000501', yen: 9_001 }), '番号の残高より多い金額です'],
      [set({ number: '2026-SK-009', way: '入金', category: undefined }), '科目を選んでください'],
      [set({ accrual: '先月' }), '発生日を日付で書いてください'],
      [set({ category: '預り金', accrual: '2027-01-10' }), '預り金・仮受金・仮払金に発生日は付けません'],
      [set({ memo: undefined }), '摘要と書いた人を書いてください'],
      [set({ writer: undefined }), '摘要と書いた人を書いてください'],
    ];
    cases.forEach(([e], i) => type(i + 1, e));
    const s = seen();
    expect(cases.map((_, i) => s.check(i + 1))).toEqual(cases.map(([, words]) => words));
    expect(s.check(cases.length + 1)).toBeNull();
    expect(figuresOf(s)).toEqual(before);
    expect(s.find('はじめに', '確認が要る記帳（集計に入っていません）')![1]).toBe(`${cases.length} 件`);
    expect(s.find('はじめに', '集計に入っている控えの記帳')![1]).toBe('0 件');
  });

  it('refuses the entries that together pay more than is left, from the one that is too much', async () => {
    openItem(LedgerStore.of(books), { kind: 'payable', owner: 'migration', ownerRef: 'J-000501', accrualDate: '2026-12-10', dueDate: null, amountYen: 9_000, categoryId: idOf(books, '雑費'), counterparty: '合成', memo: '合成', department: '' }, W);
    await write(2026, '2026-12-25');
    [6_000, 4_000, 3_000, 1].forEach((yen, i) => type(i + 1, set({ category: undefined, number: 'J-000501', yen })));
    const s = seen();
    expect([1, 2, 3, 4].map((n) => s.check(n))).toEqual(['OK', '番号の残高より多い金額です', 'OK', '番号の残高より多い金額です']);
    expect(s.find('未収・未払帳', 'J-000501', 2)!.slice(8, 10)).toEqual([9_000, 0]);
  });

  it('takes the last line of 「記帳」 like the first, with empty lines between', async () => {
    await write(2026, '2026-12-25');
    type(ENTRY_ROWS, good);
    type(7, set({ yen: 40 }));
    const s = seen();
    expect(s.check(ENTRY_ROWS)).toBe('OK');
    expect(s.rows('仕訳帳').filter((r) => r[8] === '控え').map((r) => [r[1], r[3]])).toEqual([['H-007', 40], [`H-${ENTRY_ROWS}`, 100]]);
  });

  it('takes an entry the app has taken in out of the sums', async () => {
    await write(2026, '2026-12-25');
    type(1, good);
    const results = file().sheets.find((s) => s.title === '取り込み結果')!;
    results.cells[2]![0] = { stringValue: 'H-001' };
    const s = seen();
    expect(s.check(1)).toBe('取り込み済み');
    expect(s.rows('仕訳帳').some((r) => r[8] === '控え')).toBe(false);
  });

  it('finds an account whose name is a pattern or begins with a sign, and two of the same name apart', async () => {
    const account = (name: string, sub = '') => books.createAccount({ name, sub, kind: 'expense', group: '合成', money: false, label: '', taxClass: '対象外', active: true }, 'u-editor-c', W.now).id;
    account('消耗*');
    account('>100円の品');
    account('=合成');
    account('消耗品費', '学内');
    account(accountTitle({ name: '消耗品費', sub: '学内', label: '', money: false }));
    await write(2026, '2026-12-25');
    const titles = seen().rows('勘定科目表').slice(2).map((r) => r[0]);
    expect(new Set(titles).size).toBe(titles.length);
    const twin = accountTitle({ name: '消耗品費', sub: '学内', label: '', money: false });
    expect(titles).toContain(`${twin}（2）`);
    ['消耗*', '>100円の品', '=合成', twin, `${twin}（2）`].forEach((category, i) => type(i + 1, set({ category, yen: 10 ** i })));
    const s = seen();
    const moved = (t: string) => {
      const r = s.find('勘定科目表', t)!;
      return [r[8], r[9]];
    };
    expect(moved('消耗*')).toEqual([1, 0]);
    expect(moved('>100円の品')).toEqual([10, 0]);
    expect(moved('=合成')).toEqual([100, 0]);
    expect(moved(twin)).toEqual([1_000, 0]);
    expect(moved(`${twin}（2）`)).toEqual([10_000, 0]);
    expect(moved('消耗品費')).toEqual([0, 0]);
    evenOf(s);
  });
});

describe('会計帳簿（控え）: what people wrote is theirs', () => {
  const cellsOfPeople = () => file().sheets.find((s) => s.title === '記帳')!.cells.slice(ENTRY_FIRST - 1, ENTRY_LAST).map((r) => r.slice(1, 12));

  it('lets people write on 「記帳」 from 日付 to 書いた人 and choose the ledger\'s account, and nowhere else', async () => {
    await write(2026, '2026-12-25');
    for (const s of file().sheets.filter((x) => x.title !== 'シート1')) {
      expect(s.protections, s.title).toEqual([expect.objectContaining({ description: MASTER_PROTECTION_NOTE, warningOnly: false, editors: { users: [SERVICE_ACCOUNT] } })]);
      const open: string[] = [];
      for (let r = 1; r <= Math.min(s.rowCount, 520); r += 1) for (let c = 1; c <= s.columnCount; c += 1) if (typeInto(file(), s.title, r, c, null)) open.push(`${r},${c}`);
      if (s.title === '記帳') expect([open.length, open[0], open.at(-1)]).toEqual([ENTRY_ROWS * 11, `${ENTRY_FIRST},2`, `${ENTRY_LAST},12`]);
      else expect(open, s.title).toEqual(s.title === '元帳・出納帳' ? ['2,2'] : []);
    }
  });

  it('is named by no formula but as a whole column: a cell that is cut and pasted takes the references to it along', async () => {
    await write(2026, '2026-12-25');
    let named = 0;
    for (const s of file().sheets) {
      const formulas = new Set(s.cells.flat().flatMap((c) => (c?.formulaValue === undefined ? [] : [c.formulaValue])));
      for (const f of formulas) {
        for (const r of refsOf(parseFormula(f))) {
          if ((r.sheet ?? s.title) !== '記帳' || r.c1 < 2 || r.c0 > 12) continue;
          named += 1;
          expect(r.r0, f).toBeNull();
        }
      }
    }
    expect(named).toBe(22);
  });

  it('is still there after ten writes, with the books changed in between, and the choice of the ledger too', async () => {
    await write(2026, '2026-12-25');
    type(1, { date: '2026-12-26', way: '出金', money: CASH, category: '消耗品費', yen: 100 });
    type(3, { date: '2026-12-27', way: '出金', memo: '=書きかけ' });
    typeInto(file(), '元帳・出納帳', 2, 2, CASH);
    // A line people added below the last one of ours, and a colour they gave a cell.
    const sheet = () => file().sheets.find((s) => s.title === '記帳')!;
    sheet().rowCount = ENTRY_LAST + 5;
    sheet().cells[ENTRY_LAST + 2] = [null, { stringValue: '下に書いたメモ' }];
    sheet().painted.set(`${ENTRY_FIRST - 1},1`, 'people');
    const before = structuredClone(cellsOfPeople());
    for (let i = 0; i < 10; i += 1) {
      if (i === 4) addRows(books);
      await write(2026, i < 6 ? '2026-12-25' : '2026-12-30');
    }
    expect(cellsOfPeople()).toEqual(before);
    expect(sheet().cells[ENTRY_LAST + 2]![1]).toEqual({ stringValue: '下に書いたメモ' });
    expect(sheet().painted.get(`${ENTRY_FIRST - 1},1`)).toBe('people');
    expect(sheet().rules).toHaveLength((build(2026, '2026-12-25')!.find((s) => s.title === '記帳') as { highlights: unknown[] }).highlights.length);
    const s = seen();
    expect(s.rows('元帳・出納帳')[1]![1]).toBe(CASH);
    expect(s.check(1)).toBe('OK');
    evenOf(s);
  });

  it('leaves everything as it was when a write does not go through', async () => {
    await write(2026, '2026-12-25');
    type(1, { date: '2026-12-26', way: '出金', money: CASH, category: '消耗品費', yen: 100 });
    const before = structuredClone(file());
    google.failNext.push(500, 'drop');
    for (let i = 0; i < 2; i += 1) await expect(writer.write(ID, 'backup:2026', build(2026, '2026-12-25')!, '2026/12/26 09:00')).rejects.toThrow();
    expect(file()).toEqual(before);
  });

  it('never goes into the original, nor the original into it', async () => {
    await write(2026, '2026-12-25');
    await expect(writer.write(ID, 'original:2026', originalSheets(books, { fiscalYear: 2026, today: '2026-12-25', nameOf: () => '合成' })!, 'x')).rejects.toMatchObject({ failure: 'other_file' });
  });

  it('sends the words of the books as words, and only its own formulas as formulas', async () => {
    createTx(LedgerStore.of(books), { kind: 'expense', date: '2026-12-20', accrualDate: '2026-12-20', amountYen: 1, accountId: idOf(books, CASH), toAccountId: null, categoryId: idOf(books, '雑費'), toCategoryId: null, counterparty: '=IMPORTRANGE("x","y")', memo: '=1+1', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
    await write(2026, '2026-12-25');
    const row = seen().rows('仕訳帳').find((r) => r[6] === '=1+1')!;
    expect(row[7]).toBe('=IMPORTRANGE("x","y")');
    expect(JSON.stringify(google.posts)).not.toContain('"formulaValue":"=1+1"');
    expect(JSON.stringify(google.posts)).not.toContain('"formulaValue":"=IMPORTRANGE');
  });
});
