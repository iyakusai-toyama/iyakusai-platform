import { describe, expect, it } from 'vitest';
import { batchProgress } from '../../src/client/components/connect/batchText.js';
import { insertAt } from '../../src/client/components/connect/insertAt.js';
import { emptyReason, leftReason, leftRows, mergeRows, sentOf, type MergeRow } from '../../src/client/components/connect/mergeRows.js';
import { carryOff } from '../../src/client/components/connect/sheetRows.js';
import { DemoSheetSource } from '../../src/server/demo-extras/connect-sheet.js';
import { addressesOfCell, guessColumns, guessHeader } from '../../src/shared/connect.js';
import { screenLine } from '../../src/shared/lineScreen.js';
import { screenMail } from '../../src/shared/mailScreen.js';
import { findingRows, rowsFindings } from '../../src/shared/mergeChecks.js';

// What the 差し込み送信 screens work out for themselves (2026-12-31): which rows go out and why the others do not, the
// checks over all of them, the words of the progress. Synthetic names and addresses (.example) only.

const COLUMNS = ['団体名', '搬入時刻'];
const rows: MergeRow[] = [
  { key: '2', line: 2, title: '合成商店', to: 'a@partner.example', cells: ['合成商店', '9:00'] },
  { key: '3', line: 3, title: '合成薬局', to: 'b@partner.example', cells: ['合成薬局', ''] },
  { key: '4', line: 4, title: '合成学会', to: 'c@partner.example', cells: ['合成学会', '10:00'] },
];
const TEXT = { subject: '{団体名} 様へ', body: '{団体名} 様\n搬入は {搬入時刻} です。' };
const none = () => null;

describe('the rows of a batch on the screen', () => {
  it('leaves out a row whose cell is empty, says why, and lets a person decide otherwise', () => {
    const merged = mergeRows(rows, COLUMNS, TEXT, new Map(), none);
    expect(merged.map((r) => r.send)).toEqual([true, false, true]);
    expect(merged[0]).toMatchObject({ subject: '合成商店 様へ', body: '合成商店 様\n搬入は 9:00 です。', empty: [] });
    expect(leftRows(merged)).toEqual([{ line: 3, title: '合成薬局', reason: '「搬入時刻」が空欄です' }]);

    const decided = mergeRows(rows, COLUMNS, TEXT, new Map([['3', true], ['4', false]]), none);
    expect(decided.map((r) => r.send)).toEqual([true, true, false]);
    expect(leftReason(decided[2]!)).toBe('送信しないことにしました');
    expect(sentOf(decided)).toBe(2);
  });

  it('never sends a row that cannot go out, whatever was decided', () => {
    const merged = mergeRows(rows, COLUMNS, TEXT, new Map([['2', true]]), (r) => (r.key === '2' ? '宛先が多すぎます' : null));
    expect(merged[0]).toMatchObject({ send: false, problem: '宛先が多すぎます' });
    expect(leftRows(merged)[0]!.reason).toBe('宛先が多すぎます');
  });

  it('only minds the empty cells the texts use', () => {
    expect(mergeRows(rows, COLUMNS, { subject: 'ご案内', body: '{団体名} 様' }, new Map(), none).every((r) => r.send)).toBe(true);
  });

  it('names a few of many empty columns', () => {
    expect(emptyReason(['担当', '時刻'])).toBe('「担当」・「時刻」が空欄です');
    expect(emptyReason(Array.from({ length: 200 }, (_, i) => `列${i + 1}`))).toBe('「列1」・「列2」・「列3」ほか 197 列が空欄です');
  });
});

describe('the ticks when a sheet is read again', () => {
  const sheet = (...names: string[]) => names.map((name, i) => ({ line: i + 2, cells: name.split('/') }));
  const lines = (off: Set<number>) => [...off].sort();

  it('go with the row, wherever it moved and whatever was corrected in it', () => {
    const before = sheet('合成商店/9:00', '合成薬局/9:30', '合成書店/10:00');
    expect(carryOff(before, new Set([3]), sheet('合成商店/9:00', '合成書店/10:00', '合成薬局/9:30'))).toEqual({ off: new Set([4]), added: 0 });
    // A corrected row stays unticked, a corrected one that was ticked stays ticked.
    expect(carryOff(before, new Set([3]), sheet('合成商店/9:15', '合成薬局/9:45', '合成書店/10:00'))).toEqual({ off: new Set([3]), added: 0 });
    // Empty cells at the end are what the sheet leaves out or not: no change.
    expect(carryOff(before, new Set([3]), sheet('合成商店/9:00/', '合成薬局/9:30/', '合成書店/10:00'))).toEqual({ off: new Set([3]), added: 0 });
  });

  it('are set for a new row only when every row was ticked', () => {
    const before = sheet('合成商店', '合成薬局');
    const after = sheet('合成商店', '合成薬局', '合成書店');
    expect(carryOff(before, new Set(), after)).toEqual({ off: new Set(), added: 1 });
    expect(carryOff(before, new Set([2]), after)).toEqual({ off: new Set([2, 4]), added: 1 });
  });

  it('tell rows with the same content apart by their order', () => {
    const before = sheet('合成商店', '合成商店', '合成薬局');
    expect(lines(carryOff(before, new Set([3]), sheet('合成薬局', '合成商店', '合成商店')).off)).toEqual([4]);
    expect(carryOff(before, new Set([2, 3]), sheet('合成薬局')).off.size).toBe(0);
  });
});

describe('the checks over all the rows', () => {
  it('says each check once, with the rows it is about, warnings first', () => {
    const found = rowsFindings(rows, (r) => [
      { level: 'info', text: '全員に当てはまること' },
      ...(r.key === '2' ? [] : [{ level: 'warning' as const, text: '曜日が違います' }]),
      ...(r.key === '4' ? [{ level: 'warning' as const, text: '1 行だけのこと' }] : []),
    ]);
    expect(found.map((f) => `${f.text}${findingRows(f)}`)).toEqual(['曜日が違います（2 通：3 行目「合成薬局」など）', '1 行だけのこと（4 行目「合成学会」）', '全員に当てはまること']);
    expect(rowsFindings([], () => [{ level: 'info', text: '無い' }])).toEqual([]);
  });

  it('finds a place that was never filled in, in a mail and in a LINE message', () => {
    const mail = { subject: '{団体名} 様へ', body: '合成商店 御中\n\n医薬祭の搬入のご案内です。よろしくお願いいたします。', to: [], cc: [], replyTo: null, fromAddress: 'sponsorship@committee.example', fromName: '合成 医学薬学祭実行委員会', attachments: 0 };
    const left = '{団体名} が残っています（このままの文字で届きます）。';
    expect(screenMail(mail).map((f) => f.text)).toContain(left);
    expect(screenMail({ ...mail, subject: '合成商店 様へ' }).map((f) => f.text)).not.toContain(left);
    expect(screenLine({ body: '{お名前} さん、明日は 9 時集合です。', attached: false, recipients: [{ title: '合成 太郎' }] }).map((f) => f.text)).toContain('{お名前} が残っています（このままの文字で届きます）。');
  });
});

describe('a column put into the text', () => {
  it('goes where the cursor is, over what is selected, and to the start of a field nobody was in', () => {
    const field = (value: string, start: number, end = start) => ({ value, selectionStart: start, selectionEnd: end });
    expect(insertAt(field('様へ', 0), '{団体名}', true)).toEqual({ text: '{団体名}様へ', caret: 5 });
    expect(insertAt(field('〇〇様へ', 0, 2), '{団体名}', true)).toEqual({ text: '{団体名}様へ', caret: 5 });
    expect(insertAt(field('--\n署名', 5), '{団体名}', false)).toEqual({ text: '{団体名}--\n署名', caret: 5 });
  });
});

describe('the progress in words', () => {
  const counts = { waiting: 0, sending: 0, sent: 0, failed: 0, unknown: 0, canceled: 0 };
  it('says what is known: sent, refused, not known', () => {
    expect(batchProgress({ kind: 'mail', state: 'pending', count: 1200, counts: { ...counts, waiting: 1200 } })).toBe('1,200 通');
    expect(batchProgress({ kind: 'mail', state: 'sending', count: 40, counts: { ...counts, waiting: 26, sending: 1, sent: 12, failed: 1 } })).toBe('40 通のうち 12 通を送信済み・送信できず 1 通');
    expect(batchProgress({ kind: 'line', state: 'done', count: 3, counts: { ...counts, sent: 3 } })).toBe('3 人すべて送信済み');
    expect(batchProgress({ kind: 'line', state: 'done', count: 3, counts: { ...counts, sent: 2, unknown: 1 } })).toBe('3 人のうち 2 人を送信済み・結果不明 1 人');
  });
});

describe('the table of the demo', () => {
  it('is read like a real one: a title above the header, an address missing, two in one cell', async () => {
    const source = new DemoSheetSource();
    await expect(source.read({ url: 'https://sheets.example/x' })).rejects.toThrow('スプレッドシートの URL');
    const sheet = await source.read({ url: `https://docs.google.com/spreadsheets/d/${'x'.repeat(44)}/edit` });
    const header = guessHeader(sheet.rows);
    expect(header).toBe(1);
    const { address, name } = guessColumns(sheet.rows, header);
    expect([sheet.rows[1]!.cells[address!], sheet.rows[1]!.cells[name!]]).toEqual(['メールアドレス', '団体名']);
    const found = sheet.rows.slice(2).map((r) => addressesOfCell(r.cells[address!] ?? '').map((a) => a.address));
    expect(found.map((a) => a.length)).toEqual([1, 1, 2, 1, 0, 1]);
    expect(found.flat().every((a) => a.endsWith('.example'))).toBe(true);
    expect(source.account.endsWith('.example')).toBe(true);
  });
});
