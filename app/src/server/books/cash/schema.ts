// 現金出納帳・金庫 (担当 B, 2026-12-04) in books.sqlite3. Only what the book itself does not keep:
// - cash_entries: one row a movement of cash put in from this section. The money (日付・金額・口座・科目・相手先…) is the
//   book's transaction (ledger_tx, source 'cash', source_ref = this row's id) and is read from there, never copied
//   here; this row keeps who put it in, who watched, whether it needed the second person's check (the line of that
//   time), the check, and the withdrawal. `date` is the transaction's day, kept to list a year (the section never
//   changes a transaction's day).
// - cash_counts: one row a count of a cash account (実査). Its figures are never changed or deleted: a wrong count is
//   counted again. The reason of a difference can be written later (the history keeps the one before). book_yen is the book's balance of that day when the count was kept (ledger/read.ts moneyBalance).

export const CASH_SCHEMA = `
CREATE TABLE IF NOT EXISTS cash_entries(
  id TEXT PRIMARY KEY,
  client_token TEXT UNIQUE,
  tx_id TEXT NOT NULL UNIQUE,
  date TEXT NOT NULL,
  entered_by TEXT NOT NULL,
  entered_at TEXT NOT NULL,
  witness_id TEXT,
  needs_check INTEGER NOT NULL,
  check_yen INTEGER NOT NULL,
  checked_by TEXT,
  checked_at TEXT,
  voided INTEGER NOT NULL DEFAULT 0,
  void_kind TEXT,
  void_reason TEXT NOT NULL DEFAULT '',
  voided_by TEXT,
  voided_at TEXT,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS cash_entries_date ON cash_entries(date);
CREATE INDEX IF NOT EXISTS cash_entries_waiting ON cash_entries(needs_check, checked_at, voided);
CREATE TABLE IF NOT EXISTS cash_counts(
  id TEXT PRIMARY KEY,
  client_token TEXT UNIQUE,
  account_id TEXT NOT NULL,
  counted_on TEXT NOT NULL,
  counted_yen INTEGER NOT NULL,
  denominations_json TEXT,
  book_yen INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  counted_by TEXT NOT NULL,
  witness_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cash_counts_day ON cash_counts(counted_on);
CREATE TABLE IF NOT EXISTS cash_count_entries(
  entry_id TEXT PRIMARY KEY,
  count_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS cash_count_entries_count ON cash_count_entries(count_id);
`;

// - cash_count_entries (N5, 2026-12-20): which movement put a count's difference in the book (実査の差を記帳する). What
//   is left of a count's difference is its own (counted − book_yen) less what its movements still in the book moved;
//   a movement withdrawn (取り消し・差し戻し) gives its part back. A row is never changed or deleted.

export const CASH_TABLES = ['cash_entries', 'cash_counts', 'cash_count_entries'] as const;
