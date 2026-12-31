import { addDays, jstDate } from '../../shared/calendar.js';
import { AVAILABILITY_PHONE, AvailabilityValidationError, jstMidnight } from '../../shared/availability.js';

// Busy periods sent from a member's iPhone (2026-12-28, a trial; off unless availability.json says "iphone": true).
// A shortcut on the phone looks up the events in the phone's calendars (iCloud and the others it shows) and sends their
// start and end, nothing else: `{ "busy": "<start> <end>\n<start> <end>", "days": 42 }`. The format is strict so that a
// title cannot slip in: a line that is not exactly two date-times refuses the whole request, and nothing is kept.

/** One busy period in epoch ms, the end excluded. */
export interface BusyPeriod {
  start: number;
  end: number;
}

/** What is kept of a member's phone: when it arrived, the days it speaks for (Japan dates, both included), the periods. */
export interface PhoneBusy {
  receivedAt: string;
  from: string;
  to: string;
  busy: BusyPeriod[];
}

const DATE_TIME = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})`;
const LINE = new RegExp(String.raw`^(${DATE_TIME})[ \t\u3000]+(${DATE_TIME})$`);

/** A date-time with its offset, as epoch ms (NaN when there is no such day or time). "+0900" is read as "+09:00". */
const instant = (value: string) => Date.parse(value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));

/** The request's body, checked: the periods and the number of days from today the phone looked up. */
export function parsePhonePush(body: unknown): { periods: BusyPeriod[]; days: number } {
  const shape = '送る内容は、JSON の busy（テキスト）と days（数字）の 2 つだけにしてください。何も保存していません。';
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AvailabilityValidationError('body', shape);
  const o = body as Record<string, unknown>;
  if (!('busy' in o) || !('days' in o) || Object.keys(o).length !== 2) throw new AvailabilityValidationError('body', shape);

  // A shortcut may send a number as text.
  const days = typeof o.days === 'string' && /^\d{1,3}$/.test(o.days.trim()) ? Number(o.days.trim()) : o.days;
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > AVAILABILITY_PHONE.daysMax) {
    throw new AvailabilityValidationError('days', `days は、検索した日数（1〜${AVAILABILITY_PHONE.daysMax}）にしてください。何も保存していません。`);
  }

  // Text of one period a line, or a list of such texts (how a shortcut's repeat result is sent depends on the field).
  const texts = typeof o.busy === 'string' ? [o.busy] : o.busy;
  if (!Array.isArray(texts) || texts.some((t) => typeof t !== 'string')) throw new AvailabilityValidationError('busy', shape);
  const lines = (texts as string[]).flatMap((t) => t.split(/\r\n|\r|\n/)).map((l) => l.trim());
  if (lines.filter((l) => l !== '').length > AVAILABILITY_PHONE.periodsMax) {
    throw new AvailabilityValidationError('busy', `予定は 1 回に ${AVAILABILITY_PHONE.periodsMax} 件までです。検索する日数を減らしてください。何も保存していません。`);
  }
  const periods: BusyPeriod[] = [];
  lines.forEach((line, i) => {
    if (line === '') return;
    const m = LINE.exec(line);
    const start = m ? instant(m[1]!) : NaN;
    const end = m ? instant(m[2]!) : NaN;
    // The line itself is never repeated in the message: it may hold what should not have been sent.
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
      throw new AvailabilityValidationError('busy', `${i + 1} 行目を読めません。1 行に「開始日 終了日」だけを、どちらも ISO 8601（時刻を含める）の形で入れてください。何も保存していません。`);
    }
    if (end > start) periods.push({ start, end });
  });
  return { periods, days };
}

/**
 * What to keep after a request. The phone looks from now on, so what began before now stays from the last request and
 * everything later is replaced. The days before today are kept as far back as `backDays` when the requests join up (a
 * gap of days nobody told of is never shown as free: then the record starts again from today).
 */
export function mergePhoneBusy(before: PhoneBusy | null, push: { periods: BusyPeriod[]; days: number }, nowIso: string, horizonDays: number, backDays: number): { kept: PhoneBusy; received: number } {
  const now = Date.parse(nowIso);
  const today = jstDate(new Date(nowIso));
  const joined = before !== null && before.to >= addDays(today, -1);
  const oldest = addDays(today, -backDays);
  const from = joined ? (before.from > oldest ? before.from : oldest) : today;
  const to = addDays(today, Math.min(push.days, horizonDays) - 1);
  const lo = Date.parse(jstMidnight(from));
  const hi = Date.parse(jstMidnight(addDays(to, 1)));
  const within = (p: BusyPeriod) => p.end > lo && p.start < hi;
  const cut = (p: BusyPeriod): BusyPeriod => ({ start: Math.max(p.start, lo), end: Math.min(p.end, hi) });

  const fresh = push.periods.filter(within).map(cut);
  const past = joined ? before.busy.filter((p) => p.start < now && within(p)).map(cut) : [];
  const unique = new Map([...past, ...fresh].map((p) => [`${p.start}-${p.end}`, p]));
  const busy = [...unique.values()].sort((a, b) => a.start - b.start || a.end - b.end);
  return { kept: { receivedAt: nowIso, from, to, busy }, received: fresh.length };
}
