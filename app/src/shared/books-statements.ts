// 口座：明細から記帳 (第 2 弾, 2026-12-12, 要件 C): the lines of a bank statement, kept per money account (A-1: the
// lines, their import from a CSV, in and out, and their state). The rules shared by the server and the screens.
// Synthetic data only in tests; no personal data in this file.
// The design: _目録/設計/会計の使いやすさ見直し_20261211/見直し_v1.md §5.3 (a) (the committee's drive).

import type { BankStatementAvailability, BankStatementImportResponse } from './bank.js';
import { yen } from './books.js';
import { isSuspenseAccount } from './books-ledger.js';
import { PAYMENT_LIMITS, parseStatementAmount, readStatementRow, type StatementRowInput } from './payments.js';

/**
 * 未処理 (nothing done yet), 登録済み (the same bank line is tied to the book: by this account's statement, or by
 * 入金確認's 入金から記帳 or its 別に記帳済み mark), 対象外 (set aside with a note; it can be put back).
 */
export const STATEMENT_LINE_STATES = ['open', 'booked', 'excluded'] as const;
export type StatementLineState = (typeof STATEMENT_LINE_STATES)[number];
export const STATEMENT_LINE_STATE_LABELS: Record<StatementLineState, string> = { open: '未処理', booked: '登録済み', excluded: '帳簿に入れない' };

export const STATEMENT_LIMITS = {
  /** Rows of one import (the same as 入金確認's). */
  rows: PAYMENT_LIMITS.statementRows,
  /** Lines one list answers with (AI の案): more are cut, newest kept, and `truncated` says so. */
  shown: 2000,
  /** Lines set aside or put back in one action (AI の案). */
  bulk: 200,
  note: 200,
  label: 100,
  /** Imports the overview lists (newest first). */
  imports: 50,
} as const;

export const STATEMENT_LINE_ID = /^sl_[0-9a-f]{16}$/;
export const STATEMENT_IMPORT_ID = /^sm_[0-9a-f]{16}$/;

export type StatementLineRead =
  | { kind: 'line'; direction: 'in' | 'out'; date: string; description: string; amountYen: number; balanceYen: number | null }
  | { kind: 'unreadable'; reason: string };

/**
 * One row of a statement, money in or money out. The two forms of money out are the ones 入金確認 already tells apart
 * (readStatementRow, and the bank API's rows): an amount in the withdrawal column, or a negative amount in the deposit
 * column (a one-column statement). Anything else is unreadable, with the reason; nothing is guessed (a negative
 * amount in the withdrawal column, amounts in both columns).
 * A row read as money in is exactly 入金確認's deposit (the same function reads it), so the same bank line gets the
 * same key (ledger/line-key.ts) from both imports. A row read as money out goes through the same reading of the date,
 * the description and the balance.
 */
export function readStatementLine(row: Omit<StatementRowInput, 'line'>): StatementLineRead {
  const withdrawal = parseStatementAmount(row.withdrawal);
  if (withdrawal === 'invalid') return { kind: 'unreadable', reason: `出金額「${row.withdrawal.trim()}」が数字になっていません` };
  const deposit = parseStatementAmount(row.deposit);
  if (deposit === 'invalid') return { kind: 'unreadable', reason: `入金額「${row.deposit.trim()}」が数字になっていません` };
  if (withdrawal !== null && withdrawal < 0) return { kind: 'unreadable', reason: '出金額の列に負の数があります（出金は正の数で読みます）' };
  const hasOut = withdrawal !== null && withdrawal > 0;
  if (hasOut && deposit !== null && deposit !== 0) return { kind: 'unreadable', reason: '入金額と出金額の両方に金額があります' };
  if (deposit !== null && deposit > 0) {
    const r = readStatementRow(row);
    if (r.kind === 'deposit') return { kind: 'line', direction: 'in', date: r.bookedOn, description: r.description, amountYen: r.amountYen, balanceYen: r.balanceYen };
    if (r.kind === 'unreadable') return r;
    return { kind: 'unreadable', reason: '入金か出金かが読めません' };
  }
  const out = hasOut ? withdrawal : deposit !== null && deposit < 0 ? -deposit : null;
  if (out === null) return { kind: 'unreadable', reason: '入金額も出金額も空か 0 です' };
  // The same reading of the date, the description and the balance as a line of money in.
  const r = readStatementRow({ ...row, deposit: String(out), withdrawal: '' });
  if (r.kind === 'deposit') return { kind: 'line', direction: 'out', date: r.bookedOn, description: r.description, amountYen: r.amountYen, balanceYen: r.balanceYen };
  if (r.kind === 'unreadable') return r;
  return { kind: 'unreadable', reason: '入金か出金かが読めません' };
}

// ---- wire types ----------------------------------------------------------------------------------------

/** One row of the import's preview (and of its answer). */
export interface StatementPlanLine {
  /** The line in the file (the header row is counted). */
  line: number;
  action: 'new' | 'duplicate' | 'unreadable';
  direction: 'in' | 'out' | null;
  date: string | null;
  description: string;
  amountYen: number | null;
  balanceYen: number | null;
  /** unreadable: why; duplicate: that it is in this account already; new: empty. */
  reason: string;
  /** new: the same bank line is already in the books (入金確認's 入金から記帳 or its mark): it comes in as 登録済み. */
  booked: boolean;
  /** new: the same line is in another account's statement (the wrong account chosen?): that account's name. */
  otherAccount: string | null;
  /**
   * duplicate: the account has this line with another 摘要 (the same day, way, amount and balance; the CSV and the bank's
   * API may word it differently): that 摘要. null for a line that is there word for word.
   */
  sameAs: string | null;
}

export interface StatementImportCounts {
  new: number;
  duplicate: number;
  unreadable: number;
  /** Of the new lines: money in, money out, already in the books, also in another account. */
  newIn: number;
  newOut: number;
  booked: number;
  otherAccount: number;
  /** Of the duplicates: those in the account with another 摘要. */
  sameAs: number;
}

/** POST /api/books/ledger/statements/import: the preview (dryRun) and the import of the same rows with its token. */
export interface StatementImportResponse {
  dryRun: boolean;
  accountId: string;
  counts: StatementImportCounts;
  rows: StatementPlanLine[];
  /** A digest of the plan; the import sends it back and is refused (409) when the plan has changed since. */
  planToken: string;
  /** The import made (null for a preview, or when nothing was new). */
  importId: string | null;
}

/** GET /api/books/ledger/statements/bank?accountId=…: whether this account can be read from the bank now (it is not asked). */
export interface StatementBankAvailability extends BankStatementAvailability {
  /** The period to offer: from the account's last day (30 days ago without one) to today, a year at most. */
  dateFrom: string;
  dateTo: string;
  /** Today in Japan: the latest day a period may have. */
  today: string;
}

/** POST /api/books/ledger/statements/bank: the same preview and import, the rows read from the bank. */
export interface StatementBankImportResponse extends StatementImportResponse {
  /** The bank's account they were read from. */
  bankAccount: BankStatementImportResponse['account'];
  dateFrom: string;
  dateTo: string;
}

export interface StatementLineView {
  id: string;
  accountId: string;
  importId: string;
  /** The line in the file it came from. */
  line: number;
  date: string;
  direction: 'in' | 'out';
  description: string;
  amountYen: number;
  /** The statement's balance after the line, when the statement had one. */
  balanceYen: number | null;
  state: StatementLineState;
  version: number;
  excluded: { at: string; byName: string; note: string } | null;
  /**
   * How the bank line is tied to the book (登録済み): from this line (`via` statement, `sameLine` true), or from
   * 入金確認's deposit of the same bank line (`via` payments_deposit).
   */
  booked: { via: 'statement' | 'payments_deposit'; sameLine: boolean; txs: { id: string; number: string }[]; note: string; at: string; byName: string } | null;
  /**
   * Another account's line with the same key is tied to the book (a statement without a balance column can repeat a
   * line in two accounts, or the statement went into the wrong account). This line stays 未処理 and cannot be tied: it
   * can be set aside, or its import taken back.
   */
  conflict: { lineId: string; accountId: string | null; accountName: string } | null;
}

/** GET /api/books/ledger/statements/lines?accountId=…&state=…: one account's lines, oldest first. */
export interface StatementLinesResponse {
  accountId: string;
  /** Every line of the account by state (not only the ones answered). */
  counts: Record<StatementLineState, number>;
  lines: StatementLineView[];
  /** More lines matched than STATEMENT_LIMITS.shown: the oldest are left out. */
  truncated: boolean;
}

export interface StatementAccountView {
  accountId: string;
  name: string;
  active: boolean;
  counts: Record<StatementLineState, number>;
  /** The dates of its first and last line, and when its statement was last imported. */
  firstDate: string | null;
  lastDate: string | null;
  lastImportAt: string | null;
  /** A cash account (現金出納帳's): its money is counted at the safe, not read from a bank statement. */
  cash: boolean;
  /**
   * The last day 残高照合 compares (A-4, 2026-12-12: the statement's last day, when its balance is known): the
   * statement's balance at the end of the day (明細の残高), the book's (ledger/read.ts), and their difference split as
   * 残高照合 splits it. null: no day can be compared (no balance column, or only days before the book).
   */
  statementBalance: StatementReconcileDay | null;
}

// ---- 残高照合 (A-4a) -----------------------------------------------------------------------------------

/**
 * One day of an account compared (残高照合, A-4a, 2026-12-12; 要件 v5 C「口座ごとに、明細の残高と帳簿の残高を日ごとに
 * 照らし、ずれた日を出す」), at the end of the day. The difference is split (AI の案):
 * - openYen: the 未処理 lines up to the day (a conflict too), money in − out: in the bank, not yet in the books (the
 *   part the instructions named「未処理の行で説明がつく分」);
 * - excludedYen: the 対象外 lines up to the day, money in − out: in the bank, set aside (in the books only if booked by
 *   hand, which then shows in bookOnlyYen and cancels it);
 * - bookOnlyYen: the book's transactions of the account from the statement's first day up to the day that are tied to
 *   no bank line, as their part in the difference (−(in − out)): in the books, not (yet) tied to the bank's lines
 *   (並走中, a transaction put in by hand or from 弥生 before its line is matched). A line and its transaction both
 *   waiting for 照合 cancel out here;
 * - unexplainedYen: what none of them accounts for (a transaction booked twice, a wrong amount or day, a missing 期首…).
 */
export interface StatementReconcileDay {
  date: string;
  /** The statement's balance at the end of the day: the day's last line's (the bank's order), or the day before's. */
  statementYen: number;
  /** The book's balance of the account at the end of the day (ledger/read.ts). */
  bookYen: number;
  /** statementYen − bookYen. */
  diffYen: number;
  openYen: number;
  /** How many lines openYen counts. */
  open: number;
  excludedYen: number;
  /** How many lines excludedYen counts. */
  excluded: number;
  bookOnlyYen: number;
  /** How many transactions bookOnlyYen counts. */
  bookOnly: number;
  /** diffYen − openYen − excludedYen − bookOnlyYen. */
  unexplainedYen: number;
}

/** A day compared: 一致 (no difference), 内訳が分かる差 (all of it in the parts above), 説明のつかない差, or not comparable. */
export const STATEMENT_RECONCILE_STATES = ['ok', 'explained', 'unexplained', 'unknown'] as const;
export type StatementReconcileState = (typeof STATEMENT_RECONCILE_STATES)[number];
export const STATEMENT_RECONCILE_STATE_LABELS: Record<StatementReconcileState, string> = { ok: '一致', explained: '内訳が分かる差', unexplained: '説明のつかない差', unknown: '比べられない日' };

/** An amount with its sign: +1,000円, −440円. */
export const signedYen = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${yen(Math.abs(n))}`;

/** The words of a compared day's parts (those not 0), the same on the screens and in 月の締め (AI の案). */
export function reconcileParts(d: StatementReconcileDay): string[] {
  return [
    d.openYen !== 0 ? `未処理の明細 ${d.open} 件 ${signedYen(d.openYen)}` : '',
    d.excludedYen !== 0 ? `帳簿に入れない明細 ${d.excluded} 件 ${signedYen(d.excludedYen)}` : '',
    d.bookOnlyYen !== 0 ? `明細と結び付いていない帳簿の取引 ${d.bookOnly} 件 ${signedYen(d.bookOnlyYen)}` : '',
    d.unexplainedYen !== 0 ? `説明のつかない差 ${signedYen(d.unexplainedYen)}` : '',
  ].filter(Boolean);
}

/**
 * A difference (明細 − 帳簿) in words, the books as the subject and the bank's way beside it: 帳簿が銀行より 1,000円
 * 少ない（銀行の明細が 1,000円 多い）. The same on 口座's bar and in 残高照合 (2026-12-20, 記帳テストの再試験: 「銀行の明細が
 * 1,000円 多い」 alone left it unclear which side was short).
 */
export function diffWords(diffYen: number): string {
  if (diffYen === 0) return '差なし';
  const amount = yen(Math.abs(diffYen));
  return diffYen > 0 ? `帳簿が銀行より ${amount} 少ない（銀行の明細が ${amount} 多い）` : `帳簿が銀行より ${amount} 多い（銀行の明細が ${amount} 少ない）`;
}

/** A compared day's difference in words: 差 +1,000円（未処理の明細 1 件 +1,000円）. */
export function differenceText(d: StatementReconcileDay): string {
  const parts = reconcileParts(d);
  return `差 ${signedYen(d.diffYen)}${parts.length > 0 ? `（${parts.join('・')}）` : ''}`;
}

/** Why a day cannot be compared: its last line has no balance, or its lines do not follow one another (AI の案). */
export type StatementReconcileUnknown = 'no_balance' | 'order';

/**
 * Consecutive days of the same state, the same difference and the same unexplained part (a difference stays from the
 * day it arose until it is put right, so one row says where it began and how long it lasted).
 */
export interface StatementReconcileRun {
  from: string;
  to: string;
  days: number;
  state: StatementReconcileState;
  /** The run's first day compared (null when not comparable). */
  first: StatementReconcileDay | null;
  /** How the unexplained part moved on the run's first day, from the last day compared before it (0 for the first). */
  changeYen: number;
  /** Whether the run's first day has lines of the statement (else the book moved on a day the bank did not). */
  hasLines: boolean;
  reason: StatementReconcileUnknown | null;
}

/** A transaction of the book tied to no bank line (one of bookOnlyYen's): listed so that it can be opened and checked (2026-12-28). */
export interface StatementReconcileTx {
  id: string;
  number: string;
  date: string;
  /** Money in − out of the account. */
  flowYen: number;
  /** The 科目, or the two accounts of a move. */
  title: string;
  counterparty: string;
  memo: string;
}

/** A transaction that a line can be tied to by hand (2026-12-28): of the line's account, money the same way, tied to no line. */
export interface StatementUntiedTx {
  id: string;
  number: string;
  date: string;
  /** Days from the line's day (− before it). */
  days: number;
  amountYen: number;
  /** The 科目, or the two accounts of a move. */
  title: string;
  counterparty: string;
  memo: string;
  /** Not paid (received) yet in the book: its day is moved to the line's when it is tied (settleAhead). */
  ahead: boolean;
}

/** GET /api/books/ledger/statements/untied?lineId=…: the same amount first, then the nearest day. */
export interface StatementUntiedResponse {
  lineId: string;
  txs: StatementUntiedTx[];
}

/** GET /api/books/ledger/statements/reconcile?accountId=…: one account, day by day, oldest first. */
export interface StatementReconcileResponse {
  accountId: string;
  /** The first day the book has a balance of the account (the end of the day before its 期首); null: no book yet. */
  bookStart: string | null;
  /** The days compared: every day from the statement's first day (not before the book) to its last. */
  from: string | null;
  to: string | null;
  runs: StatementReconcileRun[];
  /** Days by state. */
  counts: Record<StatementReconcileState, number>;
  /** Days of the statement before the book's start: not compared (their money is in the 期首). */
  beforeBook: number;
  /** The last day compared (the card's 差). */
  last: StatementReconcileDay | null;
  /** The transactions `last` counts as bookOnly, oldest first. */
  bookOnly: StatementReconcileTx[];
}

export interface StatementImportView {
  id: string;
  accountId: string;
  accountName: string;
  at: string;
  actorName: string;
  label: string;
  added: number;
  removed: boolean;
  /** Not taken back, and none of its lines tied by itself or set aside: it can be taken back. */
  removable: boolean;
}

/** GET /api/books/ledger/statements: the money accounts with their lines' counts, and the latest imports. */
export interface StatementsOverview {
  accounts: StatementAccountView[];
  imports: StatementImportView[];
}

// ---- 候補と登録・照合 (A-2a) ---------------------------------------------------------------------------

/**
 * How far candidates reach (AI の案): an existing transaction within a day of the line (並走中に弥生から入ったものは日が
 * ずれることがある), a 証憑 within a week, and how many of each kind are offered.
 */
export const STATEMENT_CANDIDATE_LIMITS = {
  txDays: 1,
  fileboxDays: 7,
  txs: 5,
  fileboxes: 3,
  /** Earlier lines of the same 摘要 looked at for 前例 (newest first). */
  precedentLines: 30,
  /** Open lines one candidates answer covers (oldest first). */
  lines: 200,
  /** Lines registered together (まとめて登録). */
  register: 50,
  /** Lines matched together (まとめて照合, A-2b). */
  matchBulk: 200,
  /** 請求の入金・立替の返金 offered a line (A-2b). */
  invoices: 3,
  claims: 3,
  /** 未収・未払 of 移行・弥生 offered a line (K1). */
  items: 3,
  /**
   * A payment the books planned on another day (発生日 apart from the day, not tied to a line: 「まだ払っていない」 of
   * 記帳, or one entered on the wrong day): how far from the line's day it is looked for, and how many.
   */
  plannedDays: 45,
  planned: 3,
  /** Approved claims looked at for a 総合振込 line adding up to it (the oldest first). */
  claimsForSum: 50,
  /**
   * 入金確認's confirmed deposits not in the books, offered to a line of another day (K4, 2026-12-20): the same amount,
   * within these days of the line, the payer's name at least this close (shared/payments.ts nameSimilarity: 0.9 when one
   * holds the other; names sharing only a part such as ゴウセイ… come out near 0.5), and how many.
   */
  depositApartDays: 60,
  depositApartName: 0.8,
  depositsApart: 3,
} as const;

/**
 * A payment with less than its invoice (不足を認めて確定) whose difference may be booked as the bank's fee (N11,
 * 2026-12-20): at most this much (the banks' fees, shared/payments.ts TRANSFER_FEE_MAX), and the 科目 it goes to. A larger
 * shortfall is a discount or money not paid: the 収入 stays what came in.
 */
export const STATEMENT_FEE_ACCOUNT_NAME = '支払手数料';

/** What POST …/statements/match-invoice answers: the 収入, and the 支払手数料 when the difference was booked as one. */
export interface StatementMatchInvoiceResponse {
  txId: string;
  number: string;
  invoiceNumber: string;
  org: 'advanced' | 'reverted' | 'unchanged' | 'failed';
  /** The 収入's amount (the invoice's remaining amount when the fee was booked, else the line's). */
  incomeYen: number;
  fee: { txId: string; number: string; amountYen: number } | null;
  /** Why the difference was not booked as a fee although asked (no 支払手数料 in the 科目), else null. */
  feeNote: string | null;
}

/**
 * What POST …/statements/match-deposit answers: the 収入 booked from 入金確認's deposit, and the 支払手数料 when the
 * difference the payer took off was booked as one (N11, `feeAsExpense`).
 */
export type StatementMatchDepositResponse = Omit<StatementMatchInvoiceResponse, 'invoiceNumber' | 'org'>;

/** The tag (札) a candidate shows: where it came from. Stronger first (AI の案). */
export const STATEMENT_CANDIDATE_SOURCES = ['notice', 'match', 'filebox', 'precedent', 'rule'] as const;
export type StatementCandidateSource = (typeof STATEMENT_CANDIDATE_SOURCES)[number];
export const STATEMENT_CANDIDATE_SOURCE_LABELS: Record<StatementCandidateSource, string> = { notice: '注意', match: '結び付け先', filebox: '証憑', precedent: '前例', rule: 'ルール' };

/** The note of a line marked as booked in 弥生 (並走中。入金確認の「別に記帳済み」と同じ扱い). */
export const STATEMENT_YAYOI_NOTE = '弥生で記帳済み';

/** Where 入金確認 has a deposit offered to a line of another day (K4): its own day and 摘要, and how far apart. */
export interface StatementDepositApart {
  bookedOn: string;
  description: string;
  dayDiff: number;
}

export interface StatementCandidateTx {
  id: string;
  number: string;
  date: string;
  kind: 'income' | 'expense' | 'move';
  amountYen: number;
  counterparty: string;
  memo: string;
  /** The 科目 (収入・支出) or, for a move, the other account. */
  title: string;
  /** Where it came from (手入力・弥生から・立替精算…). */
  sourceLabel: string;
}

/** An approved claim offered for a line's money out (立替の返金への照合). */
export interface StatementCandidateClaim {
  id: string;
  version: number;
  /** 立替-2026-001 */
  number: string;
  claimantName: string;
  payee: string;
  spentOn: string;
  amountYen: number;
  /** The person's own claim. */
  own: boolean;
}

export type StatementCandidate =
  /** Tie the line to these existing transactions (one, or several of one source on one day adding up to it). */
  | { kind: 'tx'; source: 'match'; txs: StatementCandidateTx[]; dayDiff: number; reasons: string[] }
  /** The other side of a move between two accounts, tied to the other account's line already: mark this line with `note`. */
  | { kind: 'transfer'; source: 'match'; tx: StatementCandidateTx; note: string; reasons: string[] }
  /**
   * A 収入 of 入金から記帳 on this account, of the same amount within a day, tied to 入金確認's deposit of a bank line
   * this account's statement does not have (A-2b): very likely this same bank line read under another key (入金確認's
   * statement without the balance column). Registering the line would count the money twice; it is marked instead.
   * `exact`: that deposit has this line's day and 摘要 (the same bank line): the row's button marks it; otherwise the
   * line is opened and checked (AI の案).
   */
  | { kind: 'notice'; source: 'notice'; tx: StatementCandidateTx; note: string; reasons: string[]; exact: boolean }
  /**
   * An invoice of 入金確認 waiting for its money (未入金・一部入金) whose remaining amount is the line's (A-2b): confirm the
   * line's deposit as its payment (入金確認's own confirmation) and book its 収入 tied to the line. `depositId`: 入金確認's
   * deposit of the same bank line when it was imported there too (else one is made from the line). `onePress`: the
   * row's button may confirm it (AI の案: the only invoice of the amount, or the only one whose payer's name matches).
   */
  | { kind: 'invoice'; source: 'match'; invoiceId: string; invoiceVersion: number; number: string; orgName: string; amountYen: number; depositId: string | null; categoryId: string | null; reasons: string[]; onePress: boolean }
  /**
   * Approved claims waiting to be paid back whose amounts add up to the line (one claim, or a 総合振込 of several)
   * (A-2b): pay them back on the line's day and account (立替精算's own payment), tied to the line. `own`: one of them
   * is the person's own claim, which they cannot pay back (not-self.ts). `onePress`: the row's button may pay it back (AI
   * の案: the only approved claim of the amount; a set adding up to it is opened and checked first).
   */
  | { kind: 'claims'; source: 'match'; claims: StatementCandidateClaim[]; totalYen: number; own: boolean; reasons: string[]; onePress: boolean }
  /**
   * An item of 未払 (a line of money out) or 未収 (money in) that no other screen keeps — 移行 (the switch) and 弥生 (its
   * import) — whose remaining amount is the line's (K1, 2026-12-19; 記帳テストの指摘_v1 §3 K1): 清算済 on the line's day
   * and account, its transaction tied to the line in the same write. Never pressed from the row: only the amount says
   * it is this one (the bank's 摘要 is in kana, the 相手先 is not), so the line is opened and checked.
   */
  | { kind: 'item'; source: 'match'; itemId: string; itemVersion: number; itemKind: 'payable' | 'receivable'; counterparty: string; memo: string; categoryTitle: string; accrualDate: string; openYen: number; ownerLabel: string; reasons: string[] }
  /**
   * A 支出 of the books of the line's amount and account (a line of money out) whose 発生日 is apart from its day and
   * whose day is not the line's (more than a day away, within STATEMENT_CANDIDATE_LIMITS.plannedDays): a payment planned
   * for a day (「まだ払っていない」 of 記帳: the day is the planned one) paid on the bank's day instead (K1, 2026-12-19;
   * server candidates.ts plannedFits).
   * 照合 moves its day to the line's (a change with its record) and ties it. Opened and checked, never one press.
   */
  | { kind: 'planned'; source: 'match'; tx: StatementCandidateTx; txVersion: number; accrualDate: string; reasons: string[] }
  /**
   * 入金確認's deposit confirmed against an invoice and not in the books yet: book it from here, on the line's day and
   * account. `apart` null: the same bank line (the same key; one press when the 科目 is known). `apart` set (K4,
   * 2026-12-20): a deposit of another day of the same amount whose payer's name is close (入金確認 read it on another
   * day, by hand or without the balance column): opened and checked, never one press (server candidates.ts apartFits).
   */
  | {
      kind: 'deposit';
      source: 'match';
      depositId: string;
      orgName: string;
      invoiceNumber: string;
      categoryId: string | null;
      reasons: string[];
      apart: StatementDepositApart | null;
      /**
       * N11 (2026-12-20): the difference of the invoice the payer took off (its shortfall accepted on 入金確認) that can
       * be booked as 支払手数料 with this deposit (server payments/fee.ts depositFee), else null. Then match-deposit's
       * `feeAsExpense` books the 収入 as the line's amount plus it; the row never does it in one press (opened).
       */
      feeYen: number | null;
    }
  /** An open 証憑 of the same amount near the day: register the line and attach it. */
  | { kind: 'filebox'; source: 'filebox'; fileboxId: string; no: number; version: number; date: string | null; partner: string; memo: string; dayDiff: number }
  /** The 科目・相手先・部局 of the latest line of the same 摘要 registered before. */
  | { kind: 'precedent'; source: 'precedent'; categoryId: string; categoryName: string; counterparty: string; department: string; fromNumber: string; fromDate: string }
  /** A rule of the settings (明細のルール, A-4b): a candidate only, never registered without a person. */
  | { kind: 'rule'; source: 'rule'; ruleId: string; name: string; note: string; categoryId: string | null; counterparty: string; department: string };

/** The values the screen starts the 登録 form with (from the 前例, else a rule, else a 証憑); never written by itself. */
export interface StatementDraft {
  kind: 'income' | 'expense';
  categoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
  fileboxId: string | null;
  /**
   * The latest line of the same 摘要 registered before was a move (ATM の引き出し・口座の間の振替, 2026-12-28): the form
   * starts at 移動 with the same other account. null: it was not one, or a 前例 or a rule gives the 科目.
   */
  move: { otherAccountId: string; fromNumber: string; fromDate: string } | null;
}

export interface StatementLineCandidates {
  lineId: string;
  version: number;
  candidates: StatementCandidate[];
  draft: StatementDraft;
  /** Money in that an invoice still owing more can be chosen for by hand in the opened line (a fee taken off, a part paid). */
  pickInvoice: boolean;
}

/** GET /api/books/ledger/statements/candidates?accountId=…(&lineId=…): the open lines' candidates, oldest first. */
export interface StatementCandidatesResponse {
  accountId: string;
  lines: StatementLineCandidates[];
  /** More open lines than STATEMENT_CANDIDATE_LIMITS.lines: the newest are left for the next call. */
  truncated: boolean;
}

/** One line of POST /api/books/ledger/statements/register: the values the person checked. */
export interface StatementRegisterItem {
  lineId: string;
  expectedVersion: number;
  /** 収入・支出 (by the line's way): the 科目. Leave it out for a move. */
  categoryId?: string | null;
  /** A move between this account and another (現金の引き出し・口座の間の振替): the other account. */
  otherAccountId?: string | null;
  counterparty: string;
  memo: string;
  department: string;
  /** 発生日 when it is not the day of the line (収入・支出 only). */
  accrualDate?: string | null;
  /** A 証憑 to attach once registered (its version as the screen read it). */
  fileboxId?: string | null;
  fileboxVersion?: number | null;
}

export interface StatementRegisterResponse {
  registered: { lineId: string; txId: string; number: string }[];
  /** 証憑 that could not be attached (the registration stays): why, for each. */
  fileboxFailed: { lineId: string; fileboxId: string; message: string }[];
}

// ---- 明細のルール (A-4b) ------------------------------------------------------------------------------

/**
 * 明細のルール (A-4b, 2026-12-12; 見直し_v1 §5.3 (a), 委員長の決定 Q4「候補に出すだけ」): when a line's 摘要 (振込人 is in
 * it) matches a rule, the rule's 科目・相手先・部局 come up as its candidate (札「ルール」) and as the start of the 登録
 * form. A rule never registers a line by itself: a person presses 登録 every time. Rules have a name and a note, and
 * stay from one fiscal year to the next (no year of their own).
 */
export const STATEMENT_RULE_MATCHES = ['equals', 'prefix', 'contains'] as const;
export type StatementRuleMatch = (typeof STATEMENT_RULE_MATCHES)[number];
/** How the 摘要 matches the rule's words (the screen reads「摘要が「…」と同じ」). Stronger first (AI の案). */
export const STATEMENT_RULE_MATCH_LABELS: Record<StatementRuleMatch, string> = { equals: 'と同じ', prefix: 'で始まる', contains: 'を含む' };

/** AI の案: the lengths, how many rules (not removed) there may be, and how many of them a line is offered. */
export const STATEMENT_RULE_LIMITS = { name: 60, note: 200, text: PAYMENT_LIMITS.statementCell, rules: 200, suggestions: 3 } as const;
export const STATEMENT_RULE_ID = /^sr_[0-9a-f]{16}$/;

/**
 * Whether a 科目 can be what a line of this way is registered with: 収入 for money in, 支出 for money out, or, either
 * way, one that carries no 収支 (預り金・仮受金 #276, 仮払金 #279: shared/books-ledger.ts isSuspenseAccount), as a
 * transaction of 記帳 takes them.
 */
export const ruleCategoryFits = (a: { name: string; kind: string; money: number | boolean } | null | undefined, direction: 'in' | 'out'): boolean =>
  !!a && a.money !== 1 && a.money !== true && (a.kind === (direction === 'in' ? 'income' : 'expense') || isSuspenseAccount(a));

/** A rule's words as kept: read as a statement's 摘要 is (NFKC, spaces folded), so what is shown is what was matched. */
export const normalizeRuleText = (text: string) => text.normalize('NFKC').replace(/\s+/g, ' ').trim();

const SMALL_KANA: Record<string, string> = {
  ァ: 'ア', ィ: 'イ', ゥ: 'ウ', ェ: 'エ', ォ: 'オ', ッ: 'ツ', ャ: 'ヤ', ュ: 'ユ', ョ: 'ヨ', ヮ: 'ワ', ヵ: 'カ', ヶ: 'ケ',
  ぁ: 'あ', ぃ: 'い', ぅ: 'う', ぇ: 'え', ぉ: 'お', っ: 'つ', ゃ: 'や', ゅ: 'ゆ', ょ: 'よ', ゎ: 'わ',
};

/**
 * The key a 摘要 and a rule's words are compared by (AI の案): NFKC, no spaces, Latin letters in capitals, small kana as
 * the large ones (a bank's 摘要 has none: ﾃｽｳﾘﾖｳ) and the long sound and the hyphens as one. A rule typed
 * 「振込手数料」 still has to be in the bank's words; this only forgives how the same kana are written.
 */
export function statementTextKey(text: string): string {
  return text
    .normalize('NFKC')
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/[ァィゥェォッャュョヮヵヶぁぃぅぇぉっゃゅょゎ]/g, (c) => SMALL_KANA[c] ?? c)
    .replace(/[ー－―‐‑–—−-]/g, '-');
}

/** Whether a 摘要 matches a rule's words (its key) in the rule's way. */
export function ruleMatches(match: StatementRuleMatch, key: string, description: string): boolean {
  const d = statementTextKey(description);
  return match === 'equals' ? d === key : match === 'prefix' ? d.startsWith(key) : d.includes(key);
}

export interface StatementRuleInput {
  name: string;
  /** 説明: what it is for, why. */
  note: string;
  match: StatementRuleMatch;
  /** The words of the 摘要. */
  text: string;
  /** The lines it is for: money in (収入の科目) or money out (支出の科目). */
  direction: 'in' | 'out';
  /** The bank account it is for; null: every account. */
  accountId: string | null;
  /** What it offers (at least one of them). */
  categoryId: string | null;
  counterparty: string;
  department: string;
  /** 有効: offered. 無効: kept, not offered. */
  active: boolean;
}

export interface StatementRuleView extends StatementRuleInput {
  id: string;
  version: number;
  /** The 科目 and the account by their names ('' for none; the account '' is every account). */
  categoryName: string;
  accountName: string;
  /** Why it offers nothing now (its 科目 turned off, or not of its way), or null. */
  problem: string | null;
  updatedAt: string;
  updatedByName: string;
}

/** GET /api/books/ledger/statements/rules: the rules, oldest first. */
export interface StatementRulesResponse {
  rules: StatementRuleView[];
}

/** GET /api/books/ledger/statements/open-invoices: open/partial invoices selectable from a bank line drawer (v2). */
export interface StatementOpenInvoice {
  invoiceId: string;
  invoiceVersion: number;
  number: string;
  orgName: string;
  amountYen: number;
  paidYen: number;
  remainingYen: number;
  dueOn: string | null;
  categoryId: string | null;
  /** With ?lineId=: how it fits the line (金額・名義), best first (N10). */
  reasons?: string[];
}

export interface StatementOpenInvoicesResponse {
  invoices: StatementOpenInvoice[];
}

/**
 * GET /api/books/ledger/statements/legacy-deposits (K5, 2026-12-20): 入金確認's deposits on no invoice, not set aside,
 * that no line of a statement has (the same key, or the same day, 摘要 and amount): imported there before the bank's
 * statements were used. Each is put to an invoice or set aside on 入金確認's own screen (DepositPane).
 */
export interface StatementLegacyDepositsResponse {
  depositIds: string[];
}

/**
 * GET /api/books/ledger/statements/deposit-twins (K4, 2026-12-20): for each deposit 入金から記帳 waits to book, the
 * open lines of money in of its amount within depositApartDays. 入金から記帳 says so before booking: matched on the line,
 * the money is booked once (booked there as well, the line would stay open and be booked a second time).
 */
export interface StatementDepositTwinsResponse {
  twins: Record<string, { lineId: string; accountId: string; accountName: string; date: string; description: string }[]>;
}

/** GET /api/books/ledger/statements/open-deposits: open incoming bank statement lines selectable from an invoice drawer (v2). */
export interface StatementOpenDeposit {
  lineId: string;
  version: number;
  accountId: string;
  accountName: string;
  date: string;
  description: string;
  amountYen: number;
  /** With ?invoiceId=: how it fits the invoice (金額・名義, shared/payments.ts rankDeposit), best first (N10). */
  score?: number;
  amountFit?: 'exact' | 'fee' | 'part' | 'over' | 'other';
  reasons?: string[];
}

export interface StatementOpenDepositsResponse {
  deposits: StatementOpenDeposit[];
}
