import { createHash } from 'node:crypto';
import { ACCOUNT_KIND_LABELS, fiscalRange, normalSide } from '../../../shared/books.js';
import { isSuspenseAccount, ITEM_KIND_LABELS, type Item, type Tx } from '../../../shared/books-ledger.js';
import type { BridgeRole } from '../../../shared/books-yayoi.js';
import { balanceSheet, bridgeSide, budgetStatus, compareSides, doubleEntries, generalLedger, LedgerStore, onOwnSide, sideInfo, type EntrySide, type GeneralAccount, type GeneralLedger, type SideInfo } from '../ledger/index.js';
import type { AccountRow, BooksStore } from '../store.js';
import { bridgeSource } from '../yayoi-ledger/bridge-source.js';
import { resolveBridges } from '../yayoi-ledger/bridges.js';
import { ENTRY_FIRST, ENTRY_LAST, ENTRY_ROWS, type EntrySheet } from './entry.js';
import { ACCOUNT_WIDTH, bookAsOf, col, itemNumbers, monthDay, NET_START, owedByAccount, owedLines, owedName, slash, titleOf, wordsOfLine, type OwedLine } from './figures.js';
import type { BookSheet, MasterCell, MasterRow, MasterSheet } from './grid.js';
import type { WaitingInvoice } from './invoices.js';
import { INPUT, MISSING, QUIET } from './look.js';

// 会計帳簿（控え） of a fiscal year (2026-12-25): the workbook the committee keeps the books in while the app is down. People
// write on 「記帳」 alone (entry.ts); every other sheet is the app's figures at its last write plus what the entries
// that are OK come to, worked out by formulas in the spreadsheet itself, since the app is not there to count.
// - The app's part is the original's (figures.ts, ledger/read.ts, ledger/double-entry.ts) as plain values: with no
//   entry the two workbooks say the same.
// - An entry is one journal (仕訳帳, below the app's), and moves two accounts of 勘定科目表. The other sheets take an
//   account's movement from its row there, so an entry is in all of them or in none.
// - An entry counts in the year of its 発生日: one of the year goes to its 科目 (also when it arises later in the year);
//   one of a year before changes 前期繰越正味財産, one of a year to come is 前払・前受. So the year's 収支 is what the
//   app will count once the entries are taken in.
// - 消し込む番号 says what an entry pays: what is owed (its other side is then the account it waits on), an invoice of
//   入金確認 or a payment put in for a day to come. The sheet refuses more than is left, all entries together.
// - Accounts and numbers are compared as rows of a sheet, not as names, once they are found: a name with * or > in it
//   would be a pattern to SUMIF.
// The hidden sheet 「リスト」 has what can be chosen and, beside it, the steps between an entry and its journal.

export const BACKUP_TITLES = ['はじめに', '記帳', '収支計算書', '貸借対照表', '元帳・出納帳', '未収・未払帳', '仕訳帳', '合計残高試算表', '勘定科目表', '取り込み結果', 'リスト'] as const;

export interface BackupOptions {
  fiscalYear: number;
  /** Today in Japan. */
  today: string;
  invoices: readonly WaitingInvoice[];
  /** The year's original, when it has a file. */
  originalUrl: string | null;
  /** What was done with this file's entries (控えの取り込み), by 控え番号. */
  results?: readonly BackupResult[];
}

/** A line of 「取り込み結果」. */
export interface BackupResult {
  /** 控え番号 */
  number: string;
  /** 伝票番号, when there is one. */
  tx: string | null;
  at: string;
  text: string;
}

/** What 「記帳」 can be read back with. */
export interface BackupBook {
  sheets: BookSheet[];
  /** The accounts people choose from, under the names the sheet has them by. */
  accounts: ReadonlyMap<string, AccountRow>;
}

/** 「確認」 of an entry the app has taken in: no part of the sums any more. */
const TAKEN = '取り込み済み';
/** The first row of the table on every sheet but 「はじめに」 and 「元帳・出納帳」. */
const FIRST = 3;
const f = (formula: string): MasterCell => ({ f: `=${formula}` });
/** A block of one column of another sheet. */
const block = (sheet: string, column: string, first: number, last: number) => `'${sheet}'!$${column}$${first}:$${column}$${last}`;
const entries = (column: string) => block('記帳', column, ENTRY_FIRST, ENTRY_LAST);
/**
 * What people wrote in a column of 「記帳」 (B to L), as 「リスト」 repeats it in U to AE. Every other formula takes it from
 * there: a cell that is cut and pasted on 「記帳」 takes the references to it along, and only a whole column stays put.
 */
const WRITTEN = { B: 'U', C: 'V', D: 'W', E: 'X', F: 'Y', G: 'Z', H: 'AA', I: 'AB', J: 'AC', K: 'AD', L: 'AE' } as const;
type WrittenColumn = keyof typeof WRITTEN;
const FIRST_WRITTEN = 21;
/** The steps of the entries (「リスト」): the row of an entry is its row on 「記帳」. */
const steps = (column: string) => block('リスト', column, ENTRY_FIRST, ENTRY_LAST);
const day = (d: string) => `DATE(${Number(d.slice(0, 4))},${Number(d.slice(5, 7))},${Number(d.slice(8, 10))})`;

// ---- 勘定科目表: the accounts, each on a row of its own

interface ChartRow {
  row: number;
  info: SideInfo;
  title: string;
  /** Debit side positive. */
  opening: number;
  debitYen: number;
  creditYen: number;
}

/** What an account can be on 「記帳」. */
const ROLE = { money: 1, category: 2, suspense: 3 } as const;

class Chart {
  readonly rows: ChartRow[];
  private readonly byKey: Map<string, ChartRow>;

  constructor(general: GeneralLedger, sides: readonly EntrySide[]) {
    const figures = new Map(general.accounts.map((a) => [a.info.key, a]));
    const infos = new Map<string, SideInfo>(general.accounts.map((a) => [a.info.key, a.info]));
    for (const s of sides) if (!infos.has(s.key)) infos.set(s.key, sideInfo(s));
    infos.set(NET_START, { key: NET_START, name: NET_START, sub: '', title: NET_START, kind: 'equity', group: '', role: 'list' });
    const taken = new Set<string>();
    this.rows = [...infos.values()].sort(compareSides).map((info, i) => {
      // People choose an account by its title: no two are the same.
      let title = info.title;
      for (let n = 2; taken.has(title); n += 1) title = `${info.title}（${n}）`;
      taken.add(title);
      const g = figures.get(info.key);
      return { row: FIRST + i, info, title, opening: info.key === NET_START ? -general.net.startYen : (g?.opening ?? 0), debitYen: g?.debitYen ?? 0, creditYen: g?.creditYen ?? 0 };
    });
    this.byKey = new Map(this.rows.map((r) => [r.info.key, r]));
  }

  get last(): number {
    return FIRST + this.rows.length - 1;
  }

  at(row: number): ChartRow {
    return this.rows[row - FIRST]!;
  }

  of(key: string): ChartRow {
    return this.byKey.get(key)!;
  }

  /** What the entries add to an account, on the side it grows on: `+…-…`. */
  static moved(r: ChartRow): string {
    const [plus, minus] = normalSide(r.info.kind) === 'debit' ? ['I', 'J'] : ['J', 'I'];
    return `+'勘定科目表'!$${plus}$${r.row}-'勘定科目表'!$${minus}$${r.row}`;
  }
}

// ---- what an entry can pay (消し込む番号)

interface Settleable {
  number: string;
  way: '入金' | '出金';
  leftYen: number;
  /** The other side of the entry; null: the 科目 chosen on 「記帳」. */
  side: EntrySide | null;
  /** The 科目 chosen on 「記帳」 comes before `side` (an invoice: its 科目 is only suggested). */
  chosenFirst: boolean;
  /** The name 貸借対照表 has it under, when `side` is an account of the other side of it (a claim on 立替金). */
  under: string | null;
  /** Its line on 未収・未払帳. */
  line: { label: string; day: string | null; counterparty: string; memo: string; categoryId: string | null; amountYen: number; paidYen: number; due: string | null };
}

/** Numbers as people write them: no two the same, and one for what has none. */
export class SettleNumbers {
  private readonly taken = new Set<string>();

  private static tail(id: string): string {
    return createHash('sha256').update(id).digest('hex').slice(0, 6).toUpperCase();
  }

  /** The numbers a thing can have on the sheet. */
  static forms(own: string, id: string, label: string): string[] {
    const tail = SettleNumbers.tail(id);
    return own === '' ? [`${label}-${tail}`] : [own, `${own}（${tail}）`];
  }

  /** The same for the same thing whenever it is asked, unless its own number is another's too. */
  of(own: string, id: string, label: string): string {
    const [plain, apart] = SettleNumbers.forms(own, id, label);
    const number = this.taken.has(plain!) && apart ? apart : plain!;
    this.taken.add(number);
    return number;
  }
}

/** The sheets of a fiscal year's backup, or null before the year's first day. */
export const backupSheets = (store: BooksStore, opts: BackupOptions): BookSheet[] | null => backupBook(store, opts)?.sheets ?? null;

export function backupBook(store: BooksStore, opts: BackupOptions): BackupBook | null {
  const { fiscalYear, today } = opts;
  const ledger = LedgerStore.of(store);
  const { from, to } = fiscalRange(fiscalYear, ledger.startMonth());
  const asOf = bookAsOf(fiscalYear, ledger.startMonth(), today);
  if (asOf === null) return null;

  const bridges = bridgeSource(store);
  const journals = doubleEntries(ledger, bridges);
  const general = generalLedger(ledger, journals, { fiscalYear, from, to: asOf });
  const accounts = store.accounts();
  const plain = (a: AccountRow): EntrySide => ({ key: a.id, account: a, bridge: null });
  const categorySide = (id: string | null) => {
    const a = id ? store.account(id) : null;
    return a ? plain(a) : null;
  };
  const usual = resolveBridges(store, accounts);
  const bridge = (role: BridgeRole) => bridgeSide({ role, account: usual[role].account });
  const note = `${fiscalYear}年度（${monthDay(from)}〜${monthDay(to)}）\u3000控えの記帳を含む\u3000単位：円`;

  // ---- what can be paid under a number
  const numbers = new SettleNumbers();
  const numberOf = itemNumbers(store);
  const given = new Map<string, string>();
  const itemNumber = (i: Item) => {
    const number = numbers.of(numberOf(i), i.id, ITEM_KIND_LABELS[i.kind]);
    given.set(i.id, number);
    return number;
  };
  const owed = owedLines(ledger, { fiscalYear, from, asOf }).map((l): Settleable & { kind: OwedLine['kind'] } => {
    const w = wordsOfLine(l);
    const waits = 'item' in l.of ? bridges.ofItem(l.of.item) : bridges.ofTx(l.of.tx, null);
    const name = owedName(l.kind, waits);
    return {
      kind: l.kind,
      number: 'item' in l.of ? itemNumber(l.of.item) : numbers.of(l.of.tx.number, l.of.tx.id, ''),
      way: l.kind === 'receivable' ? '入金' : '出金',
      leftYen: l.leftYen,
      side: bridgeSide(waits),
      chosenFirst: false,
      under: name.elsewhere ? name.title : null,
      line: { label: ITEM_KIND_LABELS[l.kind], day: l.day, counterparty: w.counterparty, memo: w.memo, categoryId: w.categoryId, amountYen: l.amountYen, paidYen: l.paidYen, due: l.due },
    };
  });
  const later: Settleable[] = [
    ...opts.invoices.map(
      (i): Settleable => ({
        number: numbers.of(i.number, i.id, '請求'),
        way: '入金',
        leftYen: i.amountYen - i.paidYen,
        side: categorySide(i.categoryId),
        chosenFirst: true,
        under: null,
        line: { label: '請求', day: i.issuedOn, counterparty: i.orgName, memo: i.memo, categoryId: i.categoryId, amountYen: i.amountYen, paidYen: i.paidYen, due: i.dueOn },
      }),
    ),
    ...plannedLines(ledger, asOf).map(({ item, tx, paidYen }): Settleable => {
      const x = item ?? tx!;
      const income = item ? item.kind === 'receivable' : tx!.kind === 'income';
      const category = categorySide(x.categoryId);
      const ofYear = x.accrualDate <= to || isSuspenseAccount(category?.account);
      return {
        number: item ? itemNumber(item) : numbers.of(tx!.number, tx!.id, ''),
        way: income ? '入金' : '出金',
        leftYen: x.amountYen - paidYen,
        side: ofYear ? category : bridge(income ? 'deferred' : 'prepaid'),
        chosenFirst: false,
        under: null,
        line: { label: '予定', day: x.accrualDate, counterparty: x.counterparty, memo: x.memo, categoryId: x.categoryId, amountYen: x.amountYen, paidYen, due: item ? item.dueDate : tx!.date },
      };
    }),
  ];
  const payable: Settleable[] = [...owed, ...later].filter((s) => s.leftYen > 0);
  const placeOf = new Map(payable.map((s, i) => [s.number, i + 1]));

  // ---- 勘定科目表
  const budget = budgetStatus(ledger, fiscalYear, { through: asOf });
  const usable = accounts.filter((a) => a.active === 1 && (a.money === 1 || a.kind === 'income' || a.kind === 'expense' || isSuspenseAccount(a)));
  const chart = new Chart(general, [
    ...accounts.filter((a) => a.active === 1).map(plain),
    ...budget.flatMap((b) => categorySide(b.categoryId) ?? []),
    ...payable.flatMap((s) => s.side ?? []),
    bridge('deferred'),
    bridge('prepaid'),
  ]);
  const planned = new Map(budget.filter((b) => b.budgetYen !== null).map((b) => [`${b.kind}:${b.accountName}`, b.budgetYen!]));
  const inYear = journals.filter((e) => from <= e.date && e.date <= asOf);
  const lastJournal = FIRST + inYear.length - 1;
  const firstEntry = lastJournal + 1;
  const lastRow = lastJournal + ENTRY_ROWS;
  const plannedSeen = new Set<string>();
  const chartSheet: MasterSheet = {
    title: '勘定科目表',
    note,
    columns: [col('勘定科目', 'text', ACCOUNT_WIDTH), col('区分', 'center', 80), col('見出し', 'text', 180), col('期首残高', 'yen', 120), col('予算額', 'yen', 120), col('いまの残高', 'yen', 120), ...['借方（システム）', '貸方（システム）', '借方（控え）', '貸方（控え）'].map((h) => ({ ...col(h, 'yen', 120), hidden: true }))],
    rows: chart.rows.map((r) => {
      const name = `${r.info.kind}:${r.info.name}`;
      // The budget is a 科目's, its 補助科目 together: on the first of them.
      const plan = r.info.role === 'category' && !plannedSeen.has(name) ? (planned.get(name) ?? null) : null;
      plannedSeen.add(name);
      const [plus, minus] = normalSide(r.info.kind) === 'debit' ? ['G', 'H'] : ['H', 'G'];
      const [plusHere, minusHere] = normalSide(r.info.kind) === 'debit' ? ['I', 'J'] : ['J', 'I'];
      return { cells: [r.title, ACCOUNT_KIND_LABELS[r.info.kind], r.info.group, r.info.role === 'category' ? null : onOwnSide(r.info.kind, r.opening), plan, f(`N(D${r.row})+${plus}${r.row}-${minus}${r.row}+${plusHere}${r.row}-${minusHere}${r.row}`), r.debitYen, r.creditYen] };
    }),
    fills: [
      { row: FIRST, rows: chart.rows.length, column: 9, columns: 1, formula: `=SUMIF(${block('仕訳帳', 'L', firstEntry, lastRow)},ROW(),${block('仕訳帳', 'D', firstEntry, lastRow)})` },
      { row: FIRST, rows: chart.rows.length, column: 10, columns: 1, formula: `=SUMIF(${block('仕訳帳', 'M', firstEntry, lastRow)},ROW(),${block('仕訳帳', 'F', firstEntry, lastRow)})` },
    ],
  };

  // ---- リスト: what can be chosen, and the steps of each entry
  const moneyRows = usable.filter((a) => a.money === 1).map((a) => chart.of(a.id));
  const roleOf = (r: ChartRow) => (r.info.role === 'money' ? ROLE.money : r.info.role === 'category' ? ROLE.category : ROLE.suspense);
  const choices = [...usable.filter((a) => a.money !== 1).map((a) => chart.of(a.id)).sort((x, y) => roleOf(x) - roleOf(y) || x.row - y.row), ...moneyRows];
  const listLast = { money: FIRST + Math.max(moneyRows.length, 1) - 1, choice: FIRST + Math.max(choices.length, 1) - 1, number: FIRST + Math.max(payable.length, 1) - 1 };
  const list = (column: string, last: number) => block('リスト', column, FIRST, last);
  const net = chart.of(NET_START).row;
  const deferred = chart.of(bridge('deferred').key).row;
  const prepaid = chart.of(bridge('prepaid').key).row;
  const E = ENTRY_FIRST;
  const step = (column: number, formula: string) => ({ row: E, rows: ENTRY_ROWS, column, columns: 1, formula: `=${formula}` });
  const chosen = `INDEX(${list('D', listLast.choice)},$M${E})`;
  const listRows = Math.max(ENTRY_ROWS, choices.length, payable.length);
  const listSheet: MasterSheet = {
    title: 'リスト',
    note: '',
    tab: 'auto',
    hidden: true,
    rules: false,
    columns: [
      ...['口座', '行', '科目と口座', '行', '種類', '消し込む番号', '入金・出金', '残高', '相手の行', '科目を選べる', ''].map((h) => col(h, 'text', 120)),
      ...['口座の行', '科目の位置', '科目の種類', '番号の位置', '同じ番号の前の行までの額', '発生日', '相手の行', '集計に入る順', '確認が要る'].map((h) => col(h, 'text', 120)),
      ...['日付', '区分', '口座', '科目', '金額', '摘要', '相手先', '消し込む番号', '発生日', '証憑', '書いた人'].map((h) => col(h, 'text', 120)),
    ],
    rows: Array.from({ length: listRows }, (_, i): MasterRow => {
      const m = moneyRows[i];
      const c = choices[i];
      const s = payable[i];
      return { cells: [m?.title ?? null, m?.row ?? null, c?.title ?? null, c?.row ?? null, c ? roleOf(c) : null, s?.number ?? null, s?.way ?? null, s?.leftYen ?? null, s ? (s.side ? chart.of(s.side.key).row : 0) : null, s ? (s.chosenFirst ? 1 : 0) : null] };
    }),
    fills: [
      step(12, `IF($${WRITTEN.D}${E}="",0,IFERROR(INDEX(${list('B', listLast.money)},XMATCH($${WRITTEN.D}${E}&"",${list('A', listLast.money)},0)),0))`),
      step(13, `IF($${WRITTEN.E}${E}="",0,IFERROR(XMATCH($${WRITTEN.E}${E}&"",${list('C', listLast.choice)},0),0))`),
      step(14, `IF($M${E}=0,0,INDEX(${list('E', listLast.choice)},$M${E}))`),
      step(15, `IF($${WRITTEN.I}${E}="",0,IFERROR(XMATCH($${WRITTEN.I}${E}&"",${list('F', listLast.number)},0),0))`),
      step(16, `IF($O${E}=0,0,SUMIFS($${WRITTEN.F}$${E - 1}:$${WRITTEN.F}${E - 1},$O$${E - 1}:$O${E - 1},$O${E},'記帳'!$M$${E - 1}:$M${E - 1},"OK"))`),
      step(17, `IF($${WRITTEN.J}${E}="",N($${WRITTEN.B}${E}),N($${WRITTEN.J}${E}))`),
      step(
        18,
        `IF($${WRITTEN.C}${E}="振替",IF($N${E}=${ROLE.money},${chosen},0),` +
          `IF($O${E}>0,IF(AND(INDEX(${list('J', listLast.number)},$O${E})=1,$M${E}>0),${chosen},INDEX(${list('I', listLast.number)},$O${E})),` +
          `IF($M${E}=0,0,IF($N${E}<>${ROLE.category},${chosen},` +
          `IF($Q${E}<${day(from)},${net},IF($Q${E}>${day(to)},IF($${WRITTEN.C}${E}="入金",${deferred},${prepaid}),${chosen}))))))`,
      ),
      step(19, `COUNTIF('記帳'!$M$${E}:$M${E},"OK")`),
      step(20, `IF(OR('記帳'!$M${E}="",'記帳'!$M${E}="OK",'記帳'!$M${E}="${TAKEN}"),0,1)`),
      ...(Object.keys(WRITTEN) as WrittenColumn[]).map((c, i) => step(FIRST_WRITTEN + i, `IF(INDEX('記帳'!$${c}:$${c},ROW())="","",INDEX('記帳'!$${c}:$${c},ROW()))`)),
    ],
  };

  // ---- 仕訳帳: the app's journals, then those of the entries that are OK, one after another
  const J = firstEntry;
  const entryCell = (column: WrittenColumn) => `INDEX(${block('リスト', WRITTEN[column], 1, ENTRY_LAST)},$K${J})`;
  const accountCell = (column: string) => `INDEX(${block('勘定科目表', 'A', 1, chart.last)},$${column}${J})`;
  const journalCell = (column: number, value: string) => ({ row: J, rows: ENTRY_ROWS, column, columns: 1, formula: `=IF($K${J}=0,"",${value})` });
  const sideCell = (column: number, whenIn: string, whenOut: string) => ({
    row: J,
    rows: ENTRY_ROWS,
    column,
    columns: 1,
    formula: `=IF($K${J}=0,0,IF(${entryCell('C')}="入金",INDEX(${block('リスト', whenIn, 1, ENTRY_LAST)},$K${J}),INDEX(${block('リスト', whenOut, 1, ENTRY_LAST)},$K${J})))`,
  });
  const look = "'元帳・出納帳'!$J$1";
  const journalSheet: MasterSheet = {
    title: '仕訳帳',
    note,
    tab: 'auto',
    filter: true,
    columns: [
      ...[col('日付', 'day', 100), col('番号', 'text', 130), col('借方科目', 'text', ACCOUNT_WIDTH), col('借方金額', 'yen', 110), col('貸方科目', 'text', ACCOUNT_WIDTH), col('貸方金額', 'yen', 110), col('摘要', 'text', 300), col('相手先', 'text', 200), col('記帳', 'center', 80)],
      ...['元帳の行', '記帳の行', '借方の行', '貸方の行'].map((h) => ({ ...col(h, 'text', 80), hidden: true })),
    ],
    rows: inYear.map((e): MasterRow => {
      const w = (e.tx ?? e.item!) as Pick<Tx, 'memo' | 'counterparty'>;
      const debit = chart.of(sideInfo(e.debit).key);
      const credit = chart.of(sideInfo(e.credit).key);
      return { cells: [e.date, e.tx?.number ?? given.get(e.item!.id) ?? numberOf(e.item!), debit.title, e.amountYen, credit.title, e.amountYen, w.memo, w.counterparty, 'システム', null, null, debit.row, credit.row] };
    }),
    more: ENTRY_ROWS,
    fills: [
      journalCell(1, entryCell('B')),
      journalCell(2, `INDEX(${block('記帳', 'A', 1, ENTRY_LAST)},$K${J})`),
      journalCell(3, accountCell('L')),
      journalCell(4, entryCell('F')),
      journalCell(5, accountCell('M')),
      journalCell(6, entryCell('F')),
      journalCell(7, `${entryCell('G')}&""`),
      journalCell(8, `${entryCell('H')}&""`),
      journalCell(9, '"控え"'),
      { row: FIRST, rows: lastRow - FIRST + 1, column: 10, columns: 1, formula: `=N($J${FIRST - 1})+IF(AND(${look}>0,OR($L${FIRST}=${look},$M${FIRST}=${look})),1,0)` },
      { row: J, rows: ENTRY_ROWS, column: 11, columns: 1, formula: `=IFERROR(XMATCH(ROW()-${J - 1},${steps('S')},0)+${E - 1},0)` },
      sideCell(12, 'L', 'R'),
      sideCell(13, 'R', 'L'),
    ],
    highlights: [{ row: J, rows: ENTRY_ROWS, column: 1, columns: 9, when: `=$K${J}>0`, background: INPUT }],
  };

  // ---- 元帳・出納帳: the journals of the one account people choose
  const L = 5;
  const ledgerRows = Math.max(0, ...general.accounts.map((a: GeneralAccount) => a.rows.length)) + ENTRY_ROWS;
  const pickCell = (column: string) => `INDEX(${block('仕訳帳', column, 1, lastRow)},$J${L})`;
  const ledgerCell = (column: number, value: string) => ({ row: L, rows: ledgerRows, column, columns: 1, formula: `=IF($J${L}=0,"",${value})` });
  const isDebit = `${pickCell('L')}=$J$1`;
  const ledgerSheet: MasterSheet = {
    title: '元帳・出納帳',
    note,
    tab: 'auto',
    columns: [col('日付', 'day', 100), col('番号', 'text', 190), col('相手科目', 'text', ACCOUNT_WIDTH), col('摘要', 'text', 300), col('相手先', 'text', 200), col('借方（入金）', 'yen', 110), col('貸方（出金）', 'yen', 110), col('残高', 'yen', 120), col('記帳', 'center', 80), { ...col('', 'text', 80), hidden: true }],
    lead: [{ cells: ['見る科目', { pick: true }, null, '← 黄色の欄で選ぶと、その科目の元帳になります（口座を選ぶと出納帳）', null, null, 'いまの残高', f(`IF($J$1=0,"",INDEX(${block('勘定科目表', 'F', 1, chart.last)},$J$1))`)] }],
    rows: [{ cells: [null, null, null, '前期繰越（年度の途中に始めた口座は開始残高）', null, null, null, f(`IF($J$1=0,0,N(INDEX(${block('勘定科目表', 'D', 1, chart.last)},$J$1)))`)] }],
    more: ledgerRows,
    pick: { row: 2, column: 2, choices: chart.rows.map((r) => r.title), from: `=${block('勘定科目表', 'A', FIRST, chart.last)}` },
    fills: [
      { row: 1, rows: 1, column: 10, columns: 1, formula: `=IFERROR(XMATCH($B$2,${block('勘定科目表', 'A', 1, chart.last)},0),0)` },
      { row: 2, rows: 1, column: 10, columns: 1, formula: `=IF($J$1=0,1,IF(OR(INDEX(${block('勘定科目表', 'B', 1, chart.last)},$J$1)="${ACCOUNT_KIND_LABELS.asset}",INDEX(${block('勘定科目表', 'B', 1, chart.last)},$J$1)="${ACCOUNT_KIND_LABELS.expense}"),1,-1))` },
      ledgerCell(1, pickCell('A')),
      ledgerCell(2, pickCell('B')),
      ledgerCell(3, `IF(${isDebit},${pickCell('E')},${pickCell('C')})`),
      ledgerCell(4, `${pickCell('G')}&""`),
      ledgerCell(5, `${pickCell('H')}&""`),
      ledgerCell(6, `IF(${isDebit},${pickCell('D')},"")`),
      ledgerCell(7, `IF(${isDebit},"",${pickCell('F')})`),
      ledgerCell(8, `$H${L - 1}+$J$2*(N($F${L})-N($G${L}))`),
      ledgerCell(9, pickCell('I')),
      { row: L, rows: ledgerRows, column: 10, columns: 1, formula: `=IFERROR(XMATCH(ROW()-${L - 1},${block('仕訳帳', 'J', FIRST, lastRow)},0)+${FIRST - 1},0)` },
    ],
    highlights: [{ row: L, rows: ledgerRows, column: 1, columns: 9, when: `=$I${L}="控え"`, background: INPUT }],
  };

  // ---- 未収・未払帳
  const owedCells = (s: Settleable, row: number): MasterRow => {
    const place = placeOf.get(s.number);
    const l = s.line;
    return {
      cells: [l.label, l.day, s.number, l.counterparty, l.memo, l.categoryId ? titleOf(store, l.categoryId) : null, l.amountYen, l.paidYen || null, place === undefined ? null : f(`SUMIFS(${steps(WRITTEN.F)},${steps('O')},${place},${entries('M')},"OK")`), f(`G${row}-N(H${row})-N(I${row})`), l.due, s.under !== null && s.side ? chart.of(s.side.key).row : null],
    };
  };
  const receivables = owed.filter((l) => l.kind === 'receivable').length;
  const leftSum = (first: number, last: number) => (last < first ? 0 : f(`SUM(J${first}:J${last})`));
  const owedRows = owed.map((s, i) => owedCells(s, FIRST + i));
  const owedFoot: MasterRow[] = [
    { cells: [null, null, null, null, '未収の残高の合計', null, null, null, null, leftSum(FIRST, FIRST + receivables - 1)], look: 'total' },
    { cells: [null, null, null, null, '未払の残高の合計', null, null, null, null, leftSum(FIRST + receivables, FIRST + owed.length - 1)], look: 'total' },
  ];
  const laterFirst = FIRST + owed.length + owedFoot.length + 2;
  if (later.length > 0) owedFoot.push({ cells: [] }, { cells: ['請求（入金待ち）と、これからの予定（帳簿にはまだ入っていません。上の合計に含みません）'], look: 'section' }, ...later.map((s, i) => owedCells(s, laterFirst + i)));
  const owedSheet: MasterSheet = {
    title: '未収・未払帳',
    note,
    tab: 'auto',
    filter: true,
    foot: owedFoot.length,
    columns: [col('区分', 'open', 70), col('発生日', 'day', 100), col('番号', 'text', 150), col('相手先', 'text', 180), col('摘要', 'text', 300), col('科目', 'text', 180), col('発生額', 'yen', 110), col('決済額（システム）', 'yen', 130), col('決済額（控え）', 'sparse', 110), col('残高', 'yen', 110), col('期日', 'day', 100), { ...col('貸借対照表で別の名前に出す科目の行', 'text', 80), hidden: true }],
    rows: [...owedRows, ...owedFoot],
  };

  // ---- 収支計算書
  const hasBudget = planned.size > 0;
  const income: MasterRow[] = [];
  const nextRow = () => FIRST + income.length;
  const part = (kind: 'income' | 'expense', label: string) => {
    income.push({ cells: [`${label}の部`], look: 'section' });
    const first = nextRow();
    const names = new Map<string, ChartRow[]>();
    for (const r of chart.rows) if (r.info.role === 'category' && r.info.kind === kind) names.set(r.info.name, [...(names.get(r.info.name) ?? []), r]);
    for (const [name, rows] of names) {
      const n = nextRow();
      const b = budget.find((x) => x.kind === kind && x.accountName === name);
      const plan = b?.budgetYen ?? null;
      income.push({ cells: [`\u3000${name}`, plan, f(`${b?.actualYen ?? 0}${rows.map(Chart.moved).join('')}`), hasBudget ? f(`C${n}-N(B${n})`) : null, hasBudget && plan === null ? '予算なし' : null] });
    }
    const last = nextRow() - 1;
    const total = nextRow();
    const add = (column: string) => (last < first ? 0 : f(`SUM(${column}${first}:${column}${last})`));
    income.push({ cells: [`${label}合計`, hasBudget ? add('B') : null, add('C'), hasBudget ? f(`C${total}-B${total}`) : null], look: 'total' }, { cells: [] });
    return total;
  };
  const inTotal = part('income', '収入');
  const outTotal = part('expense', '支出');
  const surplusRow = nextRow();
  income.push(
    { cells: ['当期収支差額（収入合計−支出合計）', hasBudget ? f(`B${inTotal}-B${outTotal}`) : null, f(`C${inTotal}-C${outTotal}`)], look: 'total' },
    { cells: [NET_START, null, f(`${general.net.startYen}${Chart.moved(chart.of(NET_START))}`), null, '前年度末の、資産から負債を引いた額'] },
    { cells: ['次期繰越正味財産', null, f(`C${surplusRow}+C${surplusRow + 1}`), null, '貸借対照表の「正味財産合計」と一致する'], look: 'grand' },
  );

  // ---- 貸借対照表
  const sheet = balanceSheet(ledger, asOf);
  const split = owedByAccount(ledger, asOf, bridges);
  // What the entries pay of the lines that are under another name here: off that name, and no movement of the account.
  const under = new Map(owed.flatMap((s): [number, string][] => (s.under !== null && s.side && s.leftYen > 0 ? [[chart.of(s.side.key).row, s.under]] : [])));
  const lastOwed = FIRST + owed.length - 1;
  const paidUnder = (row: number) => `-SUMIF(${block('未収・未払帳', 'L', FIRST, lastOwed)},${row},${block('未収・未払帳', 'I', FIRST, lastOwed)})`;
  const side = (kind: 'asset' | 'liability', base: [string, number][]): MasterCell[][] => {
    // By title, as the original names the rows; each account's movement once, whatever the row says without it.
    const yen = new Map<string, number>();
    for (const [title, n] of base) yen.set(title, (yen.get(title) ?? 0) + n);
    const paidOf = (title: string) => [...under].filter(([row, name]) => name === title && chart.at(row).info.kind !== kind).map(([row]) => paidUnder(row)).join('');
    const rows = chart.rows
      .filter((r) => r.info.kind === kind)
      .map((r) => {
        const has = yen.get(r.info.title);
        yen.delete(r.info.title);
        const shown = has !== undefined || usable.some((a) => a.id === r.info.key) || payable.some((s) => s.side?.key === r.info.key) || r.row === deferred || r.row === prepaid;
        return shown ? [r.title, f(`${has ?? 0}${Chart.moved(r)}${under.has(r.row) ? paidUnder(r.row) : ''}${paidOf(r.info.title)}`)] : null;
      })
      .filter((r): r is MasterCell[] => r !== null);
    return [...rows, ...[...yen].filter(([, n]) => n !== 0).map(([title, n]): MasterCell[] => [title, paidOf(title) === '' ? n : f(`${n}${paidOf(title)}`)])];
  };
  const assets = side('asset', [...sheet.byAccount.map((r): [string, number] => [r.title, r.balanceYen]), ...split.assets, ...sheet.byAdvance.map((r): [string, number] => [r.title, r.balanceYen])]);
  const debts = side('liability', [...split.liabilities, ...sheet.byHeld.map((r): [string, number] => [r.title, r.balanceYen])]);
  const debtRow = FIRST + debts.length;
  const right: MasterCell[][] = [
    ...debts,
    ['負債合計', debts.length === 0 ? 0 : f(`SUM(D${FIRST}:D${debtRow - 1})`)],
    [NET_START, f(`'収支計算書'!C${surplusRow + 1}`)],
    ['当期収支差額', f(`'収支計算書'!C${surplusRow}`)],
    ['正味財産合計', f(`D${debtRow + 1}+D${debtRow + 2}`)],
  ];
  const lines = Math.max(assets.length, right.length);
  const balanceSheetOf: MasterSheet = {
    title: '貸借対照表',
    note: `${slash(asOf)} のシステムの残高に、控えの記帳を足した額\u3000単位：円`,
    tab: 'auto',
    columns: [col('資産の部', 'text', ACCOUNT_WIDTH), col('金額', 'yen', 130), col('負債・正味財産の部', 'text', 260), col('金額', 'yen', 130)],
    rows: [
      ...Array.from({ length: lines }, (_, i): MasterRow => ({ cells: [assets[i]?.[0] ?? null, assets[i]?.[1] ?? null, right[i]?.[0] ?? null, right[i]?.[1] ?? null] })),
      { cells: ['資産合計', f(`SUM(B${FIRST}:B${FIRST + lines - 1})`), '負債・正味財産合計', f(`D${debtRow}+D${debtRow + 3}`)], look: 'grand' },
    ],
  };

  // ---- 合計残高試算表
  const trialTotal = FIRST + chart.rows.length;
  const trialSum = (column: string) => f(`SUM(${column}${FIRST}:${column}${trialTotal - 1})`);
  const trialSheet: MasterSheet = {
    title: '合計残高試算表',
    note,
    tab: 'auto',
    columns: [col('借方残高', 'sparse', 130), col('借方合計', 'sparse', 130), col('勘定科目', 'center', ACCOUNT_WIDTH), col('貸方合計', 'sparse', 130), col('貸方残高', 'sparse', 130)],
    rows: [
      ...chart.rows.map((r): MasterRow => ({ cells: [f(`MAX(B${r.row}-D${r.row},0)`), f(`${r.debitYen + Math.max(r.opening, 0)}+'勘定科目表'!$I$${r.row}`), r.title, f(`${r.creditYen + Math.max(-r.opening, 0)}+'勘定科目表'!$J$${r.row}`), f(`MAX(D${r.row}-B${r.row},0)`)] })),
      { cells: [trialSum('A'), trialSum('B'), '合計', trialSum('D'), trialSum('E')], look: 'grand' },
    ],
  };

  // ---- はじめに
  const over = today > to;
  const step1 = over ? `${fiscalYear}年度は終わりました。${fiscalYear + 1}年度の控えがあれば、そちらに記帳します。` : `「記帳」の黄色の欄に、1 件 1 行で書きます。右端の「確認」が OK になると、ほかのシートの集計に入ります。取り消すときは、行は消さずに中身だけを消します。`;
  const homeRows: MasterRow[] = [
    { cells: ['医薬祭の基盤システムが使えないあいだ、会計の記帳に使うファイルです。システムが動いているあいだは記帳しません。'] },
    ...(opts.originalUrl ? [{ cells: ['帳簿の原本（読むだけ）', { url: opts.originalUrl, text: '会計帳簿（原本）を開く' }] } satisfies MasterRow] : []),
    { cells: [] },
    { cells: ['いまの状態'], look: 'total' },
    { cells: ['年度', `${fiscalYear}年度（${slash(from)}〜${slash(to)}）`] },
    { cells: ['システムが最後に書いた時刻', { written: true }] },
    { cells: ['集計に入っている控えの記帳', f(`COUNTIF(${entries('M')},"OK")&" 件"`)] },
    { cells: ['確認が要る記帳（集計に入っていません）', f(`SUM(${steps('T')})&" 件"`)] },
    { cells: ['借方と貸方', f(`IF('合計残高試算表'!B${trialTotal}='合計残高試算表'!D${trialTotal},"一致しています","一致していません。会計課とシステム課に連絡してください")`)] },
    { cells: [] },
    { cells: ['口座', 'システムの残高', '控えの入金', '控えの出金', 'いまの残高'], look: 'total' },
  ];
  const homeFirst = 2 + homeRows.length;
  for (const r of moneyRows) {
    const n = 2 + homeRows.length;
    homeRows.push({ cells: [r.title, r.opening + r.debitYen - r.creditYen, f(`'勘定科目表'!$I$${r.row}`), f(`'勘定科目表'!$J$${r.row}`), f(`B${n}+C${n}-D${n}`)] });
  }
  const homeLast = 1 + homeRows.length;
  homeRows.push(
    { cells: ['合計', ...['B', 'C', 'D', 'E'].map((c) => (homeLast < homeFirst ? 0 : f(`SUM(${c}${homeFirst}:${c}${homeLast})`)))], look: 'grand' },
    { cells: [] },
    { cells: ['システムが使えないとき'], look: 'total' },
    { cells: ['1. 会計課が、控えへの記帳を始めることを会計の担当者に知らせます。'] },
    { cells: [`2. ${step1}`] },
    { cells: ['3. 立替の返金、未収・未払の決済、請求の入金は、「消し込む番号」を選びます。番号は「未収・未払帳」にあります。科目は空欄で構いません。'] },
    { cells: ['4. 領収書には、控え番号（H-001 など）を書いて保管します。'] },
    { cells: ['5. 年度をまたいで記帳するときも、次の年度の控えがまだ空であれば、このファイルに続けて書いて構いません。'] },
    { cells: [] },
    { cells: ['システムが復旧したとき'], look: 'total' },
    { cells: ['1. 控えへの記帳を止めます。'] },
    { cells: ['2. 会計課が「記帳」の内容を確かめ、システムに取り込みます。取り込みが終わるまで、同じ取引をシステムに記帳しないでください。'] },
    { cells: [] },
    { cells: ['シートの色'], look: 'total' },
    { cells: ['黄：人が書くシート（「記帳」だけ）'] },
    { cells: ['青：システムの数字に控えの記帳を足して、自動で計算するシート'] },
    { cells: ['灰：システムが書いた写し'] },
  );
  const home: MasterSheet = { title: 'はじめに', heading: '医薬祭実行委員会　会計帳簿（控え）', note: '', tab: 'auto', heads: false, rules: false, columns: [col('', 'open', 300), ...Array.from({ length: 4 }, () => col('', 'open', 140))], rows: homeRows };

  const results = opts.results ?? [];
  const sheets: BookSheet[] = [
    home,
    entrySheet({ money: `=${list('A', listLast.money)}`, choice: `=${list('C', listLast.choice)}`, number: `=${list('F', listLast.number)}`, numberWay: list('G', listLast.number), numberLeft: list('H', listLast.number), from, to }),
    { title: '収支計算書', note, tab: 'auto', columns: [col('科目', 'text', 260), col('予算額', 'yen', 120), col('決算額', 'yen', 120), col('差異（決算−予算）', 'signed', 140), col('備考', 'text', 300)], rows: income },
    balanceSheetOf,
    ledgerSheet,
    owedSheet,
    journalSheet,
    trialSheet,
    chartSheet,
    { title: '取り込み結果', note: 'システムへの取り込みの結果', columns: [col('控え番号', 'center', 120), col('伝票番号', 'text', 160), col('取り込んだ日時', 'text', 160), col('結果', 'text', 320)], rows: results.length === 0 ? [{ cells: ['まだ取り込んでいません'] }] : results.map((r) => ({ cells: [r.number, r.tx, r.at, r.text] })) },
    listSheet,
  ];
  return { sheets, accounts: new Map([...choices, ...moneyRows].map((r) => [r.title, store.account(r.info.key)!])) };
}

/** What waits without being owed yet: items and transactions that arise after the day, with what was paid on them by it. */
function plannedLines(ledger: LedgerStore, asOf: string): { item: Item | null; tx: Tx | null; paidYen: number }[] {
  const live = ledger.liveTxs();
  const paid = new Map<string, number>();
  for (const t of live) if (t.itemId && t.date <= asOf) paid.set(t.itemId, (paid.get(t.itemId) ?? 0) + t.amountYen);
  return [
    ...ledger
      .items()
      .filter((i) => i.accrualDate > asOf && (i.kind === 'receivable' || i.kind === 'payable') && i.openYen > 0)
      .map((item) => ({ item, tx: null, paidYen: paid.get(item.id) ?? 0 })),
    ...live.filter((t) => !t.itemId && (t.kind === 'income' || t.kind === 'expense') && t.date > asOf && t.accrualDate > asOf).map((tx) => ({ item: null, tx, paidYen: 0 })),
  ].sort((x, y) => (x.item ?? x.tx!).accrualDate.localeCompare((y.item ?? y.tx!).accrualDate));
}

/** 「記帳」: the columns, what may be chosen in them, and 「確認」. */
function entrySheet(l: { money: string; choice: string; number: string; numberWay: string; numberLeft: string; from: string; to: string }): EntrySheet {
  const r = ENTRY_FIRST;
  const step = (column: string) => `'リスト'!$${column}${r}`;
  const cell = (column: WrittenColumn) => step(WRITTEN[column]);
  const checks: [when: string, words: string][] = [
    [`${Object.values(WRITTEN).map(step).join('&')}=""`, ''],
    [`COUNTIF('取り込み結果'!$A:$A,$A${r})>0`, TAKEN],
    [`N(${cell('B')})=0`, '日付を書いてください'],
    [`AND(${cell('C')}<>"入金",${cell('C')}<>"出金",${cell('C')}<>"振替")`, '入金・出金・振替を選んでください'],
    [`${cell('D')}=""`, '口座を選んでください'],
    [`${step('L')}=0`, '口座を一覧から選んでください'],
    [`AND(${cell('E')}<>"",${step('M')}=0)`, '科目を一覧から選んでください'],
    [`OR(N(${cell('F')})<=0,N(${cell('F')})<>INT(N(${cell('F')})))`, '金額を 1 以上の整数で書いてください'],
    [`AND(${cell('C')}="振替",${step('N')}<>${ROLE.money})`, '移した先の口座を選んでください'],
    [`AND(${cell('C')}="振替",${step('L')}=${step('R')})`, '移した先が同じ口座です'],
    [`AND(${cell('C')}="振替",${cell('I')}<>"")`, '振替に番号は付けません'],
    [`AND(${cell('C')}<>"振替",${step('N')}=${ROLE.money})`, '口座どうしの移動は「振替」です'],
    [`AND(${cell('I')}<>"",${step('O')}=0)`, 'この番号は「未収・未払帳」に残っていません'],
    [`AND(${cell('E')}="",${cell('I')}="")`, '科目か番号を選んでください'],
    [`IF(${step('O')}=0,FALSE,INDEX(${l.numberWay},${step('O')})<>${cell('C')})`, '番号と入金・出金が合いません'],
    [`IF(${step('O')}=0,FALSE,${cell('F')}>INDEX(${l.numberLeft},${step('O')})-${step('P')})`, '番号の残高より多い金額です'],
    [`${step('R')}=0`, '科目を選んでください'],
    [`AND(${cell('J')}<>"",N(${cell('J')})=0)`, '発生日を日付で書いてください'],
    [`AND(${cell('J')}<>"",${step('N')}=${ROLE.suspense},${step('Q')}<>N(${cell('B')}))`, '預り金・仮受金・仮払金に発生日は付けません'],
    [`OR(${cell('G')}="",${cell('L')}="")`, '摘要と書いた人を書いてください'],
  ];
  const whole = (column: number) => ({ row: r, rows: ENTRY_ROWS, column, columns: 1 });
  const missing = (column: number, when: string) => ({ ...whole(column), when: `=${when}`, background: MISSING });
  const started = `COUNTA($B${r}:$I${r})>0`;
  /** A little before the year (何年か前の発生日) to the end of the next one: what a date can be. */
  const days = [`${Number(l.from.slice(0, 4)) - 5}/01/01`, `${Number(l.to.slice(0, 4)) + 1}/12/31`];
  return {
    title: '記帳',
    entry: true,
    note: '黄色の欄だけに書きます。1 件 1 行',
    columns: [
      { head: '控え番号', width: 80, look: 'pick' },
      { head: '日付', width: 100, look: 'day' },
      { head: '入金・出金\n・振替', width: 90, look: 'pick' },
      { head: '口座', width: ACCOUNT_WIDTH, look: 'text' },
      { head: '科目\n（振替は移した先の口座）', width: ACCOUNT_WIDTH, look: 'text' },
      { head: '金額', width: 100, look: 'yen' },
      { head: '摘要', width: 240, look: 'text' },
      { head: '相手先', width: 160, look: 'text' },
      { head: '消し込む番号\n（返金・請求の入金など）', width: 170, look: 'text' },
      { head: '発生日\n（日付と年度が違うとき）', width: 180, look: 'day' },
      { head: '証憑', width: 60, look: 'pick' },
      { head: '書いた人', width: 90, look: 'text' },
      { head: '確認（自動）', width: 260, look: 'text' },
    ],
    check: `=${checks.reduceRight((rest, [when, words]) => `IF(${when},"${words}",${rest})`, '"OK"')}`,
    allowed: [
      ...[2, 10].map((c) => ({ ...whole(c), type: 'DATE_BETWEEN' as const, values: days, message: '日付を 2026/12/06 の形で書いてください' })),
      { ...whole(3), type: 'ONE_OF_LIST', values: ['入金', '出金', '振替'], message: '入金・出金・振替から選んでください' },
      { ...whole(4), type: 'ONE_OF_RANGE', values: [l.money], message: '一覧から口座を選んでください' },
      { ...whole(5), type: 'ONE_OF_RANGE', values: [l.choice], message: '一覧から科目か、振替の移した先の口座を選んでください' },
      { ...whole(6), type: 'CUSTOM_FORMULA', values: [`=AND(ISNUMBER($F${r}),$F${r}>0,$F${r}=INT($F${r}))`], message: '金額を 1 以上の整数で書いてください（円）' },
      { ...whole(9), type: 'ONE_OF_RANGE', values: [l.number], message: '「未収・未払帳」に残っている番号を選んでください' },
      { ...whole(11), type: 'ONE_OF_LIST', values: ['有', '無'], message: '有・無から選んでください' },
    ],
    highlights: [
      ...['B', 'C', 'D', 'F', 'G', 'L'].map((c) => missing(c.charCodeAt(0) - 64, `AND(${started},${c}${r}="")`)),
      missing(5, `AND(${started},$E${r}="",$I${r}="")`),
      // 「確認」 is far to the right: the number, which stays in sight, has the colour too.
      ...[1, 13].map((c) => missing(c, `AND($M${r}<>"",$M${r}<>"OK",$M${r}<>"${TAKEN}")`)),
      { row: r, rows: ENTRY_ROWS, column: 2, columns: 11, when: `=$M${r}="${TAKEN}"`, background: 'FFFFFF', ink: QUIET },
    ],
  };
}
