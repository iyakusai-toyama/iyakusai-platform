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
}
