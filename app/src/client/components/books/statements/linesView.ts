// The imports end in .js, as those of the other screens' modules the tests read (tsconfig.test.json).
import type { StatementLineState, StatementLineView } from '../../../../shared/books-statements.js';

// 表示する行 of 口座 › 銀行明細 (2026-12-20, 記帳テストの再試験 A の 1 位の声: after a CSV import, the old 未処理 lines of
// 6〜11 月 and this month's stood together and which to deal with was not plain). The list is narrowed to one month or
// to the lines the account's last import added; the state tabs then count inside it (StatementsPanel).

/** 'all' (every month), 'last' (the lines of the last import), or one month (YYYY-MM). */
export type LinesView = string;

/** The account's last import, as the list narrows to it: the lines it added that the list has. */
export interface LastImport {
  id: string;
  /** When it was made (null: made on this screen, before the overview is read again). */
  at: string | null;
  lines: number;
}

/** The months the lines are in, newest first, with how many lines each has and how many of them are 未処理. */
export function monthsOfLines(lines: readonly Pick<StatementLineView, 'date' | 'state'>[]): { month: string; lines: number; open: number }[] {
  const by = new Map<string, { lines: number; open: number }>();
  for (const l of lines) {
    const m = l.date.slice(0, 7);
    const e = by.get(m) ?? { lines: 0, open: 0 };
    e.lines += 1;
    if (l.state === 'open') e.open += 1;
    by.set(m, e);
  }
  return [...by.entries()].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)).map(([month, e]) => ({ month, ...e }));
}

/**
 * The account's last import (AI の案): the one just made on this screen (`justMade`, answered by the import itself, so
 * the list narrows to it before the overview is read again), unless it has been taken back since; else the newest of
 * the overview's imports (newest first) not taken back. null: none, or none of its lines in the list.
 */
export function lastImportOf(
  imports: readonly { id: string; accountId: string; at: string; removed: boolean }[],
  accountId: string,
  lines: readonly Pick<StatementLineView, 'importId'>[],
  justMade: string | null,
): LastImport | null {
  const mine = imports.filter((i) => i.accountId === accountId);
  const made = justMade ? mine.find((i) => i.id === justMade) : undefined;
  const pick = justMade && !made?.removed ? { id: justMade, at: made?.at ?? null } : (mine.find((i) => !i.removed) ?? null);
  if (!pick) return null;
  const count = lines.filter((l) => l.importId === pick.id).length;
  return count > 0 ? { id: pick.id, at: pick.at, lines: count } : null;
}

/** Whether a line is in the view chosen. */
export function inLinesView(view: LinesView, line: Pick<StatementLineView, 'date' | 'importId'>, last: LastImport | null): boolean {
  if (view === 'all') return true;
  if (view === 'last') return last !== null && line.importId === last.id;
  return line.date.slice(0, 7) === view;
}

/** The lines by state (the tabs' counts while a view narrows the list). */
export function countsByState(lines: readonly Pick<StatementLineView, 'state'>[]): Record<StatementLineState, number> {
  const out: Record<StatementLineState, number> = { open: 0, booked: 0, excluded: 0 };
  for (const l of lines) out[l.state] += 1;
  return out;
}
