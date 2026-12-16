import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DemoFreeBusy, seedAvailabilityDemo } from '../../src/server/availability/demo.js';
import { AvailabilityStore } from '../../src/server/availability/store.js';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { addAvailabilityDemoExtras, FULL_USER_CALENDAR_ID } from '../../src/server/demo-extras/availability.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';

// デモの追加層（スケジュールの共有）。既存の種（先頭の 3 人）のあとに u-full をつなぎ、2 回目は何もしないこと。

const NOW = new Date().toISOString();
const users = [...SAMPLE_USERS, FULL_USER];
const ctx: DemoExtrasContext = { now: NOW, users };

let dir: string;
let store: AvailabilityStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-availability-'));
  store = new AvailabilityStore(dir);
  // runtime.ts と同じ（無効と臨時スタッフを除いた利用者）。
  seedAvailabilityDemo(store, users.filter((u) => !u.disabled && !u.roleLabel.includes('臨時')), NOW);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it('u-full をつなぎ、公開範囲は役員会と名前で選んだ 2 人。先頭の 3 人はそのまま', () => {
  const before = store.connections();
  expect(before.map((c) => c.userId).sort()).toEqual(['u-editor-a', 'u-editor-c', 'u-viewer-b']);
  expect(addAvailabilityDemoExtras(store, ctx)).toBe(true);
  const after = store.connections();
  expect(after).toHaveLength(4);
  expect(after.filter((c) => c.userId !== FULL_USER_ID)).toEqual(before);
  expect(store.connection(FULL_USER_ID)).toMatchObject({
    calendarId: FULL_USER_CALENDAR_ID,
    audience: { everyone: false, departments: ['役員会'], people: ['u-editor-a', 'u-admin'] },
    detail: 'blocks',
  });
  expect(store.challenge(FULL_USER_ID)).toBeNull();
});

it('カレンダー ID は予約ドメインで、合成の予定が答える', async () => {
  addAvailabilityDemoExtras(store, ctx);
  expect(FULL_USER_CALENDAR_ID).toMatch(/@[a-z.-]+\.invalid$/);
  const from = new Date(Date.parse(NOW)).toISOString();
  const to = new Date(Date.parse(NOW) + 7 * 86_400_000).toISOString();
  const answer = await new DemoFreeBusy().query([FULL_USER_CALENDAR_ID], from, to);
  expect(answer.get(FULL_USER_CALENDAR_ID)?.kind).toBe('ok');
});

it('2 回目は何もしない（画面で変えた公開範囲を戻さない）', () => {
  addAvailabilityDemoExtras(store, ctx);
  store.updateSettings(FULL_USER_ID, { everyone: true, departments: [], people: [] }, 'parts', NOW);
  const once = store.connections();
  expect(addAvailabilityDemoExtras(store, ctx)).toBe(false);
  expect(store.connections()).toEqual(once);
});

it('u-full が画面で接続を外したあとでも、つなぎ直さない', () => {
  addAvailabilityDemoExtras(store, ctx);
  store.disconnect(FULL_USER_ID);
  expect(addAvailabilityDemoExtras(store, ctx)).toBe(false);
  expect(store.connection(FULL_USER_ID)).toBeNull();
});

it('u-full が利用者にいなければ何もしない', () => {
  expect(addAvailabilityDemoExtras(store, { now: NOW, users: SAMPLE_USERS })).toBe(false);
  expect(store.connection(FULL_USER_ID)).toBeNull();
});
