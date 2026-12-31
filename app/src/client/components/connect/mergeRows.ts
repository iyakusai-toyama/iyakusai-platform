import { mergeText, type BatchSkipped } from '../../../shared/connect.js';
import type { ScreenFinding } from '../../../shared/mailScreen.js';
import { n } from './count.js';

// The messages of a 差し込み送信 as the screen shows them before they are asked for (2026-12-31): every row written
// into the subject and the text by the rules the server uses (shared/connect.ts), which rows go out, and why the
// others do not. Without React, so the rules are tested alone.

export interface MergeRow {
  key: string;
  line: number;
  title: string;
  /** Whom it goes to, as the screen shows it. */
  to: string;
  cells: string[];
}

export interface MergedRow extends MergeRow {
  subject: string;
  body: string;
  /** Columns the texts ask for whose cell is empty in this row. */
  empty: string[];
  /** Why it cannot be sent at all; null: it can. */
  problem: string | null;
  send: boolean;
}

/** `choice`: what the person decided for a row; the others go out unless a cell they need is empty. */
export function mergeRows(rows: readonly MergeRow[], columns: readonly string[], text: { subject: string; body: string }, choice: ReadonlyMap<string, boolean>, problemOf: (row: MergeRow, subject: string, body: string) => string | null): MergedRow[] {
  return rows.map((row) => {
    const subject = mergeText(text.subject, columns, row.cells, true);
    const body = mergeText(text.body, columns, row.cells);
    const empty = [...new Set([...subject.empty, ...body.empty])];
    const problem = problemOf(row, subject.text, body.text);
    return { ...row, subject: subject.text, body: body.text, empty, problem, send: problem === null && (choice.get(row.key) ?? empty.length === 0) };
  });
}

export const emptyReason = (empty: readonly string[]) => `${empty.map((c) => `「${c}」`).join('・')}が空欄です`;

/** Why a row is not sent, for the screen and for the record of the batch. */
export const leftReason = (row: Pick<MergedRow, 'problem' | 'empty'>) => row.problem ?? (row.empty.length > 0 ? emptyReason(row.empty) : '送信しないことにしました');

/** 「N 行のうち M 行に送信します」 and the like. */
export const sentOf = (rows: readonly MergedRow[]) => rows.reduce((sum, r) => sum + (r.send ? 1 : 0), 0);

export const leftRows = (rows: readonly MergedRow[]): BatchSkipped[] => rows.filter((r) => !r.send).map((r) => ({ line: r.line, title: r.title, reason: leftReason(r) }));

export interface RowsFinding extends ScreenFinding {
  /** The rows it is about: all of them, or how many and the first. */
  rows: { count: number; all: boolean; first: Pick<MergeRow, 'line' | 'title' | 'key'> };
}

/** 「（3 通：4 行目「…」など）」 after a check that is not about every message. */
export function findingRows(f: RowsFinding): string {
  if (f.rows.all) return '';
  const first = `${n(f.rows.first.line)} 行目「${f.rows.first.title}」`;
  return f.rows.count === 1 ? `（${first}）` : `（${n(f.rows.count)} 通：${first}など）`;
}

/** The checks of every message, each said once with the rows it is about; warnings first. */
export function rowsFindings(rows: readonly MergedRow[], check: (row: MergedRow) => readonly ScreenFinding[]): RowsFinding[] {
  const out = new Map<string, RowsFinding>();
  for (const row of rows) {
    for (const f of check(row)) {
      const key = `${f.level}\u0000${f.text}`;
      const known = out.get(key);
      if (known) known.rows.count += 1;
      else out.set(key, { ...f, rows: { count: 1, all: false, first: { line: row.line, title: row.title, key: row.key } } });
    }
  }
  const found = [...out.values()];
  for (const f of found) f.rows.all = f.rows.count === rows.length;
  return found.sort((a, b) => Number(b.level === 'warning') - Number(a.level === 'warning'));
}
