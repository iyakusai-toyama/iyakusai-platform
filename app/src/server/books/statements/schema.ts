// 口座：明細から記帳 (第 2 弾 A-1, 2026-12-12, 要件 C) in books.sqlite3:
// - stmt_imports: one row a statement imported into a money account (a CSV for now; the bank's API later). Taking an
//   import back marks it and its lines (removed_at); nothing is deleted.
// - stmt_lines: one row a line of the statement, money in or out. `dup_key` is the line's key without its occurrence
//   and `line_key` the key the book ties it by (ledger/line-key.ts: the same bank line read by 入金確認 has the same
//   key). Whether a line is 登録済み is not kept here: it is read from the book's links by `line_key` (ledger/read.ts
//   lineLinks), so 入金確認's 入金から記帳 and its taking back show at once. Only 対象外 is this table's own.
// CREATE TABLE / INDEX IF NOT EXISTS only, and the books file's version is not raised (要件 §3-3).

export const STATEMENTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS stmt_imports(
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  label TEXT NOT NULL,
  added INTEGER NOT NULL,
  at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  removed_at TEXT,
  removed_by TEXT
);
CREATE INDEX IF NOT EXISTS stmt_imports_at ON stmt_imports(at);
CREATE TABLE IF NOT EXISTS stmt_lines(
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  line INTEGER NOT NULL,
  date TEXT NOT NULL,
  direction TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_yen INTEGER NOT NULL,
  balance_yen INTEGER,
  dup_key TEXT NOT NULL,
  line_key TEXT NOT NULL,
  excluded_at TEXT,
  excluded_by TEXT,
  exclude_note TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  removed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS stmt_lines_key ON stmt_lines(account_id, line_key) WHERE removed_at IS NULL;
CREATE INDEX IF NOT EXISTS stmt_lines_account ON stmt_lines(account_id, removed_at, date);
CREATE INDEX IF NOT EXISTS stmt_lines_dup ON stmt_lines(account_id, dup_key, removed_at);
CREATE INDEX IF NOT EXISTS stmt_lines_line_key ON stmt_lines(line_key, removed_at);
CREATE INDEX IF NOT EXISTS stmt_lines_import ON stmt_lines(import_id);
`;

export const STATEMENTS_TABLES = ['stmt_imports', 'stmt_lines'] as const;
