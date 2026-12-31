import { mergeText, type BatchSkipped } from '../../../shared/connect.js';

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

const NAMED = 3;
export const emptyReason = (empty: readonly string[]) => `${empty.slice(0, NAMED).map((c) => `「${c}」`).join('・')}${empty.length > NAMED ? `ほか ${empty.length - NAMED} 列` : ''}が空欄です`;

/** Why a row is not sent, for the screen and for the record of the batch. */
export const leftReason = (row: Pick<MergedRow, 'problem' | 'empty'>) => row.problem ?? (row.empty.length > 0 ? emptyReason(row.empty) : '送信しないことにしました');

/** 「N 行のうち M 行に送信します」 and the like. */
export const sentOf = (rows: readonly MergedRow[]) => rows.reduce((sum, r) => sum + (r.send ? 1 : 0), 0);

export const leftRows = (rows: readonly MergedRow[]): BatchSkipped[] => rows.filter((r) => !r.send).map((r) => ({ line: r.line, title: r.title, reason: leftReason(r) }));
