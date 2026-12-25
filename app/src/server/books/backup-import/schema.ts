// 控えの取り込み (2026-12-26) in books.sqlite3:
// - backup_rows: one row a line of 「記帳」 that was dealt with, by the spreadsheet and 控え番号: what was written on it
//   then (content, JSON of BackupWritten), what was done (result: imported・same・skipped), the transaction of the book,
//   why it was left out, who and when. Written in the same SQLite transaction as the book, so a line is never taken in
//   twice, whatever happens to the spreadsheet after that. A line taken in again (its transaction was withdrawn) has
//   its row written over; what it said before stays in the history.
// CREATE TABLE / INDEX IF NOT EXISTS only, and the books file's version is not raised.

export const BACKUP_IMPORT_SCHEMA = `
CREATE TABLE IF NOT EXISTS backup_rows(
  file TEXT NOT NULL,
  number TEXT NOT NULL,
  content TEXT NOT NULL,
  result TEXT NOT NULL,
  tx_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  PRIMARY KEY(file, number)
);
CREATE INDEX IF NOT EXISTS backup_rows_tx ON backup_rows(tx_id);
`;

export const BACKUP_IMPORT_TABLES = ['backup_rows'] as const;
