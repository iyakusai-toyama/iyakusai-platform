import { randomInt } from 'node:crypto';
import { sheetDate, SheetsClient, SheetsError } from '../sheets.js';
import { ENTRY_FIRST, entryRequests, entrySize, isEntry, openCells, type EntrySheet } from './entry.js';
import { allowed, blockRange, color, columnWidth, fill, format, gridRange, HAIR, headRow, highlight, INPUT, LINE, LINK, plainCells, TAB, textCell, titleRow, TOTAL, words, type Fill, type Highlight } from './look.js';

// A workbook of 会計帳簿 as the app writes it (2026-12-25): each sheet's rows and how they look, and the requests that
// put it in a spreadsheet. The whole file goes in one spreadsheets.batchUpdate, which Google applies whole or not at all:
// a write that stops half way leaves the file as it was, never with an empty sheet.
// - A text is sent as `stringValue`, so a 摘要 that starts with = or + stays a text. Only what the app itself writes as
//   a formula ({ f } and `fills`, in the backup) is one; the original has none.
// - Each sheet is protected whole for the service account alone (but for the cells people write or choose in), and
//   carries an invisible mark; a sheet of the same name without the mark is somebody else's and is never overwritten
//   ('foreign_tab'). The file carries a mark of its own (whose book it holds): the file of another year, or of the
//   other kind, is never overwritten ('other_file').
// - What people wrote is never sent back or cleared: 「記帳」 is put in once (entry.ts), and the cell people choose an
//   account in keeps its choice.
// - A protection is changed, not added again: a sheet has one of ours. Protections people made are left alone.
// - The time zone is set to Japan each time (a file made from an .xlsx came out in the US's).

export const SHEET_MARK = 'iyakusai-books-master';
export const FILE_MARK = 'iyakusai-books-file';
export const MASTER_PROTECTION_NOTE = '医薬祭の基盤システム（会計）が書き込む帳簿です。修正は基盤の「会計」で行ってください。';
/** Google works on a request for up to 180 seconds. */
const WRITE_TIMEOUT_MS = 170_000;

/** `written`: the time of the write, put in as it is sent (so it is not part of what is compared between two writes). */
export type MasterCell = string | number | null | { written: true } | { link: string } | { url: string; text: string } | { f: string } | { pick: true };

/**
 * signed: a difference, −1,234 in ink. sparse: an amount, nothing for 0. open: figures and words together, a long text
 * over the empty cell beside it.
 */
export type ColumnKind = 'text' | 'yen' | 'sparse' | 'signed' | 'day' | 'center' | 'open';

export interface MasterColumn {
  head: string;
  kind: ColumnKind;
  /** Pixels. */
  width: number;
  /** A column the formulas work in. */
  hidden?: boolean;
}

/** total: a sum. grand: the last sum (double line). section: a heading between rows. */
export type RowLook = 'plain' | 'total' | 'grand' | 'section';

export interface MasterRow {
  cells: MasterCell[];
  look?: RowLook;
}

export interface MasterSheet {
  title: string;
  /** The big words of row 1 (the title when absent). */
  heading?: string;
  /** Small, at the right end of row 1. */
  note: string;
  columns: MasterColumn[];
  /** Rows between the title and the column heads. */
  lead?: MasterRow[];
  rows: MasterRow[];
  /** Rows below `rows` that only `fills` put something in. */
  more?: number;
  fills?: Fill[];
  highlights?: Highlight[];
  /** Row 2 is a row of column heads, frozen with row 1. Default true. */
  heads?: boolean;
  /** A thin line under every row. Default true. */
  rules?: boolean;
  /** People can narrow the rows (without `foot`, the sums at the end). */
  filter?: boolean;
  foot?: number;
  /** The colour of the tab: base (a copy of the books, the default), auto (worked out here), input (people write). */
  tab?: keyof typeof TAB;
  hidden?: boolean;
  /** The one cell ({ pick: true }) people may change: a choice out of `choices`, which are in the cells `from`. */
  pick?: { row: number; column: number; choices: string[]; from: string };
}

/** A sheet of a workbook: written whole each time, or 「記帳」, whose entries are people's. */
export type BookSheet = MasterSheet | EntrySheet;

/** Rows above the table: the title, the rows under it, and the column heads. */
const firstRowOf = (s: MasterSheet) => 1 + (s.lead?.length ?? 0) + (s.heads === false ? 0 : 1);

export interface PlacedSheet {
  sheet: MasterSheet;
  sheetId: number;
}

/** What is known only as the file is written. */
export interface WriteContext {
  writtenAt: string;
  /** The sheets' ids by their title. */
  ids: ReadonlyMap<string, number>;
  /** What the cell people choose in holds, by the sheet's title. */
  picked: ReadonlyMap<string, string>;
}

const valueOf = (cell: MasterCell, kind: ColumnKind, sheet: MasterSheet, ctx: WriteContext): Record<string, unknown> => {
  if (cell === null || cell === '') return {};
  if (typeof cell === 'object') {
    if ('f' in cell) return { userEnteredValue: { formulaValue: cell.f } };
    if ('written' in cell) return textCell(ctx.writtenAt);
    if ('link' in cell) return textCell(cell.link);
    if ('url' in cell) return textCell(cell.text);
    const choices = sheet.pick?.choices ?? [];
    const has = ctx.picked.get(sheet.title);
    return textCell(has !== undefined && choices.includes(has) ? has : (choices[0] ?? ''));
  }
  if (typeof cell === 'number') return { userEnteredValue: { numberValue: cell } };
  const day = kind === 'day' ? sheetDate(cell) : cell;
  return { userEnteredValue: typeof day === 'number' ? { numberValue: day } : { stringValue: cell } };
};

/** A row's cells without the empty ones at its end (Google clears what the rows do not cover). */
const rowOf = (cells: Record<string, unknown>[]) => {
  let n = cells.length;
  while (n > 0 && Object.keys(cells[n - 1]!).length === 0) n -= 1;
  return n === 0 ? {} : { values: cells.slice(0, n) };
};

const NUMBER_LOOK: Partial<Record<ColumnKind, [pattern: string, align: string]>> = {
  yen: ['#,##0;[Red]-#,##0', 'RIGHT'],
  sparse: ['#,##0;[Red]-#,##0;', 'RIGHT'],
  signed: ['#,##0;-#,##0', 'RIGHT'],
};

/** The rows above the table, the last row of it, and the rows of the sheet: at least one that is not frozen, whatever the book holds. */
const rowsOf = (sheet: MasterSheet) => {
  const first = firstRowOf(sheet);
  const last = first + sheet.rows.length + (sheet.more ?? 0);
  return { first, last, height: Math.max(last, first + 1) };
};

/** Where a sheet is and how large. All of a file's come before the rest: a formula reaches into the other sheets. */
const sizeRequest = ({ sheet, sheetId }: PlacedSheet, index: number) => {
  const { first, height } = rowsOf(sheet);
  return {
    updateSheetProperties: {
      properties: { sheetId, index, hidden: sheet.hidden === true, tabColorStyle: color(TAB[sheet.tab ?? 'base']), gridProperties: { rowCount: height, columnCount: sheet.columns.length, frozenRowCount: first, hideGridlines: true } },
      fields: 'index,hidden,tabColorStyle,gridProperties.rowCount,gridProperties.columnCount,gridProperties.frozenRowCount,gridProperties.hideGridlines',
    },
  };
};

/** The requests of one sheet: its values, its look and its filter. */
function sheetRequests({ sheet, sheetId }: PlacedSheet, ctx: WriteContext): unknown[] {
  const lead = sheet.lead ?? [];
  const { first, last, height } = rowsOf(sheet);
  const width = sheet.columns.length;
  const range = (r0: number, r1: number, c0: number, c1: number) => gridRange(sheetId, r0, r1, c0, c1);
  const cellsOf = (row: MasterRow) => rowOf(sheet.columns.map((c, i) => valueOf(row.cells[i] ?? null, c.kind, sheet, ctx)));

  const top: Record<string, unknown>[] = sheet.columns.map(() => ({}));
  // The note is at the right end of what people see.
  const shown = sheet.columns.filter((c) => !c.hidden).length;
  top[0] = textCell(sheet.heading ?? sheet.title);
  if (sheet.note) top[shown - 1] = textCell(sheet.note);
  const values = [rowOf(top), ...lead.map(cellsOf)];
  if (sheet.heads !== false) values.push(rowOf(sheet.columns.map((c) => (c.head ? textCell(c.head) : {}))));
  for (const row of sheet.rows) values.push(cellsOf(row));

  const out: unknown[] = [
    // Every cell of the sheet: what the rows do not cover is cleared, in the same request.
    { updateCells: { range: range(0, height, 0, width), rows: values, fields: 'userEnteredValue' } },
    ...(sheet.fills ?? []).map((f) => fill(sheetId, f)),
    plainCells(range(0, height, 0, width)),
    ...titleRow(sheetId, shown, sheet.note !== ''),
  ];
  sheet.columns.forEach((c, i) => {
    out.push(columnWidth(sheetId, i, c.width, c.hidden));
    const from = lead.length > 0 ? 1 : first;
    if (last <= from) return;
    const cells = range(from, last, i, i + 1);
    const number = NUMBER_LOOK[c.kind];
    if (number) out.push(format(cells, { numberFormat: { type: 'NUMBER', pattern: number[0] }, horizontalAlignment: number[1] }, ['numberFormat', 'horizontalAlignment']));
    if (c.kind === 'open') out.push(format(cells, { numberFormat: { type: 'NUMBER', pattern: '#,##0;[Red]-#,##0' }, wrapStrategy: 'OVERFLOW_CELL' }, ['numberFormat', 'wrapStrategy']));
    if (c.kind === 'day') out.push(format(cells, { numberFormat: { type: 'DATE', pattern: 'yyyy/mm/dd' }, horizontalAlignment: 'CENTER' }, ['numberFormat', 'horizontalAlignment']));
    if (c.kind === 'center') out.push(format(cells, { horizontalAlignment: 'CENTER' }, ['horizontalAlignment']));
  });
  if (lead.length > 0) out.push(format(range(1, 1 + lead.length, 0, width), { textFormat: { bold: true }, wrapStrategy: 'OVERFLOW_CELL' }, ['textFormat.bold', 'wrapStrategy']));
  if (sheet.heads !== false) out.push(...headRow(range(first - 1, first, 0, width)));
  if (sheet.rows.length > 0 && sheet.rules !== false) out.push({ updateBorders: { range: range(first, first + sheet.rows.length, 0, width), innerHorizontal: { style: 'SOLID', colorStyle: color(HAIR) }, bottom: { style: 'SOLID', colorStyle: color(HAIR) } } });

  sheet.rows.forEach((row, i) => {
    const line = range(first + i, first + i + 1, 0, width);
    if (row.look === 'section') out.push(format(line, { textFormat: { bold: true } }, ['textFormat.bold']));
    if (row.look === 'total' || row.look === 'grand') {
      out.push(
        format(line, { textFormat: { bold: true }, backgroundColorStyle: color(TOTAL) }, ['textFormat.bold', 'backgroundColorStyle']),
        { updateBorders: { range: line, top: { style: 'SOLID', colorStyle: color(LINE) }, bottom: { style: row.look === 'grand' ? 'DOUBLE' : 'SOLID', colorStyle: color(LINE) } } },
      );
    }
    row.cells.forEach((cell, c) => {
      if (cell === null || typeof cell !== 'object') return;
      const to = 'link' in cell ? ctx.ids.get(cell.link) : undefined;
      const uri = 'url' in cell ? cell.url : to === undefined ? null : `#gid=${to}`;
      if (uri) out.push(format(range(first + i, first + i + 1, c, c + 1), { textFormat: words(10, { underline: true, foregroundColorStyle: color(LINK), link: { uri } }) }, ['textFormat']));
    });
  });
  if (sheet.pick) {
    const cell = { row: sheet.pick.row, rows: 1, column: sheet.pick.column, columns: 1 };
    out.push(
      format(blockRange(sheetId, cell), { backgroundColorStyle: color(INPUT) }, ['backgroundColorStyle']),
      allowed(sheetId, { ...cell, type: 'ONE_OF_RANGE', values: [sheet.pick.from], message: '一覧から選んでください' }),
    );
  }
  out.push(...(sheet.highlights ?? []).map((h, i) => highlight(sheetId, h, i)));
  if (sheet.filter && sheet.heads !== false) out.push({ setBasicFilter: { filter: { range: range(first - 1, Math.max(height - (sheet.foot ?? 0), first), 0, width) } } });
  else out.push({ clearBasicFilter: { sheetId } });
  return out;
}

interface FileMeta {
  properties?: { timeZone?: unknown; locale?: unknown };
  developerMetadata?: { metadataKey?: unknown; metadataValue?: unknown }[];
  sheets?: {
    properties?: { sheetId?: unknown; title?: unknown; gridProperties?: { rowCount?: unknown } };
    conditionalFormats?: unknown[];
    protectedRanges?: { protectedRangeId?: unknown; description?: unknown }[];
    developerMetadata?: { metadataKey?: unknown }[];
  }[];
}

const META_FIELDS = 'properties(timeZone,locale),developerMetadata(metadataKey,metadataValue),sheets(properties(sheetId,title,gridProperties(rowCount)),conditionalFormats(ranges(sheetId)),protectedRanges(protectedRangeId,description),developerMetadata(metadataKey))';

interface Existing {
  id: number;
  ours: boolean;
  rows: number;
  /** Rules that colour cells: taken away before ours are put in again. */
  highlights: number;
  /** Our protections on it (one, unless something went wrong). */
  protections: number[];
}

interface Found {
  marked: boolean;
  sheets: ReadonlyMap<string, Existing>;
}

const quoted = (title: string) => `'${title.replaceAll("'", "''")}'`;

/** Writes a workbook to a spreadsheet the service account may edit. */
export class MasterWriter {
  constructor(private readonly client: SheetsClient) {}

  get account(): string {
    return this.client.key.clientEmail;
  }

  /** The file as it is; refused when it holds another book, or a sheet of a name we would write that is not ours. */
  private async look(spreadsheetId: string, mark: string, titles: readonly string[]): Promise<Found> {
    const meta = (await this.client.api(spreadsheetId, 'GET', `?fields=${encodeURIComponent(META_FIELDS)}`)) as FileMeta;
    if (!Array.isArray(meta.sheets)) throw new SheetsError('invalid');
    const marks = (meta.developerMetadata ?? []).filter((m) => m.metadataKey === FILE_MARK).map((m) => m.metadataValue);
    if (marks.some((m) => m !== mark)) throw new SheetsError('other_file');
    const sheets = new Map<string, Existing>();
    for (const s of meta.sheets) {
      const title = s.properties?.title;
      const id = s.properties?.sheetId;
      if (typeof title !== 'string' || typeof id !== 'number') continue;
      sheets.set(title, {
        id,
        ours: (s.developerMetadata ?? []).some((m) => m.metadataKey === SHEET_MARK),
        rows: typeof s.properties?.gridProperties?.rowCount === 'number' ? s.properties.gridProperties.rowCount : 0,
        highlights: s.conditionalFormats?.length ?? 0,
        protections: (s.protectedRanges ?? []).filter((p) => p.description === MASTER_PROTECTION_NOTE && typeof p.protectedRangeId === 'number').map((p) => p.protectedRangeId as number),
      });
    }
    if (titles.some((t) => sheets.get(t)?.ours === false)) throw new SheetsError('foreign_tab');
    return { marked: marks.length > 0, sheets };
  }

  /** The file can be read and is free for this book (before it is chosen on the screen). Writes nothing. */
  async check(spreadsheetId: string, mark: string, titles: readonly string[]): Promise<void> {
    await this.look(spreadsheetId, mark, titles);
  }

  /** What the cell people choose in holds, on the sheets that have one. */
  private async picked(spreadsheetId: string, found: Found, sheets: readonly BookSheet[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const s of sheets) {
      if (isEntry(s) || !s.pick || !found.sheets.has(s.title)) continue;
      const cell = `${quoted(s.title)}!${String.fromCharCode(64 + s.pick.column)}${s.pick.row}`;
      const answer = (await this.client.api(spreadsheetId, 'GET', `/values/${encodeURIComponent(cell)}`)) as { values?: unknown[][] };
      const value = answer.values?.[0]?.[0];
      if (typeof value === 'string') out.set(s.title, value);
    }
    return out;
  }

  /**
   * What people wrote on an entry sheet: its rows from the first entry on, from 控え番号 to `last`, as the cells' values
   * (a day as its number, a formula as what it comes to). Null when the app has not written the sheet yet.
   */
  async entries(spreadsheetId: string, mark: string, title: string, last: string): Promise<unknown[][] | null> {
    const found = await this.look(spreadsheetId, mark, [title]);
    if (!found.marked || !found.sheets.has(title)) return null;
    const range = `${quoted(title)}!A${ENTRY_FIRST}:${last}`;
    const answer = (await this.client.api(spreadsheetId, 'GET', `/values/${encodeURIComponent(range)}?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER`)) as { values?: unknown };
    const values = answer.values ?? [];
    if (!Array.isArray(values) || !values.every(Array.isArray)) throw new SheetsError('invalid');
    return values as unknown[][];
  }

  /** The one batchUpdate that makes the file hold these sheets. */
  requests(found: Found, mark: string, sheets: readonly BookSheet[], writtenAt: string, picked: ReadonlyMap<string, string> = new Map()): unknown[] {
    const used = new Set([...found.sheets.values()].map((s) => s.id));
    const ids = new Map<string, number>();
    const make: unknown[] = [];
    for (const s of sheets) {
      const has = found.sheets.get(s.title);
      if (has) {
        ids.set(s.title, has.id);
        // From the last to the first: each takes the place of the one before it.
        make.push(...Array.from({ length: has.highlights }, () => ({ deleteConditionalFormatRule: { sheetId: has.id, index: 0 } })));
        continue;
      }
      let id: number;
      do id = randomInt(1, 2_000_000_000);
      while (used.has(id));
      used.add(id);
      ids.set(s.title, id);
      make.push(
        { addSheet: { properties: { sheetId: id, title: s.title } } },
        { createDeveloperMetadata: { developerMetadata: { metadataKey: SHEET_MARK, metadataValue: '1', visibility: 'DOCUMENT', location: { sheetId: id } } } },
      );
    }
    const ctx: WriteContext = { writtenAt, ids, picked };
    const existingRows = (s: EntrySheet) => found.sheets.get(s.title)?.rows ?? null;
    const sizeOf = (sheet: BookSheet, index: number) => (isEntry(sheet) ? entrySize(sheet, ids.get(sheet.title)!, index, existingRows(sheet)) : sizeRequest({ sheet, sheetId: ids.get(sheet.title)! }, index));
    const bodyOf = (sheet: BookSheet) => (isEntry(sheet) ? entryRequests(sheet, ids.get(sheet.title)!, existingRows(sheet)) : sheetRequests({ sheet, sheetId: ids.get(sheet.title)! }, ctx));
    const protect = sheets.flatMap((s): unknown[] => {
      const sheetId = ids.get(s.title)!;
      const [kept, ...extra] = found.sheets.get(s.title)?.protections ?? [];
      const open = isEntry(s) ? openCells(s) : s.pick ? { row: s.pick.row, rows: 1, column: s.pick.column, columns: 1 } : null;
      const range = { range: { sheetId }, description: MASTER_PROTECTION_NOTE, warningOnly: false, editors: { users: [this.account] }, ...(open ? { unprotectedRanges: [blockRange(sheetId, open)] } : {}) };
      return [
        ...extra.map((protectedRangeId) => ({ deleteProtectedRange: { protectedRangeId } })),
        kept === undefined ? { addProtectedRange: { protectedRange: range } } : { updateProtectedRange: { protectedRange: { ...range, protectedRangeId: kept }, fields: 'range,description,warningOnly,editors,unprotectedRanges' } },
      ];
    });
    return [
      { updateSpreadsheetProperties: { properties: { timeZone: 'Asia/Tokyo', locale: 'ja_JP' }, fields: 'timeZone,locale' } },
      ...(found.marked ? [] : [{ createDeveloperMetadata: { developerMetadata: { metadataKey: FILE_MARK, metadataValue: mark, visibility: 'DOCUMENT', location: { spreadsheet: true } } } }]),
      ...make,
      ...sheets.map(sizeOf),
      ...sheets.flatMap(bodyOf),
      ...protect,
    ];
  }

  async write(spreadsheetId: string, mark: string, sheets: readonly BookSheet[], writtenAt: string): Promise<void> {
    const found = await this.look(spreadsheetId, mark, sheets.map((s) => s.title));
    const picked = await this.picked(spreadsheetId, found, sheets);
    await this.client.api(spreadsheetId, 'POST', ':batchUpdate', { requests: this.requests(found, mark, sheets, writtenAt, picked) }, WRITE_TIMEOUT_MS);
  }
}
