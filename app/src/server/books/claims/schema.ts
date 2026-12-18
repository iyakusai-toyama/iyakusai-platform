// The claims' table (立替精算) in books.sqlite3, moved here from store.ts unchanged (2026-12-03, P0a). BooksStore runs it
// when it opens the file (tables.ts), so the table is there for the years, the backup and the spreadsheet even before
// anything reads a claim. A column added later goes in as "ALTER TABLE … ADD COLUMN" only when it is missing.

export const CLAIMS_SCHEMA = `
CREATE TABLE IF NOT EXISTS claims(
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  client_token TEXT UNIQUE,
  fiscal_year INTEGER NOT NULL,
  claimant_id TEXT NOT NULL,
  claimant_name TEXT NOT NULL,
  spent_on TEXT NOT NULL,
  amount_yen INTEGER NOT NULL,
  payee TEXT NOT NULL,
  purpose TEXT NOT NULL,
  department TEXT NOT NULL,
  account_id TEXT,
  preapproval TEXT NOT NULL,
  state TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  accrual_journal_id TEXT,
  payment_journal_id TEXT,
  approved_at TEXT,
  approved_by TEXT,
  paid_on TEXT,
  paid_from TEXT,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS claims_seq ON claims(fiscal_year, seq);
CREATE INDEX IF NOT EXISTS claims_claimant ON claims(claimant_id);
CREATE TABLE IF NOT EXISTS claim_imports(
  claim_id TEXT PRIMARY KEY,
  accrual_ref TEXT NOT NULL UNIQUE,
  payment_ref TEXT NOT NULL,
  batch TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  imported_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS claim_imports_payment ON claim_imports(payment_ref);
CREATE TABLE IF NOT EXISTS claim_recorders(
  claim_id TEXT PRIMARY KEY,
  recorded_by TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  paid_on_spot INTEGER NOT NULL DEFAULT 0,
  checked_by TEXT,
  checked_at TEXT
);
`;

// claim_imports (2026-12-05): a claim recorded afterwards from the books (過去分), not filed in the app. Its spending and
// its payment back are journals the books already have (弥生から・手入力: 費用／立替金 and 立替金／口座), named here by
// their numbers (J-000123); the claim itself points at no journal (accrual_journal_id and payment_journal_id stay null),
// so nothing that undoes a claim can withdraw those journals, in this image or an earlier one. See claims/import.ts.

// claim_recorders (2026-12-19): a claim recorded by 会計の確定 for the member who spent (代わりに登録: a receipt handed
// over, no claim filed). Its row names who recorded it; that member may not approve it (the chair's decision (a),
// 2026-12-19: someone else with 会計の確定 checks it). A table of its own, not a column, so an earlier image reads
// such a claim as an ordinary one. paid_on_spot: recorded and paid back at once (cash handed over on the spot), the one
// case one member does both; another member with 会計の確定 checks it afterwards (checked_by, checked_at), and 月の締め
// waits for that check. See claims/on-behalf.ts.
