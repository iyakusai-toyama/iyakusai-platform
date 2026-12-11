// 口座：明細から記帳 (第 2 弾, 2026-12-12, 要件 C): the lines of a bank statement, kept per money account (A-1: the
// lines, their import from a CSV, in and out, and their state). The rules shared by the server and the screens.
// Synthetic data only in tests; no personal data in this file.
// The design: _目録/設計/会計の使いやすさ見直し_20261211/見直し_v1.md §5.3 (a) (the committee's drive).

import { PAYMENT_LIMITS, parseStatementAmount, readStatementRow, type StatementRowInput } from './payments.js';

/**
 * 未処理 (nothing done yet), 登録済み (the same bank line is tied to the book: by this account's statement, or by
 * 入金確認's 入金から記帳 or its 別に記帳済み mark), 対象外 (set aside with a note; it can be put back).
 */
export const STATEMENT_LINE_STATES = ['open', 'booked', 'excluded'] as const;
export type StatementLineState = (typeof STATEMENT_LINE_STATES)[number];
export const STATEMENT_LINE_STATE_LABELS: Record<StatementLineState, string> = { open: '未処理', booked: '登録済み', excluded: '対象外' };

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
   * How the bank line is tied to the book: from this line (`via` statement, `sameLine`), from 入金確認's deposit of the
   * same bank line (`via` payments_deposit), or from another account's line with the same key (a statement without a
   * balance column can repeat a line in two accounts: `sameLine` false).
   */
  booked: { via: 'statement' | 'payments_deposit'; sameLine: boolean; txs: { id: string; number: string }[]; note: string; at: string; byName: string } | null;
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
