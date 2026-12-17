import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { normalizeDecisionInput } from '../../src/server/decisions/routes.js';
import { seedDecisionsDemo } from '../../src/server/decisions/seed.js';
import { DecisionsStore, type DecisionRow } from '../../src/server/decisions/store.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { seedDecisionsDemoExtras } from '../../src/server/demo-extras/decisions.js';
import { addDays, jstDate } from '../../src/shared/calendar.js';
import { DECISION_APP_LINK, DECISION_DEPARTMENT_KEY } from '../../src/shared/decisions.js';

// デモの追加層（決定事項）: 既存の種の後に 10 行（有効・変更で置き換え・取り消し）を足し、2 回目は何も足さない。
// 合成データだけ。

const NOW = '2026-12-16T03:00:00.000Z';
const TODAY = jstDate(new Date(NOW));
const ctx: DemoExtrasContext = { now: NOW, users: [...SAMPLE_USERS, FULL_USER] };

function expectReservedOnly(text: string): void {
  for (const m of text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  for (const m of text.matchAll(/https?:\/\/([^/\s"'?#]+)/g)) expect(m[1]).toMatch(/\.(example|invalid)$/);
  expect(text).not.toMatch(/\b\d{1,3}(\.\d{1,3}){3}\b/);
}

let dir: string;
let store: DecisionsStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-decisions-'));
  store = new DecisionsStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const all = (): DecisionRow[] => store.page({ terms: [] }, 'decided', 100, 0).rows;

it('adds 10 rows after the seed, and nothing the second time', () => {
  seedDecisionsDemo(store, 'u-admin', NOW);
  const seeded = store.count();
  expect(seeded).toBeGreaterThan(0);
  expect(seedDecisionsDemoExtras(store, ctx)).toBe(10);
  expect(store.count()).toBe(seeded + 10);
  expect(seedDecisionsDemoExtras(store, { ...ctx, now: '2026-12-21T03:00:00.000Z' })).toBe(0);
  expect(store.count()).toBe(seeded + 10);
});

it('has active, replaced and revoked decisions, decided in the last weeks by several people, u-full among them', () => {
  seedDecisionsDemo(store, 'u-admin', NOW);
  const before = new Set(all().map((r) => r.id));
  seedDecisionsDemoExtras(store, ctx);
  const rows = all().filter((r) => !before.has(r.id));
  expect(rows).toHaveLength(10);
  expect(rows.filter((r) => r.status === 'active')).toHaveLength(8);
  expect(rows.filter((r) => r.status === 'changed')).toHaveLength(1);
  expect(rows.filter((r) => r.status === 'revoked')).toHaveLength(1);
  const changed = rows.find((r) => r.status === 'changed')!;
  const next = rows.find((r) => r.supersedes === changed.id)!;
  expect(next.status).toBe('active');
  expect(next.changeNote).not.toBe('');
  expect(rows.find((r) => r.status === 'revoked')!.revokeNote).not.toBe('');

  expect(rows.some((r) => r.createdBy === FULL_USER_ID)).toBe(true);
  expect(new Set(rows.map((r) => r.createdBy)).size).toBeGreaterThanOrEqual(5);
  for (const r of rows) {
    expect(ctx.users.some((u) => u.id === r.createdBy)).toBe(true);
    expect(r.input.decidedOn <= TODAY && r.input.decidedOn >= addDays(TODAY, -30), r.input.title).toBe(true);
    expect(r.input.departments.length).toBeGreaterThan(0);
    for (const key of r.input.departments) expect(key).toMatch(DECISION_DEPARTMENT_KEY);
    for (const s of r.input.sources) if (s.link !== null) expect(s.link).toMatch(DECISION_APP_LINK);
    expect(normalizeDecisionInput(r.input)).toEqual(r.input);
    expect(r.createdAt <= NOW).toBe(true);
  }
  expectReservedOnly(JSON.stringify(rows));
});
