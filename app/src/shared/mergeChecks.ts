import type { ScreenFinding } from './mailScreen.js';

// The checks before sending (mailScreen.ts, lineScreen.ts) over all the messages of a 差し込み送信 (2026-12-31): each
// is said once, with the rows it is about. The form shows them before the batch is asked for, and the reviewer of a
// batch gets them from the server, which has every message.

export interface CheckedRow {
  key: string;
  line: number;
  title: string;
}

export interface RowsFinding extends ScreenFinding {
  /** The rows it is about: all of them, or how many and the first. */
  rows: { count: number; all: boolean; first: CheckedRow };
}

/** 「（3 通：4 行目「…」など）」 after a check that is not about every message. */
export function findingRows(f: RowsFinding): string {
  if (f.rows.all) return '';
  const first = `${f.rows.first.line.toLocaleString('ja-JP')} 行目「${f.rows.first.title}」`;
  return f.rows.count === 1 ? `（${first}）` : `（${f.rows.count.toLocaleString('ja-JP')} 通：${first}など）`;
}

/** The checks of every message, each said once with the rows it is about; warnings first. */
export function rowsFindings<R extends CheckedRow>(rows: readonly R[], check: (row: R) => readonly ScreenFinding[]): RowsFinding[] {
  const out = new Map<string, RowsFinding>();
  for (const row of rows) {
    for (const f of check(row)) {
      const key = `${f.level}${f.text}`;
      const known = out.get(key);
      if (known) known.rows.count += 1;
      else out.set(key, { ...f, rows: { count: 1, all: false, first: { line: row.line, title: row.title, key: row.key } } });
    }
  }
  const found = [...out.values()];
  for (const f of found) f.rows.all = f.rows.count === rows.length;
  return found.sort((a, b) => Number(b.level === 'warning') - Number(a.level === 'warning'));
}
