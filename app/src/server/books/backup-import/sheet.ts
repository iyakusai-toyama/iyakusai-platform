import { BACKUP_COLUMNS, BACKUP_LIMITS, type BackupWritten } from '../../../shared/books-backup.js';
import { entryNumber, ENTRY_FIRST, ENTRY_ROWS } from '../master/entry.js';
import { dayOfSerial } from '../sheets.js';

// 「記帳」 as it is read back (控えの取り込み, 2026-12-26): its rows as people wrote them, by 控え番号, and what is odd about
// the sheet as a whole. The number is in a cell people cannot write in, but the file's owner can take rows out or sort
// them: a number that is missing, there twice, or out of its order is said.

/** The last column people write in (書いた人); 「確認」 after it is not read. */
export const LAST_WRITTEN = 'L';
const NUMBER = /^H-\d{3,5}$/;
/** So many numbers are named in a note. */
const NAMED = 8;

export interface SheetRow {
  number: string;
  /** Its row on the sheet. */
  sheetRow: number;
  written: BackupWritten;
  blank: boolean;
  /** Why its number cannot be used. */
  problem: string | null;
}

const words = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').trim().slice(0, BACKUP_LIMITS.cell);
const day = (v: unknown): string => (typeof v === 'number' ? (dayOfSerial(v) ?? String(v)) : words(v));
const amount = (v: unknown): number | string => (typeof v === 'number' ? v : words(v));

export const NOTHING_WRITTEN: BackupWritten = { date: '', way: '', account: '', category: '', amount: '', memo: '', counterparty: '', settles: '', accrualDate: '', receipt: '', writer: '' };

export const isBlank = (w: BackupWritten) => BACKUP_COLUMNS.every(([key]) => w[key] === '');
export const sameWritten = (a: BackupWritten, b: BackupWritten) => BACKUP_COLUMNS.every(([key]) => a[key] === b[key]);

const named = (numbers: readonly string[]) => `${numbers.slice(0, NAMED).join('・')}${numbers.length > NAMED ? ` ほか ${numbers.length - NAMED} 行` : ''}`;

/** The rows with something in them or with a number, in the sheet's order. */
export function sheetRows(values: readonly unknown[][]): { rows: SheetRow[]; notes: string[] } {
  const rows = values.map((cells, i): SheetRow => {
    const written: BackupWritten = {
      date: day(cells[1]),
      way: words(cells[2]),
      account: words(cells[3]),
      category: words(cells[4]),
      amount: amount(cells[5]),
      memo: words(cells[6]),
      counterparty: words(cells[7]),
      settles: words(cells[8]),
      accrualDate: day(cells[9]),
      receipt: words(cells[10]),
      writer: words(cells[11]),
    };
    return { number: words(cells[0]), sheetRow: ENTRY_FIRST + i, written, blank: isBlank(written), problem: null };
  });
  const seen = new Map<string, number>();
  for (const r of rows) if (NUMBER.test(r.number)) seen.set(r.number, (seen.get(r.number) ?? 0) + 1);
  for (const r of rows) {
    if (!NUMBER.test(r.number)) {
      if (!r.blank) r.problem = '控え番号がありません。控え番号のある行に書き直してください';
      r.number = '';
    } else if (seen.get(r.number)! > 1) r.problem = `控え番号 ${r.number} の行が 2 つ以上あります。書いてある内容を、控え番号のある空の行に書き直してください`;
  }

  const notes: string[] = [];
  const missing = Array.from({ length: ENTRY_ROWS }, (_, i) => entryNumber(ENTRY_FIRST + i)).filter((n) => !seen.has(n));
  if (missing.length > 0) notes.push(`控え番号が抜けています（${named(missing)}）。行を消した可能性があります。書いてあった記帳は、スプレッドシートの［ファイル］›［変更履歴］で確認してください。`);
  const twice = [...seen].filter(([, n]) => n > 1).map(([n]) => n);
  if (twice.length > 0) notes.push(`同じ控え番号の行が 2 つ以上あります（${named(twice)}）。`);
  const order = rows.filter((r) => r.number !== '').map((r) => Number(r.number.slice(2)));
  if (order.some((n, i) => i > 0 && n < order[i - 1]!)) notes.push('行の並びが、控え番号の順と違います。取り込みは控え番号で見分けるので、そのまま続けられます。');
  return { rows, notes };
}
