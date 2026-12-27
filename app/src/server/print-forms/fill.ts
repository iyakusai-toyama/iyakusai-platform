import { DATE_PARTS, type DatePart, type FillBox, type FillColumn, type FillDays, type FillField, type FillLines, type PrintFormFill } from '../../shared/print-forms.js';

/** `fill` of a form in forms.json (docs/print.md): the entries of 入力して印刷 and where each is set. Null: its shape is wrong. */

const FIELD_ID = /^[a-z][a-z0-9-]{0,31}$/;
const MAX_FIELDS = 60;
/** On a sheet. */
const MAX_LINES = 60;
/** Larger than A0 in points: a place beyond it is a mistake. */
const MAX_POINT = 4000;

class Wrong extends Error {}

type Raw = Record<string, unknown>;

function object(v: unknown): Raw {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Wrong();
  return v as Raw;
}
function text(v: unknown, max: number): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > max) throw new Wrong();
  return v;
}
const optionalText = (v: unknown, max: number) => (v === undefined ? null : text(v, max));
function flag(v: unknown): boolean {
  if (v !== undefined && typeof v !== 'boolean') throw new Wrong();
  return v === true;
}
function point(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > MAX_POINT) throw new Wrong();
  return v;
}
function points(v: unknown, count: number): number[] {
  if (!Array.isArray(v) || v.length !== count) throw new Wrong();
  return v.map(point);
}
const box = (v: unknown) => points(v, 4) as FillBox;
const column = (v: unknown) => points(v, 2) as FillColumn;
function page(v: unknown): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 50) throw new Wrong();
  return v;
}

function field(v: unknown): FillField {
  const o = object(v);
  const base = { id: text(o.id, 32), label: text(o.label, 60), page: page(o.page) };
  if (!FIELD_ID.test(base.id)) throw new Wrong();
  if (o.type === 'date') {
    const places = object(o.at);
    const at: Partial<Record<DatePart, FillBox>> = {};
    for (const [part, place] of Object.entries(places)) {
      if (!DATE_PARTS.includes(part as DatePart)) throw new Wrong();
      at[part as DatePart] = box(place);
    }
    if (o.initial !== undefined && o.initial !== 'today') throw new Wrong();
    return { ...base, type: 'date', at, today: o.initial === 'today', after: optionalText(o.after, 32) };
  }
  if (o.type !== 'text' && o.type !== 'tel' && o.type !== 'number') throw new Wrong();
  const align = o.align ?? 'left';
  if (align !== 'left' && align !== 'center' && align !== 'right') throw new Wrong();
  return { ...base, type: o.type, box: box(o.box), align, multiline: flag(o.multiline), unit: optionalText(o.unit, 20), initial: optionalText(o.initial, 200), everySheet: flag(o.everySheet) };
}

/** `into` of a table: ids of entries above it, of the kind each part needs. */
function into(v: unknown, fields: FillField[]): FillDays['into'] {
  if (v === undefined) return null;
  const o = object(v);
  const id = (part: unknown, type: FillField['type']) => {
    if (part === undefined) return null;
    if (!fields.some((f) => f.id === part && f.type === type)) throw new Wrong();
    return part as string;
  };
  return { first: id(o.first, 'date'), last: id(o.last, 'date'), count: id(o.count, 'number') };
}

function days(v: unknown, fields: FillField[]): FillDays {
  const o = object(v);
  return {
    label: text(o.label, 60),
    note: optionalText(o.note, 200),
    page: page(o.page),
    top: point(o.top),
    row: point(o.row),
    month: box(o.month),
    weekday: column(o.weekday),
    time: column(o.time),
    purpose: column(o.purpose),
    count: column(o.count),
    total: box(o.total),
    into: into(o.into, fields),
  };
}

function lines(v: unknown): FillLines {
  const o = object(v);
  if (typeof o.rows !== 'number' || !Number.isInteger(o.rows) || o.rows < 1 || o.rows > MAX_LINES) throw new Wrong();
  return {
    label: text(o.label, 60),
    note: optionalText(o.note, 200),
    page: page(o.page),
    top: point(o.top),
    row: point(o.row),
    rows: o.rows,
    reiwa: box(o.reiwa),
    month: box(o.month),
    date: column(o.date),
    weekday: column(o.weekday),
    start: column(o.start),
    end: column(o.end),
    person: column(o.person),
    reason: column(o.reason),
    count: column(o.count),
    total: box(o.total),
  };
}

export function parseFill(v: unknown): PrintFormFill | null {
  try {
    const o = object(v);
    if (!Array.isArray(o.fields) || o.fields.length === 0 || o.fields.length > MAX_FIELDS) return null;
    const fields = o.fields.map(field);
    const dates = new Set<string>();
    const ids = new Set<string>();
    for (const f of fields) {
      // `after` names a date above it.
      if (ids.has(f.id) || (f.type === 'date' && f.after !== null && !dates.has(f.after))) return null;
      ids.add(f.id);
      if (f.type === 'date') dates.add(f.id);
    }
    if (o.days !== undefined && o.lines !== undefined) return null;
    return { fields, days: o.days === undefined ? null : days(o.days, fields), lines: o.lines === undefined ? null : lines(o.lines) };
  } catch (error) {
    if (error instanceof Wrong) return null;
    throw error;
  }
}