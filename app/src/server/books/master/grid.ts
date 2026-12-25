import { randomInt } from 'node:crypto';
import { sheetDate, SheetsClient, SheetsError } from '../sheets.js';

// A workbook of 会計帳簿 as the app writes it (2026-12-25): each sheet's rows and how they look, and the requests that
// put it in a spreadsheet. The whole file goes in one spreadsheets.batchUpdate, which Google applies whole or not at all:
// a write that stops half way leaves the file as it was, never with an empty sheet.
// - Values only. A text is sent as `stringValue`, so a 摘要 that starts with = or + stays a text; no formula is made.
// - Each sheet is protected whole for the service account alone, and carries an invisible mark; a sheet of the same name
//   without the mark is somebody else's and is never overwritten ('foreign_tab'). The file carries a mark of its own
//   (whose book it holds): the file of another year is never overwritten ('other_file').
// - A protection is changed, not added again: a sheet has one of ours. Protections people made are left alone.
// - The time zone is set to Japan each time (a file made from an .xlsx came out in the US's).

export const SHEET_MARK = 'iyakusai-books-master';
export const FILE_MARK = 'iyakusai-books-file';
export const MASTER_PROTECTION_NOTE = '医薬祭の基盤システム（会計）が書き込む帳簿です。修正は基盤の「会計」で行ってください。';
/** Google works on a request for up to 180 seconds. */
const WRITE_TIMEOUT_MS = 170_000;
const FONT = 'BIZ UDPGothic';

/** `written`: the time of the write, put in as it is sent (so it is not part of what is compared between two writes). */
export type MasterCell = string | number | null | { written: true } | { link: string };

/** signed: a difference, −1,234 in ink. open: figures and words together, a long text over the empty cell beside it. */
export type ColumnKind = 'text' | 'yen' | 'signed' | 'day' | 'center' | 'open';

export interface MasterColumn {
  head: string;
  kind: ColumnKind;
  /** Pixels. */
  width: number;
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
  rows: MasterRow[];
  /** Row 2 is a row of column heads, frozen with row 1. Default true. */
  heads?: boolean;
  /** A thin line under every row. Default true. */
  rules?: boolean;
  /** People can narrow the rows (without `foot`, the sums at the end). */
  filter?: boolean;
  foot?: number;
}

interface Rgb {
  red: number;
  green: number;
  blue: number;
}
const rgb = (hex: string): Rgb => ({ red: parseInt(hex.slice(0, 2), 16) / 255, green: parseInt(hex.slice(2, 4), 16) / 255, blue: parseInt(hex.slice(4, 6), 16) / 255 });
const color = (hex: string) => ({ rgbColor: rgb(hex) });
const INK = '1F2328';
const QUIET = '5A6472';
const LINE = '8A94A3';
const HAIR = 'D5DAE1';
const HEAD = 'DCE3EC';
const TOTAL = 'F1F3F6';
const TAB = '7F8791';
const LINK = '1F5FA8';

/** Rows above the table: the title, and the column heads. */
const firstRowOf = (s: MasterSheet) => (s.heads === false ? 1 : 2);

export interface PlacedSheet {
  sheet: MasterSheet;
  sheetId: number;
}

const valueOf = (cell: MasterCell, kind: ColumnKind, writtenAt: string): Record<string, unknown> => {
  if (cell === null || cell === '') return {};
  if (typeof cell === 'object') return { userEnteredValue: { stringValue: 'written' in cell ? writtenAt : cell.link } };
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

/** The requests of one sheet: its size, its values, its look and its filter. */
export function sheetRequests(placed: PlacedSheet, index: number, writtenAt: string, ids: ReadonlyMap<string, number>): unknown[] {
  const { sheet, sheetId } = placed;
  const first = firstRowOf(sheet);
  const width = sheet.columns.length;
  const last = first + sheet.rows.length;
  // At least one row that is not frozen, whatever the book holds.
  const height = Math.max(last, first + 1);
  const range = (r0: number, r1: number, c0: number, c1: number) => ({ sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 });
  const format = (r: ReturnType<typeof range>, userEnteredFormat: Record<string, unknown>, fields: string[]) => ({ repeatCell: { range: r, cell: { userEnteredFormat }, fields: fields.map((f) => `userEnteredFormat.${f}`).join(',') } });
  const text = (cell: string) => ({ userEnteredValue: { stringValue: cell } });

  const top: Record<string, unknown>[] = sheet.columns.map(() => ({}));
  top[0] = text(sheet.heading ?? sheet.title);
  if (sheet.note) top[width - 1] = text(sheet.note);
  const values = [rowOf(top)];
  if (sheet.heads !== false) values.push(rowOf(sheet.columns.map((c) => (c.head ? text(c.head) : {}))));
  for (const row of sheet.rows) values.push(rowOf(sheet.columns.map((c, i) => valueOf(row.cells[i] ?? null, c.kind, writtenAt))));

  const out: unknown[] = [
    {
      updateSheetProperties: {
        properties: { sheetId, index, tabColorStyle: color(TAB), gridProperties: { rowCount: height, columnCount: width, frozenRowCount: first, hideGridlines: true } },
        fields: 'index,tabColorStyle,gridProperties.rowCount,gridProperties.columnCount,gridProperties.frozenRowCount,gridProperties.hideGridlines',
      },
    },
    // Every cell of the sheet: what the rows do not cover is cleared, in the same request.
    { updateCells: { range: range(0, height, 0, width), rows: values, fields: 'userEnteredValue' } },
    { repeatCell: { range: range(0, height, 0, width), cell: { userEnteredFormat: { textFormat: { fontFamily: FONT, fontSize: 10, foregroundColorStyle: color(INK) }, verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP' } }, fields: 'userEnteredFormat' } },
    format(range(0, 1, 0, 1), { textFormat: { fontFamily: FONT, fontSize: 14, bold: true, foregroundColorStyle: color(INK) }, wrapStrategy: 'OVERFLOW_CELL' }, ['textFormat', 'wrapStrategy']),
  ];
  if (sheet.note && width > 1) {
    out.push(format(range(0, 1, width - 1, width), { textFormat: { fontFamily: FONT, fontSize: 9, foregroundColorStyle: color(QUIET) }, horizontalAlignment: 'RIGHT', wrapStrategy: 'OVERFLOW_CELL' }, ['textFormat', 'horizontalAlignment', 'wrapStrategy']));
  }
  if (sheet.heads !== false) {
    out.push(
      format(range(1, 2, 0, width), { textFormat: { fontFamily: FONT, fontSize: 10, bold: true, foregroundColorStyle: color(INK) }, backgroundColorStyle: color(HEAD), horizontalAlignment: 'CENTER' }, ['textFormat', 'backgroundColorStyle', 'horizontalAlignment']),
      { updateBorders: { range: range(1, 2, 0, width), top: { style: 'SOLID', colorStyle: color(LINE) }, bottom: { style: 'SOLID', colorStyle: color(LINE) } } },
    );
  }
  sheet.columns.forEach((c, i) => {
    out.push({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: c.width }, fields: 'pixelSize' } });
    if (sheet.rows.length === 0) return;
    const cells = range(first, last, i, i + 1);
    if (c.kind === 'yen') out.push(format(cells, { numberFormat: { type: 'NUMBER', pattern: '#,##0;[Red]-#,##0' }, horizontalAlignment: 'RIGHT' }, ['numberFormat', 'horizontalAlignment']));
    if (c.kind === 'signed') out.push(format(cells, { numberFormat: { type: 'NUMBER', pattern: '#,##0;-#,##0' }, horizontalAlignment: 'RIGHT' }, ['numberFormat', 'horizontalAlignment']));
    if (c.kind === 'open') out.push(format(cells, { numberFormat: { type: 'NUMBER', pattern: '#,##0;[Red]-#,##0' }, wrapStrategy: 'OVERFLOW_CELL' }, ['numberFormat', 'wrapStrategy']));
    if (c.kind === 'day') out.push(format(cells, { numberFormat: { type: 'DATE', pattern: 'yyyy/mm/dd' }, horizontalAlignment: 'CENTER' }, ['numberFormat', 'horizontalAlignment']));
    if (c.kind === 'center') out.push(format(cells, { horizontalAlignment: 'CENTER' }, ['horizontalAlignment']));
  });
  if (sheet.rows.length > 0 && sheet.rules !== false) out.push({ updateBorders: { range: range(first, last, 0, width), innerHorizontal: { style: 'SOLID', colorStyle: color(HAIR) }, bottom: { style: 'SOLID', colorStyle: color(HAIR) } } });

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
      if (cell === null || typeof cell !== 'object' || !('link' in cell)) return;
      const to = ids.get(cell.link);
      if (to !== undefined) out.push(format(range(first + i, first + i + 1, c, c + 1), { textFormat: { fontFamily: FONT, fontSize: 10, underline: true, foregroundColorStyle: color(LINK), link: { uri: `#gid=${to}` } } }, ['textFormat']));
    });
  });
  if (sheet.filter && sheet.heads !== false) out.push({ setBasicFilter: { filter: { range: range(1, Math.max(height - (sheet.foot ?? 0), first), 0, width) } } });
  else out.push({ clearBasicFilter: { sheetId } });
  return out;
}

interface FileMeta {
  properties?: { timeZone?: unknown; locale?: unknown };
  developerMetadata?: { metadataKey?: unknown; metadataValue?: unknown }[];
  sheets?: {
    properties?: { sheetId?: unknown; title?: unknown };
    protectedRanges?: { protectedRangeId?: unknown; description?: unknown }[];
    developerMetadata?: { metadataKey?: unknown }[];
  }[];
}

const META_FIELDS = 'properties(timeZone,locale),developerMetadata(metadataKey,metadataValue),sheets(properties(sheetId,title),protectedRanges(protectedRangeId,description),developerMetadata(metadataKey))';

interface Existing {
  id: number;
  ours: boolean;
  /** Our protections on it (one, unless something went wrong). */
  protections: number[];
}

/** Writes a workbook to a spreadsheet the service account may edit. */
export class MasterWriter {
  constructor(private readonly client: SheetsClient) {}

  get account(): string {
    return this.client.key.clientEmail;
  }

  /** The file as it is; refused when it holds another book, or a sheet of a name we would write that is not ours. */
  private async look(spreadsheetId: string, mark: string, titles: readonly string[]): Promise<{ marked: boolean; sheets: Map<string, Existing> }> {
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

  /** The one batchUpdate that makes the file hold these sheets. */
  requests(found: { marked: boolean; sheets: ReadonlyMap<string, Existing> }, mark: string, sheets: readonly MasterSheet[], writtenAt: string): unknown[] {
    const used = new Set([...found.sheets.values()].map((s) => s.id));
    const ids = new Map<string, number>();
    const make: unknown[] = [];
    for (const s of sheets) {
      const has = found.sheets.get(s.title);
      if (has) {
        ids.set(s.title, has.id);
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
    const protect = sheets.flatMap((s): unknown[] => {
      const sheetId = ids.get(s.title)!;
      const [kept, ...extra] = found.sheets.get(s.title)?.protections ?? [];
      const range = { range: { sheetId }, description: MASTER_PROTECTION_NOTE, warningOnly: false, editors: { users: [this.account] } };
      return [
        ...extra.map((protectedRangeId) => ({ deleteProtectedRange: { protectedRangeId } })),
        kept === undefined ? { addProtectedRange: { protectedRange: range } } : { updateProtectedRange: { protectedRange: { ...range, protectedRangeId: kept }, fields: 'range,description,warningOnly,editors,unprotectedRanges' } },
      ];
    });
    return [
      { updateSpreadsheetProperties: { properties: { timeZone: 'Asia/Tokyo', locale: 'ja_JP' }, fields: 'timeZone,locale' } },
      ...(found.marked ? [] : [{ createDeveloperMetadata: { developerMetadata: { metadataKey: FILE_MARK, metadataValue: mark, visibility: 'DOCUMENT', location: { spreadsheet: true } } } }]),
      ...make,
      ...sheets.flatMap((sheet, index) => sheetRequests({ sheet, sheetId: ids.get(sheet.title)! }, index, writtenAt, ids)),
      ...protect,
    ];
  }

  async write(spreadsheetId: string, mark: string, sheets: readonly MasterSheet[], writtenAt: string): Promise<void> {
    const found = await this.look(spreadsheetId, mark, sheets.map((s) => s.title));
    await this.client.api(spreadsheetId, 'POST', ':batchUpdate', { requests: this.requests(found, mark, sheets, writtenAt) }, WRITE_TIMEOUT_MS);
  }
}
