// The reports of the single-entry book (版 '2', 担当 P1-5, 2026-12-04): 残高と予算 (the money in each account on a day
// and over the year, the year's income and spending per 科目 against the budget), 出納帳 (one account's book by 日付
// with its balance after each row), 未収・未払 and 貸借対照表 on a day with the year's check, and 期首 (each account's
// starting balance) with 締めの日. The server only names what ledger/read.ts counts (数え方の定義, 書き込み口の形 §5):
// nothing here or on the screens counts on its own. Synthetic data only in tests; no personal data in this file.

import type { ItemOwner, OpenItemKind, TxKind, TxSource } from './books-ledger.js';

/** Who keeps an item of 未収・未払, as the screens say it. */
export const REPORT_OWNER_LABELS: Record<ItemOwner, string> = {
  payments: '入金確認（請求）',
  claim: '立替精算',
  bill: '届いた請求書',
  cash: '現金',
  purchase: '購入申請',
  migration: '前の帳簿から移したもの',
  yayoi: '弥生から取り込んだもの',
};

// ---- 残高と予算 (GET /api/books/ledger/report)

export interface ReportBalanceRow {
  accountId: string;
  title: string;
  /** The balance at the end of `asOf`. */
  balanceYen: number;
}

export interface ReportYearMoneyRow {
  accountId: string;
  title: string;
  /** At the end of the day before the year. */
  openingYen: number;
  inYen: number;
  outYen: number;
  /** At the end of the year's last day. */
  closingYen: number;
}

export interface ReportCategoryRow {
  categoryId: string;
  title: string;
  kind: 'income' | 'expense';
  group: string;
  fromTxYen: number;
  fromItemsYen: number;
  actualYen: number;
}

export interface ReportBudgetRow {
  accountName: string;
  /** The 科目 (its name opens 帳簿 narrowed to it, 2026-12-11). */
  categoryId: string;
  kind: 'income' | 'expense';
  group: string;
  budgetYen: number | null;
  actualYen: number;
  committedYen: number;
  remainingYen: number | null;
}

/** The transactions that move money within some days: how many, and the 収入 and 支出 among them (a 移動 is counted only). */
export interface MoneyMoves {
  count: number;
  inYen: number;
  outYen: number;
}

export interface LedgerReport {
  fiscalYear: number;
  from: string;
  to: string;
  /** The day the balances are of (its end): asked for, or today within the year. */
  asOf: string;
  today: string;
  closedThrough: string | null;
  balances: ReportBalanceRow[];
  balancesTotalYen: number;
  /**
   * Why the balances are, or are not, today's (2026-12-28, 練習場の声「日付を変えても残高が変わらない」): the money that
   * moved from the day asked for to today (left out), that is still to move by the day asked for (counted in, a day to
   * come), and that is to move after both (left out).
   */
  balancesMoves: { sinceThen: MoneyMoves; aheadIn: MoneyMoves; aheadLeft: MoneyMoves };
  yearMoney: ReportYearMoneyRow[];
  surplus: { incomeYen: number; expenseYen: number; surplusYen: number };
  categories: ReportCategoryRow[];
  budget: ReportBudgetRow[];
  /** The budget as entered (科目名 → 円), for the editor (PUT /api/books/budget). */
  budgetLines: { accountName: string; amountYen: number }[];
  /** The names of income and spending 科目 a budget can be set for. */
  budgetNames: { name: string; kind: 'income' | 'expense'; group: string; active: boolean }[];
  /**
   * The year's 収入・支出 of each month (2026-12-20, N9): surplus of the month's days (by 発生日, with what is still owed),
   * as 財務レポート's monthly figures are counted; every month of the year, so they add up to `surplus`.
   */
  months: ReportMonthRow[];
  /**
   * The year's 収入・支出 of each 部局 (2026-12-20, 記帳テスト C-5): counted as `surplus` (by 発生日, with what is still
   * owed), in the committee's order of departments, those without one last; the rows add up to `surplus`.
   */
  departments: ReportDepartmentRow[];
}

/** A 部局's income and spending of the year (those of the transactions and items with that 部局). */
export interface ReportDepartmentRow {
  /** Empty: no 部局 was given (部局なし). */
  department: string;
  incomeYen: number;
  expenseYen: number;
  surplusYen: number;
}

export interface ReportMonthRow {
  /** YYYY-MM. */
  month: string;
  /** The month's first and last day. */
  from: string;
  through: string;
  incomeYen: number;
  expenseYen: number;
  surplusYen: number;
}

// ---- 出納帳 (GET /api/books/ledger/cashbook)

export interface CashbookAccount {
  accountId: string;
  title: string;
  active: boolean;
}

export interface CashbookLine {
  txId: string;
  number: string;
  date: string;
  accrualDate: string;
  kind: TxKind;
  kindLabel: string;
  source: TxSource;
  sourceLabel: string;
  counterparty: string;
  memo: string;
  department: string;
  /** The 科目, or for a 移動 the other account ("普通預金 → 現金"). */
  what: string;
  inYen: number;
  outYen: number;
  balanceYen: number;
}

export interface LedgerCashbook {
  accounts: CashbookAccount[];
  /** Null when there is no money account yet. */
  account: CashbookAccount | null;
  from: string;
  to: string;
  /** At the end of the day before `from` (the account's 期首 when it starts inside the range). */
  openingYen: number;
  rows: CashbookLine[];
  /** At the end of `to`. */
  closingYen: number;
}

// ---- 未収・未払 (GET /api/books/ledger/open-items)

/**
 * An item of the list as it is now (P1-9, 2026-12-07): the list is of the day asked for, this is of today, so that a
 * day in the past shows what was settled since. 清算済にする・取り消す (POST /api/books/ledger/items/:itemId/settle・
 * void) are for the items no other screen keeps: 移行 (the switch) and 弥生 (its import).
 */
export interface OpenItemNow {
  version: number;
  state: 'open' | 'settled';
  /** What is left of it now. */
  openYen: number;
  /** What was paid or received on it now (its live transactions). */
  settledYen: number;
  /** 清算済にする・取り消す here. */
  here: boolean;
  /** Where it is settled instead (立替精算・入金確認…), when not here. */
  elsewhere: string | null;
  /** Its latest live transaction (its number and day), once something was paid or received on it. */
  lastTx: { number: string; date: string } | null;
}

/** 清算済にした・取り消した (on this screen), newest first: the record stays after the item leaves the list. */
export interface ClosedItemLine {
  /** The revision's id (the key of the row). */
  id: number;
  itemId: string;
  at: string;
  actorName: string;
  kindLabel: string;
  counterparty: string;
  memo: string;
  /** The amount settled, or withdrawn. */
  amountYen: number;
  /** What was done, in words (清算済にしました（日付・口座・取引の番号）／取り消しました…). */
  text: string;
  reason: string;
}

/** The answer of 清算済にする・取り消す. */
export interface OpenItemActionResult {
  /** What was done, in words (the screen's notice). */
  notice: string;
  /** The transaction 清算済にする made (null for 取り消す). */
  tx: { id: string; number: string } | null;
}

export interface OpenTxNow {
  version: number;
  number: string;
  plannedDate: string;
  accountId: string | null;
}

export interface OpenItemLine {
  kind: OpenItemKind;
  kindLabel: string;
  via: 'item' | 'tx';
  id: string;
  /** Who keeps it: the feature's name, or for a transaction its number and where it came from. */
  ownerLabel: string;
  accrualDate: string;
  /** For a transaction: the day its money moved (after the day asked for). */
  moneyDate: string | null;
  openYen: number;
  categoryTitle: string;
  counterparty: string;
  memo: string;
  department: string;
  /** An item's state now (null for a transaction's line). */
  now: OpenItemNow | null;
  /**
   * A transaction whose money has not moved yet, that 清算済にする can move to the day it was paid (2026-12-28): its
   * version, the planned day and account. null: an item's line, one paid since the day of the list, or another screen's.
   */
  tx: OpenTxNow | null;
}

export interface PrepaidLine {
  kind: 'prepaid' | 'deferred';
  kindLabel: string;
  txId: string;
  number: string;
  date: string;
  accrualDate: string;
  amountYen: number;
  categoryTitle: string;
  counterparty: string;
  memo: string;
}

export interface LedgerOpenItems {
  date: string;
  receivable: OpenItemLine[];
  payable: OpenItemLine[];
  receivableYen: number;
  payableYen: number;
  prepaid: PrepaidLine[];
  /** The money accounts in use, for 清算済にする (the account the money moved through). */
  moneyAccounts: { id: string; title: string }[];
  /** 清算済にした・取り消した on this screen, newest first (at most 20). */
  closed: ClosedItemLine[];
  /**
   * 請求管理's invoices of the year not paid yet (2026-12-20, K7). The single-entry book takes an invoice in when it is
   * paid, so they are not 未収 above nor in 貸借対照表: listed apart, as they are today. null: 請求管理 is not there.
   */
  invoices: OpenInvoices | null;
}

/** An invoice of 請求管理 not paid yet (未入金・一部入金), as the open items list it. */
export interface OpenInvoiceLine {
  invoiceId: string;
  number: string;
  orgName: string;
  state: 'open' | 'partial';
  amountYen: number;
  paidYen: number;
  /** What is still to come: the amount − what was paid. */
  openYen: number;
  issuedOn: string | null;
  dueOn: string | null;
  overdue: boolean;
}

export interface OpenInvoices {
  fiscalYear: number;
  /** The day their state is of (today, in Japan), whatever day the list above is of. */
  today: string;
  /** Past their deadline first, then by deadline (as 請求管理's 未入金). */
  rows: OpenInvoiceLine[];
  totalYen: number;
  /** The invoices of the other years not paid yet (請求管理 shows them under their own year): how many, and their rest. */
  otherYears: { count: number; totalYen: number };
}

// ---- 貸借対照表 (GET /api/books/ledger/balance-sheet)

export interface LedgerBalanceSheet {
  date: string;
  fiscalYear: number;
  moneyYen: number;
  receivableYen: number;
  prepaidYen: number;
  /** 仮払金: handed out and not settled yet (an 資産; 0 when none). */
  advanceYen: number;
  assetsYen: number;
  payableYen: number;
  deferredYen: number;
  /** 預り金・仮受金: money held for others (a 負債; 0 when none). */
  heldYen: number;
  liabilitiesYen: number;
  netYen: number;
  byAccount: ReportBalanceRow[];
  /** Each 預り金・仮受金 account that has had money (empty when none). */
  byHeld: ReportBalanceRow[];
  /** Each 仮払金 account that has had money (empty when none). */
  byAdvance: ReportBalanceRow[];
  /** The check of the fiscal year (検算): the change of 正味財産 against the year's 収支差額. */
  check: {
    fiscalYear: number;
    from: string;
    to: string;
    netStartYen: number;
    netEndYen: number;
    surplusYen: number;
    differenceYen: number;
    openingsAddedYen: number;
    unexplainedYen: number;
  };
}

// ---- 期首と締め (GET /api/books/ledger/openings, PUT …/openings/:accountId, PUT …/closed-through)

export interface LedgerChangeView {
  at: string;
  actorName: string;
  /** What changed, in words. */
  text: string;
  reason: string;
}

export interface OpeningView {
  accountId: string;
  title: string;
  active: boolean;
  /** Null: no 期首 yet (the balance starts at 0 before its first transaction). */
  onDate: string | null;
  amountYen: number | null;
  /** 0 when there is none (the version a first save sends). */
  version: number;
  updatedAt: string | null;
  updatedByName: string | null;
  /** The 日付 of the account's first live transaction: a 期首 must be on or before it. */
  firstTxDate: string | null;
  history: LedgerChangeView[];
}

export interface LedgerOpenings {
  accounts: OpeningView[];
  closedThrough: string | null;
  closedHistory: LedgerChangeView[];
}
