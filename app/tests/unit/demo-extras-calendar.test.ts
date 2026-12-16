import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { seedCalendarDemo } from '../../src/server/calendar/seed.js';
import { CalendarStore } from '../../src/server/calendar/store.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { CALENDAR_EXTRA_TITLES, seedCalendarDemoExtras } from '../../src/server/demo-extras/calendar.js';
import { addDays, jstDate, validateCalendarEvent } from '../../src/shared/calendar.js';

// デモの追加層（カレンダー）: 既存の種の後に、今日の前後 4 週の予定を 18 件足し、2 回目は何も足さない（題名を直されても、
// 消されても）。合成データだけ。

const NOW = '2026-12-16T03:00:00.000Z';
const TODAY = jstDate(new Date(NOW));
const ctx: DemoExtrasContext = { now: NOW, users: [...SAMPLE_USERS, FULL_USER] };

function expectReservedOnly(text: string): void {
  for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  for (const m of text.matchAll(/https?:\/\/([^/\s"'?#]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
}

let dir: string;
let store: CalendarStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-calendar-'));
  store = new CalendarStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const extras = () => store.range('2000-01-01', '2100-12-31').filter((r) => CALENDAR_EXTRA_TITLES.includes(r.data.title));

it('adds 18 events after the seed, and nothing the second time', () => {
  seedCalendarDemo(store, NOW);
  const seeded = store.count();
  expect(seeded).toBeGreaterThan(0);
  expect(seedCalendarDemoExtras(store, ctx)).toBe(18);
  expect(store.count()).toBe(seeded + 18);
  expect(seedCalendarDemoExtras(store, { ...ctx, now: '2026-12-20T03:00:00.000Z' })).toBe(0);
  expect(store.count()).toBe(seeded + 18);
});

it('still adds nothing after an added event was renamed and another deleted', () => {
  seedCalendarDemo(store, NOW);
  seedCalendarDemoExtras(store, ctx);
  const [a, b] = extras();
  store.update(a!.id, a!.version, { ...a!.data, title: '画面で直した題名' }, FULL_USER_ID, NOW);
  store.delete(b!.id, b!.version, FULL_USER_ID, NOW);
  for (const e of extras()) store.delete(e.id, e.version, FULL_USER_ID, NOW);
  const left = store.count();
  expect(seedCalendarDemoExtras(store, ctx)).toBe(0);
  expect(store.count()).toBe(left);
});

it('spreads the events over four weeks around today: everyone and departments, all day and timed, several days, several writers', () => {
  seedCalendarDemo(store, NOW);
  seedCalendarDemoExtras(store, ctx);
  const rows = extras();
  expect(rows).toHaveLength(18);
  for (const r of rows) {
    expect(r.data.date >= addDays(TODAY, -28) && r.data.date <= addDays(TODAY, 28), r.data.title).toBe(true);
    expect(validateCalendarEvent(r.data)).toEqual(r.data);
    expect(r.data.title.startsWith('（例）')).toBe(true);
  }
  expect(rows.some((r) => r.data.date < TODAY)).toBe(true);
  expect(rows.some((r) => r.data.date === TODAY)).toBe(true);
  expect(rows.some((r) => r.data.date > TODAY)).toBe(true);
  expect(rows.some((r) => r.data.time === null)).toBe(true);
  expect(rows.some((r) => r.data.time !== null)).toBe(true);
  expect(rows.some((r) => r.data.departments.length === 0)).toBe(true);
  expect(rows.some((r) => r.data.departments.includes('役員会'))).toBe(true);
  expect(rows.filter((r) => r.data.title.startsWith('（例）作品展示（')).map((r) => r.data.date)).toEqual([addDays(TODAY, 4), addDays(TODAY, 5), addDays(TODAY, 6)]);
  expect(rows.some((r) => r.createdBy === FULL_USER_ID)).toBe(true);
  expect(new Set(rows.map((r) => r.createdBy)).size).toBeGreaterThanOrEqual(5);
  for (const r of rows) expect(ctx.users.some((u) => u.id === r.createdBy)).toBe(true);
  expectReservedOnly(JSON.stringify(rows));
});
