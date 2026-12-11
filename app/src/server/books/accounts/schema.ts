// 科目の説明 (2026-12-11, R12 of 会計の使いやすさ見直し): what a 科目 is for, with an example ("文具・コピー用紙など。
// 印刷は広告宣伝費"), shown where a 科目 is chosen (記帳・立替精算の申請). Kept beside the accounts, not in them: the
// file's version stays (tables.ts), and an earlier image opens the file without reading it. One row per account that
// has a note; an empty note removes the row.

export const ACCOUNT_NOTES_SCHEMA = `
CREATE TABLE IF NOT EXISTS account_notes(
  account_id TEXT PRIMARY KEY,
  note TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
`;

export const ACCOUNT_NOTES_TABLES = ['account_notes'] as const;
