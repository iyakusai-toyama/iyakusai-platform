import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { describe, expect, it, vi } from 'vitest';
import { initialValues, marksOf, place, problemsOf, withDate, type FillValues } from '../../src/client/components/print/fill.js';
import { FILL_FONT_BYTES } from '../../src/client/components/print/fillParts.js';
import { fillPdf } from '../../src/client/components/print/fillPdf.js';
import { daysLabel, EMPTY_ROW, initialRepeat, maxRows, memberChoices, memberOf, nextRow, pageOfRow, repeatDates, repeatProblem, sheetsOf, totalCount, undoRows, withMember, withRepeat, withRepeatFrom, withRows, type FillRow } from '../../src/client/components/print/fillRows.js';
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
  days: { label: '裏面', page: 2, top: 100, row: 20, month: [50, 80, 20, 14], weekday: [70, 30], time: [100, 90], purpose: [190, 200], count: [390, 60], total: [390, 720, 60, 14], into: { first: 'from', last: 'until', count: 'cars' } },
};
const FILL = parseFill(RAW)!;
/** A list of three lines a sheet, on the last page of its form. */
const LINES = {
  label: '使った記録', page: 1, top: 200, row: 20, rows: 3, reiwa: [400, 10, 20, 14], month: [430, 10, 20, 14], date: [50, 30], weekday: [80, 20], start: [100, 30], end: [140, 30], person: [180, 100], reason: [290, 100], count: [400, 30], total: [400, 40, 30, 14],
};
const LIST = parseFill({ fields: [{ id: 'org', label: '団体名', type: 'text', page: 1, initial: '見本の会', everySheet: true, box: [100, 30, 100, 14] }, { id: 'back', label: '返却数', type: 'number', page: 1, unit: '枚', box: [400, 60, 30, 14] }], lines: LINES })!;
const start = (): FillValues => initialValues(FILL, { today: '2026-12-27', me: '合成 花子' });
const typed = (fields: Record<string, string>, times: Record<string, string> = {}, rows: FillRow[] = []): FillValues => {
  const v = start();
  return { fields: { ...v.fields, ...fields }, times: { ...v.times, ...times }, rows };
};
const day = (date: string, more: Partial<FillRow> = {}): FillRow => ({ ...EMPTY_ROW, date, ...more });
const listed = (...rows: FillRow[]): FillValues => ({ ...initialValues(LIST, { today: '2027-10-24', me: '合成 花子' }), rows });
/** Every letter as wide as its size, a half for the ASCII ones. */
const widthOf = (text: string, size: number) => [...text].reduce((sum, letter) => sum + (letter < '\u0100' ? size / 2 : size), 0);

describe('the entries of a form, as the server reads them', () => {
  it('fills in what may be left out', () => {
    expect(FILL.fields.map((f) => f.id)).toEqual(['applied', 'org', 'from', 'until', 'purpose', 'cars', 'person']);
    expect(FILL.fields[0]).toMatchObject({ today: true, after: null });
    expect(FILL.fields[1]).toMatchObject({ align: 'left', multiline: false, unit: null, initial: '見本の会', everySheet: false });
    expect(FILL.fields[3]).toMatchObject({ today: false, after: 'from' });
    expect(FILL.days).toMatchObject({ note: null, top: 100, row: 20, into: { first: 'from', last: 'until', count: 'cars' } });
    expect(FILL.lines).toBeNull();
    expect(parseFill({ fields: RAW.fields })).toMatchObject({ days: null, lines: null });
    expect(parseFill({ fields: RAW.fields, days: { ...RAW.days, into: { count: 'cars' } } })!.days!.into).toEqual({ first: null, last: null, count: 'cars' });
    expect(LIST).toMatchObject({ days: null, lines: { rows: 3, note: null }, fields: [{ everySheet: true }, { everySheet: false }] });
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
    ['a table that fills an entry of another kind', { fields: RAW.fields, days: { ...RAW.days, into: { first: 'org' } } }],
    ['a list without lines on a sheet', { fields: RAW.fields, lines: { ...LINES, rows: 0 } }],
    ['two tables', { fields: RAW.fields, days: RAW.days, lines: LINES }],
  ])('refuses %s', (_, raw) => {
    expect(parseFill(raw)).toBeNull();
  });
});

describe('what is typed', () => {
  it('opens with today, the form’s own words and the name of the person', () => {
    expect(start()).toEqual({ fields: { applied: '2026-12-27', org: '見本の会', from: '', until: '', purpose: '', cars: '', person: '合成 花子' }, times: { from: '', until: '' }, rows: [] });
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
    expect(nextRow(FILL, v)).toEqual(day('2027-10-31'));
    expect(nextRow(FILL, { ...v, rows: [day('2027-10-31', { time: '9:00～', purpose: '搬入', count: '3' })] })).toEqual(day('2027-11-01', { time: '9:00～', purpose: '搬入', count: '3' }));
    expect(nextRow(FILL, start())).toEqual(day(''));
    // On the list: the same day again, for another person.
    expect(nextRow(LIST, listed(day('2027-10-31', { start: '09:00', number: '1', name: '合成 一郎', group: '見本部', purpose: '搬入' })))).toEqual(day('2027-10-31', { start: '09:00', purpose: '搬入' }));
  });

  it('says what cannot be printed, and nothing about what is left empty', () => {
    const of = (v: FillValues) => Object.fromEntries(problemsOf(FILL, v));
    expect(of(start())).toEqual({});
    expect(of({ ...start(), rows: [day('')] })).toEqual({});
    expect(of(typed({ from: '2027-10-23', until: '2027-10-22' }))).toEqual({ until: '「開始」より前になっています。' });
    expect(of(typed({ from: '2027-10-23', until: '2027-10-23' }, { from: '13:00', until: '09:00' }))).toHaveProperty('until');
    expect(of(typed({ from: '2027-10-23', until: '2027-10-23' }, { from: '13:00' }))).toEqual({});
    expect(of(typed({ applied: '0027-10-23', cars: '-1' }))).toEqual({ applied: '令和の日付を入力してください。', cars: '0 以上の整数で入力してください。' });
    const days = (...list: FillRow[]) => of(typed({}, {}, list)).rows;
    expect(days(day('2027-10-01'), day('', { purpose: '搬入' }))).toContain('日付が空');
    expect(days(day('2027-10-31'), day('2027-11-01'))).toContain('1 か月分');
    expect(days(day('2027-10-31'), day('2027-10-31'))).toContain('同じ日');
    expect(days(day('2027-10-31', { count: '1.5' }))).toContain('台数');
    expect(days(day('2027-10-30'), day('2027-10-31'))).toBeUndefined();
    expect(days(day('0027-10-30'))).toContain('令和');
    const list = (...rows: FillRow[]) => problemsOf(LIST, listed(...rows)).get('rows');
    expect(list(day('2027-10-31'), day('2027-10-31'))).toBeUndefined();
    expect(list(day('2027-10-31', { start: '13:00', end: '09:00' }))).toBe('10月31日の行の終了が、開始より前になっています。');
    expect(list(day('2027-10-31', { count: '-1' }))).toContain('枚数');
  });

  it('sets each part in its place: 令和, the day of the week, the lines of the table and their total', () => {
    const v = typed({ from: '2027-10-23', cars: '12', purpose: ' ' }, { from: '09:05' }, [day('2027-10-03', { time: '9:00～10:00', purpose: '搬入', count: '2' }), day('2027-10-31', { count: '3' })]);
    const marks = marksOf(FILL, v);
    const at = (from: string) => marks.filter((m) => m.from === from).map((m) => [m.text, m.page, m.box[0], m.box[1]]);
    expect(at('applied')).toEqual([['8', 1, 100, 10], ['12', 1, 130, 10], ['27', 1, 160, 10]]);
    expect(at('from').map((m) => m[0])).toEqual(['10', '23', '土', '9', '05']);
    expect(at('until')).toEqual([]);
    expect(at('purpose')).toEqual([]);
    expect(at('rows')).toEqual([
      ['10', 2, 50, 80],
      ['日', 2, 70, 140.8], ['9:00～10:00', 2, 100, 140.8], ['搬入', 2, 190, 140.8], ['2', 2, 390, 140.8],
      ['日', 2, 70, 700.8], ['3', 2, 390, 700.8],
      ['5', 2, 390, 720],
    ]);
    expect(totalCount(v.rows)).toBe(5);
    // か + ゛ as two letters (some devices) becomes が.
    expect(marksOf(FILL, typed({ org: 'か\u3099' })).find((m) => m.from === 'org')!.text).toBe('が');
  });
});

describe('many lines at once (繰り返しで追加)', () => {
  // 2027-10-07 is a Thursday.
  const thursdays = { weekdays: [4], from: '2027-10-07', to: '2027-10-31', row: day('', { time: '18:00～21:00', purpose: '定例の集まり', count: '3' }) };

  it('adds the chosen days of the week in the period, and says which', () => {
    const { dates, taken } = repeatDates(FILL, start(), thursdays);
    expect(daysLabel(dates)).toBe('10月7日・14日・21日・28日');
    expect(taken).toEqual([]);
    const v = withRepeat(FILL, start(), thursdays);
    expect(v.rows).toEqual(['07', '14', '21', '28'].map((d) => day(`2027-10-${d}`, { time: '18:00～21:00', purpose: '定例の集まり', count: '3' })));
    // The front of the form speaks for the whole month of the table.
    expect(v.fields).toMatchObject({ from: '2027-10-01', until: '2027-10-31', cars: '12' });
    expect(problemsOf(FILL, v).size).toBe(0);
  });

  it('leaves the days that have a line as they are, where a day has one line', () => {
    const v = typed({}, {}, [day('2027-10-14', { purpose: '別の用事' }), day('')]);
    expect(repeatDates(FILL, v, thursdays)).toEqual({ dates: ['2027-10-07', '2027-10-21', '2027-10-28'], taken: ['2027-10-14'] });
    expect(withRepeat(FILL, v, thursdays).rows.map((r) => [r.date.slice(8), r.purpose])).toEqual([['07', '定例の集まり'], ['14', '別の用事'], ['21', '定例の集まり'], ['28', '定例の集まり']]);
    const list = listed(day('2027-10-14', { name: '合成 一郎' }));
    expect(repeatDates(LIST, list, thursdays).dates).toHaveLength(4);
    expect(withRepeat(LIST, list, { ...thursdays, row: day('', { name: '合成 二郎' }) }).rows.map((r) => r.name)).toEqual(['合成 二郎', '合成 一郎', '合成 二郎', '合成 二郎', '合成 二郎']);
  });

  it('says why nothing can be added', () => {
    const of = (change: Partial<typeof thursdays>, v = start()) => repeatProblem(FILL, v, { ...thursdays, ...change });
    expect(of({})).toBeNull();
    expect(of({ weekdays: [] })).toContain('曜日を選んで');
    expect(of({ to: '' })).toContain('開始日と終了日を入力');
    expect(of({ from: '0027-10-07' })).toContain('開始日と終了日を入力');
    expect(of({ to: '2027-10-01' })).toContain('開始日より前');
    expect(of({ to: '2027-11-30' })).toContain('1 か月分');
    expect(of({ from: '2027-10-08', to: '2027-10-13' })).toContain('選んだ曜日の日はありません');
    expect(of({}, typed({}, {}, [day('2027-09-30')]))).toContain('入力済みの行は 9 月分です');
    expect(of({ from: '2027-10-14', to: '2027-10-14' }, typed({}, {}, [day('2027-10-14')]))).toContain('すでに行があります');
    expect(maxRows(FILL)).toBe(31);
    const full = listed(...Array.from({ length: maxRows(LIST) - 1 }, () => day('2027-10-14')));
    expect(repeatProblem(LIST, full, thursdays)).toBe('行は 30 行までです。');
  });

  it('opens with what is there: the last line again, or the day of use, or this month', () => {
    const today = '2027-10-24';
    expect(initialRepeat(FILL, typed({}, {}, [day('2027-10-07', { purpose: '集まり' })]), today)).toEqual({ weekdays: [4], from: '2027-10-08', to: '2027-10-31', row: day('', { purpose: '集まり' }) });
    expect(initialRepeat(FILL, typed({}, {}, [day('2027-10-31')]), today)).toMatchObject({ from: '2027-10-31', to: '2027-10-31' });
    expect(initialRepeat(FILL, typed({ from: '2027-10-07', until: '2027-10-07' }), today)).toMatchObject({ weekdays: [4], from: '2027-10-07', to: '2027-10-31' });
    expect(initialRepeat(FILL, typed({ from: '2027-10-07', until: '2027-10-20' }), today)).toMatchObject({ to: '2027-10-20' });
    // A whole month is not a day of use: nothing says which day of the week.
    const month = typed({ from: '2027-10-01', until: '2027-10-31' });
    expect(initialRepeat(FILL, month, today)).toMatchObject({ weekdays: [], from: '2027-10-01', to: '2027-10-31' });
    expect(nextRow(FILL, month)).toEqual(day(''));
    expect(initialRepeat(FILL, start(), today)).toEqual({ weekdays: [], from: today, to: '2027-10-31', row: EMPTY_ROW });
    expect(initialRepeat(LIST, listed(), today)).toMatchObject({ from: '2027-10-01', to: '2027-10-31' });
  });

  it('the last day goes to the month of the first', () => {
    expect(withRepeatFrom(thursdays, '2028-02-03')).toMatchObject({ from: '2028-02-03', to: '2028-02-29' });
    expect(withRepeatFrom({ ...thursdays, to: '2027-10-20' }, '2027-10-14').to).toBe('2027-10-20');
    expect(withRepeatFrom(thursdays, '').to).toBe('2027-10-31');
  });

  it('the front goes with the table while nobody typed there, and 元に戻す brings both back', () => {
    // The end was only following the beginning (withDate): one day, until the table has another.
    const chosen = withDate(FILL, start(), 'from', '2027-10-07');
    expect(withRows(FILL, chosen, [day('2027-10-07')]).fields).toMatchObject({ from: '2027-10-07', until: '2027-10-07' });
    const added = withRepeat(FILL, chosen, thursdays);
    expect(added.fields).toMatchObject({ from: '2027-10-01', until: '2027-10-31', cars: '12' });
    expect(undoRows({ ...added, fields: { ...added.fields, purpose: 'あとから' } }, chosen, added)).toEqual({ ...chosen, fields: { ...chosen.fields, purpose: 'あとから' } });
    const fewer = withRows(FILL, added, added.rows.slice(0, 2));
    expect(fewer.fields).toMatchObject({ from: '2027-10-01', until: '2027-10-31', cars: '6' });
    // The table goes to another month, and the front with it: February has its own last day.
    expect(withRows(FILL, fewer, [day('2028-02-03', { count: '1' })]).fields).toMatchObject({ from: '2028-02-01', until: '2028-02-29', cars: '1' });
    // Without lines there is nothing to say: what stands there stays.
    expect(withRows(FILL, fewer, []).fields).toMatchObject({ from: '2027-10-01', until: '2027-10-31', cars: '6' });
    const own = withRepeat(FILL, typed({ from: '2027-10-07', until: '2027-10-28', cars: '20' }), thursdays);
    expect(own.fields).toMatchObject({ from: '2027-10-07', until: '2027-10-28', cars: '20' });
  });
});

describe('the user of a line, chosen from the members', () => {
  const members = [
    { name: '合成 一郎', studentId: '10000001', departments: ['システム課', '総務部'] },
    { name: '合成 二郎', studentId: null, departments: [] },
    { name: '合成 花子', studentId: '100A0003', departments: ['総務部'] },
  ];

  it('fills in the student ID and the name; the committee’s name is not written, and someone else’s group goes', () => {
    const outsider = day('2027-10-07', { name: '見本レンタル', group: '（外部業者）', purpose: '搬入' });
    expect(memberOf(members, outsider)).toBe(-1);
    const chosen = { ...outsider, ...withMember(outsider, members, members[2]!) };
    expect(chosen).toEqual(day('2027-10-07', { number: '100A0003', name: '合成 花子', purpose: '搬入' }));
    expect(memberOf(members, chosen)).toBe(2);
    // Someone else after all: the member goes. What was typed by hand stays.
    expect(withMember(chosen, members, null)).toEqual({ number: '', name: '' });
    expect(withMember(outsider, members, null)).toEqual({});
    // The same name with another number is another person; without a number in the list, the one typed is taken.
    expect(memberOf(members, { ...chosen, number: '10000009' })).toBe(-1);
    expect(memberOf(members, day('', { number: '10000002', name: '合成 二郎' }))).toBe(1);
    expect(withMember(EMPTY_ROW, members, members[1]!)).toEqual({ number: '', name: '合成 二郎', group: '' });
  });

  it('are under each of their departments, in the order of the screens, and those on the form first', () => {
    expect(memberChoices(members, [])).toEqual([
      { label: '総務部', at: [0, 2] },
      { label: 'システム課', at: [0] },
      { label: '部署なし', at: [1] },
    ]);
    expect(memberChoices(members, [day('', { number: '100A0003', name: '合成 花子' }), day('')])[0]).toEqual({ label: 'この用紙に入力済み', at: [2] });
    expect(memberChoices([], [day('')])).toEqual([]);
  });
});

describe('a list that goes on to more sheets', () => {
  const v = listed(
    day('2027-10-14', { start: '18:00', end: '21:00', number: '10000002', name: '合成 二郎', purpose: '搬入', count: '1' }),
    day('2027-10-07', { start: '18:00', end: '21:00', name: '合成 三郎', count: '1' }),
    day('2027-10-07', { start: '09:05', end: '12:00', number: '10000001', name: '合成 一郎', group: '見本部', purpose: '会場の下見', count: '2' }),
    day('2027-10-21', { count: '1' }),
  );

  it('is in the order of the days and the times, with the month on each sheet and the total on the first', () => {
    expect(sheetsOf(LIST, v)).toBe(2);
    expect(sheetsOf(LIST, listed())).toBe(1);
    const marks = marksOf(LIST, { ...v, fields: { ...v.fields, back: '7' } });
    const on = (page: number) => marks.filter((m) => m.page === page).map((m) => [m.text, m.box[0], Math.round(m.box[1] * 10) / 10]);
    expect(on(1)).toEqual([
      ['見本の会', 100, 30], ['7', 400, 60],
      ['9', 400, 10], ['10', 430, 10],
      ['10/7', 50, 200.8], ['木', 80, 200.8], ['9:05', 100, 200.8], ['12:00', 140, 200.8], ['10000001　合成 一郎', 180, 200.8], ['見本部', 180, 212.8], ['会場の下見', 290, 200.8], ['2', 400, 200.8],
      ['10/7', 50, 220.8], ['木', 80, 220.8], ['18:00', 100, 220.8], ['21:00', 140, 220.8], ['合成 三郎', 180, 220.8], ['1', 400, 220.8],
      ['10/14', 50, 240.8], ['木', 80, 240.8], ['18:00', 100, 240.8], ['21:00', 140, 240.8], ['10000002　合成 二郎', 180, 240.8], ['搬入', 290, 240.8], ['1', 400, 240.8],
      ['5', 400, 40],
    ]);
    expect(on(2)).toEqual([['見本の会', 100, 30], ['9', 400, 10], ['10', 430, 10], ['10/21', 50, 200.8], ['木', 80, 200.8], ['1', 400, 200.8]]);
    expect(v.rows.map((row) => pageOfRow(LIST, v, row))).toEqual([1, 1, 1, 2]);
    expect(place(marks.find((m) => m.text === '見本部')!, widthOf)![0]!.size).toBeLessThanOrEqual(7);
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

  it('knows how large the font is, to say how much of it has come', () => {
    expect(FILL_FONT_BYTES).toBe(fontFile.length);
  });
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
    expect([...problems.keys()]).toEqual(['person', 'rows']);
    expect(problems.get('person')).toContain('「\u{20BB7}」は印刷できない文字です。');
    expect(problems.get('rows')).toBe('24日の使用目的：用紙の欄に入りきりません。短くしてください。');
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(2);
  }, 60_000);

  it('has the last page once more for each sheet of the list, each with its own letters', async () => {
    const v = listed(...Array.from({ length: 7 }, (_, i) => day('2027-10-07', { name: `合成 ${i}`, count: '1' })));
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]).drawLine({ start: { x: 10, y: 10 }, end: { x: 90, y: 10 } });
    const { bytes, pages, problems } = await fillPdf((await doc.save()).slice().buffer, font(), marksOf(LIST, v), sheetsOf(LIST, v));
    expect(problems.size).toBe(0);
    expect(pages).toBe(3);
    const made = await PDFDocument.load(bytes);
    expect(made.getPageCount()).toBe(3);
    expect(new Set(made.getPages().map((page) => page.node.Contents()!.toString())).size).toBe(3);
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
