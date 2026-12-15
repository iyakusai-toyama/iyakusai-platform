import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { addRentalDemoExtras, addSupplyDemoExtras, EXTRA_BORROWERS, RENTAL_EXTRAS } from '../../src/server/demo-extras/rental.js';
import { RentalAccess } from '../../src/server/rental/access.js';
import { seedRentalDemo } from '../../src/server/rental/seed.js';
import { RentalStore } from '../../src/server/rental/store.js';
import { SupplyStore } from '../../src/server/rental/supplies/store.js';

// デモの追加層（物品貸出・備品）。既存の種のあとに足し、2 回目は何も足さないこと。すべて合成データ。

const NOW = new Date().toISOString();
const ctx: DemoExtrasContext = { now: NOW, users: [...SAMPLE_USERS, FULL_USER] };

let dir: string;
let store: RentalStore;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-rental-'));
  store = new RentalStore(dir, { demo: true });
  seedRentalDemo(store);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const count = (sql: string, ...params: string[]) => Number(store.get(sql, ...params)!.n);
const totals = () => ({
  items: count('SELECT COUNT(*) AS n FROM items'),
  borrowers: count('SELECT COUNT(*) AS n FROM borrowers'),
  operations: count('SELECT COUNT(*) AS n FROM operations'),
  grants: count('SELECT COUNT(*) AS n FROM grants'),
  supplyItems: count('SELECT COUNT(*) AS n FROM supply_items'),
  movements: count('SELECT COUNT(*) AS n FROM supply_movements'),
});

describe('物品貸出（個体の台帳）', () => {
  it('既存の種に物品・借り手・貸出の記録を足し、既存の種の中身は変えない', () => {
    const before = totals();
    expect(before).toMatchObject({ items: 2, borrowers: 3, operations: 0 });
    expect(addRentalDemoExtras(store, ctx)).toEqual({ cards: true, supplies: true });
    const after = totals();
    expect(after.items).toBe(2 + RENTAL_EXTRAS.itemCodes.length);
    expect(after.items).toBe(14);
    expect(after.borrowers).toBe(8);
    expect(count("SELECT COUNT(*) AS n FROM operations WHERE action='borrow'")).toBe(RENTAL_EXTRAS.borrows);
    expect(count("SELECT COUNT(*) AS n FROM operations WHERE action='return'")).toBe(RENTAL_EXTRAS.returns);
    expect(store.borrowers()).toEqual(expect.arrayContaining(['試用 模擬店A', '試用 模擬店B', '試用 本部', ...EXTRA_BORROWERS]));
    // 既存の種の物品と権限はそのまま。
    expect(store.item('IY-000123')).toMatchObject({ name: '試用 延長コード', status: 'ready' });
    expect(store.permissionsOf('u-editor-a')).toEqual(['rental.issue', 'rental.loan']);
    expect(store.permissionsOf('u-editor-c')).toEqual(['rental.loan']);
  });

  it('貸出中・返却済み・要確認・長く出たまま・未貸出が混ざり、区分と借用元がばらける', () => {
    addRentalDemoExtras(store, ctx);
    const summary = store.summary();
    expect(summary.counts).toEqual({ ready: 6, loaned: 6, review: 2 });
    expect(summary.review.map((r) => r.code).sort()).toEqual(['IY-000304', 'IY-000308']);
    const phases = new Map(store.overview().items.map((i) => [i.code, i]));
    expect(phases.get('IY-000306')).toMatchObject({ phase: 'returned', return_condition: 'normal' });
    expect(phases.get('IY-000303')).toMatchObject({ phase: 'loaned', lent_condition: 'damage' });
    expect(phases.get('IY-000312')).toMatchObject({ phase: 'loaned', lent_photo_skip: true, item_scope: null });
    expect(phases.get('IY-000310')).toMatchObject({ phase: 'unassigned', item_scope: '学外', item_owner: '合成レンタル商会' });
    // ホワイトボードは一度戻ってから別の団体へ。
    expect(phases.get('IY-000309')!.group?.name).toBe('試用 展示企画（写真）');
    const scopes = new Set(RENTAL_EXTRAS.itemCodes.map((c) => phases.get(c)!.item_scope));
    expect(scopes).toEqual(new Set(['学内', '学外', '委員会', null]));
    expect(new Set(RENTAL_EXTRAS.itemCodes.map((c) => phases.get(c)!.item_owner)).size).toBeGreaterThanOrEqual(5);
    // 6 日以上前から出たままの貸出が 2 つ。
    const old = store.overview().items.filter((i) => i.phase === 'loaned' && i.lent_at && Date.parse(NOW) - Date.parse(i.lent_at) > 6 * 86_400_000);
    expect(old.map((i) => i.code).sort()).toEqual(['IY-000305', 'IY-000312']);
  });

  it('記録の時刻は ctx.now より前の 11 日以内で、同じ物品の貸出は返却より前。控えのファイルも中身とそろう', () => {
    addRentalDemoExtras(store, ctx);
    const now = Date.parse(NOW);
    const ops = store.all('SELECT id,item_code,action,server_at,metadata FROM operations ORDER BY server_at');
    for (const op of ops) {
      const at = Date.parse(String(op.server_at));
      expect(at).toBeLessThan(now);
      expect(now - at).toBeLessThan(11 * 86_400_000);
      expect((JSON.parse(String(op.metadata)) as { server_at: string }).server_at).toBe(op.server_at);
      // 控えのファイル（operation.json）は大きさとハッシュを確かめて読み出せる。
      expect(store.spooledFile(String(op.id), 0).data.toString('utf8')).toBe(op.metadata);
    }
    const whiteboard = ops.filter((o) => o.item_code === 'IY-000309').map((o) => o.action);
    expect(whiteboard).toEqual(['borrow', 'return', 'borrow']);
    // 今の貸出の時刻も置き直されている。
    const loan = store.item('IY-000302').current_loan as { server_at: string };
    expect(now - Date.parse(loan.server_at)).toBeGreaterThan(3_600_000);
  });

  it('u-full は物品の管理者（貸出・発行を含む）', () => {
    addRentalDemoExtras(store, ctx);
    expect(store.permissionsOf(FULL_USER_ID)).toEqual(['rental.admin', 'rental.issue', 'rental.loan']);
    const access = new RentalAccess(store, false);
    expect(access.permissions(FULL_USER_ID)).toEqual(['rental.issue', 'rental.loan']);
    expect(access.isAdmin(FULL_USER)).toBe(true);
  });

  it('2 回目は何も足さない', () => {
    addRentalDemoExtras(store, ctx);
    const once = totals();
    expect(addRentalDemoExtras(store, ctx)).toEqual({ cards: false, supplies: false });
    expect(totals()).toEqual(once);
  });

  it('アドレスや URL を入れない（物品名・団体名・メモ）', () => {
    addRentalDemoExtras(store, ctx);
    const texts = [
      ...store.all('SELECT name,item_owner FROM items').flatMap((r) => [r.name, r.item_owner]),
      ...store.borrowers(),
      ...store.all('SELECT metadata FROM operations').map((r) => r.metadata),
      ...store.all('SELECT name,note FROM supply_items').flatMap((r) => [r.name, r.note]),
      ...store.all('SELECT note,group_name FROM supply_movements').flatMap((r) => [r.note, r.group_name]),
    ].filter((t): t is string => typeof t === 'string');
    for (const t of texts) {
      expect(t).not.toMatch(/https?:\/\//);
      expect(t).not.toMatch(/@/);
    }
  });
});

describe('備品', () => {
  it('品目を 10 にし、貸出・返却（紛失 1）・消耗品の使用を足す', () => {
    const before = totals();
    expect(before.supplyItems).toBe(5);
    addRentalDemoExtras(store, ctx);
    const snapshot = new SupplyStore(store).snapshot();
    expect(snapshot.items).toHaveLength(10);
    const byName = new Map(snapshot.items.map((i) => [i.name, i]));
    expect(byName.get('試用 カラーコーン')).toMatchObject({ on_hand: 19, lent: 0 });
    expect(byName.get('試用 延長コード 10m')!.lent_by_group).toEqual([{ group: '試用 ステージ企画', lent: 3 }]);
    expect(byName.get('試用 小机')!.lent).toBe(4);
    expect(byName.get('試用 ブルーシート')!.lent).toBe(5);
    expect(byName.get('試用 ゴミ袋 45L')).toMatchObject({ on_hand: 270, consumed: 30 });
    expect(byName.get('試用 消毒用アルコール')).toMatchObject({ on_hand: 10, consumed: 2 });
    // 既存の種の貸出（パイプ椅子 10 脚）はそのまま。
    expect(byName.get('試用 パイプ椅子')).toMatchObject({ lent: 10 });
    const collection = new Map(new SupplyStore(store).collection().map((c) => [c.name, c]));
    expect(collection.get('試用 本部')).toMatchObject({ units_out: 0 });
    expect(collection.get('試用 展示企画（写真）')).toMatchObject({ units_out: 5 });
  });

  it('足した品目を画面で改名したあとでも、2 回目は投げず何も足さない', () => {
    addRentalDemoExtras(store, ctx);
    const supplies = new SupplyStore(store);
    const cones = supplies.snapshot().items.find((i) => i.name === '試用 カラーコーン')!;
    supplies.updateItem(cones.id, { name: '試用 三角コーン', expected_version: cones.version }, { id: FULL_USER_ID, name: FULL_USER.displayName });
    const once = totals();
    expect(addRentalDemoExtras(store, ctx)).toEqual({ cards: false, supplies: false });
    expect(totals()).toEqual(once);
  });

  it('備品だけを先に足していても、2 回目は何も足さない', () => {
    expect(addSupplyDemoExtras(store, ctx)).toBe(true);
    const once = totals();
    expect(addSupplyDemoExtras(store, ctx)).toBe(false);
    expect(totals()).toEqual(once);
  });
});
