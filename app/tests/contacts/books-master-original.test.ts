import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claimsStore } from '../../src/server/books/claims/store.js';
import { balanceSheet, budgetStatus, cashbook, createTx, doubleEntries, LedgerStore, moneyBalances, openItem, setOpening, surplus, updateTx, voidItem, yearCheck } from '../../src/server/books/ledger/index.js';
import type { MasterSheet } from '../../src/server/books/master/grid.js';
import { ORIGINAL_TITLES, originalSheets } from '../../src/server/books/master/original.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { bridgeSource } from '../../src/server/books/yayoi-ledger/bridge-source.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0 } from '../helpers.js';
import { addRows, idOf, W } from './books-ledger-shapes.js';

// 会計帳簿（原本） (2026-12-25): the sheets of a fiscal year must say what the app's own reports say on the same day —
// 収支, 貸借対照表, 出納帳, 仕訳帳 — whatever the shape of the rows and whatever the day. Synthetic data only.

let dir: string;
let books: BooksStore;
let close: () => void;
beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-master-'));
  const demo = openDemoBooks(path.join(dir, 'demo'), (await seedState()).users, T0, { bookVersion: '2' })!;
  books = demo.ledger;
  close = () => [demo.contacts, demo.organizations, demo.payments, demo.ledger].forEach((s) => s.close());
});
afterEach(() => {
  close();
  rmSync(dir, { recursive: true, force: true });
});

const build = (fiscalYear: number, today: string) => originalSheets(books, { fiscalYear, today, nameOf: (id) => `名前:${id}` });
const sheetsOf = (fiscalYear: number, today: string) => {
  const sheets = build(fiscalYear, today)!;
  const by = new Map(sheets.map((s) => [s.title, s]));
  return (title: (typeof ORIGINAL_TITLES)[number]) => by.get(title)!;
};
const cellsOf = (s: MasterSheet) => s.rows.map((r) => r.cells);
/** The value in a column of the first row that has this text in another. */
const at = (s: MasterSheet, text: string, column: number, inColumn = 0) => {
  const row = cellsOf(s).find((c) => c[inColumn] === text);
  if (!row) throw new Error(`no row ${text} in ${s.title}`);
  return row[column];
};
const last = (s: MasterSheet) => s.rows.at(-1)!.cells;

const DAYS: [number, string][] = [
  [2026, '2026-01-01'],
  [2026, '2026-04-01'],
  [2026, '2026-05-15'],
  [2026, '2026-06-10'],
  [2026, '2026-07-10'],
  [2026, '2026-10-01'],
  [2026, '2026-11-15'],
  [2026, '2026-12-25'],
  [2026, '2027-02-10'],
  [2027, '2027-01-01'],
  [2027, '2027-01-10'],
  [2027, '2027-02-10'],
  [2027, '2028-03-01'],
];

describe('会計帳簿（原本） says what the reports say on the same day', () => {
  for (const [year, today] of DAYS) {
    it(`${year}年度, written on ${today}`, () => {
      addRows(books);
      const ledger = LedgerStore.of(books);
      const asOf = today > `${year}-12-31` ? `${year}-12-31` : today;
      const from = `${year}-01-01`;
      const sheet = sheetsOf(year, today);

      // 収支計算書: 残高と予算's rows and the surplus of the days up to it.
      const s = surplus(ledger, year, { through: asOf });
      const income = sheet('収支計算書');
      expect(at(income, '収入合計', 2)).toBe(s.incomeYen);
      expect(at(income, '支出合計', 2)).toBe(s.expenseYen);
      expect(at(income, '当期収支差額（収入合計−支出合計）', 2)).toBe(s.surplusYen);
      const budget = budgetStatus(ledger, year, { through: asOf });
      expect(cellsOf(income).filter((c) => String(c[0]).startsWith('　')).map((c) => [c[0], c[1], c[2]])).toEqual(budget.map((b) => [`\u3000${b.accountName}`, b.budgetYen, b.actualYen]));

      // 貸借対照表.
      const b = balanceSheet(ledger, asOf);
      const balance = sheet('貸借対照表');
      expect(last(balance)).toEqual(['資産合計', b.assetsYen, '負債・正味財産合計', b.assetsYen]);
      expect(at(balance, '負債合計', 3, 2)).toBe(b.liabilitiesYen);
      expect(at(balance, '正味財産合計', 3, 2)).toBe(b.netYen);
      expect(at(income, '次期繰越正味財産', 2)).toBe(b.netYen);

      // 出納帳: every account, row by row, and the balance after each.
      const bankRows = cellsOf(sheet('預金出納帳'));
      const cashRows = cellsOf(sheet('現金出納帳'));
      for (const m of moneyBalances(ledger, asOf)) {
        const book = cashbook(ledger, m.accountId, from, asOf);
        const rows = m.title === '現金' ? cashRows : bankRows.filter((c) => c[0] === m.title).map((c) => c.slice(1));
        if (book.rows.length === 0 && book.openingYen === 0) continue;
        expect(rows.filter((c) => c[1]).map((c) => [c[0], c[1], ((c[5] as number) ?? 0) - ((c[6] as number) ?? 0), c[7]])).toEqual(book.rows.map((r) => [r.tx.date, r.tx.number, r.changeYen, r.balanceYen]));
        expect(rows[0]![7]).toBe(book.openingYen);
        expect(rows.at(-1)![7]).toBe(book.closingYen);
        expect(book.closingYen).toBe(m.balanceYen);
      }

      // 仕訳帳: the app's own 仕訳帳, both sides the same.
      const entries = doubleEntries(ledger, bridgeSource(books)).filter((e) => from <= e.date && e.date <= asOf);
      const journal = sheet('仕訳帳');
      expect(journal.rows).toHaveLength(entries.length + 1);
      expect(last(journal)).toEqual([null, null, '合計', entries.reduce((n, e) => n + e.amountYen, 0), '合計', entries.reduce((n, e) => n + e.amountYen, 0)]);

      // 総勘定元帳 has each journal twice; 合計残高試算表 is even on both of its pairs.
      expect(cellsOf(sheet('総勘定元帳')).filter((c) => c[3]).length).toBe(entries.length * 2);
      const trial = last(sheet('合計残高試算表'));
      expect(trial[1]).toBe(trial[3]);
      expect(trial[0]).toBe(trial[4]);

      // 未収・未払帳: what is left, as 貸借対照表 counts it.
      const owed = sheet('未収・未払帳');
      expect(at(owed, '未収の残高の合計', 8, 4)).toBe(b.receivableYen);
      expect(at(owed, '未払の残高の合計', 8, 4)).toBe(b.payableYen);

      // The cover found nothing that differs, and lists every sheet.
      const cover = sheet('表紙');
      expect(yearCheck(ledger, year, asOf).unexplainedYen).toBe(0);
      expect(cellsOf(cover)).toContainEqual(['すべて一致しています', 0]);
      expect(at(cover, '現金・預金の残高', 1)).toBe(b.moneyYen);
      expect(cellsOf(cover).flatMap((c) => (c[0] !== null && typeof c[0] === 'object' && 'link' in c[0] ? [c[0].link] : []))).toEqual(ORIGINAL_TITLES.slice(1));
    });
  }

  it('has the sheets in order, and nothing before the first day of the year', () => {
    expect(build(2026, '2026-12-25')!.map((s) => s.title)).toEqual([...ORIGINAL_TITLES]);
    expect(build(2027, '2026-12-31')).toBeNull();
  });

  it('is whole for a year with no rows at all', () => {
    const sheet = sheetsOf(2030, '2030-01-01');
    expect(cellsOf(sheet('表紙'))).toContainEqual(['すべて一致しています', 0]);
    expect(cellsOf(sheet('訂正・取消の記録'))).toEqual([['記録はありません']]);
  });
});

describe('会計帳簿（原本）: what is written of a row', () => {
  it('has a payment put in for a day to come as owed, under its own number, until that day', () => {
    const ledger = LedgerStore.of(books);
    const t = createTx(ledger, { kind: 'expense', date: '2026-12-28', accrualDate: '2026-12-20', amountYen: 9_900, accountId: idOf(books, '普通預金'), toAccountId: null, categoryId: idOf(books, '会議費'), toCategoryId: null, counterparty: '合成会館', memo: '会場費', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
    const before = sheetsOf(2026, '2026-12-25');
    expect(cellsOf(before('未収・未払帳'))).toContainEqual(['未払', '2026-12-20', t.number, '合成会館', '会場費', '会議費', 9_900, null, 9_900, '2026-12-28']);
    expect(cellsOf(before('預金出納帳')).some((c) => c[2] === t.number)).toBe(false);
    const after = sheetsOf(2026, '2026-12-28');
    expect(cellsOf(after('未収・未払帳')).some((c) => c[2] === t.number)).toBe(false);
    expect(cellsOf(after('預金出納帳')).some((c) => c[2] === t.number)).toBe(true);
  });

  it('names a claim by its number, and no row by an id of the database', () => {
    addRows(books);
    const claim = claimsStore(books).createClaim({ spentOn: '2026-12-01', amountYen: 2_200, payee: '合成書店', purpose: '参考書', department: '', preapproval: '', accountId: null }, 2026, { id: 'u-editor-a', name: '合成の委員' }, 'synthetic-client-token-1', W.now);
    openItem(LedgerStore.of(books), { kind: 'payable', owner: 'claim', ownerRef: claim.id, accrualDate: '2026-12-01', dueDate: null, amountYen: 2_200, categoryId: idOf(books, '消耗品費'), counterparty: '合成の委員', memo: '参考書', department: '' }, W);
    const sheets = build(2026, '2026-12-25')!;
    const number = `TK-2026-${String(claim.seq).padStart(3, '0')}`;
    expect(cellsOf(sheets.find((s) => s.title === '未収・未払帳')!).some((c) => c[2] === number)).toBe(true);
    const texts = sheets.flatMap((s) => s.rows.flatMap((r) => r.cells.filter((c): c is string => typeof c === 'string')));
    expect(texts.filter((t) => /\b[a-z]{2}_[0-9a-f]{8,}|synthetic-(?:same|short|moved)/.test(t))).toEqual([]);
  });

  it('keeps the record of every correction and withdrawal, oldest first, also those of after the year', () => {
    const { wrong, late } = addRows(books);
    const ledger = LedgerStore.of(books);
    const item = openItem(ledger, { kind: 'payable', owner: 'migration', ownerRef: 'J-000077', accrualDate: '2026-12-02', dueDate: null, amountYen: 700, categoryId: idOf(books, '雑費'), counterparty: '合成', memo: '合成の未払', department: '' }, W);
    voidItem(ledger, item.id, item.version, '重複（合成）', W);
    updateTx(ledger, late.id, late.version, { ...late, amountYen: 8_900, memo: '合成の訂正' }, '金額の誤り（合成）', { actor: 'u-editor-c', now: '2027-01-20T03:04:00.000Z', by: 'manual' });
    const bank = idOf(books, '普通預金');
    setOpening(ledger, bank, '2026-01-01', 800_100, ledger.opening(bank)!.version, '通帳と合わせた（合成）', { actor: 'u-editor-c', now: '2027-01-21T00:00:00.000Z' });
    const rows = cellsOf(sheetsOf(2026, '2027-02-10')('訂正・取消の記録'));
    expect(rows).toContainEqual([expect.any(String), wrong.number, '取り消し', '2026-09-10　雑費　7,000円　合成の取引', '（取り消し）', '入力の誤り（合成）', '名前:u-editor-c']);
    expect(rows).toContainEqual([expect.any(String), 'J-000077', '取り消し', '2026-12-02　雑費　700円　合成の未払', '（取り消し）', '重複（合成）', '名前:u-editor-c']);
    expect(rows.at(-2)).toEqual(['2027/01/20 12:04', late.number, '訂正', '金額：8,800円\n摘要：合成の取引', '金額：8,900円\n摘要：合成の訂正', '金額の誤り（合成）', '名前:u-editor-c']);
    expect(rows.at(-1)).toEqual(['2027/01/21 09:00', '', '期首残高の訂正', '普通預金　2026-01-01　800,000円', '普通預金　2026-01-01　800,100円', '通帳と合わせた（合成）', '名前:u-editor-c']);
    expect(rows.some((c) => c[2] === '科目の訂正')).toBe(true);
    // Nothing of the year after.
    expect(cellsOf(sheetsOf(2027, '2027-02-10')('訂正・取消の記録'))).toEqual([['記録はありません']]);
  });
});
