// 月の締め (第 3 弾 R8, 担当 D, 2026-12-12; 見直し_v1.md §5.3 (e), 委員長の決定 Q5「会計の確定が締める」). やること shows the
// next month to close with its checks; 会計の確定 closes it, which moves the book's 締めの日 (ledger.closedThrough, the one
// 設定 › 期首と締め changes) to the month's last day, and can take the last close back (with a reason). Months close in
// order: the next month is always the one after the 締めの日. A closed month has its sheet for the 役員会 (口座の残高・
// その月の収支・予算の残り・実査の結果). Behind the switch 'month-close' (off by default), after the switch to the
// single-entry book (版 '2') only. The design of the checks: app/docs/books-month-close.md.

export const MONTH_CLOSE_FEATURE = 'month-close';

/** A month: 2026-11. */
export const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The checks of a month, in the order the screen shows them. */
export const CLOSE_CHECK_KEYS = ['statements', 'filebox', 'claims', 'balances', 'cash', 'yayoi'] as const;
export type CloseCheckKey = (typeof CLOSE_CHECK_KEYS)[number];

/**
 * A check's state (AI の案, 2026-12-12: which ones stop the close):
 * - ok: done;
 * - open: something is left (counted by the app): stops the close;
 * - off: the part is not used (its switch is off, or there is nothing it applies to): does not stop;
 * - unknown: the app cannot check it (残高の一致 without a statement to compare), or what is left does not stop the
 *   close (弥生への未反映: the chair, 2026-12-12; a difference of 残高の一致 while the chair is asked, A-4a): does not
 *   stop; the screen asks the person to check it by hand, and the close's reason (the record of the 締めの日) names it.
 */
export type CloseCheckState = 'ok' | 'open' | 'off' | 'unknown';

export const CLOSE_CHECK_LABELS: Record<CloseCheckKey, string> = {
  statements: '未処理の明細 0（口座ごと）',
  filebox: '未処理の証憑 0',
  claims: '確認待ちの立替 0',
  balances: '口座ごとに残高が一致',
  cash: '現金の実査',
  yayoi: '弥生への未反映 0（並走中）',
};

/** The words of a state on its badge. */
export const CLOSE_STATE_LABELS: Record<CloseCheckState, string> = {
  ok: '済み',
  open: '残りあり',
  off: '対象外',
  unknown: '手で確認',
};

/** One line of a check: an account (明細・実査). */
export interface CloseCheckPart {
  name: string;
  state: CloseCheckState;
  text: string;
}

/** What a part gives for a check (ctx.addCloseCheck): its state, its line and, if any, one line per account. */
export interface CloseCheckResult {
  state: CloseCheckState;
  text: string;
  parts?: CloseCheckPart[];
  /** The screen where it is done, in place of the check's own (残高照合: 口座's statement, 2026-12-12 A-4a). */
  section?: string | null;
}

export interface CloseCheck extends Omit<CloseCheckResult, 'section'> {
  key: CloseCheckKey;
  label: string;
  parts: CloseCheckPart[];
  /** The screen where it is done (#/books/<section>), when there is one. */
  section: string | null;
}

/** The month to close next. */
export interface MonthCloseTarget {
  month: string;
  /** 2026年11月 */
  label: string;
  /** 11月 */
  shortLabel: string;
  from: string;
  to: string;
  /** The month is over (today is after its last day): only then can it be closed. */
  ended: boolean;
  /** The first day it can be closed (the day after its last day). */
  closableFrom: string;
  /** Nothing was closed yet: the first month is the book's first (its earliest 期首, else its first transaction). */
  first: boolean;
  checks: CloseCheck[];
  /** Over, and no check is 'open'. */
  ready: boolean;
}

/** The last month closed (the 締めの日 is its last day). */
export interface MonthCloseLast {
  month: string;
  label: string;
  shortLabel: string;
  /** Who set the 締めの日 to this day, when, and why (the record of the 締めの日); null when not found. */
  closedAt: string | null;
  closedByName: string | null;
  reason: string;
}

export interface MonthCloseView {
  today: string;
  closedThrough: string | null;
  target: MonthCloseTarget;
  last: MonthCloseLast | null;
  /** The closed months whose sheet can be opened, newest first (up to a year). */
  closedMonths: { month: string; label: string }[];
  canEdit: boolean;
}

export interface MonthCloseMoneyRow {
  accountId: string;
  title: string;
  openingYen: number;
  inYen: number;
  outYen: number;
  closingYen: number;
}

export interface MonthCloseCashCount {
  accountId: string;
  title: string;
  /** null: no count in the month or after it. */
  countedOn: string | null;
  countedYen: number | null;
  bookYen: number | null;
  differenceYen: number | null;
  reason: string;
  countedByName: string;
  witnessName: string;
  /** The count is after the month's last day (none in the month). */
  afterMonth: boolean;
}

/** The sheet of a closed month for the 役員会 (one page). Counted by ledger/read.ts. */
export interface MonthCloseSheet {
  month: string;
  label: string;
  from: string;
  to: string;
  fiscalYear: number;
  fiscalFrom: string;
  fiscalTo: string;
  closedThrough: string;
  closedAt: string | null;
  closedByName: string | null;
  reason: string;
  /** Each money account in the month, by 日付. */
  money: MonthCloseMoneyRow[];
  /** The month's income and spending by 発生日, per 科目. */
  categories: { title: string; kind: 'income' | 'expense'; actualYen: number }[];
  incomeYen: number;
  expenseYen: number;
  /** The year's budget against the actual figures up to the month's last day (by 発生日); lines with a budget only. */
  budget: { accountName: string; kind: 'income' | 'expense'; budgetYen: number; actualYen: number; remainingYen: number }[];
  /** null: 現金出納帳 is not used (its switch is off) or there is no cash account. */
  cash: MonthCloseCashCount[] | null;
  /** When the sheet was made (now). */
  madeAt: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function monthOf(day: string): string {
  return day.slice(0, 7);
}

/** The first and the last day of a month. */
export function monthRange(month: string): { from: string; to: string } {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${pad(last)}` };
}

/** The month after (or with n, n months after; n may be negative). */
export function nextMonth(month: string, n = 1): string {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7)) - 1 + n;
  const yy = y + Math.floor(m / 12);
  const mm = ((m % 12) + 12) % 12;
  return `${yy}-${pad(mm + 1)}`;
}

export function monthLabel(month: string): string {
  return `${Number(month.slice(0, 4))}年${Number(month.slice(5, 7))}月`;
}

export function monthShortLabel(month: string): string {
  return `${Number(month.slice(5, 7))}月`;
}
