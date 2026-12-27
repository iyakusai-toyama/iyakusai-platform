/**
 * 入力して印刷 (印刷 › 申請用紙, 2026-12-27): what is typed, and where it goes on the form. Without the screen and without
 * the PDF (fillPdf.ts), so that it can be tested as it is. The places come with the form (shared/print-forms.ts).
 */

import { isDateOnly } from '../../../shared/calendar.js';
import type { FillBox, FillDateField, PrintFormFill } from '../../../shared/print-forms.js';
import { REIWA_FIRST_DAY, reiwaYear, rowMarks, ROWS_FROM, rowsProblem, sheetsOf, weekdayOf, type FillRow } from './fillRows.js';

export interface FillValues {
  /** By the entry's id; a date as YYYY-MM-DD. */
  fields: Record<string, string>;
  /** The time (HH:MM) of a date that asks for one. */
  times: Record<string, string>;
  /** The lines of the table (fillRows.ts). */
  rows: FillRow[];
  /** 白パスの使用報告 set among the lines (their ids): one whose line was deleted since is not offered again. */
  reports?: readonly string[];
}

/** A text to set on the form. `from`: the entry it was typed in (an id, or ROWS_FROM), for what is wrong with it. */
export interface Mark {
  from: string;
  /** Which place of the entry, when it has many (24日の使用目的). */
  where: string | null;
  page: number;
  box: FillBox;
  text: string;
  align: 'left' | 'center' | 'right';
  multiline: boolean;
  /** No larger than this; as large as the form's own letters without it. */
  largest?: number;
}

/** A line as it is drawn: `x` and `base` (the line the letters stand on) from the top left of the page. */
export interface PlacedLine {
  text: string;
  x: number;
  base: number;
  size: number;
}

const FULL_SIZE = 10.5;
const LEAST_SIZE = 6;
const SIZE_STEP = 0.25;
const LINE_HEIGHT = 1.25;
/** From the middle of a Japanese letter down to the line it stands on, in its own size. */
const MIDDLE_TO_BASE = 0.37;
/** Not at the start of a line. */
const NO_START = /^[、。，．）」』】・ー々ぁぃぅぇぉっゃゅょァィゥェォッャュョ!?！？]/;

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
  return { fields, times, rows: [] };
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

/** What is wrong with what was typed, by the entry (ROWS_FROM for the table). Empty: it can be printed. */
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
  const wrong = rowsProblem(fill, values);
  if (wrong) problems.set(ROWS_FROM, wrong);
  return problems;
}

function dateMarks(f: FillDateField, date: string, time: string): Mark[] {
  const parts: Partial<Record<keyof FillDateField['at'], string>> = {};
  if (isDateOnly(date)) {
    const [, month, day] = date.split('-').map(Number) as [number, number, number];
    Object.assign(parts, { reiwa: String(reiwaYear(date)), month: String(month), day: String(day), weekday: weekdayOf(date) });
  }
  const clock = /^(\d{2}):(\d{2})/.exec(time);
  if (clock) Object.assign(parts, { hour: String(Number(clock[1])), minute: clock[2] });
  return Object.entries(f.at).flatMap(([part, box]) => {
    const text = parts[part as keyof typeof parts];
    return text === undefined ? [] : [{ from: f.id, where: null, page: f.page, box, text, align: 'center' as const, multiline: false }];
  });
}

/** Everything to set on the form. An empty entry sets nothing: it stays blank, to be written by hand. */
export function marksOf(fill: PrintFormFill, values: FillValues): Mark[] {
  const marks = fill.fields.flatMap((f): Mark[] => {
    const value = values.fields[f.id] ?? '';
    if (f.type === 'date') return dateMarks(f, value, values.times[f.id] ?? '');
    const sheets = f.everySheet ? sheetsOf(fill, values) : 1;
    return Array.from({ length: sheets }, (_, i) => ({ from: f.id, where: null, page: f.page + i, box: f.box, text: value, align: f.align, multiline: f.multiline }));
  });
  marks.push(...rowMarks(fill, values));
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
export function place(mark: Pick<Mark, 'box' | 'text' | 'align' | 'multiline' | 'largest'>, widthOf: (text: string, size: number) => number): PlacedLine[] | null {
  const [left, top, width, height] = mark.box;
  const single = mark.text.replace(/\s*\n\s*/g, ' ');
  for (let size = mark.largest ?? FULL_SIZE; size >= LEAST_SIZE; size -= SIZE_STEP) {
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
