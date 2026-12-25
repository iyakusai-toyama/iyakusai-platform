import { generateKeyPairSync } from 'node:crypto';
import { parseFormula, sheetsOf } from './books-sheet-calc.js';

// A spreadsheet service that keeps what it is told, for the tests of 会計帳簿（原本・控え）: the requests MasterWriter sends
// are carried out on a small model of the file, all of them or none (as Google says it does). It refuses what Google
// would: a cell outside the grid, a sheet name twice, an unknown sheet, a formula that is none. No network.

export interface FakeCell {
  stringValue?: string;
  numberValue?: number;
  formulaValue?: string;
  /** How far the formula was moved from the cell it was written for. */
  moved?: [rows: number, columns: number];
}
interface Range {
  sheetId: number;
  startRowIndex: number;
  endRowIndex: number;
  startColumnIndex: number;
  endColumnIndex: number;
}
export interface FakeSheet {
  sheetId: number;
  title: string;
  rowCount: number;
  columnCount: number;
  frozenRowCount: number;
  hidden: boolean;
  cells: (FakeCell | null)[][];
  /** The colours of the cells people see (repeatCell's background), by row and column. */
  painted: Map<string, unknown>;
  rules: { ranges: Range[]; formula: string }[];
  allowed: Map<string, { type: string; values: string[] }>;
  marks: string[];
  protections: { protectedRangeId: number; description?: string; editors?: { users?: string[] }; warningOnly?: boolean; unprotectedRanges?: Range[] }[];
  filter: { startRowIndex: number; endRowIndex: number } | null;
}
export interface FakeFile {
  timeZone: string;
  marks: { metadataKey: string; metadataValue: string }[];
  sheets: FakeSheet[];
}

const blank = (sheetId: number, title: string): FakeSheet => ({ sheetId, title, rowCount: 1000, columnCount: 26, frozenRowCount: 0, hidden: false, cells: [], painted: new Map(), rules: [], allowed: new Map(), marks: [], protections: [], filter: null });
export const blankFile = (): FakeFile => ({ timeZone: 'America/Los_Angeles', marks: [], sheets: [blank(0, 'シート1')] });
export const addFakeSheet = (file: FakeFile, title: string) => {
  const s = blank(90_000 + file.sheets.length, title);
  file.sheets.push(s);
  return s;
};

const PEOPLE_MAY = (s: FakeSheet, r: number, c: number) => s.protections.every((p) => p.warningOnly || (p.unprotectedRanges ?? []).some((u) => u.startRowIndex <= r && r < u.endRowIndex && u.startColumnIndex <= c && c < u.endColumnIndex));

/** A person types into a cell (rows and columns from 1): false when it is protected. Null clears it. */
export function typeInto(file: FakeFile, title: string, row: number, column: number, value: string | number | null): boolean {
  const s = file.sheets.find((x) => x.title === title)!;
  if (!PEOPLE_MAY(s, row - 1, column - 1)) return false;
  s.cells[row - 1] ??= [];
  s.cells[row - 1]![column - 1] = value === null ? null : typeof value === 'number' ? { numberValue: value } : { stringValue: value };
  return true;
}

export const SERVICE_ACCOUNT = 'books-writer@synthetic-project.iam.gserviceaccount.com';
export const fakeKey = () => ({ clientEmail: SERVICE_ACCOUNT, privateKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() });

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

/* eslint-disable @typescript-eslint/no-explicit-any */
export class FakeGoogle {
  readonly files = new Map<string, FakeFile>();
  /** Spreadsheets the service account was not given. */
  readonly closed = new Set<string>();
  readonly posts: { id: string; bytes: number; requests: any[] }[] = [];
  /** Answers of the next POSTs in place of the write: a status, or a dropped connection. */
  readonly failNext: (number | 'drop')[] = [];
  /** Held writes: each POST waits for it. */
  gate: Promise<void> | null = null;
  refusals: string[] = [];
  /** Answers of the next block reads in place of the values; `atRead` runs while one is on its way. */
  readonly failReads: (number | 'drop')[] = [];
  atRead: (() => void | Promise<void>) | null = null;
  /** The sheets read as a block (控えの取り込み). */
  readonly reads: string[] = [];
  private nextProtection = 1;

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const answer = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });
    if (url.startsWith('https://oauth2.googleapis.com/token')) return answer(200, { access_token: `ya29.${'a'.repeat(40)}`, expires_in: 3600 });
    const id = /\/v4\/spreadsheets\/([^/?:]+)/.exec(url)![1]!;
    const file = this.files.get(id);
    if (!file) return answer(404);
    if (this.closed.has(id)) return answer(403);
    if ((init?.method ?? 'GET') === 'GET') {
      const range = /\/values\/'(.+)'!A(\d+):([A-Z])\?(.*)$/.exec(decodeURIComponent(url));
      if (range) {
        await this.atRead?.();
        const fail = this.failReads.shift();
        if (fail === 'drop') throw new TypeError('fetch failed');
        if (fail !== undefined) return answer(fail);
      }
      if (range) return this.rowsFrom(file, range[1]!, Number(range[2]), range[3]!.charCodeAt(0) - 64, range[4]!) ?? answer(400);
      const cell = /\/values\/'(.+)'!([A-Z])(\d+)$/.exec(decodeURIComponent(url));
      if (!cell) return answer(200, this.meta(file));
      const s = file.sheets.find((x) => x.title === cell[1]);
      if (!s) return answer(400);
      const has = s.cells[Number(cell[3]) - 1]?.[cell[2]!.charCodeAt(0) - 65];
      return answer(200, has ? { values: [[String(has.stringValue ?? has.numberValue ?? '')]] } : {});
    }
    const text = String(init!.body);
    this.posts.push({ id, bytes: Buffer.byteLength(text), requests: JSON.parse(text).requests });
    await this.gate;
    const fail = this.failNext.shift();
    if (fail === 'drop') throw new TypeError('fetch failed');
    if (fail !== undefined) return answer(fail);
    // All of the requests or none of them.
    const copy = structuredClone(file);
    try {
      for (const r of JSON.parse(text).requests) this.apply(copy, r);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      this.refusals.push(err.message);
      return answer(400);
    }
    this.files.set(id, copy);
    return answer(200);
  }) as typeof fetch;

  /** What was typed in a block of cells, as values.get gives it unformatted: no empty cells at a row's end, no empty rows at the block's. */
  private rowsFrom(file: FakeFile, title: string, first: number, columns: number, query: string): Response | null {
    const s = file.sheets.find((x) => x.title === title);
    if (!s || !query.includes('valueRenderOption=UNFORMATTED_VALUE') || !query.includes('dateTimeRenderOption=SERIAL_NUMBER')) return null;
    this.reads.push(title);
    const values = Array.from({ length: Math.max(0, s.cells.length - first + 1) }, (_, i) => {
      const row: (string | number)[] = Array.from({ length: columns }, (_, c) => {
        const cell = s.cells[first - 1 + i]?.[c];
        return cell?.stringValue ?? cell?.numberValue ?? '';
      });
      while (row.length > 0 && row.at(-1) === '') row.pop();
      return row;
    });
    while (values.length > 0 && values.at(-1)!.length === 0) values.pop();
    return new Response(JSON.stringify(values.length > 0 ? { values } : {}), { status: 200 });
  }

  private meta(file: FakeFile) {
    return {
      properties: { timeZone: file.timeZone },
      developerMetadata: file.marks,
      sheets: file.sheets.map((s) => ({ properties: { sheetId: s.sheetId, title: s.title, gridProperties: { rowCount: s.rowCount } }, ...(s.rules.length > 0 ? { conditionalFormats: s.rules.map((r) => ({ ranges: r.ranges.map(({ sheetId }) => ({ sheetId })) })) } : {}), protectedRanges: s.protections, developerMetadata: s.marks.map((metadataKey) => ({ metadataKey })) })),
    };
  }

  private apply(file: FakeFile, request: any): void {
    const [name, r] = Object.entries(request)[0] as [string, any];
    const sheet = (id: number) => file.sheets.find((s) => s.sheetId === id) ?? refuse(`${name}: no sheet ${id}`);
    const inside = (range: any) => {
      const s = sheet(range.sheetId);
      const { startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 } = range;
      if (!(0 <= r0 && r0 < r1 && r1 <= s.rowCount && 0 <= c0 && c0 < c1 && c1 <= s.columnCount)) refuse(`${name}: ${JSON.stringify(range)} is not in ${s.title}`);
      return s;
    };
    const formula = (cell: FakeCell | null | undefined): FakeCell | null => {
      if (cell?.formulaValue === undefined) return cell ?? null;
      let sheets: string[] = [];
      try {
        sheets = sheetsOf(parseFormula(cell.formulaValue));
      } catch (err) {
        refuse(`${name}: ${String(err)}`);
      }
      for (const t of sheets) if (!file.sheets.some((s) => s.title === t)) refuse(`${name}: no sheet ${t}`);
      return cell;
    };
    switch (name) {
      case 'updateSpreadsheetProperties':
        file.timeZone = r.properties.timeZone;
        return;
      case 'createDeveloperMetadata': {
        const { metadataKey, metadataValue, location } = r.developerMetadata;
        if (location.spreadsheet) file.marks.push({ metadataKey, metadataValue });
        else sheet(location.sheetId).marks.push(metadataKey);
        return;
      }
      case 'addSheet':
        if (file.sheets.some((s) => s.title === r.properties.title || s.sheetId === r.properties.sheetId)) refuse('addSheet: taken');
        file.sheets.push(blank(r.properties.sheetId, r.properties.title));
        return;
      case 'updateSheetProperties': {
        const s = sheet(r.properties.sheetId);
        const g = r.properties.gridProperties;
        if (g.rowCount <= g.frozenRowCount) refuse('updateSheetProperties: every row frozen');
        if (r.fields.split(',').includes('hidden')) s.hidden = r.properties.hidden;
        Object.assign(s, { rowCount: g.rowCount, columnCount: g.columnCount, frozenRowCount: g.frozenRowCount });
        s.cells = s.cells.slice(0, g.rowCount).map((row) => row.slice(0, g.columnCount));
        file.sheets.splice(file.sheets.indexOf(s), 1);
        file.sheets.splice(r.properties.index, 0, s);
        return;
      }
      case 'updateCells': {
        const s = inside(r.range);
        if (r.rows.length > r.range.endRowIndex - r.range.startRowIndex) refuse('updateCells: too many rows');
        for (let i = r.range.startRowIndex; i < r.range.endRowIndex; i += 1) {
          const values = r.rows[i - r.range.startRowIndex]?.values ?? [];
          const from = r.range.startColumnIndex;
          if (values.length > r.range.endColumnIndex - from) refuse('updateCells: too many cells');
          s.cells[i] = Array.from({ length: s.columnCount }, (_, c) => (from <= c && c < r.range.endColumnIndex ? formula(values[c - from]?.userEnteredValue) : (s.cells[i]?.[c] ?? null)));
        }
        return;
      }
      case 'repeatCell': {
        const s = inside(r.range);
        const { startRowIndex: r0, endRowIndex: r1, startColumnIndex: c0, endColumnIndex: c1 } = r.range;
        const value = r.fields === 'userEnteredValue' ? formula(r.cell.userEnteredValue) : null;
        const back = r.fields === 'userEnteredFormat' ? null : r.cell.userEnteredFormat?.backgroundColorStyle;
        for (let i = r0; i < r1; i += 1) {
          for (let c = c0; c < c1; c += 1) {
            if (value) (s.cells[i] ??= Array.from({ length: s.columnCount }, () => null))[c] = { ...value, moved: [i - r0, c - c0] };
            else if (back !== undefined) s.painted.set(`${i},${c}`, back);
          }
        }
        return;
      }
      case 'updateBorders':
        inside(r.range);
        return;
      case 'setDataValidation':
        inside(r.range).allowed.set(`${r.range.startRowIndex},${r.range.startColumnIndex}`, { type: r.rule.condition.type, values: r.rule.condition.values.map((v: any) => v.userEnteredValue) });
        return;
      case 'addConditionalFormatRule': {
        const at = formula({ formulaValue: r.rule.booleanRule.condition.values[0].userEnteredValue })!.formulaValue!;
        for (const range of r.rule.ranges) inside(range).rules.splice(r.index, 0, { ranges: r.rule.ranges, formula: at });
        return;
      }
      case 'deleteConditionalFormatRule':
        if (sheet(r.sheetId).rules.length <= r.index) refuse('deleteConditionalFormatRule: none');
        sheet(r.sheetId).rules.splice(r.index, 1);
        return;
      case 'updateDimensionProperties':
        if (r.range.endIndex > sheet(r.range.sheetId).columnCount) refuse('updateDimensionProperties: no such column');
        return;
      case 'setBasicFilter':
        inside(r.filter.range).filter = { startRowIndex: r.filter.range.startRowIndex, endRowIndex: r.filter.range.endRowIndex };
        return;
      case 'clearBasicFilter':
        sheet(r.sheetId).filter = null;
        return;
      case 'addProtectedRange':
        sheet(r.protectedRange.range.sheetId).protections.push({ ...r.protectedRange, protectedRangeId: this.nextProtection++ });
        return;
      case 'updateProtectedRange': {
        const p = file.sheets.flatMap((s) => s.protections).find((x) => x.protectedRangeId === r.protectedRange.protectedRangeId) ?? refuse('updateProtectedRange: none');
        for (const f of r.fields.split(',')) Object.assign(p, { [f]: r.protectedRange[f] });
        return;
      }
      case 'deleteProtectedRange':
        for (const s of file.sheets) s.protections = s.protections.filter((p) => p.protectedRangeId !== r.protectedRangeId);
        return;
      default:
        refuse(`${name}: not known`);
    }
  }
}

/** A sheet's cells as plain values, without the empty ones at the end of a row. */
export const valuesOf = (file: FakeFile, title: string) =>
  file.sheets
    .find((s) => s.title === title)!
    .cells.map((row) => {
      const plain = row.map((c) => c?.stringValue ?? c?.numberValue ?? null);
      while (plain.length > 0 && plain.at(-1) === null) plain.pop();
      return plain;
    });
