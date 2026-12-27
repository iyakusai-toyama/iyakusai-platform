/**
 * The table of a form (入力して印刷, 2026-12-27): its lines as they are typed, many at once (繰り返しで追加: every Thursday
 * of the month), and where they go on the form. Two kinds of table (shared/print-forms.ts): `days`, with a line for each
 * day of a month, and `lines`, a list that goes on to more sheets. Without the screen, as fill.ts.
 */

import { addDays, isDateOnly } from '../../../shared/calendar.js';
import { compareDepartments } from '../../../shared/departments.js';
import type { PassUse } from '../../../shared/pass-uses.js';
import type { FillBox, FillColumn, FillDays, FillField, FillLines, PrintFormFill, PrintFormMember } from '../../../shared/print-forms.js';
import type { FillValues, Mark } from './fill.js';

/** A line of either table. What the table does not ask for stays empty: `time` is of `days`, `start` to `group` of `lines`. */
export interface FillRow {
  date: string;
  time: string;
  start: string;
  end: string;
  number: string;
  name: string;
  group: string;
  purpose: string;
  count: string;
}
export const EMPTY_ROW: FillRow = { date: '', time: '', start: '', end: '', number: '', name: '', group: '', purpose: '', count: '' };

/** Lines to add at once: these days of the week in this period, all with the same words (`row`; its date is not used). */
export interface Repeat {
  weekdays: number[];
  from: string;
  to: string;
  row: FillRow;
}

/** What the lines are called in `from` of a mark and in the problems, beside the ids of the entries. */
export const ROWS_FROM = 'rows';

/** 令和 began on 2019-05-01. */
export const REIWA_FIRST_DAY = '2019-05-01';
export const reiwaYear = (date: string) => Number(date.slice(0, 4)) - 2018;
export const WEEKDAYS = '日月火水木金土';
const weekdayNumber = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
/** 日〜土. */
export const weekdayOf = (date: string) => WEEKDAYS[weekdayNumber(date)]!;
const inReiwa = (date: string) => isDateOnly(date) && date >= REIWA_FIRST_DAY;
const monthOf = (date: string) => date.slice(0, 7);
const dayOf = (date: string) => Number(date.slice(8));
const monthStart = (date: string) => `${monthOf(date)}-01`;
const monthEnd = (date: string) => addDays(monthStart(addDays(monthStart(date), 31)), -1);

const DAYS_IN_TABLE = 31;
/** Sheets of a list: far more than a month has had, and still quick to draw. */
const MAX_SHEETS = 10;
/** Between the letters and the lines above and below a cell of the table. */
const CELL_ROOM = 0.8;
/** The second, small line of a cell (所属 under the name). */
const SMALL_SIZE = 7;
const SMALL_PART = 0.4;

export const maxRows = (fill: PrintFormFill) => (fill.lines ? fill.lines.rows * MAX_SHEETS : DAYS_IN_TABLE);
/** 台 on the table of days, 枚 on the list. */
export const countWord = (fill: PrintFormFill) => (fill.lines ? { label: '枚数', unit: '枚' } : { label: '台数', unit: '台' });

const isEmptyRow = (row: FillRow) => Object.values(row).every((value: string) => value.trim() === '');
const isCount = (value: string) => /^\d{1,4}$/.test(value);
export const totalCount = (rows: FillRow[]) => rows.reduce((sum, row) => sum + (isCount(row.count) ? Number(row.count) : 0), 0);

/** As they are printed: by the day and the time they begin, and as typed among the same. */
const inOrder = (rows: FillRow[]) => {
  const when = (row: FillRow) => row.date + row.start;
  return [...rows].sort((a, b) => (when(a) < when(b) ? -1 : when(a) > when(b) ? 1 : 0));
};

/** The entries with the days of use, for the first line of the table. `month`: they say a whole month, not a day of it. */
const periodOf = (fill: PrintFormFill, values: FillValues) => {
  const value = (field: FillField | undefined) => (field && values.fields[field.id]) || '';
  const from = value(fill.fields.find((f) => f.type === 'date' && !f.today && f.after === null));
  const until = value(fill.fields.find((f) => f.type === 'date' && f.after !== null));
  return { from, until, month: inReiwa(from) && from === monthStart(from) && until === monthEnd(from) };
};

/**
 * A new line with the words of the last one. In the table of days it is the next day; in the list, the same day for
 * another person. The first line takes the day of use, if the form says one.
 */
export function nextRow(fill: PrintFormFill, values: FillValues): FillRow {
  const last = values.rows.at(-1);
  if (!last) {
    const { from, month } = periodOf(fill, values);
    return { ...EMPTY_ROW, date: month ? '' : from };
  }
  if (fill.lines) return { ...last, number: '', name: '', group: '' };
  return { ...last, date: isDateOnly(last.date) ? addDays(last.date, 1) : '' };
}

/** The member a line names, as a place in the list; -1: someone else, or nobody yet. */
export const memberOf = (members: PrintFormMember[], row: Pick<FillRow, 'number' | 'name'>) => members.findIndex((m) => m.name === row.name && (m.studentId === null || m.studentId === row.number));

/**
 * The user of a line, chosen from the members. The committee's name is not written beside its own members (the chair,
 * 2026-12-27), so what stood there of someone else goes. Null: nobody, and what was typed by hand stays.
 */
export function withMember(row: Pick<FillRow, 'number' | 'name'>, members: PrintFormMember[], chosen: PrintFormMember | null): Partial<FillRow> {
  if (chosen) return { number: chosen.studentId ?? '', name: chosen.name, group: '' };
  return memberOf(members, row) < 0 ? {} : { number: '', name: '' };
}

export interface MemberChoices {
  label: string;
  /** Places in the list of members. */
  at: number[];
}

/** The members under the names of their departments, in each of them; those on the lines already come first. */
export function memberChoices(members: PrintFormMember[], rows: FillRow[]): MemberChoices[] {
  const all = members.map((_, i) => i);
  const used = new Set(rows.map((row) => memberOf(members, row)));
  const departments = [...new Set(members.flatMap((m) => m.departments))].sort(compareDepartments);
  return [
    { label: 'この用紙に入力済み', at: all.filter((i) => used.has(i)) },
    ...departments.map((name) => ({ label: name, at: all.filter((i) => members[i]!.departments.includes(name)) })),
    { label: '部署なし', at: all.filter((i) => members[i]!.departments.length === 0) },
  ].filter((group) => group.at.length > 0);
}

/**
 * The lines changed: the entries that speak for the whole table (the first and the last day of its month, its total) go
 * with them, while they are empty or as the table had them. What someone typed there is kept, but for a use of one day
 * once the table has another: the end follows the beginning (withDate), so it is not yet a period someone chose.
 */
export function withRows(fill: PrintFormFill, values: FillValues, rows: FillRow[]): FillValues {
  const into = fill.days?.into;
  const reports = rows.length === 0 ? undefined : values.reports;
  if (!into) return { ...values, rows, reports };
  const whole = (all: FillRow[]) => {
    const dates = all.map((row) => row.date).filter(inReiwa).sort();
    const [first, last] = [dates[0], dates.at(-1)];
    return { first: first ? monthStart(first) : '', last: last ? monthEnd(last) : '', count: all.some((row) => isCount(row.count)) ? String(totalCount(all)) : '' };
  };
  const [before, now] = [whole(values.rows), whole(rows)];
  const said = (id: string | null) => (id !== null && values.fields[id]) || '';
  const oneDay = said(into.first) === said(into.last) && rows.some((row) => inReiwa(row.date) && row.date !== said(into.first));
  const fields = { ...values.fields };
  for (const part of ['first', 'last', 'count'] as const) {
    const id = into[part];
    if (id === null || now[part] === '') continue;
    if (said(id) === '' || said(id) === before[part] || (oneDay && part !== 'count')) fields[id] = now[part];
  }
  return { ...values, fields, rows, reports };
}

/** 元に戻す of a change to many lines: they are as before, and so are the entries that went with them. */
export function undoRows(now: FillValues, before: FillValues, after: FillValues): FillValues {
  const fields = Object.fromEntries(Object.entries(now.fields).map(([id, value]) => [id, value === after.fields[id] ? (before.fields[id] ?? '') : value]));
  return { ...now, fields, rows: before.rows, reports: before.reports };
}

/** What 繰り返しで追加 opens with: the last line again on the same day of the week, to the end of its month. */
export function initialRepeat(fill: PrintFormFill, values: FillValues, today: string): Repeat {
  const last = values.rows.at(-1);
  const row = last ? { ...last, date: '' } : EMPTY_ROW;
  if (last && inReiwa(last.date)) {
    const next = addDays(last.date, 1);
    const from = monthOf(next) === monthOf(last.date) ? next : last.date;
    return { weekdays: [weekdayNumber(last.date)], from, to: monthEnd(from), row };
  }
  const { from, until, month } = periodOf(fill, values);
  if (!inReiwa(from)) return { weekdays: [], from: fill.lines ? monthStart(today) : today, to: monthEnd(today), row };
  return { weekdays: month ? [] : [weekdayNumber(from)], from, to: monthOf(until) === monthOf(from) && until > from ? until : monthEnd(from), row };
}

/** The first day chosen: the last one goes to the end of the same month, unless it is in it already. */
export function withRepeatFrom(repeat: Repeat, from: string): Repeat {
  return { ...repeat, from, to: isDateOnly(from) && monthOf(from) !== monthOf(repeat.to) ? monthEnd(from) : repeat.to };
}

/** The days a repeat gives, and those of them left out because the table has only one line for a day. */
export function repeatDates(fill: PrintFormFill, values: FillValues, repeat: Repeat): { dates: string[]; taken: string[] } {
  const all: string[] = [];
  if (inReiwa(repeat.from) && inReiwa(repeat.to) && monthOf(repeat.from) === monthOf(repeat.to)) {
    for (let date = repeat.from; date <= repeat.to; date = addDays(date, 1)) if (repeat.weekdays.includes(weekdayNumber(date))) all.push(date);
  }
  const lined = new Set(fill.lines ? [] : values.rows.map((row) => row.date));
  return { dates: all.filter((date) => !lined.has(date)), taken: all.filter((date) => lined.has(date)) };
}

/** The lines there are of another month than these: a form has room for one. */
function otherMonth(values: FillValues, month: string): string | null {
  const other = values.rows.find((row) => isDateOnly(row.date) && monthOf(row.date) !== month);
  return other ? `入力済みの行は ${Number(other.date.slice(5, 7))} 月分です。用紙に書けるのは 1 か月分なので、ほかの月は別の用紙に分けてください。` : null;
}

/** Why nothing can be added. Null: the days of repeatDates can be. */
export function repeatProblem(fill: PrintFormFill, values: FillValues, repeat: Repeat): string | null {
  if (repeat.weekdays.length === 0) return '曜日を選んでください。';
  if (!inReiwa(repeat.from) || !inReiwa(repeat.to)) return '開始日と終了日を入力してください。';
  if (repeat.to < repeat.from) return '終了日が開始日より前になっています。';
  if (monthOf(repeat.from) !== monthOf(repeat.to)) return '用紙に書けるのは 1 か月分です。開始日と終了日を同じ月にしてください。';
  const other = otherMonth(values, monthOf(repeat.from));
  if (other) return other;
  const { dates, taken } = repeatDates(fill, values, repeat);
  if (dates.length === 0) return taken.length > 0 ? '選んだ日には、すでに行があります。' : 'この期間に、選んだ曜日の日はありません。';
  if (values.rows.length + dates.length > maxRows(fill)) return `行は ${maxRows(fill)} 行までです。`;
  return null;
}

/** 1月7日・14日・21日. The days are of one month. */
export const daysLabel = (dates: string[]) => dates.map((date, i) => (i === 0 ? `${Number(date.slice(5, 7))}月${dayOf(date)}日` : `${dayOf(date)}日`)).join('・');

/** The lines of a repeat, set among the others in the order of the days. */
export function withRepeat(fill: PrintFormFill, values: FillValues, repeat: Repeat): FillValues {
  const added = repeatDates(fill, values, repeat).dates.map((date) => ({ ...repeat.row, date }));
  return withRows(fill, values, inOrder([...values.rows.filter((row) => !isEmptyRow(row)), ...added]));
}

/** The members' reports of a month (白パスの使用報告, 2026-12-28) that are not among the lines yet. */
export const reportsLeft = (values: FillValues, uses: PassUse[]) => uses.filter((use) => !values.reports?.includes(use.id));

/** Why the reports left cannot be added, or null. */
export function reportsProblem(fill: PrintFormFill, values: FillValues, left: PassUse[]): string | null {
  if (left.length === 0) return null;
  const other = otherMonth(values, monthOf(left[0]!.date));
  if (other) return other;
  return values.rows.length + left.length > maxRows(fill) ? `行は ${maxRows(fill)} 行までです。` : null;
}

/** The reports copied among the lines. From here on they are lines like the others: the reports stay as they are. */
export function withReports(fill: PrintFormFill, values: FillValues, left: PassUse[]): FillValues {
  const added = left.map(({ date, start, end, number, name, group, purpose, count }): FillRow => ({ ...EMPTY_ROW, date, start, end, number, name, group, purpose, count: String(count) }));
  const next = withRows(fill, values, inOrder([...values.rows.filter((row) => !isEmptyRow(row)), ...added]));
  return { ...next, reports: [...(values.reports ?? []), ...left.map((use) => use.id)] };
}

/** What is wrong with the lines, or null. A line left wholly empty is not printed. */
export function rowsProblem(fill: PrintFormFill, values: FillValues): string | null {
  const rows = values.rows.filter((row) => !isEmptyRow(row));
  if (rows.some((row) => row.date === '')) return '日付が空の行があります。日付を入力するか、行を削除してください。';
  if (rows.some((row) => !inReiwa(row.date))) return '令和の日付を入力してください。';
  if (new Set(rows.map((row) => monthOf(row.date))).size > 1) return '用紙に書けるのは 1 か月分です。ほかの月は、別の用紙に分けてください。';
  if (!fill.lines && new Set(rows.map((row) => row.date)).size < rows.length) return '同じ日の行が 2 つあります。用紙は 1 日 1 行なので、1 つにまとめてください。';
  if (rows.some((row) => row.count && !isCount(row.count))) return `${countWord(fill).label}は 0 以上の整数で入力してください。`;
  const early = rows.find((row) => row.start && row.end && row.end < row.start);
  if (early) return `${daysLabel([early.date])}の行の終了が、開始より前になっています。`;
  return null;
}

const printed = (values: FillValues) => inOrder(values.rows.filter((row) => isDateOnly(row.date)));

/** How many sheets the list takes: one at least. A form without a list is not repeated. */
export const sheetsOf = (fill: PrintFormFill, values: FillValues) => (fill.lines ? Math.max(1, Math.ceil(printed(values).length / fill.lines.rows)) : 1);

/** The page a line is printed on, for the form shown beside it. */
export function pageOfRow(fill: PrintFormFill, values: FillValues, row: FillRow): number {
  const table = fill.lines ?? fill.days!;
  if (!fill.lines) return table.page;
  return table.page + Math.floor(Math.max(0, printed(values).indexOf(row)) / fill.lines.rows);
}

/** Marks of one cell: `where` says which it is, for a text that does not fit. */
type Cell = (column: FillColumn, text: string, more?: Partial<Mark>) => Mark;
function cellsOf(page: number, top: number, height: number): Cell {
  return ([left, width], text, more = {}) => {
    const box: FillBox = [left, top + CELL_ROOM, width, height - 2 * CELL_ROOM];
    return { from: ROWS_FROM, where: null, page, box, text, align: 'center', multiline: more.where !== undefined, ...more };
  };
}
const boxMark = (page: number, box: FillBox, text: string): Mark => ({ from: ROWS_FROM, where: null, page, box, text, align: 'center', multiline: false });

function dayMarks(table: FillDays, rows: FillRow[]): Mark[] {
  const marks = [boxMark(table.page, table.month, String(Number(rows[0]!.date.slice(5, 7))))];
  for (const row of rows) {
    const n = dayOf(row.date);
    const cell = cellsOf(table.page, table.top + table.row * (n - 1), table.row);
    marks.push(
      cell(table.weekday, weekdayOf(row.date)),
      cell(table.time, row.time, { where: `${n}日の使用時間` }),
      cell(table.purpose, row.purpose, { where: `${n}日の使用目的`, align: 'left' }),
      cell(table.count, row.count),
    );
  }
  if (rows.some((row) => row.count)) marks.push(boxMark(table.page, table.total, String(totalCount(rows))));
  return marks;
}

const clock = (time: string) => time.replace(/^0/, '');

function lineMarks(table: FillLines, rows: FillRow[]): Mark[] {
  const marks: Mark[] = [];
  for (const [i, row] of rows.entries()) {
    const page = table.page + Math.floor(i / table.rows);
    const onSheet = i % table.rows;
    const month = Number(row.date.slice(5, 7));
    if (onSheet === 0) marks.push(boxMark(page, table.reiwa, String(reiwaYear(row.date))), boxMark(page, table.month, String(month)));
    const top = table.top + table.row * onSheet;
    const cell = cellsOf(page, top, table.row);
    const day = `${month}月${dayOf(row.date)}日`;
    const small = row.group.trim() === '' ? 0 : table.row * SMALL_PART;
    marks.push(
      cell(table.date, `${month}/${dayOf(row.date)}`),
      cell(table.weekday, weekdayOf(row.date)),
      cell(table.start, clock(row.start), { align: 'right' }),
      cell(table.end, clock(row.end), { align: 'left' }),
      cellsOf(page, top, table.row - small)(table.person, [row.number.trim(), row.name.trim()].filter(Boolean).join('　'), { align: 'left', where: `${day}の氏名`, multiline: false }),
      cellsOf(page, top + table.row - small, small)(table.person, row.group, { align: 'left', where: `${day}の所属`, multiline: false, largest: SMALL_SIZE }),
      cell(table.reason, row.purpose, { where: `${day}の使用理由` }),
      cell(table.count, row.count),
    );
  }
  // On the first sheet only: on the others it would read as the total of that sheet.
  if (rows.some((row) => row.count)) marks.push(boxMark(table.page, table.total, String(totalCount(rows))));
  return marks;
}

/** The lines as they are set on the form. */
export function rowMarks(fill: PrintFormFill, values: FillValues): Mark[] {
  const rows = printed(values);
  if (rows.length === 0) return [];
  return fill.lines ? lineMarks(fill.lines, rows) : fill.days ? dayMarks(fill.days, rows) : [];
}
