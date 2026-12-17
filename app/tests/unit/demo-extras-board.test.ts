import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { normalizeBulletinInput } from '../../src/server/bulletin/routes.js';
import { seedBulletinDemo } from '../../src/server/bulletin/seed.js';
import { BulletinStore, type BulletinRow } from '../../src/server/bulletin/store.js';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { BOARD_TOKEN_PREFIX, seedBulletinDemoExtras } from '../../src/server/demo-extras/board.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { bulletinPhase } from '../../src/shared/bulletin.js';
import { jstDate } from '../../src/shared/calendar.js';

// デモの追加層（掲示板）: 既存の種の後に 10 件（掲載中・重要・掲載前・終了・取り下げ、部署あて）を足し、2 回目は何も
// 足さない。合成データだけ。

const NOW = '2026-12-16T03:00:00.000Z';
const TODAY = jstDate(new Date(NOW));
const ctx: DemoExtrasContext = { now: NOW, users: [...SAMPLE_USERS, FULL_USER] };

function expectReservedOnly(text: string): void {
  for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  for (const m of text.matchAll(/https?:\/\/([^/\s"'?#]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
}

let dir: string;
let store: BulletinStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-board-'));
  store = new BulletinStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const extras = (): BulletinRow[] =>
  (store.db.prepare('SELECT id FROM posts WHERE substr(client_token, 1, ?) = ? ORDER BY client_token').all(BOARD_TOKEN_PREFIX.length, BOARD_TOKEN_PREFIX) as { id: string }[]).map((r) => store.get(r.id)!);

it('adds 10 notices after the seed, and nothing the second time (also after one was withdrawn)', () => {
  seedBulletinDemo(store, 'u-admin', NOW);
  const seeded = store.count();
  expect(seeded).toBeGreaterThan(0);
  expect(seedBulletinDemoExtras(store, ctx)).toBe(10);
  expect(store.count()).toBe(seeded + 10);
  const open = extras().find((r) => r.status === 'open')!;
  store.withdraw(open.id, open.version, FULL_USER_ID, NOW);
  expect(seedBulletinDemoExtras(store, { ...ctx, now: '2026-12-21T03:00:00.000Z' })).toBe(0);
  expect(store.count()).toBe(seeded + 10);
});

it('puts notices in every list: on the board (important, for departments), later, ended and withdrawn', () => {
  seedBulletinDemo(store, 'u-admin', NOW);
  seedBulletinDemoExtras(store, ctx);
  const rows = extras();
  const phases = rows.map((r) => bulletinPhase({ status: r.status, ...r.input }, TODAY));
  expect(phases.filter((p) => p === 'current')).toHaveLength(6);
  expect(phases.filter((p) => p === 'scheduled')).toHaveLength(2);
  expect(phases.filter((p) => p === 'ended')).toHaveLength(1);
  expect(phases.filter((p) => p === 'withdrawn')).toHaveLength(1);
  const current = rows.filter((_, i) => phases[i] === 'current');
  expect(current.filter((r) => r.input.important).length).toBe(2);
  expect(current.some((r) => r.input.departments.includes('役員会'))).toBe(true);
  expect(rows.some((r, i) => phases[i] === 'scheduled' && r.input.departments.length > 0)).toBe(true);

  // The store's own lists agree (the existing seed's notices are there as well).
  const ids = (list: 'current' | 'scheduled' | 'ended') => new Set(store.list(list, TODAY).map((r) => r.id));
  for (const [i, r] of rows.entries()) {
    const phase = phases[i]!;
    expect(ids(phase === 'withdrawn' ? 'ended' : phase).has(r.id), r.input.title).toBe(true);
  }
});

it('spreads the writers (u-full among them), keeps the notices valid, and uses reserved addresses only', () => {
  seedBulletinDemo(store, 'u-admin', NOW);
  seedBulletinDemoExtras(store, ctx);
  const rows = extras();
  expect(rows.some((r) => r.createdBy === FULL_USER_ID)).toBe(true);
  expect(new Set(rows.map((r) => r.createdBy)).size).toBeGreaterThanOrEqual(5);
  for (const r of rows) {
    expect(ctx.users.some((u) => u.id === r.createdBy)).toBe(true);
    expect(r.createdAt <= NOW).toBe(true);
    expect(normalizeBulletinInput(r.input, null)).toEqual(r.input);
    expect(r.input.body).toContain('合成データ');
  }
  expectReservedOnly(JSON.stringify(rows));
});
