import type { TableRow } from '../../../shared/connect.js';

// What stays of a person's choices when the same sheet is read again (2027-01-01), without React.

/** The row's content, whatever its number is by now (empty cells at its end do not count). */
export const contentKey = (cells: readonly string[]) => JSON.stringify(cells.slice(0, cells.findLastIndex((c) => c !== '') + 1));

/**
 * Which rows are unticked in the sheet as it is now. A row with the same content is as it was, wherever it moved; one
 * whose content was changed is as the row of its number was. A new row is ticked only when every row was: someone who
 * picked single rows has not picked it. `added`: how many rows are new.
 */
export function carryOff(before: readonly TableRow[], off: ReadonlySet<number>, after: readonly TableRow[]): { off: Set<number>; added: number } {
  const same = new Map<string, TableRow[]>();
  for (const r of before) {
    const key = contentKey(r.cells);
    const rows = same.get(key);
    if (rows) rows.push(r);
    else same.set(key, [r]);
  }
  const next = new Set<number>();
  const changed = after.filter((r) => {
    const was = same.get(contentKey(r.cells))?.shift();
    if (was && off.has(was.line)) next.add(r.line);
    return !was;
  });
  const gone = new Set([...same.values()].flat().map((r) => r.line));
  const some = before.some((r) => off.has(r.line));
  let added = 0;
  for (const r of changed) {
    if (!gone.has(r.line)) added += 1;
    if (gone.has(r.line) ? off.has(r.line) : some) next.add(r.line);
  }
  return { off: next, added };
}
