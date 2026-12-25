import { describe, expect, it } from 'vitest';
import { MASTER_PROTECTION_NOTE, MasterWriter, SHEET_MARK, type MasterSheet } from '../../src/server/books/master/grid.js';
import { SheetsClient, SheetsError } from '../../src/server/books/sheets.js';
import { validateBooksSheetsConfig } from '../../src/server/books/sheets-config.js';
import { spreadsheetIdOf } from '../../src/shared/books-master.js';
import { addFakeSheet, blankFile, FakeGoogle, fakeKey, SERVICE_ACCOUNT, valuesOf } from './books-master-google.js';

// How a workbook of 会計帳簿 gets into a spreadsheet (2026-12-25): in one request that is carried out whole or not at
// all, over what was there, and never over a sheet or a file that is not this book's. Synthetic data only.

const ID = 'synthetic_spreadsheet_id_0000000001';
const MARK = 'original:2026';
const key = fakeKey();

const sheet = (title: string, rows: MasterSheet['rows'], more: Partial<MasterSheet> = {}): MasterSheet => ({
  title,
  note: '単位：円',
  columns: [
    { head: '日付', kind: 'day', width: 100 },
    { head: '摘要', kind: 'text', width: 300 },
    { head: '金額', kind: 'yen', width: 110 },
  ],
  rows,
  ...more,
});
const rows = (n: number): MasterSheet['rows'] => [...Array.from({ length: n }, (_, i) => ({ cells: ['2026-12-01', `合成 ${i + 1}`, 1_000 + i] })), { cells: [null, '合計', 5_000], look: 'grand' as const }];

function setUp() {
  const google = new FakeGoogle();
  google.files.set(ID, blankFile());
  const writer = new MasterWriter(new SheetsClient(key, google.fetch));
  const write = (sheets: MasterSheet[], mark = MARK) => writer.write(ID, mark, sheets, '2026/12/25 14:05');
  return { google, writer, write, file: () => google.files.get(ID)! };
}
const failureOf = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(SheetsError);
  return (err as SheetsError).failure;
};

describe('会計帳簿 in a spreadsheet', () => {
  it('makes the sheets in order in front of what was there, in one request', async () => {
    const { google, write, file } = setUp();
    await write([sheet('仕訳帳', rows(2), { filter: true, foot: 1 }), sheet('総勘定元帳', [{ cells: ['記録はありません'] }])]);
    expect(google.posts).toHaveLength(1);
    expect(file().sheets.map((s) => s.title)).toEqual(['仕訳帳', '総勘定元帳', 'シート1']);
    expect(file().timeZone).toBe('Asia/Tokyo');
    // A day is a date of the sheet (46357 = 2026-12-01), an amount a number.
    expect(valuesOf(file(), '仕訳帳')).toEqual([['仕訳帳', null, '単位：円'], ['日付', '摘要', '金額'], [46357, '合成 1', 1_000], [46357, '合成 2', 1_001], [null, '合計', 5_000]]);
    // The filter ends before the sums.
    expect(file().sheets[0]!.filter).toEqual({ startRowIndex: 1, endRowIndex: 4 });
    expect(file().sheets[0]!.marks).toEqual([SHEET_MARK]);
    expect(file().sheets[2]!.marks).toEqual([]);
  });

  it('leaves nothing of a longer book behind, and one protection a sheet however often it is written', async () => {
    const { write, file } = setUp();
    await write([sheet('仕訳帳', rows(40), { filter: true, foot: 1 })]);
    for (let i = 0; i < 3; i += 1) await write([sheet('仕訳帳', rows(1), { filter: true, foot: 1 })]);
    expect(valuesOf(file(), '仕訳帳')).toHaveLength(4);
    expect(file().sheets).toHaveLength(2);
    expect(file().sheets[0]!.protections).toEqual([expect.objectContaining({ description: MASTER_PROTECTION_NOTE, warningOnly: false, editors: { users: [SERVICE_ACCOUNT] } })]);
    expect(file().marks).toHaveLength(1);
  });

  it('removes its own protections that are too many, and leaves the ones people made', async () => {
    const { write, file } = setUp();
    await write([sheet('仕訳帳', rows(1))]);
    file().sheets[0]!.protections.push({ protectedRangeId: 501, description: MASTER_PROTECTION_NOTE }, { protectedRangeId: 502, description: '会計課が付けた保護（合成）' });
    await write([sheet('仕訳帳', rows(1))]);
    expect(file().sheets[0]!.protections.map((p) => p.description)).toEqual([MASTER_PROTECTION_NOTE, '会計課が付けた保護（合成）']);
  });

  it('sends words as words: a 摘要 that looks like a formula, a number or a day stays as it was typed', async () => {
    const { google, write, file } = setUp();
    const words = ['=IMPORTRANGE("x","y")', '+81 90 0000 0000', '0012', '1/2', '2026-12-06', '@合成'];
    await write([sheet('仕訳帳', words.map((w) => ({ cells: ['2026-12-01', w, 1] })))]);
    expect(valuesOf(file(), '仕訳帳').slice(2).map((r) => r[1])).toEqual(words);
    expect(JSON.stringify(google.posts)).not.toContain('formulaValue');
    expect(JSON.stringify(google.posts)).not.toContain('USER_ENTERED');
  });

  it('puts the time of the write and the links to the sheets on the cover', async () => {
    const { google, write, file } = setUp();
    await write([
      sheet('表紙', [{ cells: ['システムが最後に書いた時刻', { written: true }] }, { cells: [{ link: '仕訳帳' }] }], { heads: false, heading: '会計帳簿（原本）', note: '', columns: [{ head: '', kind: 'text', width: 200 }, { head: '', kind: 'open', width: 200 }] }),
      sheet('仕訳帳', rows(1)),
    ]);
    expect(valuesOf(file(), '表紙')).toEqual([['会計帳簿（原本）'], ['システムが最後に書いた時刻', '2026/12/25 14:05'], ['仕訳帳']]);
    const journal = file().sheets.find((s) => s.title === '仕訳帳')!.sheetId;
    expect(JSON.stringify(google.posts)).toContain(`"uri":"#gid=${journal}"`);
  });

  it('leaves the file as it was when the write fails half way, and says why', async () => {
    const { google, write, file } = setUp();
    await write([sheet('仕訳帳', rows(3))]);
    const before = structuredClone(file());
    google.failNext.push(500, 'drop', 429);
    expect(await failureOf(write([sheet('仕訳帳', rows(1))]))).toBe('server');
    expect(await failureOf(write([sheet('仕訳帳', rows(1))]))).toBe('network');
    expect(await failureOf(write([sheet('仕訳帳', rows(1))]))).toBe('rate_limited');
    expect(file()).toEqual(before);
  });

  it('never writes over a sheet somebody made, or over the book of another year', async () => {
    const { google, writer, write, file } = setUp();
    addFakeSheet(file(), '仕訳帳');
    expect(await failureOf(write([sheet('表紙', rows(1)), sheet('仕訳帳', rows(1))]))).toBe('foreign_tab');
    expect(await failureOf(writer.check(ID, MARK, ['仕訳帳']))).toBe('foreign_tab');
    file().sheets.pop();
    await write([sheet('仕訳帳', rows(1))]);
    expect(await failureOf(write([sheet('仕訳帳', rows(1))], 'original:2027'))).toBe('other_file');
    expect(await failureOf(writer.check(ID, 'original:2027', ['仕訳帳']))).toBe('other_file');
    expect(google.posts).toHaveLength(1);
    google.closed.add(ID);
    expect(await failureOf(writer.check(ID, MARK, []))).toBe('forbidden');
    expect(await failureOf(writer.check('synthetic_spreadsheet_id_0000000009', MARK, []))).toBe('not_found');
  });

  it('says that a sheet is protected from it when Google does, and nothing else of the answer', async () => {
    const answers = [
      [400, { error: { code: 400, message: 'Invalid requests[3].updateCells: You are trying to edit a protected cell or object. Please contact the spreadsheet owner. 合成の秘密', status: 'INVALID_ARGUMENT' } }],
      [400, { error: { code: 400, message: 'Invalid requests[3].updateCells: 合成の秘密' } }],
    ] as const;
    for (const [i, failure] of (['protected', 'invalid'] as const).entries()) {
      const { google } = setUp();
      const [status, body] = answers[i]!;
      const fetchOf = (async (url: string, init?: RequestInit) => (String(url).endsWith(':batchUpdate') ? new Response(JSON.stringify(body), { status }) : google.fetch(url, init))) as typeof fetch;
      const err = await new MasterWriter(new SheetsClient(key, fetchOf)).write(ID, MARK, [sheet('仕訳帳', rows(1))], 'x').then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(SheetsError);
      expect((err as SheetsError).failure).toBe(failure);
      expect(String((err as Error).message) + String((err as Error).stack)).not.toContain('合成の秘密');
    }
  });

  it('writes a book of 1,200 journals in one request of a few megabytes', async () => {
    const { google, write, file } = setUp();
    await write([sheet('仕訳帳', rows(1_200)), sheet('総勘定元帳', rows(3_000))]);
    expect(google.refusals).toEqual([]);
    expect(google.posts[0]!.bytes).toBeLessThan(5_000_000);
    expect(valuesOf(file(), '総勘定元帳')).toHaveLength(3_003);
  });
});

describe('the settings of the files', () => {
  it('reads version 2 of books-sheets.json: the key only', () => {
    const file = { version: 2, serviceAccountKeyFile: '/synthetic/key.json', debounceSeconds: 60 };
    expect(validateBooksSheetsConfig(file, key)).toMatchObject({ spreadsheetId: null, clientEmail: SERVICE_ACCOUNT, debounceSeconds: 60 });
    expect(() => validateBooksSheetsConfig({ ...file, spreadsheetId: ID }, key)).toThrow('不明な項目');
    expect(() => validateBooksSheetsConfig({ ...file, version: 3 }, key)).toThrow('version');
    // Version 1 as before.
    expect(validateBooksSheetsConfig({ version: 1, spreadsheetId: ID, serviceAccountKeyFile: '/synthetic/key.json' }, key)).toMatchObject({ spreadsheetId: ID, debounceSeconds: 30 });
    expect(() => validateBooksSheetsConfig({ version: 1, serviceAccountKeyFile: '/synthetic/key.json' }, key)).toThrow('spreadsheetId');
  });

  it('takes the address of a spreadsheet as it is copied', () => {
    for (const text of [ID, ` https://docs.google.com/spreadsheets/d/${ID}/edit?gid=0#gid=0 `, `https://docs.google.com/spreadsheets/u/1/d/${ID}/edit`, `https://docs.google.com/spreadsheets/d/${ID}`]) expect(spreadsheetIdOf(text)).toBe(ID);
    for (const text of ['', '合成', `https://example.com/spreadsheets/d/${ID}/edit`, `https://docs.google.com/document/d/${ID}/edit`, `https://docs.google.com.example.com/spreadsheets/d/${ID}`]) expect(spreadsheetIdOf(text)).toBeNull();
  });
});
