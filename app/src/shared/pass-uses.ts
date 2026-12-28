// 白パス (2026-12-28, ../../docs/pass-uses.md): who used a 特別駐車券, reported by the members themselves as they use it. At the
// end of the month someone sets the month's reports on the university's form, adds what is missing and prints it. Applying
// for the passes is another form, on the same screen, and has nothing to do with these reports.

import { isDateOnly } from './calendar.js';
import type { PrintFormMember } from './print-forms.js';

/** The two forms, by the ids they have in the server's list (print-forms.ts). A server without them has no way to them. */
export const PASS_REPORT_FORM = 'white-pass-report';
export const PASS_APPLICATION_FORM = 'white-pass';
/** 白パス has these; 印刷 leaves them out and says where they are (2026-12-28, the chair). */
export const isPassForm = (id: string) => id === PASS_REPORT_FORM || id === PASS_APPLICATION_FORM;

export const PASS_USE_ID = /^pu_[0-9a-f]{16}$/;
/** One saving, so that sending it again does not make a second report. */
export const PASS_USE_TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
export const PASS_USE_LIMITS = { number: 20, name: 30, group: 30, purpose: 60, count: 99 } as const;

/** One use, as the form has it: a line of its list. */
export interface PassUseInput {
  /** YYYY-MM-DD, in Japan. */
  date: string;
  /** HH:MM. */
  start: string;
  end: string;
  /** 学籍番号 (a member) or 所属 (anyone else): one of the two at least. */
  number: string;
  name: string;
  group: string;
  purpose: string;
  count: number;
}

export interface PassUse extends PassUseInput {
  id: string;
  version: number;
  reportedBy: string;
  /** null: as it was reported. */
  edited: { by: string; at: string } | null;
}

/** GET /api/pass-uses?month=YYYY-MM */
export interface PassUsesResponse {
  month: string;
  today: string;
  /** In the order of the form: by the day and the time they begin. */
  uses: PassUse[];
  /** The person signed in, as they are written on the form. null: their name is not registered. */
  me: PrintFormMember | null;
  /** The reasons written lately, to choose from. */
  purposes: string[];
}

export interface PassUseResponse {
  use: PassUse;
}

export const isMonth = (value: string) => /^\d{4}-\d{2}$/.test(value) && isDateOnly(`${value}-01`);
export const monthLabel = (month: string) => `${Number(month.slice(0, 4))}年${Number(month.slice(5))}月`;
export function shiftMonth(month: string, by: number): string {
  const [year, n] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(year, n - 1 + by, 1)).toISOString().slice(0, 7);
}

/**
 * `#/pass`, `#/pass/2026-12`, and the forms being filled in: `#/pass/application` and `#/pass/2026-12/report`. `month`
 * null: this month.
 */
export interface PassRoute {
  month: string | null;
  form: 'application' | 'report' | null;
}
export function parsePassRoute(parts: string[]): PassRoute {
  if (parts[0] === 'application') return { month: null, form: 'application' };
  const month = parts[0] && isMonth(parts[0]) ? parts[0] : null;
  return { month, form: month !== null && parts[1] === 'report' ? 'report' : null };
}
export function passHref({ month, form }: PassRoute): string {
  if (form === 'application') return '#/pass/application';
  return ['#/pass', month, month && form].filter(Boolean).join('/');
}
/** Where 印刷 had the two forms until 2026-12-28 (`#/print/<form>`): the links kept from then open them here. */
export const passRouteOfForm = (formId: string): PassRoute => ({ month: null, form: formId === PASS_APPLICATION_FORM ? 'application' : null });

/** 令和 began on this day; the form has no other era. */
const FIRST_DAY = '2019-05-01';
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The first thing wrong with a report, and where. The screen and the server ask the same. */
export function passUseProblem(use: PassUseInput, today: string): { field: keyof PassUseInput; message: string } | null {
  const wrong = (field: keyof PassUseInput, message: string) => ({ field, message });
  if (!isDateOnly(use.date)) return wrong('date', '使用日を入力してください。');
  if (use.date > today) return wrong('date', '使用日が今日より後になっています。使用したあとに報告してください。');
  if (use.date < FIRST_DAY) return wrong('date', '令和の日付を入力してください。');
  if (!TIME.test(use.start)) return wrong('start', '開始時刻を入力してください。');
  if (!TIME.test(use.end)) return wrong('end', '終了時刻を入力してください。');
  if (use.end < use.start) return wrong('end', '終了時刻が開始時刻より前になっています。');
  if (!use.purpose) return wrong('purpose', '使用理由を入力してください。');
  if (!Number.isInteger(use.count) || use.count < 1 || use.count > PASS_USE_LIMITS.count) return wrong('count', `枚数は 1〜${PASS_USE_LIMITS.count} の整数で入力してください。`);
  if (!use.name) return wrong('name', '使用者の氏名を入力してください。');
  if (!use.number && !use.group) return wrong('number', '学籍番号を入力してください。委員以外の人は、所属だけでもかまいません。');
  return null;
}
