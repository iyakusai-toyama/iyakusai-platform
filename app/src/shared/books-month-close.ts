// 月の締め (第 3 弾 R8, 担当 D, 2026-12-12; 見直し_v1.md §5.3 (e), 委員長の決定 Q5「会計の確定が締める」). やること shows the
// next month to close with its checks; 会計の確定 closes it, which moves the book's 締めの日 (ledger.closedThrough, the one
// 会計設定 › 期首残高と締め changes) to the month's last day, and can take the last close back. Months close in
// order from the one after the 締めの日; since K3 (2026-12-20) the person chooses up to which month, and the months up to
// it close at once (the first close offers the month before today's). Each month of the book has its sheet for the 役員会
// (口座の残高・その月の収支・予算の残り・実査の結果); before its close the sheet says that its figures may still change. Behind the switch 'month-close' (off by default), after the switch to the
// single-entry book (版 '2') only. The design of the checks: app/docs/books-month-close.md.

export const MONTH_CLOSE_FEATURE = 'month-close';

/** A month: 2026-11. */
export const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The checks of a month, in the order the screen shows them. `backup` is there only while 控えの取り込み is on (2026-12-26). */
export const CLOSE_CHECK_KEYS = ['statements', 'filebox', 'claims', 'backup', 'balances', 'cash', 'yayoi'] as const;
export type CloseCheckKey = (typeof CLOSE_CHECK_KEYS)[number];

/**
 * A check's state. None of them stops the close (since 2026-12-31): the screen shows what is left, and the close's
 * reason (the record of the 締めの日) names it.
 * - ok: done;
 * - open: something is left, counted by the app;
 * - off: the part is not used (its switch is off, or there is nothing it applies to);
 * - unknown: the app cannot check it (残高の一致 without a statement to compare), or it is for a person to look at
 *   (弥生への未反映, a difference of 残高の一致, 控えの未処理).
 */
export type CloseCheckState = 'ok' | 'open' | 'off' | 'unknown';

// The items by their names only (2026-12-20): their badge says the state. 「未処理の明細 0」 read as a count of 0 next to
// 「残りあり」, and 「未処理の明細なし」 (#355) as the opposite of it (the bookkeeping test done again the same day).
export const CLOSE_CHECK_LABELS: Record<CloseCheckKey, string> = {
  statements: '未処理の明細（口座ごと）',
  filebox: '未処理の証憑',
  claims: '確認待ちの立替',
  backup: '控えの未処理',
  balances: '口座ごとに残高が一致',
  cash: '現金の実査',
  yayoi: '弥生への未反映（並走中）',
};

/** The words of a state on its badge. */
export const CLOSE_STATE_LABELS: Record<CloseCheckState, string> = {
  ok: '済み',
  open: '残りあり',
  off: '使っていない機能',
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
  /** What is left in a few words (open): the close's record keeps them after the item's name. */
  left?: string;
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

/**
 * The close the screen shows (K3, 2026-12-20): from the month after the 締めの日 (on the first close, the book's first
 * month) up to the month chosen, closed at once. The checks are the chosen month's: each counts what is dated up to
 * its last day, so what is left of the months before it is in them too.
 */
export interface MonthCloseTarget {
  /** The month the close goes up to (the 締めの日 becomes its last day). */
  month: string;
  /** 2026年11月 */
  label: string;
  /** 11月 */
  shortLabel: string;
  /** The first month the close takes in: the one after the 締めの日, or the book's first month on the first close. */
  firstMonth: string;
  /** 2026年1月〜11月 when the close takes in more than one month, else the label. */
  rangeLabel: string;
  /** 1月〜11月 (with the years when they differ) or 11月: the words of the button. */
  rangeShortLabel: string;
  /** How many months the close takes in (1 when it is the next month alone). */
  months: number;
  /** The first day of the first month it takes in. */
  from: string;
  to: string;
  /** The month is over (today is after its last day): only then can it be closed. */
  ended: boolean;
  /** The first day it can be closed (the day after its last day). */
  closableFrom: string;
  /** Nothing was closed yet: the first month is the book's first (its earliest 期首, else its first transaction). */
  first: boolean;
  checks: CloseCheck[];
  /** Closing is available once the month has ended. Also read by older screens. */
  ready: boolean;
}

/** The last month closed (the 締めの日 is its last day). */
export interface MonthCloseLast {
  month: string;
  label: string;
  shortLabel: string;
  /** The first month that close took in (several when they were closed at once), and its words. */
  firstMonth: string;
  rangeLabel: string;
  rangeShortLabel: string;
  /** The 締めの日 a 解除 puts back (null: nothing closed). */
  reopensTo: string | null;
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
  /** Closed reports for older screens still running when the app is updated. */
  closedMonths: { month: string; label: string }[];
  /** The months whose sheet can be opened, newest first: from today's month (or the last one closed) to the book's first. */
  sheetMonths: { month: string; label: string; closed: boolean }[];
  /**
   * The months the close can go up to, oldest first: from target.firstMonth to the last month that is over (the month
   * before today's). Only the first month when none of them is over yet (it is shown, and waits).
   */
  choices: { month: string; label: string }[];
  /** The month offered when none is asked for (AI の案): the month before today's on the first close, else the next one. */
  defaultMonth: string;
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

/** The sheet of a month for the 役員会 (one page). Counted by ledger/read.ts. */
export interface MonthCloseSheet {
  month: string;
  label: string;
  from: string;
  to: string;
  fiscalYear: number;
  fiscalFrom: string;
  fiscalTo: string;
  closedThrough: string | null;
  /** The month is not closed yet: its figures may still change. */
  provisional: boolean;
  /** The month is over; until then what is dated later in it (a payment to come) is counted too. */
  ended: boolean;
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

/** 2026年1月〜11月, 2025年4月〜2026年3月, or 2026年11月 for one month. */
export function monthRangeLabel(first: string, last: string): string {
  if (first === last) return monthLabel(last);
  return first.slice(0, 4) === last.slice(0, 4) ? `${monthLabel(first)}〜${monthShortLabel(last)}` : `${monthLabel(first)}〜${monthLabel(last)}`;
}

/** 1月〜11月 (with the years when they differ), or 11月 for one month. */
export function monthRangeShortLabel(first: string, last: string): string {
  if (first === last) return monthShortLabel(last);
  return first.slice(0, 4) === last.slice(0, 4) ? `${monthShortLabel(first)}〜${monthShortLabel(last)}` : monthRangeLabel(first, last);
}

/** The months from one to another, both in (none when the first is after the last). */
export function monthsBetween(first: string, last: string): string[] {
  const out: string[] = [];
  for (let m = first; m <= last; m = nextMonth(m)) out.push(m);
  return out;
}
