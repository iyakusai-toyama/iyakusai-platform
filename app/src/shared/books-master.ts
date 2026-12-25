// 会計帳簿 (2026-12-25): the book of a fiscal year written to spreadsheets of its own on the shared drive, in the form
// of ordinary account books: 原本, which only the app writes, and 控え, where people keep the books while the app is
// down. One file of each a fiscal year, from 2026 on; which files is chosen on the screen (会計設定 › 外部連携), the key
// stays on the server (books-sheets.json, version 2). ../../docs/books-master.md.

/** The switch (BOOKS_FEATURES). */
export const MASTER_FEATURE = 'books-master-sheet';

/** The original is read; the backup is written in while the app is down. */
export const MASTER_KINDS = ['original', 'backup'] as const;
export type MasterKind = (typeof MASTER_KINDS)[number];
export const MASTER_KIND_LABELS: Record<MasterKind, string> = { original: '原本', backup: '控え' };

/** The first fiscal year with a file (earlier years are not made). */
export const MASTER_FIRST_YEAR = 2026;

/** Failing for this long, it is said in 「いま対応が必要なもの」. */
export const MASTER_STALE_HOURS = 24;

/** A year's files are asked for from this many days before its first day (from 1 December for a year from 1 January). */
export const MASTER_ASK_DAYS = 31;

const SPREADSHEET_ID = /^[A-Za-z0-9_-]{20,100}$/;

/** The id in a spreadsheet's address (https://docs.google.com/spreadsheets/d/<id>/edit…), or the id itself; else null. */
export function spreadsheetIdOf(text: string): string | null {
  const s = text.trim();
  if (SPREADSHEET_ID.test(s)) return s;
  const m = /^https:\/\/docs\.google\.com\/spreadsheets\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{20,100})(?:[/?#].*)?$/.exec(s);
  return m ? m[1]! : null;
}

export const spreadsheetUrl = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;

/**
 * waiting: the fiscal year has not begun (nothing is written before its first day). pending: a write is to come.
 * ok: what the file holds is the book as it was last written. failed: the last write did not go through.
 */
export type MasterFileState = 'waiting' | 'pending' | 'ok' | 'failed';

export interface MasterFileView {
  kind: MasterKind;
  fiscalYear: number;
  url: string;
  state: MasterFileState;
  /** The fiscal year's first day. */
  startsOn: string;
  lastOkAt: string | null;
  /** Why the last write failed, in words (never a token or Google's answer). */
  lastError: string | null;
  /** Since when no write has gone through (null: the last one did). */
  failingSince: string | null;
  setAt: string;
  setByName: string;
}

/** A file nobody has chosen, of this fiscal year or of one that begins within MASTER_ASK_DAYS. */
export interface MissingMasterFile {
  kind: MasterKind;
  fiscalYear: number;
  /** The fiscal year's first day. */
  startsOn: string;
  /** The year has begun: its book is written nowhere. */
  begun: boolean;
}

/**
 * GET /api/home/master-files: the files to choose, for the home of a member with 会計の確定 (none for the others). It is
 * outside the confirmation of the 会計 tab (http/confirm-gate.ts), so it says years and kinds only.
 */
export interface MissingMasterFiles {
  missing: MissingMasterFile[];
}

/** GET /api/books/master-files, and the answer of PUT and of the sync. */
export interface MasterFilesView {
  /** The server has the key (books-sheets.json, version 2). */
  configured: boolean;
  /** The books are the single-entry book (版 '2'): the only one these files are made from. */
  ready: boolean;
  /** The address to share the file with, as an editor (only to 会計の確定). */
  account: string | null;
  /** The fiscal years a file can be chosen for, oldest first. */
  years: number[];
  files: MasterFileView[];
  /** The files to choose by now (none while the server has no key). */
  missing: MissingMasterFile[];
  /** 409 for an older screen. */
  version: number;
}
