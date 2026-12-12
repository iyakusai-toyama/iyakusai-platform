// 財務レポート of the single-entry book (版 '2', 2026-12-12): the year's figures up to a day on one report, to print
// (the browser's 「PDF に保存」 makes the PDF) or to save as CSV — for the 役員会's monthly report and for the year's
// statements. 収支計算書 (each 科目 against its budget, by 発生日), the same by month, 貸借対照表 at the year's start
// and on the day, each account's money in and out, what is owed by where it is kept, and the check (検算). Behind the
// switch 'financial-report' (off by default). The server only picks what ledger/read.ts counts (ledger/financial.ts):
// the screens show the lines as they come. Synthetic data only in tests; no personal data in this file.

import type { ItemOwner } from './books-ledger.js';
import type { ReportYearMoneyRow } from './books-ledger-reports.js';

export const FINANCIAL_REPORT_FEATURE = 'financial-report';

/** A month of the report: its first day, and its last day (the report's day for the last month). */
export interface FinancialMonth {
  /** 2026-11. */
  month: string;
  /** 11月. */
  label: string;
  from: string;
  through: string;
}

/** Figures of a 科目 name (補助科目 together, as the budget is set) or of a total: budget, what arose, by month. */
export interface FinancialFigures {
  /** Null without a budget. */
  budgetYen: number | null;
  actualYen: number;
  /** budget − actual (income: what has not come in yet, below 0 what came in beyond it); null without a budget. */
  remainingYen: number | null;
  /** What arose in each month of `months`, in their order. */
  byMonth: number[];
}

export interface FinancialStatementRow extends FinancialFigures {
  /** The 科目 name (its 補助科目 together). */
  name: string;
  kind: 'income' | 'expense';
  group: string;
}

/** A line of 貸借対照表, at the end of the day before the year and at the end of the report's day. */
export interface FinancialSheetLine {
  key: string;
  section: 'assets' | 'liabilities' | 'net';
  title: string;
  /** 0: a total, 1: a line, 2: an account under the line above it. */
  level: 0 | 1 | 2;
  startYen: number;
  endYen: number;
  /** endYen − startYen. */
  changeYen: number;
}

/** What is owed on the day, by kind and by where it is kept (立替精算・入金確認…, or a transaction). */
export interface FinancialOpenGroup {
  kind: 'receivable' | 'payable' | 'prepaid' | 'deferred';
  kindLabel: string;
  /** The feature keeping it, or 'tx': a transaction whose money moved on another day than it arose. */
  source: ItemOwner | 'tx';
  sourceLabel: string;
  count: number;
  amountYen: number;
}

/** The money and 正味財産 at the end of a month's last day counted (the report's day for the last month): the trend chart. */
export interface FinancialMonthEnd {
  month: string;
  /** The day of the figures (its end). */
  date: string;
  moneyYen: number;
  netYen: number;
}

/** A spending line above this is listed apart with its receipts (薬窓会: 5 万円を超える領収証の一覧; AI の案: more than, not at). */
export const LARGE_EXPENSE_YEN = 50_000;

/** A transaction's or an item's part of a 科目 (収入明細・支出明細, 2026-12-12). */
export interface FinancialDetailLine {
  /** Unique in the report (a 付け替え is a line in each 科目 it touches). */
  key: string;
  via: 'tx' | 'item';
  /** The transaction's number (empty for an item). */
  number: string;
  /** 収入・支出・付け替え, or 未収・未払 for what is still owed. */
  kindLabel: string;
  accrualDate: string;
  /** The day its money moved (収入・支出); null for a 付け替え and for what is still owed. */
  date: string | null;
  /** The 科目 with its 補助科目. */
  title: string;
  counterparty: string;
  memo: string;
  department: string;
  /** What it adds to the 科目 (a 付け替え may take some away: below 0). */
  amountYen: number;
  /** Receipts attached: the transaction's, and the 立替精算's it paid back; null where there can be none (付け替え, an item of another list). */
  receipts: number | null;
  /** Where it came from (手入力・立替精算・入金確認…). */
  sourceLabel: string;
}

/** The lines of a 科目 name (補助科目 together, as 収支計算書's row): their total is that row's 実績. */
export interface FinancialDetailGroup {
  name: string;
  kind: 'income' | 'expense';
  totalYen: number;
  lines: FinancialDetailLine[];
}

/** A 部局's income and spending (of the transactions and items with that 部局; empty: none given). */
export interface FinancialDepartment {
  department: string;
  incomeYen: number;
  expenseYen: number;
  surplusYen: number;
}

/** Money to come in or go out after the day (未収・未払 on the day), with the day it is due. */
export interface FinancialUpcoming {
  key: string;
  kind: 'receivable' | 'payable';
  kindLabel: string;
  /** The due day of an item, or the day the money of a transaction moved; null when none was given. */
  due: string | null;
  accrualDate: string;
  counterparty: string;
  memo: string;
  title: string;
  sourceLabel: string;
  amountYen: number;
}

/** A month's figures for 今月と前の月. */
export interface FinancialMonthFigures {
  /** 2026年11月. */
  label: string;
  from: string;
  through: string;
  incomeYen: number;
  expenseYen: number;
  surplusYen: number;
  /** At the end of `through`. */
  moneyYen: number;
  netYen: number;
}

/** GET /api/books/ledger/financial-report?fiscalYear=&date= */
export interface LedgerFinancialReport {
  fiscalYear: number;
  yearFrom: string;
  yearTo: string;
  /** The last day counted (its end): the day asked for, or today kept inside the year. */
  date: string;
  today: string;
  closedThrough: string | null;
  /** When the report was made (ISO). */
  madeAt: string;
  months: FinancialMonth[];
  /** 収支計算書: the income 科目 first, then the spending ones, each with its group. */
  statement: FinancialStatementRow[];
  income: FinancialFigures;
  expense: FinancialFigures;
  /** income − expense (the budget's only when both sides have one). */
  surplus: FinancialFigures;
  /** Whether the year has a budget at all. */
  budgetSet: boolean;
  /** 貸借対照表: assets, then liabilities, then 正味財産. */
  sheet: FinancialSheetLine[];
  /** The day of the start column: the day before the year (its end). */
  startDate: string;
  /** Each money account from the year's start to the day (by 日付). */
  money: ReportYearMoneyRow[];
  /** The money and 正味財産 at the end of each month of `months` (グラフ, 2026-12-12); the year's start is the sheet's start column. */
  monthEnds: FinancialMonthEnd[];
  open: FinancialOpenGroup[];
  /** The change of 正味財産 against the 収支差額 of the same days (検算). */
  check: {
    netStartYen: number;
    netEndYen: number;
    surplusYen: number;
    /** 期首 of accounts that start inside the period: they change the net without being income. */
    openingsAddedYen: number;
    differenceYen: number;
    /** difference − openingsAdded: 0 unless something is wrong. */
    unexplainedYen: number;
  };
  /** 今月と前の月 (2026-12-12): the month of the day (its first day, or the year's, to the day) and the whole month before it. */
  compare: { previous: FinancialMonthFigures; current: FinancialMonthFigures };
  /** Income and spending per 部局, those without one last. */
  departments: FinancialDepartment[];
  /** 未収・未払 on the day, by the day due (those without one last). */
  upcoming: FinancialUpcoming[];
  /** 収入明細・支出明細: a group per row of 収支計算書 that has lines, in its order. */
  details: FinancialDetailGroup[];
  /** The spending lines above LARGE_EXPENSE_YEN, by 発生日. */
  large: FinancialDetailLine[];
}
