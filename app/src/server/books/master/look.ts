// What a workbook of 会計帳簿 looks like, and the small requests of the Sheets API that make it so (grid.ts, entry.ts).

interface Rgb {
  red: number;
  green: number;
  blue: number;
}
const rgb = (hex: string): Rgb => ({ red: parseInt(hex.slice(0, 2), 16) / 255, green: parseInt(hex.slice(2, 4), 16) / 255, blue: parseInt(hex.slice(4, 6), 16) / 255 });
export const color = (hex: string) => ({ rgbColor: rgb(hex) });

export const FONT = 'BIZ UDPGothic';
export const INK = '1F2328';
export const QUIET = '5A6472';
export const LINE = '8A94A3';
export const HAIR = 'D5DAE1';
export const HEAD = 'DCE3EC';
export const TOTAL = 'F1F3F6';
export const LINK = '1F5FA8';
/** Cells people write in, and in the other sheets the rows that came from them. */
export const INPUT = 'FFF9DB';
/** A cell that still needs something. */
export const MISSING = 'F8CBAD';
/** Colours of the tabs: a copy of the books, worked out in the sheet, written by people. */
export const TAB = { base: '7F8791', auto: '4F81BD', input: 'F2B800' } as const;

export interface GridRange {
  sheetId: number;
  startRowIndex: number;
  endRowIndex: number;
  startColumnIndex: number;
  endColumnIndex: number;
}

/** A block of a sheet as people count it: rows and columns from 1. */
export interface Block {
  row: number;
  rows: number;
  column: number;
  columns: number;
}

export const gridRange = (sheetId: number, r0: number, r1: number, c0: number, c1: number): GridRange => ({ sheetId, startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 });
export const blockRange = (sheetId: number, b: Block): GridRange => gridRange(sheetId, b.row - 1, b.row - 1 + b.rows, b.column - 1, b.column - 1 + b.columns);

export const format = (range: GridRange, userEnteredFormat: Record<string, unknown>, fields: string[]) => ({ repeatCell: { range, cell: { userEnteredFormat }, fields: fields.map((f) => `userEnteredFormat.${f}`).join(',') } });
export const words = (size: number, more: Record<string, unknown> = {}) => ({ fontFamily: FONT, fontSize: size, foregroundColorStyle: color(INK), ...more });
export const plainCells = (range: GridRange) => ({ repeatCell: { range, cell: { userEnteredFormat: { textFormat: words(10), verticalAlignment: 'MIDDLE', wrapStrategy: 'WRAP' } }, fields: 'userEnteredFormat' } });
export const textCell = (value: string) => ({ userEnteredValue: { stringValue: value } });

/** The row of column heads. */
export const headRow = (range: GridRange): unknown[] => [
  format(range, { textFormat: words(10, { bold: true }), backgroundColorStyle: color(HEAD), horizontalAlignment: 'CENTER' }, ['textFormat', 'backgroundColorStyle', 'horizontalAlignment']),
  { updateBorders: { range, top: { style: 'SOLID', colorStyle: color(LINE) }, bottom: { style: 'SOLID', colorStyle: color(LINE) } } },
];

/** The title at the left end of row 1 and the small words at its right end. */
export function titleRow(sheetId: number, width: number, hasNote: boolean): unknown[] {
  const out: unknown[] = [format(gridRange(sheetId, 0, 1, 0, 1), { textFormat: words(14, { bold: true }), wrapStrategy: 'OVERFLOW_CELL' }, ['textFormat', 'wrapStrategy'])];
  if (hasNote && width > 1) out.push(format(gridRange(sheetId, 0, 1, width - 1, width), { textFormat: words(9, { foregroundColorStyle: color(QUIET) }), horizontalAlignment: 'RIGHT', wrapStrategy: 'OVERFLOW_CELL' }, ['textFormat', 'horizontalAlignment', 'wrapStrategy']));
  return out;
}

export const columnWidth = (sheetId: number, index: number, pixels: number, hidden = false) => ({
  updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: index, endIndex: index + 1 }, properties: { pixelSize: pixels, ...(hidden ? { hiddenByUser: true } : {}) }, fields: hidden ? 'pixelSize,hiddenByUser' : 'pixelSize' },
});

/** What may be typed into a block of cells; anything else is refused by the sheet. */
export interface Allowed extends Block {
  type: 'ONE_OF_LIST' | 'ONE_OF_RANGE' | 'DATE_BETWEEN' | 'CUSTOM_FORMULA';
  values: string[];
  /** Said beside the cell. */
  message: string;
}

export const allowed = (sheetId: number, a: Allowed) => ({
  setDataValidation: { range: blockRange(sheetId, a), rule: { condition: { type: a.type, values: a.values.map((userEnteredValue) => ({ userEnteredValue })) }, inputMessage: a.message, strict: true, showCustomUi: true } },
});

/** Cells coloured while a formula (written for the block's first cell) is true. */
export interface Highlight extends Block {
  when: string;
  background?: string;
  ink?: string;
}

export const highlight = (sheetId: number, h: Highlight, index: number) => ({
  addConditionalFormatRule: {
    index,
    rule: {
      ranges: [blockRange(sheetId, h)],
      booleanRule: {
        condition: { type: 'CUSTOM_FORMULA', values: [{ userEnteredValue: h.when }] },
        format: { ...(h.background ? { backgroundColorStyle: color(h.background) } : {}), ...(h.ink ? { textFormat: { foregroundColorStyle: color(h.ink) } } : {}) },
      },
    },
  },
});

/** One formula in every cell of a block, its references moving with the cell. */
export interface Fill extends Block {
  formula: string;
}

export const fill = (sheetId: number, f: Fill) => ({ repeatCell: { range: blockRange(sheetId, f), cell: { userEnteredValue: { formulaValue: f.formula } }, fields: 'userEnteredValue' } });
