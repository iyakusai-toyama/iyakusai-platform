// 口座：明細から記帳 (第 2 弾 A-1, 2026-12-12, 要件 C) in books.sqlite3:
// - stmt_imports: one row a statement imported into a money account (a CSV for now; the bank's API later). Taking an
//   import back marks it and its lines (removed_at); nothing is deleted.
// - stmt_lines: one row a line of the statement, money in or out. `dup_key` is the line's key without its occurrence
//   and `line_key` the key the book ties it by (ledger/line-key.ts: the same bank line read by 入金確認 has the same
//   key). Whether a line is 登録済み is not kept here: it is read from the book's links by `line_key` (ledger/read.ts
//   lineLinks), so 入金確認's 入金から記帳 and its taking back show at once. Only 対象外 is this table's own.
// - stmt_rules (A-4b, 2026-12-12): 明細のルール. What a line's 摘要 matching a rule is offered (科目・相手先・部局), as a
//   candidate only. No fiscal year: a rule stays from year to year. `match_text` is the rule's words as shown and
//   `match_key` the key they are compared by (shared/books-statements.ts statementTextKey). A rule is turned off
//   (active 0) or removed with a mark (removed_at), never deleted; one active rule per words, way and account.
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
CREATE TABLE IF NOT EXISTS stmt_rules(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  match_kind TEXT NOT NULL,
  match_text TEXT NOT NULL,
  match_key TEXT NOT NULL,
  direction TEXT NOT NULL,
  account_id TEXT,
  category_id TEXT,
  counterparty TEXT NOT NULL DEFAULT '',
  department TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  removed_at TEXT,
  removed_by TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS stmt_rules_same ON stmt_rules(match_kind, match_key, direction, IFNULL(account_id, '')) WHERE removed_at IS NULL AND active = 1;
`;

export const STATEMENTS_TABLES = ['stmt_imports', 'stmt_lines', 'stmt_rules'] as const;
