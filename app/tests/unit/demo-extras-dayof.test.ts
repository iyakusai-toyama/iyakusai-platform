import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { normalizePostInput } from '../../src/server/dayof/routes.js';
import { DAYOF_DEMO_POSTER, seedDayOfDemo } from '../../src/server/dayof/seed.js';
import { DayOfStore, type DayOfPostRow } from '../../src/server/dayof/store.js';
import { DecisionsStore } from '../../src/server/decisions/store.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { dayofTokenPrefix, seedDayOfDemoExtras } from '../../src/server/demo-extras/dayof.js';
import { addDays, jstDate } from '../../src/shared/calendar.js';
import { DAYOF_LIMITS, jstDayStartIso } from '../../src/shared/dayof.js';

// デモの追加層（当日の連絡板）: 既存の種の後に、今日が期間内なら連絡を 8 件（うち解決済み 3）足し、同じ期間には 2 回目を
// 足さない。足した連絡はどれも連絡板に出る（日の始まり直後でも）。期間外なら足さない。合成データだけ。

const NOW = '2026-12-16T03:00:00.000Z'; // 12:00 JST
const TODAY = jstDate(new Date(NOW));
const users = [...SAMPLE_USERS, FULL_USER];
const ctxAt = (now: string): DemoExtrasContext => ({ now, users });
const POSTERS = new Set(['u-admin', FULL_USER_ID, DAYOF_DEMO_POSTER]);

function expectReservedOnly(text: string): void {
  for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  for (const m of text.matchAll(/https?:\/\/([^/\s"'?#]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
}

let dir: string;
let store: DayOfStore;
let decisions: DecisionsStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-dayof-'));
  store = new DayOfStore(dir);
  decisions = new DecisionsStore(dir);
});
afterEach(() => {
  store.close();
  decisions.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The extras of the current period, in the order they were added. */
const extras = (): DayOfPostRow[] => {
  const prefix = dayofTokenPrefix(store.settings().startDate!);
  return (store.db.prepare('SELECT id FROM posts WHERE substr(client_token, 1, ?) = ? ORDER BY client_token').all(prefix.length, prefix) as { id: string }[]).map((r) => store.get(r.id)!);
};
const boardIds = (today: string): Set<string> => {
  const board = store.board({ dayStart: jstDayStartIso(today), periodStart: jstDayStartIso(store.settings().startDate!) }, DAYOF_LIMITS.closedShown);
  return new Set(board.posts.map((p) => p.id));
};

it('adds 8 notices (3 resolved) after the seed, all on the board, and nothing the second time in the same period', () => {
  seedDayOfDemo(store, decisions, 'u-admin', NOW);
  const seeded = store.count();
  expect(seeded).toBeGreaterThan(0);
  expect(seedDayOfDemoExtras(store, ctxAt(NOW))).toBe(8);
  expect(store.count()).toBe(seeded + 8);
  const rows = extras();
  expect(rows.filter((r) => r.status === 'resolved')).toHaveLength(3);
  expect(rows.filter((r) => r.status === 'open')).toHaveLength(5);
  const shown = boardIds(TODAY);
  for (const r of rows) expect(shown.has(r.id), r.input.body).toBe(true);

  // A restart later the same day, and on the second day of the period, adds nothing.
  expect(seedDayOfDemoExtras(store, ctxAt('2026-12-16T09:00:00.000Z'))).toBe(0);
  seedDayOfDemo(store, decisions, 'u-admin', '2026-12-17T03:00:00.000Z');
  expect(seedDayOfDemoExtras(store, ctxAt('2026-12-17T03:00:00.000Z'))).toBe(0);
  expect(store.count()).toBe(seeded + 8);
});

it('shows every added notice when the server starts just after midnight', () => {
  const early = '2026-12-15T15:05:00.000Z'; // 00:05 JST on 2026-12-16
  seedDayOfDemo(store, decisions, 'u-admin', early);
  expect(seedDayOfDemoExtras(store, ctxAt(early))).toBe(8);
  const dayStart = jstDayStartIso(jstDate(new Date(early)));
  const rows = extras();
  for (const r of rows) {
    expect(r.createdAt >= dayStart && r.createdAt <= early).toBe(true);
    if (r.resolvedAt) expect(r.resolvedAt >= r.createdAt && r.resolvedAt <= early).toBe(true);
  }
  const shown = boardIds(jstDate(new Date(early)));
  for (const r of rows) expect(shown.has(r.id)).toBe(true);
});

it('adds nothing again after the first day of the period was moved earlier on the screen', () => {
  seedDayOfDemo(store, decisions, 'u-admin', NOW);
  expect(seedDayOfDemoExtras(store, ctxAt(NOW))).toBe(8);
  const count = store.count();
  const s = store.settings();
  store.saveSettings({ startDate: addDays(TODAY, -1), endDate: s.endDate, rules: s.rules }, s.version, 'u-admin', NOW);
  expect(seedDayOfDemoExtras(store, ctxAt(NOW))).toBe(0);
  expect(store.count()).toBe(count);
});

it('adds nothing outside the period (none set, or one in the future)', () => {
  expect(seedDayOfDemoExtras(store, ctxAt(NOW))).toBe(0);
  store.saveSettings({ startDate: addDays(TODAY, 3), endDate: addDays(TODAY, 4), rules: '' }, store.settings().version, 'u-admin', NOW);
  expect(seedDayOfDemoExtras(store, ctxAt(NOW))).toBe(0);
  expect(store.count()).toBe(0);
});

it('adds them again for a new period after the seed moved an ended one to today', () => {
  seedDayOfDemo(store, decisions, 'u-admin', NOW);
  seedDayOfDemoExtras(store, ctxAt(NOW));
  const later = '2026-12-20T03:00:00.000Z';
  seedDayOfDemo(store, decisions, 'u-admin', later);
  expect(store.settings().startDate).toBe(jstDate(new Date(later)));
  expect(seedDayOfDemoExtras(store, ctxAt(later))).toBe(8);
  const shown = boardIds(jstDate(new Date(later)));
  for (const r of extras()) expect(shown.has(r.id)).toBe(true);
  expect(seedDayOfDemoExtras(store, ctxAt(later))).toBe(0);
});

it('is written by the posters only (u-full among them), with valid notices for departments and for staff', () => {
  seedDayOfDemo(store, decisions, 'u-admin', NOW);
  seedDayOfDemoExtras(store, ctxAt(NOW));
  const rows = extras();
  for (const r of rows) {
    expect(POSTERS.has(r.createdBy)).toBe(true);
    if (r.resolvedBy) expect(POSTERS.has(r.resolvedBy)).toBe(true);
    expect(normalizePostInput(r.input)).toEqual(r.input);
    expect(r.input.departments.length).toBeLessThanOrEqual(DAYOF_LIMITS.departments);
  }
  expect(rows.some((r) => r.createdBy === FULL_USER_ID)).toBe(true);
  expect(new Set(rows.map((r) => r.createdBy)).size).toBe(3);
  expect(new Set(rows.map((r) => r.input.priority))).toEqual(new Set(['urgent', 'important', 'normal']));
  expect(rows.some((r) => r.input.departments.length > 0)).toBe(true);
  expect(rows.some((r) => r.input.staffVisible)).toBe(true);
  expect(rows.some((r) => !r.input.staffVisible)).toBe(true);
  expectReservedOnly(JSON.stringify(rows));
});
