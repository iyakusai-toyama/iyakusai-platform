import type { BackupWritten } from '../../../shared/books-backup.js';
import { fmtDate } from '../../../shared/fmtDate.js';
import { LedgerStore } from '../ledger/store.js';
import type { BackupResult } from '../master/backup.js';
import { masterFiles, type MasterFile } from '../master/files.js';
import type { BooksStore } from '../store.js';

// What was done with the lines of 会計帳簿（控え） (backup_rows, schema.ts), and what the last reading of a file found
// (the books' meta table): the count of 「いま対応が必要なもの」 and 月の締め's check come from it, without asking Google.

export interface BackupRow {
  file: string;
  number: string;
  content: BackupWritten;
  result: 'imported' | 'same' | 'skipped';
  txId: string | null;
  reason: string;
  at: string;
  actorId: string;
}

type Raw = Record<string, unknown>;
const rowOf = (r: Raw): BackupRow => ({
  file: String(r.file),
  number: String(r.number),
  content: JSON.parse(String(r.content)) as BackupWritten,
  result: String(r.result) as BackupRow['result'],
  txId: r.tx_id === null || r.tx_id === undefined ? null : String(r.tx_id),
  reason: String(r.reason),
  at: String(r.at),
  actorId: String(r.actor_id),
});

/** By 控え番号. */
export const backupRows = (store: BooksStore, file: string): BackupRow[] => (store.db.prepare('SELECT * FROM backup_rows WHERE file=? ORDER BY length(number), number').all(file) as Raw[]).map(rowOf);

/** The transactions that a line stands for, of any file: the line's file and number. */
export const backupTxs = (store: BooksStore): Map<string, { file: string; number: string }> =>
  new Map((store.db.prepare("SELECT tx_id, file, number FROM backup_rows WHERE tx_id IS NOT NULL AND result<>'skipped'").all() as Raw[]).map((r) => [String(r.tx_id), { file: String(r.file), number: String(r.number) }]));

export function saveBackupRow(store: BooksStore, r: BackupRow): void {
  store.db
    .prepare(
      `INSERT INTO backup_rows(file,number,content,result,tx_id,reason,at,actor_id) VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(file,number) DO UPDATE SET content=excluded.content,result=excluded.result,tx_id=excluded.tx_id,reason=excluded.reason,at=excluded.at,actor_id=excluded.actor_id`,
    )
    .run(r.file, r.number, JSON.stringify(r.content), r.result, r.txId, r.reason, r.at, r.actorId);
}

/** 「取り込み結果」 of the file: its entries there are no part of its sums any more. */
export function backupResults(store: BooksStore, file: string): BackupResult[] {
  const rows = backupRows(store, file);
  if (rows.length === 0) return [];
  const ledger = LedgerStore.of(store);
  return rows.map((r) => {
    const tx = r.txId ? ledger.tx(r.txId) : null;
    const text = r.result === 'skipped' ? `取り込みませんでした${r.reason ? `：${r.reason}` : ''}` : tx?.voided ? '取り込んだ取引は、取り消されています' : r.result === 'same' ? '帳簿にあった取引と結び付けました' : '帳簿に取り込みました';
    return { number: r.number, tx: tx?.number ?? null, at: fmtDate(r.at), text };
  });
}

export interface LastRead {
  spreadsheetId: string;
  at: string;
  by: string;
  /** Rows with something written. */
  rows: number;
  /** The day of each row that is left (null: none written, or not a day). */
  left: (string | null)[];
}

const readKey = (fiscalYear: number) => `backup.read.${fiscalYear}`;

/** What the last reading found; null when the file was never read (or another was chosen since). */
export function lastRead(store: BooksStore, file: Pick<MasterFile, 'fiscalYear' | 'spreadsheetId'>): LastRead | null {
  const raw = store.meta(readKey(file.fiscalYear));
  if (!raw) return null;
  try {
    const saved = JSON.parse(raw) as LastRead;
    return saved.spreadsheetId === file.spreadsheetId && Array.isArray(saved.left) ? saved : null;
  } catch {
    return null;
  }
}

export const saveLastRead = (store: BooksStore, fiscalYear: number, r: LastRead): void => store.setMeta(readKey(fiscalYear), JSON.stringify(r));

/** The files people write in while the app is down, oldest year first. */
export const backupFiles = (store: BooksStore): MasterFile[] => masterFiles(store).files.filter((f) => f.kind === 'backup');

/** Rows left at the last readings, all files together. */
export const backupLeft = (store: BooksStore): number => backupFiles(store).reduce((n, f) => n + (lastRead(store, f)?.left.length ?? 0), 0);
