import { isDueDate, japaneseDay, jstDay } from './mailDue.js';

// Sending at a chosen time (2026-12-31). The time is kept and sent as an ISO instant (UTC, "…Z"); people type and read
// it in Japan time, whatever the device's own time zone is. Shared by the server and the screens.

const JST_OFFSET_MS = 9 * 3_600_000;
const LOCAL = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/;

/** What an <input type="datetime-local"> holds ("2027-01-01T00:00"), read as Japan time; null when it is no real time. */
export function sendAtFromLocal(value: string): string | null {
  const m = LOCAL.exec(value.trim());
  if (!m || !isDueDate(m[1]) || Number(m[2]) > 23 || Number(m[3]) > 59) return null;
  return new Date(Date.parse(`${m[1]}T${m[2]}:${m[3]}:00Z`) - JST_OFFSET_MS).toISOString();
}

/** The same the other way: an instant as the input's value, in Japan time. Empty when it cannot be read. */
export function sendAtToLocal(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? '' : new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 16);
}

/** 1月1日（金）0:00, in Japan time. The year is written only when it is not this year. */
export function sendAtLabel(iso: string, now: Date = new Date()): string {
  const local = sendAtToLocal(iso);
  if (!local) return iso;
  return `${japaneseDay(local.slice(0, 10), jstDay(now))}${Number(local.slice(11, 13))}:${local.slice(14, 16)}`;
}
