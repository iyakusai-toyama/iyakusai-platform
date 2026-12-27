/**
 * 入力して印刷 (印刷 › 申請用紙, 2026-12-27): what is typed, and where it goes on the form. Without the screen and without
 * the PDF (fillPdf.ts), so that it can be tested as it is. The places come with the form (shared/print-forms.ts).
 */

import { addDays, isDateOnly } from '../../../shared/calendar.js';
import type { FillBox, FillDateField, FillDays, PrintFormFill } from '../../../shared/print-forms.js';

export interface FillDay {
  date: string;
  time: string;
  purpose: string;
  count: string;
}

export interface FillValues {
  /** By the entry's id; a date as YYYY-MM-DD. */
  fields: Record<string, string>;
  /** The time (HH:MM) of a date that asks for one. */
  times: Record<string, string>;
  days: FillDay[];
}

/** A text to set on the form. `from`: the entry it was typed in (an id, or `days`), for what is wrong with it. */
export interface Mark {
  from: string;
  /** Which place of the entry, when it has many (24日の使用目的). */
  where: string | null;
  page: number;
  box: FillBox;
  text: string;
  align: 'left' | 'center' | 'right';
  multiline: boolean;
}

/** A line as it is drawn: `x` and `base` (the line the letters stand on) from the top left of the page. */
export interface PlacedLine {
  text: string;
  x: number;
  base: number;
  size: number;
}

/** As many lines as the table has days. */
export const MAX_DAYS = 31;

const FULL_SIZE = 10.5;
const LEAST_SIZE = 6;
const SIZE_STEP = 0.25;
const LINE_HEIGHT = 1.25;
/** Between the letters and the lines above and below a cell of the table. */
const CELL_ROOM = 0.8;
/** From the middle of a Japanese letter down to the line it stands on, in its own size. */
const MIDDLE_TO_BASE = 0.37;
/** Not at the start of a line. */
const NO_START = /^[、。，．）」』】・ー々ぁぃぅぇぉっゃゅょァィゥェォッャュョ!?！？]/;

/** 令和 began on 2019-05-01. */
const REIWA_FIRST_DAY = '2019-05-01';
const REIWA_YEAR_0 = 2018;

export const DAYS_FROM = 'days';

export function initialValues(fill: PrintFormFill, given: { today: string; me: string }): FillValues {
  const fields: Record<string, string> = {};
  const times: Record<string, string> = {};
  for (const f of fill.fields) {
    if (f.type === 'date') {
      fields[f.id] = f.today ? given.today : '';
      if (f.at.hour) times[f.id] = '';
    } else {
      fields[f.id] = f.initial === 'me' ? given.me : (f.initial ?? '');
    }
  }
  return { fields, times, days: [] };
}

/**
 * A date chosen: the date that follows it goes with it while it is empty or the same day (typed on a keyboard, the 23rd
 * is the 2nd for a moment).
 */
export function withDate(fill: PrintFormFill, values: FillValues, id: string, date: string): FillValues {
  const before = values.fields[id];
  const fields = { ...values.fields, [id]: date };
  for (const f of fill.fields) {
    if (f.type === 'date' && f.after === id && isDateOnly(date) && (!fields[f.id] || fields[f.id] === before)) fields[f.id] = date;
  }
  return { ...values, fields };
}

/** A new line of the table: the day after the last one with the same time, purpose and count; the first takes the day of use. */
export function nextDay(fill: PrintFormFill, values: FillValues): FillDay {
  const last = values.days.at(-1);
  if (last) return { ...last, date: isDateOnly(last.date) ? addDays(last.date, 1) : '' };
  const use = fill.fields.find((f) => f.type === 'date' && !f.today);
  return { date: (use && values.fields[use.id]) || '', time: '', purpose: '', count: '' };
}

const isEmptyDay = (day: FillDay) => !day.date && !day.time.trim() && !day.purpose.trim() && !day.count.trim();
export const totalCount = (days: FillDay[]) => days.reduce((sum, day) => sum + (/^\d+$/.test(day.count) ? Number(day.count) : 0), 0);

/** What is wrong with what was typed, by the entry (`days` for the table). Empty: it can be printed. */
export function problemsOf(fill: PrintFormFill, values: FillValues): Map<string, string> {
  const problems = new Map<string, string>();
  const at = (id: string) => `${values.fields[id] ?? ''}T${values.times[id] || '00:00'}`;
  for (const f of fill.fields) {
    const value = values.fields[f.id] ?? '';
    if (f.type === 'number' && value && !/^\d{1,4}$/.test(value)) problems.set(f.id, '0 以上の整数で入力してください。');
    if (f.type !== 'date' || !value) continue;
    if (!isDateOnly(value) || value < REIWA_FIRST_DAY) problems.set(f.id, '令和の日付を入力してください。');
    else if (f.after && values.fields[f.after]) {
      const both = values.times[f.id] && values.times[f.after];
      const early = both ? at(f.id) < at(f.after) : value < values.fields[f.after]!;
      if (early) problems.set(f.id, `「${fill.fields.find((other) => other.id === f.after)!.label}」より前になっています。`);
    }
  }
  const days = values.days.filter((day) => !isEmptyDay(day));
  if (days.some((day) => !isDateOnly(day.date))) problems.set(DAYS_FROM, '日付が空の行があります。日付を入力するか、行を削除してください。');
  else if (new Set(days.map((day) => day.date.slice(0, 7))).size > 1) problems.set(DAYS_FROM, '用紙 1 枚に書けるのは 1 か月分です。ほかの月は、もう 1 枚に分けてください。');
  else if (new Set(days.map((day) => day.date)).size < days.length) problems.set(DAYS_FROM, '同じ日の行が 2 つあります。用紙は 1 日 1 行なので、1 つにまとめてください。');
  else if (days.some((day) => day.count && !/^\d{1,4}$/.test(day.count))) problems.set(DAYS_FROM, '台数は 0 以上の整数で入力してください。');
  return problems;
}

/** 日〜土. */
export const weekdayOf = (date: string) => '日月火水木金土'[new Date(`${date}T00:00:00Z`).getUTCDay()]!;

function dateMarks(f: FillDateField, date: string, time: string): Mark[] {
  const parts: Partial<Record<keyof FillDateField['at'], string>> = {};
  if (isDateOnly(date)) {
    const [year, month, day] = date.split('-').map(Number) as [number, number, number];
    Object.assign(parts, { reiwa: String(year - REIWA_YEAR_0), month: String(month), day: String(day), weekday: weekdayOf(date) });
  }
  const clock = /^(\d{2}):(\d{2})/.exec(time);
  if (clock) Object.assign(parts, { hour: String(Number(clock[1])), minute: clock[2] });
  return Object.entries(f.at).flatMap(([part, box]) => {
    const text = parts[part as keyof typeof parts];
    return text === undefined ? [] : [{ from: f.id, where: null, page: f.page, box, text, align: 'center' as const, multiline: false }];
  });
}

function dayMarks(table: FillDays, typed: FillDay[]): Mark[] {
  const days = typed.filter((day) => isDateOnly(day.date));
  if (days.length === 0) return [];
  const mark = (box: FillBox, text: string, align: Mark['align'], where: string | null = null): Mark => ({ from: DAYS_FROM, where, page: table.page, box, text, align, multiline: where !== null });
  const marks = [mark(table.month, String(Number(days[0]!.date.slice(5, 7))), 'center')];
  for (const day of days) {
    const n = Number(day.date.slice(8));
    const top = table.top + table.row * (n - 1) + CELL_ROOM;
    const cell = ([left, width]: [number, number]): FillBox => [left, top, width, table.row - 2 * CELL_ROOM];
    marks.push(
      mark(cell(table.weekday), weekdayOf(day.date), 'center'),
      mark(cell(table.time), day.time, 'center', `${n}日の使用時間`),
      mark(cell(table.purpose), day.purpose, 'left', `${n}日の使用目的`),
      mark(cell(table.count), day.count, 'center'),
    );
  }
  if (days.some((day) => day.count)) marks.push(mark(table.total, String(totalCount(days)), 'center'));
  return marks;
}

/** Everything to set on the form. An empty entry sets nothing: it stays blank, to be written by hand. */
export function marksOf(fill: PrintFormFill, values: FillValues): Mark[] {
  const marks = fill.fields.flatMap((f): Mark[] => {
    const value = values.fields[f.id] ?? '';
    if (f.type === 'date') return dateMarks(f, value, values.times[f.id] ?? '');
    return [{ from: f.id, where: null, page: f.page, box: f.box, text: value, align: f.align, multiline: f.multiline }];
  });
  if (fill.days) marks.push(...dayMarks(fill.days, values.days));
  // NFC: a name typed on some devices comes with its marks as letters of their own (か + ゛).
  return marks.map((m) => ({ ...m, text: m.text.normalize('NFC').trim() })).filter((m) => m.text !== '');
}

/** What a line is not broken in: a time or a word (15:00～15:30, PA-2). The rest is letter by letter. */
const PIECES = /[0-9A-Za-z.:,'/&+-]+(?:[～〜][0-9:]+)*|[^]/gu;

function wrap(text: string, width: number, widthOf: (text: string) => number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    const pieces = (paragraph.trimEnd().match(PIECES) ?? []).flatMap((piece) => (widthOf(piece) <= width ? [piece] : [...piece]));
    for (const piece of pieces) {
      if (line === '' || widthOf(line + piece) <= width) {
        line += piece;
        continue;
      }
      // A 。 goes to the next line with the letter before it.
      const letters = [...line];
      const carried = NO_START.test(piece) && letters.length > 1 ? letters.pop()! : '';
      lines.push(letters.join('').trimEnd());
      line = (carried + piece).trimStart();
    }
    lines.push(line);
  }
  return lines;
}

/** The lines of a text in its box, as large as they fit up to the form's own size. Null: too long even at the smallest. */
export function place(mark: Pick<Mark, 'box' | 'text' | 'align' | 'multiline'>, widthOf: (text: string, size: number) => number): PlacedLine[] | null {
  const [left, top, width, height] = mark.box;
  const single = mark.text.replace(/\s*\n\s*/g, ' ');
  for (let size = FULL_SIZE; size >= LEAST_SIZE; size -= SIZE_STEP) {
    const measure = (text: string) => widthOf(text, size);
    const lines = mark.multiline ? wrap(mark.text, width, measure) : [single];
    const tall = size * (1 + LINE_HEIGHT * (lines.length - 1));
    if (tall > height || lines.some((line) => measure(line) > width)) continue;
    const middle = top + height / 2 - (size * LINE_HEIGHT * (lines.length - 1)) / 2;
    return lines.map((text, i) => ({
      text,
      x: mark.align === 'left' ? left : left + (width - measure(text)) / (mark.align === 'center' ? 2 : 1),
      base: middle + size * (LINE_HEIGHT * i + MIDDLE_TO_BASE),
      size,
    }));
  }
  return null;
}
