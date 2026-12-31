// 控えの取り込み (2026-12-26): what people wrote on 「記帳」 of 会計帳簿（控え） while the app was down, taken into the book.
// 会計の確定 reads the sheet, sees what each row comes to, chooses, and takes the chosen rows in together: all of them
// or none. The sheet's own 「確認」 is not relied on: every row is checked again here. ../../docs/books-master.md §8.

import type { CashPerson } from './books-cash.js';

/** The switch (BOOKS_FEATURES). It needs 会計帳簿（原本・控え） on too: the files are chosen there. */
export const BACKUP_IMPORT_FEATURE = 'books-backup-import';

/** Its screen (#/books/<key>), and the count on the switch. */
export const BACKUP_IMPORT_SECTION = 'backup-import';

export const BACKUP_LIMITS = {
  /** Rows of 「記帳」 read at most (the app makes 500). */
  rows: 2000,
  /** The words of a cell that are kept: as many as a cell of a Google spreadsheet holds, so that none is cut in silence. */
  cell: 50_000,
  reason: 2000,
  /** A transaction this many days before or after the row is one it may be. */
  similarDays: 3,
} as const;

/**
 * What a row of 「記帳」 is now:
 * - ready: it can be taken in; similar: the book has a transaction it may be; screen: another screen of the app does it;
 *   other: another person takes it in (a member's own claim); fix: something of it does not fit;
 * - taken: in the book; changed: written over since; voided: its transaction was withdrawn since; skipped: left out.
 */
export const BACKUP_ROW_STATES = ['ready', 'similar', 'screen', 'other', 'fix', 'changed', 'voided', 'taken', 'skipped'] as const;
export type BackupRowState = (typeof BACKUP_ROW_STATES)[number];
export const BACKUP_STATE_LABELS: Record<BackupRowState, string> = {
  ready: '取り込めます',
  similar: '似た取引があります',
  screen: '別の画面で処理します',
  other: 'ほかの人が取り込みます',
  fix: '控えの修正が必要です',
  changed: '取り込み後に書き換え',
  voided: '取引が取り消されています',
  taken: '取り込み済み',
  skipped: '取り込まない',
};

/** Nothing is left to do for a row in these states. */
export const backupDone = (state: BackupRowState) => state === 'taken' || state === 'skipped';

/**
 * What a person can choose for a row: import (into the book), same (it is a transaction the book has), skip (leave it
 * out), keep (it was written over since, and the book stays as it is).
 */
export const BACKUP_CHOICES = ['import', 'same', 'skip', 'keep'] as const;
export type BackupChoice = (typeof BACKUP_CHOICES)[number];

/** A row as people wrote it: B to L of 「記帳」. A day is YYYY-MM-DD when the cell holds one, else its words. */
export interface BackupWritten {
  date: string;
  way: string;
  account: string;
  category: string;
  /** The number, or the words in its place. */
  amount: number | string;
  memo: string;
  counterparty: string;
  /** 消し込む番号 */
  settles: string;
  accrualDate: string;
  receipt: string;
  writer: string;
}

export const BACKUP_COLUMNS: readonly [keyof BackupWritten, string][] = [
  ['date', '日付'],
  ['way', '区分'],
  ['account', '口座'],
  ['category', '科目'],
  ['amount', '金額'],
  ['memo', '摘要'],
  ['counterparty', '相手先'],
  ['settles', '消し込む番号'],
  ['accrualDate', '発生日'],
  ['receipt', '証憑'],
  ['writer', '書いた人'],
];

/** A transaction of the book next to a row. */
export interface BackupTxView {
  id: string;
  number: string;
  date: string;
  amountYen: number;
  /** 口座・科目, or 移動元 → 移動先. */
  title: string;
  counterparty: string;
  memo: string;
  sourceLabel: string;
}

export interface BackupRowView {
  /** 控え番号 (H-001); '' when the row has none. */
  number: string;
  /** Its row on the sheet. */
  sheetRow: number;
  written: BackupWritten;
  state: BackupRowState;
  /** Chosen when the rows first come out. */
  selected: boolean;
  /** What taking it in does, in words; null when it cannot be told. */
  what: string | null;
  /** Why it is in this state, and what to do. */
  message: string | null;
  notes: string[];
  /** The screen where it is done. */
  go: { section: string; label: string } | null;
  choices: BackupChoice[];
  similar: BackupTxView[];
  /** 立ち会った人 of a cash movement. */
  witness: 'none' | 'optional';
  /** What was done with it before. */
  done: {
    result: 'imported' | 'same' | 'skipped';
    tx: { id: string; number: string } | null;
    at: string;
    byName: string;
    reason: string;
    /** As it was written then, when it is written otherwise now. */
    before: BackupWritten | null;
  } | null;
}

/** What 「控えを読む」 answers with. */
export interface BackupPlan {
  fiscalYear: number;
  url: string;
  readAt: string;
  /** Of the rows and what they come to: taking them in is refused when it is another one by then. */
  token: string;
  rows: BackupRowView[];
  /** Something of the sheet as a whole: rows taken out, numbers twice, another order. */
  notes: string[];
  /** Who can be named as the person who watched. */
  people: CashPerson[];
  /** From this amount on a cash movement waits for the check of a second person. */
  checkYen: number;
}

/** A row in the book whose 証憑 waits to be put in (「証憑」 有). */
export interface BackupReceiptWaiting {
  number: string;
  tx: BackupTxView;
}

export interface BackupFileView {
  fiscalYear: number;
  url: string;
  lastRead: { at: string; byName: string; left: number; rows: number } | null;
  receipts: BackupReceiptWaiting[];
}

/** GET /api/books/backup-import */
export interface BackupImportView {
  /** Why it cannot be used yet; null when it can. */
  unready: string | null;
  files: BackupFileView[];
  /** The file shown first: one with rows left, else this year's. */
  defaultYear: number | null;
}

export interface BackupDecision {
  number: string;
  choice: BackupChoice;
  /** same: the transaction's number (T-2026-000123). */
  tx?: string | null;
  /** import, cash: 立ち会った人. */
  witnessId?: string | null;
  /** skip: why, if written. */
  reason?: string;
}

/** POST /api/books/backup-import */
export interface BackupImportResult {
  notice: string;
  plan: BackupPlan;
  view: BackupImportView;
}
