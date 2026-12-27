import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { initialValues, marksOf, nextDay, place, problemsOf, totalCount, withDate, type FillValues } from '../../src/client/components/print/fill.js';
import { fillPdf } from '../../src/client/components/print/fillPdf.js';
import { parseFill } from '../../src/server/print-forms/fill.js';

// 印刷 › 入力して印刷 (2026-12-27): what is typed and where it goes on the form, and the PDF made of it. A synthetic form.

const RAW = {
  fields: [
    { id: 'applied', label: '申請日', type: 'date', page: 1, initial: 'today', at: { reiwa: [100, 10, 20, 14], month: [130, 10, 20, 14], day: [160, 10, 20, 14] } },
    { id: 'org', label: '団体名', type: 'text', page: 1, initial: '見本の会', box: [100, 30, 100, 14] },
    { id: 'from', label: '開始', type: 'date', page: 1, at: { month: [100, 50, 20, 14], day: [130, 50, 20, 14], weekday: [150, 50, 20, 14], hour: [170, 50, 20, 14], minute: [190, 50, 20, 14] } },
    { id: 'until', label: '終了', type: 'date', page: 1, after: 'from', at: { month: [100, 70, 20, 14], day: [130, 70, 20, 14], hour: [170, 70, 20, 14] } },
    { id: 'purpose', label: '目的', type: 'text', page: 1, multiline: true, box: [100, 90, 100, 40] },
    { id: 'cars', label: '台数', type: 'number', page: 1, unit: '台', align: 'right', box: [100, 140, 50, 14] },
    { id: 'person', label: '担当者', type: 'text', page: 1, initial: 'me', box: [100, 160, 100, 14] },
  ],
  days: { label: '裏面', page: 2, top: 100, row: 20, month: [50, 80, 20, 14], weekday: [70, 30], time: [100, 90], purpose: [190, 200], count: [390, 60], total: [390, 720, 60, 14] },
};
const FILL = parseFill(RAW)!;
const start = (): FillValues => initialValues(FILL, { today: '2026-12-27', me: '合成 花子' });
const typed = (fields: Record<string, string>, times: Record<string, string> = {}, days: FillValues['days'] = []): FillValues => {
  const v = start();
  return { fields: { ...v.fields, ...fields }, times: { ...v.times, ...times }, days };
};
const day = (date: string, more: Partial<FillValues['days'][number]> = {}) => ({ date, time: '', purpose: '', count: '', ...more });
/** Every letter as wide as its size, a half for the ASCII ones. */
const widthOf = (text: string, size: number) => [...text].reduce((sum, letter) => sum + (letter < '\u0100' ? size / 2 : size), 0);

describe('the entries of a form, as the server reads them', () => {
  it('fills in what may be left out', () => {
    expect(FILL.fields.map((f) => f.id)).toEqual(['applied', 'org', 'from', 'until', 'purpose', 'cars', 'person']);
    expect(FILL.fields[0]).toMatchObject({ today: true, after: null });
    expect(FILL.fields[1]).toMatchObject({ align: 'left', multiline: false, unit: null, initial: '見本の会' });
    expect(FILL.fields[3]).toMatchObject({ today: false, after: 'from' });
    expect(FILL.days).toMatchObject({ note: null, top: 100, row: 20 });
    expect(parseFill({ fields: RAW.fields })!.days).toBeNull();
  });

  it.each([
    ['not an object', 'text'],
    ['no entries', { fields: [] }],
    ['the same id twice', { fields: [RAW.fields[1], RAW.fields[1]] }],
    ['a box of three', { fields: [{ ...RAW.fields[1], box: [1, 2, 3] }] }],
    ['a type it does not know', { fields: [{ ...RAW.fields[1], type: 'photo' }] }],
    ['a date after one that is not above it', { fields: [RAW.fields[3], RAW.fields[2]] }],
    ['a part of a date it does not know', { fields: [{ ...RAW.fields[0], at: { year: [1, 2, 3, 4] } }] }],
    ['a table without its columns', { fields: RAW.fields, days: { ...RAW.days, time: undefined } }],
  ])('refuses %s', (_, raw) => {
    expect(parseFill(raw)).toBeNull();
  });
});

describe('what is typed', () => {
  it('opens with today, the form’s own words and the name of the person', () => {
    expect(start()).toEqual({ fields: { applied: '2026-12-27', org: '見本の会', from: '', until: '', purpose: '', cars: '', person: '合成 花子' }, times: { from: '', until: '' }, days: [] });
  });

  it('the end goes with the beginning until it is another day', () => {
    // As a keyboard gives the 23rd: the 2nd first.
    let v = withDate(FILL, start(), 'from', '2027-10-02');
    v = withDate(FILL, v, 'from', '2027-10-23');
    expect(v.fields.until).toBe('2027-10-23');
    v = withDate(FILL, v, 'until', '2027-10-24');
    expect(withDate(FILL, v, 'from', '2027-10-20').fields.until).toBe('2027-10-24');
    expect(withDate(FILL, v, 'from', '').fields.until).toBe('2027-10-24');
  });

  it('a new line is the day after the last one, with the same words', () => {
    const v = typed({ from: '2027-10-31' });
    expect(nextDay(FILL, v)).toEqual(day('2027-10-31'));
    expect(nextDay(FILL, { ...v, days: [day('2027-10-31', { time: '9:00～', purpose: '搬入', count: '3' })] })).toEqual({ date: '2027-11-01', time: '9:00～', purpose: '搬入', count: '3' });
    expect(nextDay(FILL, start())).toEqual(day(''));
  });

  it('says what cannot be printed, and nothing about what is left empty', () => {
    const of = (v: FillValues) => Object.fromEntries(problemsOf(FILL, v));
    expect(of(start())).toEqual({});
    expect(of({ ...start(), days: [day('')] })).toEqual({});
    expect(of(typed({ from: '2027-10-23', until: '2027-10-22' }))).toEqual({ until: '「開始」より前になっています。' });
    expect(of(typed({ from: '2027-10-23', until: '2027-10-23' }, { from: '13:00', until: '09:00' }))).toHaveProperty('until');
    expect(of(typed({ from: '2027-10-23', until: '2027-10-23' }, { from: '13:00' }))).toEqual({});
    expect(of(typed({ applied: '0027-10-23', cars: '-1' }))).toEqual({ applied: '令和の日付を入力してください。', cars: '0 以上の整数で入力してください。' });
    const days = (...list: FillValues['days']) => of(typed({}, {}, list)).days;
    expect(days(day('2027-10-01'), day('', { purpose: '搬入' }))).toContain('日付が空');
    expect(days(day('2027-10-31'), day('2027-11-01'))).toContain('1 か月分');
    expect(days(day('2027-10-31'), day('2027-10-31'))).toContain('同じ日');
    expect(days(day('2027-10-31', { count: '1.5' }))).toContain('台数');
    expect(days(day('2027-10-30'), day('2027-10-31'))).toBeUndefined();
  });

  it('sets each part in its place: 令和, the day of the week, the lines of the table and their total', () => {
    const v = typed({ from: '2027-10-23', cars: '12', purpose: ' ' }, { from: '09:05' }, [day('2027-10-03', { time: '9:00～10:00', purpose: '搬入', count: '2' }), day('2027-10-31', { count: '3' })]);
    const marks = marksOf(FILL, v);
    const at = (from: string) => marks.filter((m) => m.from === from).map((m) => [m.text, m.page, m.box[0], m.box[1]]);
    expect(at('applied')).toEqual([['8', 1, 100, 10], ['12', 1, 130, 10], ['27', 1, 160, 10]]);
    expect(at('from').map((m) => m[0])).toEqual(['10', '23', '土', '9', '05']);
    expect(at('until')).toEqual([]);
    expect(at('purpose')).toEqual([]);
    expect(at('days')).toEqual([
      ['10', 2, 50, 80],
      ['日', 2, 70, 140.8], ['9:00～10:00', 2, 100, 140.8], ['搬入', 2, 190, 140.8], ['2', 2, 390, 140.8],
      ['日', 2, 70, 700.8], ['3', 2, 390, 700.8],
      ['5', 2, 390, 720],
    ]);
    expect(totalCount(v.days)).toBe(5);
    // か + ゛ as two letters (some devices) becomes が.
    expect(marksOf(FILL, typed({ org: 'か\u3099' })).find((m) => m.from === 'org')!.text).toBe('が');
  });
});

describe('a text in its box', () => {
  const box: [number, number, number, number] = [100, 50, 105, 14];
  it('stands on the line of the form’s own letters, and gets smaller to fit', () => {
    expect(place({ box, text: '搬入', align: 'left', multiline: false }, widthOf)).toEqual([{ text: '搬入', x: 100, base: 57 + 10.5 * 0.37, size: 10.5 }]);
    expect(place({ box, text: '12', align: 'right', multiline: false }, widthOf)![0]!.x).toBe(194.5);
    expect(place({ box, text: '12', align: 'center', multiline: false }, widthOf)![0]!.x).toBeCloseTo(147.25);
    expect(place({ box, text: 'あ'.repeat(14), align: 'left', multiline: false }, widthOf)![0]!.size).toBe(7.5);
    expect(place({ box, text: 'あ'.repeat(18), align: 'left', multiline: false }, widthOf)).toBeNull();
  });

  it('is broken into lines, not inside a time, and no line starts with a 。', () => {
    const lines = (text: string, width = 105, height = 60) => place({ box: [0, 0, width, height], text, align: 'left', multiline: true }, widthOf)!.map((l) => l.text);
    expect(lines('あいうえおかきくけこ。さ')).toEqual(['あいうえおかきくけ', 'こ。さ']);
    expect(lines('一行目\n二行目')).toEqual(['一行目', '二行目']);
    expect(lines('9:30～10:00搬入 15:00～15:30搬出', 95, 17.5)).toEqual(['9:30～10:00搬入', '15:00～15:30搬出']);
    // A word longer than the box is broken all the same.
    expect(lines('a'.repeat(30)).join('')).toBe('a'.repeat(30));
  });
});

describe('the PDF', () => {
  const fontFile = readFileSync(path.resolve('vendor/envelope/fonts/ZenKakuGothicNew-Regular.ttf'));
  const font = () => fontFile.buffer.slice(fontFile.byteOffset, fontFile.byteOffset + fontFile.byteLength) as ArrayBuffer;
  const blank = async () => {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    doc.addPage([595, 842]);
    return (await doc.save()).slice().buffer;
  };

  it('has what was typed, ～ and 髙 among it, and says which entry cannot be set', async () => {
    const v = typed({ org: '髙﨑－会', person: '\u{20BB7}野' }, {}, [day('2027-10-23', { time: '13:00～17:00' }), day('2027-10-24', { purpose: '長'.repeat(200) }), day('2027-10-25', { purpose: '😀' })]);
    const { bytes, problems } = await fillPdf(await blank(), font(), marksOf(FILL, v));
    expect([...problems.keys()]).toEqual(['person', 'days']);
    expect(problems.get('person')).toContain('「\u{20BB7}」は印刷できない文字です。');
    expect(problems.get('days')).toBe('24日の使用目的：用紙の欄に入りきりません。短くしてください。');
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(2);
  }, 60_000);

  it('is the blank form when nothing is typed', async () => {
    const embed = vi.spyOn(PDFDocument.prototype, 'embedFont');
    const { bytes, problems } = await fillPdf(await blank(), font(), []);
    expect(problems.size).toBe(0);
    expect(embed).not.toHaveBeenCalled();
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(2);
    embed.mockRestore();
  });
});
