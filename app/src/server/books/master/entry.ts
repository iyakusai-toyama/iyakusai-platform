import type { BookSheet } from './grid.js';
import { allowed, color, columnWidth, fill, format, gridRange, HAIR, headRow, highlight, INPUT, plainCells, QUIET, TAB, textCell, titleRow, words, type Allowed, type Block, type Highlight } from './look.js';

// 「記帳」 of the backup of 会計帳簿: the one sheet people write in while the app is down (2026-12-25). It has all its rows
// from the start, each with its number (H-001…), and is put in once. After that the app writes only what is its own —
// the title and the heads, the numbers, 「確認」 (a formula), what may be chosen, the colours of missing cells and the
// protection — and never the cells between: neither what people wrote there nor how they formatted it.

/** Rows for entries: the app is not there to add more when they are needed. */
export const ENTRY_ROWS = 500;
/** The first row of an entry. */
export const ENTRY_FIRST = 3;
export const ENTRY_LAST = ENTRY_FIRST + ENTRY_ROWS - 1;
/** B to L: from 日付 to 書いた人. */
const OPEN_FROM = 2;
const OPEN_COLUMNS = 11;

export const entryNumber = (row: number) => `H-${String(row - ENTRY_FIRST + 1).padStart(3, '0')}`;

export interface EntrySheet {
  title: string;
  entry: true;
  note: string;
  columns: { head: string; width: number; look: 'text' | 'day' | 'yen' | 'pick' }[];
  /** 「確認」 of the first row, in the last column. */
  check: string;
  allowed: Allowed[];
  highlights: Highlight[];
}

export const isEntry = (s: BookSheet): s is EntrySheet => 'entry' in s;

/** The cells people write in. */
export const openCells = (_s: EntrySheet): Block => ({ row: ENTRY_FIRST, rows: ENTRY_ROWS, column: OPEN_FROM, columns: OPEN_COLUMNS });

/** Never fewer rows than it has (`existing`): below the last one may be something of a person's. */
export const entrySize = (s: EntrySheet, sheetId: number, index: number, existing: number | null) => ({
  updateSheetProperties: {
    properties: { sheetId, index, hidden: false, tabColorStyle: color(TAB.input), gridProperties: { rowCount: Math.max(existing ?? 0, ENTRY_LAST), columnCount: s.columns.length, frozenRowCount: 2, frozenColumnCount: 1, hideGridlines: true } },
    fields: 'index,hidden,tabColorStyle,gridProperties.rowCount,gridProperties.columnCount,gridProperties.frozenRowCount,gridProperties.frozenColumnCount,gridProperties.hideGridlines',
  },
});

const NUMBER_FORMAT = { text: { type: 'TEXT' }, pick: { type: 'TEXT' }, day: { type: 'DATE', pattern: 'yyyy/mm/dd' }, yen: { type: 'NUMBER', pattern: '#,##0' } } as const;
const ALIGN = { text: 'LEFT', pick: 'CENTER', day: 'CENTER', yen: 'RIGHT' } as const;

export function entryRequests(s: EntrySheet, sheetId: number, existing: number | null): unknown[] {
  const width = s.columns.length;
  const range = (r0: number, r1: number, c0: number, c1: number) => gridRange(sheetId, r0, r1, c0, c1);
  const head = s.columns.map((c) => textCell(c.head));
  const title: Record<string, unknown>[] = s.columns.map(() => ({}));
  title[0] = textCell(s.title);
  title[width - 1] = textCell(s.note);
  const out: unknown[] = [
    { updateCells: { range: range(0, 2, 0, width), rows: [{ values: title }, { values: head }], fields: 'userEnteredValue' } },
    { updateCells: { range: range(ENTRY_FIRST - 1, ENTRY_LAST, 0, 1), rows: Array.from({ length: ENTRY_ROWS }, (_, i) => ({ values: [textCell(entryNumber(ENTRY_FIRST + i))] })), fields: 'userEnteredValue' } },
    fill(sheetId, { row: ENTRY_FIRST, rows: ENTRY_ROWS, column: width, columns: 1, formula: s.check }),
    plainCells(range(0, 2, 0, width)),
    ...titleRow(sheetId, width, true),
    ...headRow(range(1, 2, 0, width)),
    ...s.columns.map((c, i) => columnWidth(sheetId, i, c.width)),
  ];
  // How the entries look: only the rows that are new (all of them the first time).
  const from = existing === null ? ENTRY_FIRST - 1 : Math.max(existing, ENTRY_FIRST - 1);
  if (from < ENTRY_LAST) {
    const line = { style: 'SOLID', colorStyle: color(HAIR) };
    out.push(plainCells(range(from, ENTRY_LAST, 0, width)));
    s.columns.forEach((c, i) => out.push(format(range(from, ENTRY_LAST, i, i + 1), { numberFormat: NUMBER_FORMAT[c.look], horizontalAlignment: ALIGN[c.look] }, ['numberFormat', 'horizontalAlignment'])));
    out.push(
      format(range(from, ENTRY_LAST, OPEN_FROM - 1, OPEN_FROM - 1 + OPEN_COLUMNS), { backgroundColorStyle: color(INPUT) }, ['backgroundColorStyle']),
      ...[0, width - 1].map((c) => format(range(from, ENTRY_LAST, c, c + 1), { textFormat: words(10, { foregroundColorStyle: color(QUIET) }) }, ['textFormat'])),
      { updateBorders: { range: range(from, ENTRY_LAST, 0, width), innerHorizontal: line, innerVertical: line, bottom: line } },
    );
  }
  // A formula in a cell whose format is text stays words.
  out.push(format(range(ENTRY_FIRST - 1, ENTRY_LAST, width - 1, width), { numberFormat: { type: 'NUMBER', pattern: '0' } }, ['numberFormat']));
  out.push(...s.allowed.map((a) => allowed(sheetId, a)), ...s.highlights.map((h, i) => highlight(sheetId, h, i)));
  return out;
}
