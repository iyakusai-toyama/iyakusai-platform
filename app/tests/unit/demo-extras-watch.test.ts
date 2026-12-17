import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { addWatchDemoExtras } from '../../src/server/demo-extras/watch.js';
import { WatchService } from '../../src/server/ops/watch.js';
import { DeadlinesStore, WATCH_DEADLINES_FILE } from '../../src/server/ops/watch-store.js';

// デモの追加層（期限と見張りの外の期限）。WatchService が持つ DeadlinesStore に入れて画面に出ること、2 回目は何もしないこと。

const NOW = new Date().toISOString();
const ctx: DemoExtrasContext = { now: NOW, users: [...SAMPLE_USERS, FULL_USER] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-watch-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const service = () => new WatchService({ dir, tlsTargets: [], backupDir: null, link: null, now: () => Date.parse(NOW) });

it('外の期限を 6 件入れ、画面に段階（過ぎた・7 日以内・30 日以内・それより先）が混ざって出る', async () => {
  const watch = service();
  expect(addWatchDemoExtras(watch.deadlines, ctx)).toBe(true);
  const view = await watch.view(true, (id) => (id === FULL_USER_ID ? FULL_USER.displayName : '（不明）'));
  expect(view.deadlines.version).toBe(1);
  expect(view.deadlines.updatedByName).toBe(FULL_USER.displayName);
  const items = view.deadlines.items;
  expect(items).toHaveLength(6);
  expect(items.map((i) => i.daysLeft)).toEqual([-2, 5, 12, 45, 80, 150]);
  expect(items.map((i) => i.level)).toEqual(['alert', 'alert', 'warn', 'ok', 'ok', 'ok']);
  for (const i of items) {
    expect(i.name).toContain('（合成）');
    expect(`${i.name}${i.note}`).not.toMatch(/https?:\/\/|@|\.(com|jp|net|org)\b/);
  }
  // 保存は u-full、ctx.now より前。ファイルにも残る（再起動で読める）。
  const saved = new DeadlinesStore(dir).current();
  expect(saved.items).toHaveLength(6);
  expect(saved.updatedBy).toBe(FULL_USER_ID);
  expect(Date.parse(saved.updatedAt!)).toBeLessThan(Date.parse(NOW));
});

it('2 回目は何もしない（画面で消したあとでも入れ直さない）', () => {
  const watch = service();
  addWatchDemoExtras(watch.deadlines, ctx);
  watch.deadlines!.replace([], FULL_USER_ID, NOW, 1);
  expect(addWatchDemoExtras(watch.deadlines, ctx)).toBe(false);
  expect(addWatchDemoExtras(service().deadlines, ctx)).toBe(false);
  expect(new DeadlinesStore(dir).current()).toMatchObject({ version: 2, items: [] });
});

it('保存先が無いとき・読めないファイルがあるときは何もしない', () => {
  expect(addWatchDemoExtras(null, ctx)).toBe(false);
  writeFileSync(path.join(dir, WATCH_DEADLINES_FILE), '{ not json');
  const watch = service();
  expect(addWatchDemoExtras(watch.deadlines, ctx)).toBe(false);
  expect(watch.deadlines!.current().unreadable).not.toBeNull();
});
