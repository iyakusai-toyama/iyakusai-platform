import { ACCOUNT_KINDS, accountBookName, BooksValidationError, fiscalRange, isCalendarDate, normalSide, type AccountKind } from '../../../shared/books.js';
import type { GeneralLedgerRole, JournalPiece } from '../../../shared/books-double-entry.js';
import type { Item, Tx } from '../../../shared/books-ledger.js';
import { BRIDGE_DEFAULT_NAMES, type BridgeRole } from '../../../shared/books-yayoi.js';
import type { AccountRow } from '../store.js';
import { entryOf, needsBridge, piecesToWrite } from '../yayoi-ledger/halves.js';
import { addDays, balanceSheet, cashbook, categoryTotals, moneyBalances } from './read.js';
import type { LedgerStore } from './store.js';

// The single-entry book as debit and credit (仕訳帳・総勘定元帳, 2026-12-12). Nothing is kept and nothing is counted
// anew: the journals are made from the book as it is now, and they say again what read.ts counts (数え方の定義):
// - a live 収入・支出 is one journal on its 日付 when it arose that day (科目／口座, a 収入 the other way round); when the
//   days differ it is two, 発生 on the 発生日 (科目／つなぎ) and 決済 on the 日付 (つなぎ／口座), through the account that
//   holds what is owed in between (未払金・未収入金・前払金・前受金, 立替金 for an advance): the halves of the export to 弥生
//   (yayoi-ledger/halves.ts), all of them, whatever 弥生 has already;
// - a 移動 and a 付け替え are one journal; so is money held for others (預り金・仮受金, a 負債 used as the 科目 of a
//   収入 or a 支出 on its own day: 口座／預り金 when it comes in, 預り金／口座 when it is handed over);
// - what is left of a live item (未収・未払) is one journal on its 発生日 (科目／つなぎ): it arose and no money moved yet.
//   A payment turns that much of the item into a transaction with the same 発生日, so the two never count twice.
// So on any day the money accounts are 出納帳's balances, the accounts in between and 預り金・仮受金 together are
// 貸借対照表's 未収＋前払−未払−前受−預り (its 正味財産 less the money), and a year's 科目 are 残高と予算's figures. An
// account that is neither money nor income or spending (the accounts in between, 預り金・仮受金) is carried from year
// to year and is no part of the 収支. The ledgers below take their balances before the period from
// read.ts where it has them, and say where they differ from it (nowhere, unless something is wrong).
// The journals are made again each time: once an item is paid, its row gives way to the payment's 発生 row. They are
// not the 弥生 journals of the same transactions (弥生 has some of them whole, from before the switch).

/** The account between a 発生 and its 決済, chosen as the export to 弥生 chooses it (yayoi-ledger/bridge-source.ts). */
export interface BridgeChoice {
  role: BridgeRole;
  /** Null: the books have no such account (the journals name it by the kind's usual name). */
  account: AccountRow | null;
}

export interface BridgeSource {
  ofTx(tx: Tx, item: Item | null): BridgeChoice;
  ofItem(item: Item): BridgeChoice;
}

export interface EntrySide {
  /** The account's id; `bridge:<role>` for a bridge the books have no account for; `unknown` for an id not found. */
  key: string;
  account: AccountRow | null;
  /** The kind of bridge, on the bridge's side. */
  bridge: BridgeRole | null;
}

export interface DoubleEntry {
  key: string;
  date: string;
  piece: JournalPiece;
  debit: EntrySide;
  credit: EntrySide;
  amountYen: number;
  tx: Tx | null;
  item: Item | null;
}

/** The side of the account between a 発生 and its 決済. */
export const bridgeSide = (choice: BridgeChoice): EntrySide => ({ key: choice.account ? choice.account.id : `bridge:${choice.role}`, account: choice.account, bridge: choice.role });

const PIECE_ORDER: Record<JournalPiece, number> = { both: 0, whole: 0, accrual: 1, payment: 2, open: 3 };

/**
 * Every journal of the book as it is now, oldest first: by the journal's day, then the order the transactions were put
 * in (発生 before 決済), then what is left of the items. Withdrawn transactions and items are not there.
 */
export function doubleEntries(ledger: LedgerStore, bridges: BridgeSource): DoubleEntry[] {
  const accounts = new Map(ledger.books.accounts().map((a) => [a.id, a]));
  const kindOf = (id: string) => accounts.get(id)?.kind;
  const plain = (id: string | null): EntrySide => {
    const account = id ? (accounts.get(id) ?? null) : null;
    return { key: account ? account.id : 'unknown', account, bridge: null };
  };
  const items = new Map(ledger.items({ includeVoided: true }).map((i) => [i.id, i]));

  const out: { entry: DoubleEntry; group: number; ord: number }[] = [];
  for (const tx of ledger.liveTxs()) {
    const item = tx.itemId ? (items.get(tx.itemId) ?? null) : null;
    for (const piece of piecesToWrite(tx, { accrual: false, payment: false })) {
      const choice = needsBridge(piece) ? bridges.ofTx(tx, item) : null;
      const e = entryOf(tx, piece, choice?.account?.id ?? null, kindOf);
      if (!e) continue;
      const side = (which: 'debit' | 'credit', id: string | null) => (choice && e.bridgeSide === which ? bridgeSide(choice) : plain(id));
      out.push({ entry: { key: `${tx.id}:${piece}`, date: e.date, piece, debit: side('debit', e.debitId), credit: side('credit', e.creditId), amountYen: tx.amountYen, tx, item }, group: 0, ord: tx.ord });
    }
  }
  let n = 0;
  for (const item of ledger.items()) {
    n += 1;
    if (item.openYen <= 0) continue;
    const list = bridgeSide(bridges.ofItem(item));
    const category = plain(item.categoryId);
    const receivable = item.kind === 'receivable';
    out.push({ entry: { key: `${item.id}:open`, date: item.accrualDate, piece: 'open', debit: receivable ? list : category, credit: receivable ? category : list, amountYen: item.openYen, tx: null, item }, group: 1, ord: n });
  }
  return out
    .sort((a, b) => (a.entry.date < b.entry.date ? -1 : a.entry.date > b.entry.date ? 1 : a.group - b.group || a.ord - b.ord || PIECE_ORDER[a.entry.piece] - PIECE_ORDER[b.entry.piece]))
    .map((x) => x.entry);
}

export interface SideInfo {
  key: string;
  name: string;
  sub: string;
  /** As the workbooks name it (accountBookName). */
  title: string;
  kind: AccountKind;
  group: string;
  role: GeneralLedgerRole;
}

/** A side as the ledgers file it: the account of the books, or the usual name of a bridge the books do not have. */
export function sideInfo(side: EntrySide): SideInfo {
  const a = side.account;
  if (a) return { key: side.key, name: a.name, sub: a.sub, title: accountBookName(a), kind: a.kind, group: a.grp, role: a.money === 1 ? 'money' : a.kind === 'income' || a.kind === 'expense' ? 'category' : 'list' };
  if (side.bridge) {
    const name = BRIDGE_DEFAULT_NAMES[side.bridge];
    return { key: side.key, name, sub: '', title: name, kind: side.bridge === 'receivable' || side.bridge === 'prepaid' ? 'asset' : 'liability', group: '', role: 'list' };
  }
  return { key: side.key, name: '（不明な科目）', sub: '', title: '（不明な科目）', kind: 'asset', group: '', role: 'list' };
}

export interface GeneralRow {
  entry: DoubleEntry;
  /** The side this account is on. */
  side: 'debit' | 'credit';
  /** After the row, debit side positive. */
  balance: number;
}

export interface GeneralAccount {
  info: SideInfo;
  /** Before the period, debit side positive. */
  opening: number;
  debitYen: number;
  creditYen: number;
  /** At the end of the period, debit side positive. */
  closing: number;
  rows: GeneralRow[];
}

export interface GeneralDifference {
  title: string;
  hereYen: number;
  bookYen: number;
}

export interface GeneralLedger {
  accounts: GeneralAccount[];
  debitYen: number;
  creditYen: number;
  net: { startYen: number; endYen: number; surplusYen: number };
  differences: GeneralDifference[];
}

/** Days inside one fiscal year (a 科目 starts from 0 on the year's first day). */
export interface LedgerPeriod {
  fiscalYear: number;
  from: string;
  to: string;
}

/** The period is two days of the fiscal year, in order (422 otherwise). */
export function checkPeriod(ledger: LedgerStore, period: LedgerPeriod): void {
  const { fiscalYear, from, to } = period;
  for (const [field, day] of [['from', from], ['to', to]] as const) {
    if (typeof day !== 'string' || !isCalendarDate(day)) throw new BooksValidationError(field, '日付は 2026-11-30 の形（年-月-日）で入力してください。');
  }
  if (to < from) throw new BooksValidationError('to', '終わりの日は、始めの日と同じかあとにしてください。');
  const year = fiscalRange(fiscalYear, ledger.startMonth());
  if (from < year.from || to > year.to) throw new BooksValidationError(from < year.from ? 'from' : 'to', `${fiscalYear}年度（${year.from}〜${year.to}）の中の日を指定してください。`);
}

const KIND_ORDER = new Map<AccountKind, number>(ACCOUNT_KINDS.map((k, i) => [k, i]));

/** The order of the ledgers: 資産 (the money accounts first), 負債, 純資産, 収入, 支出, each by its 見出し and name. */
export const compareSides = (x: SideInfo, y: SideInfo): number =>
  KIND_ORDER.get(x.kind)! - KIND_ORDER.get(y.kind)! ||
  (x.role === 'money' ? 0 : 1) - (y.role === 'money' ? 0 : 1) ||
  x.group.localeCompare(y.group, 'ja') ||
  x.name.localeCompare(y.name, 'ja') ||
  x.sub.localeCompare(y.sub, 'ja');

/** On the side the account grows on (`+ 0`: never "minus zero"). */
export const onOwnSide = (kind: AccountKind, debitPositive: number) => (normalSide(kind) === 'debit' ? debitPositive : -debitPositive) + 0;

/**
 * The accounts' ledgers of a period inside a fiscal year, from the journals of doubleEntries (all of them: the balances
 * before the period come from the earlier ones). A money account starts from 出納帳's balance (cashbook: with its 期首
 * when the account starts inside the period), a list account from every journal before the period, a 科目 from the
 * fiscal year's first day. An account without a balance or a row is left out.
 */
export function generalLedger(ledger: LedgerStore, entries: readonly DoubleEntry[], period: LedgerPeriod): GeneralLedger {
  checkPeriod(ledger, period);
  const { fiscalYear, from, to } = period;
  const yearFrom = fiscalRange(fiscalYear, ledger.startMonth()).from;

  const byKey = new Map<string, GeneralAccount>();
  const accountOf = (info: SideInfo): GeneralAccount => {
    let a = byKey.get(info.key);
    if (!a) {
      a = { info, opening: 0, debitYen: 0, creditYen: 0, closing: 0, rows: [] };
      byKey.set(info.key, a);
    }
    return a;
  };

  // The money accounts start from the book's own balance, also those no journal of the period touches.
  const books = new Map<string, { closingYen: number }>();
  for (const m of moneyBalances(ledger, to)) {
    const account = ledger.account(m.accountId);
    if (!account) continue;
    const book = cashbook(ledger, m.accountId, from, to);
    accountOf(sideInfo({ key: account.id, account, bridge: null })).opening = book.openingYen;
    books.set(account.id, { closingYen: book.closingYen });
  }

  for (const e of entries) {
    if (e.date > to) continue;
    for (const which of ['debit', 'credit'] as const) {
      const info = sideInfo(e[which]);
      const a = accountOf(info);
      const signed = which === 'debit' ? e.amountYen : -e.amountYen;
      if (e.date < from) {
        // Before the period: a 科目 counts from the year's first day, a list account from the start of the book.
        if (info.role === 'list' || (info.role === 'category' && e.date >= yearFrom)) a.opening += signed;
        continue;
      }
      if (which === 'debit') a.debitYen += e.amountYen;
      else a.creditYen += e.amountYen;
      a.rows.push({ entry: e, side: which, balance: 0 });
    }
  }

  let debitYen = 0;
  let creditYen = 0;
  let surplusYen = 0;
  let listsYen = 0;
  const differences: GeneralDifference[] = [];
  const actual = new Map(categoryTotals(ledger, fiscalYear, { from, through: to }).map((c) => [c.categoryId, c.actualYen]));
  for (const a of byKey.values()) {
    let balance = a.opening;
    for (const row of a.rows) {
      balance += row.side === 'debit' ? row.entry.amountYen : -row.entry.amountYen;
      row.balance = balance;
    }
    a.closing = balance;
    debitYen += a.debitYen;
    creditYen += a.creditYen;
    if (a.info.role === 'category') {
      surplusYen += a.creditYen - a.debitYen;
      // The period's income or spending of the 科目, against 残高と予算's figure of the same days.
      const here = onOwnSide(a.info.kind, a.debitYen - a.creditYen);
      const book = actual.get(a.info.key) ?? 0;
      actual.delete(a.info.key);
      if (here !== book) differences.push({ title: a.info.title, hereYen: here, bookYen: book });
    } else if (a.info.role === 'list') {
      listsYen += a.closing;
    } else {
      const book = books.get(a.info.key);
      if (book && book.closingYen !== a.closing) differences.push({ title: a.info.title, hereYen: a.closing, bookYen: book.closingYen });
    }
  }
  // A 科目 the book counts and no journal names.
  for (const [id, book] of actual) {
    if (book !== 0) differences.push({ title: sideInfo({ key: id, account: ledger.account(id), bridge: null }).title, hereYen: 0, bookYen: book });
  }
  // Everything of 貸借対照表 that is not money (未収＋前払−未払−前受−預り): taken as 正味財産 − the money, so that a
  // line the balance sheet gains (預り, 2026-12-12) is checked here without a change.
  const end = balanceSheet(ledger, to);
  const bookListsYen = end.netYen - end.moneyYen;
  if (listsYen !== bookListsYen) differences.push({ title: '口座のほかの資産と負債（未収・未払・前払・前受・預り）の合計', hereYen: listsYen, bookYen: bookListsYen });

  // 正味財産 before the period: the day before, with the 期首 of the accounts that start inside the period.
  const before = addDays(from, -1);
  const openingsAdded = ledger
    .openings()
    .filter((o) => {
      const start = addDays(o.onDate, -1);
      return from <= start && start <= to;
    })
    .reduce((s, o) => s + o.amountYen, 0);
  const net = { startYen: balanceSheet(ledger, before).netYen + openingsAdded, endYen: end.netYen, surplusYen };

  const accounts = [...byKey.values()].filter((a) => a.opening !== 0 || a.rows.length > 0).sort((x, y) => compareSides(x.info, y.info));
  return { accounts, debitYen, creditYen, net, differences };
}
