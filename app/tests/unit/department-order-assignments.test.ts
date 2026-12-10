import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { departmentList, departmentNamesInUse, orderedUnits, type AssignmentUnit } from '../../src/shared/assignments.js';
import { BUILTIN_DEPARTMENT_ORDER, compareDepartments, departmentChoices, departmentOrderFromAssignments, setDepartmentOrder } from '../../src/shared/departments.js';
import { followDepartmentOrder } from '../../src/server/assignments/order.js';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { YAKUIN_KEY, YAKUIN_NAME } from '../../src/server/assignments/unit-keys.js';
import { botOrgDepartments, type BotOrgDepartment } from '../../src/server/datasource/bot-org.js';

// The order of departments from 部署の割り振り (2026-12-11, ../../src/shared/departments.ts). Synthetic data only.

const AT = '2026-12-11T00:00:00.000Z';
const ACTOR = 'u-test';

/** The order the screens showed before 2026-12-11 (the built-in list), written out. */
const ORDER_2026 = ['役員会', '総務部', '会計課', 'システム課', '内務部', '企画課', '会場課', '外務部', '広報課', '渉外課'];
/** The 2027 organisation's departments that are not in 2026's (retired once 2026's is chosen again). */
const ONLY_2027 = ['出展管理課', '会場・設備課', '制作部', 'デザイン課', 'システム局', '会計局'];

let dir: string;
let store: AssignmentsStore;
let stop: () => void;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-department-order-'));
  store = new AssignmentsStore(dir);
  stop = () => {};
});
afterEach(() => {
  stop();
  setDepartmentOrder(null);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const preset = (key: '2026' | '2027') => store.applyPreset(key, ACTOR, AT, store.version());
const create = (name: string, parentId: string | null = null) => store.createUnit({ name, parentId }, ACTOR, AT, store.version());
const unitNamed = (name: string) => store.units().find((u) => u.name === name)!;
const update = (name: string, change: Parameters<AssignmentsStore['updateUnit']>[1]) => store.updateUnit(unitNamed(name).id, change, ACTOR, AT, store.version());
/** The organisation of production as read on 2026-12-11: 2027's then 2026's buttons, then 役員会 made by hand (placed last). */
const likeProduction = () => {
  preset('2027');
  preset('2026');
  create('役員会');
};

describe('condition 1: the departments of production give the same order as before', () => {
  it('is the old order exactly for 2027 → 2026 → 役員会 (役員会 placed last, 6 retired)', () => {
    likeProduction();
    const units = store.units();
    expect(units).toHaveLength(16);
    expect(units.filter((u) => !u.retired).map((u) => u.name).sort()).toEqual([...ORDER_2026].sort());
    expect(units.filter((u) => u.retired).map((u) => u.name).sort()).toEqual([...ONLY_2027].sort());
    // 役員会 is the last of the top units in use on the screen.
    const tops = orderedUnits(units).filter((u) => u.parentId === null && !u.retired);
    expect(tops.at(-1)!.name).toBe('役員会');

    expect(store.departmentOrder()).toEqual(ORDER_2026);
    expect(ORDER_2026).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
    // The same even if 役員会 held no yakuin: the stand-in leads and the real one is not listed twice.
    expect(departmentNamesInUse(units, null)).toEqual(ORDER_2026);

    stop = followDepartmentOrder(store);
    expect(departmentOrderFromAssignments()).toEqual(ORDER_2026);
    expect(departmentChoices()).toEqual(ORDER_2026);
    for (const name of ONLY_2027) expect(departmentChoices()).not.toContain(name);
    const shuffled = ['システム課', '会場課', '内務部', '総務部', '役員会', '渉外課', '外務部', '会計課', '広報課', '企画課'];
    expect([...shuffled].sort(compareDepartments)).toEqual(ORDER_2026);
    // Retired and unknown names after the list, in Japanese order: the same as with the built-in order.
    const old = [...ONLY_2027, '臨時スタッフ', '外務部', '役員会', '会計課'];
    const now = [...old].sort(compareDepartments);
    stop();
    setDepartmentOrder(null);
    expect([...old].sort(compareDepartments)).toEqual(now);
    expect(now.slice(0, 3)).toEqual(['役員会', '会計課', '外務部']);
  });

  it('is the old order for 2026 alone (役員会 put first though no department is 役員会)', () => {
    preset('2026');
    expect(store.departmentOrder()).toEqual(ORDER_2026);
  });
});

describe('condition 2: a change on 部署の割り振り orders the lists at once', () => {
  it('follows adding, renaming, moving and retiring without a restart', () => {
    likeProduction();
    stop = followDepartmentOrder(store);
    expect(departmentChoices()).toEqual(ORDER_2026);

    create('合成局');
    expect(departmentChoices()).toEqual([...ORDER_2026, '合成局']);
    create('合成課', unitNamed('総務部').id);
    expect(departmentChoices()).toEqual(['役員会', '総務部', '会計課', 'システム課', '合成課', '内務部', '企画課', '会場課', '外務部', '広報課', '渉外課', '合成局']);

    update('広報課', { name: '宣伝課' });
    expect(departmentChoices()).toContain('宣伝課');
    expect(departmentChoices()).not.toContain('広報課');
    // The old name, still in old data, goes after the list.
    expect(['広報課', '宣伝課', '外務部'].sort(compareDepartments)).toEqual(['外務部', '宣伝課', '広報課']);

    update('渉外課', { move: -1 });
    expect(departmentChoices()).toEqual(['役員会', '総務部', '会計課', 'システム課', '合成課', '内務部', '企画課', '会場課', '外務部', '渉外課', '宣伝課', '合成局']);

    update('渉外課', { retired: true });
    expect(departmentChoices()).not.toContain('渉外課');
    expect(['渉外課', '合成局'].sort(compareDepartments)).toEqual(['合成局', '渉外課']);
    update('渉外課', { retired: false });
    expect(departmentChoices()).toContain('渉外課');

    // A year's organisation switched on the screen: 2027's order, 役員会 still first (as for the Bot). 広報課 is made
    // again (it was renamed), 宣伝課 and the made-up ones retired.
    preset('2027');
    expect(departmentChoices()).toEqual(['役員会', '内務部', '出展管理課', '会場・設備課', '外務部', '制作部', '広報課', 'デザイン課', 'システム局', '会計局']);
  });

  it('follows a 部 moved among the 部', () => {
    preset('2026');
    create('役員会');
    stop = followDepartmentOrder(store);
    update('外務部', { move: -1 });
    expect(departmentChoices()).toEqual(['役員会', '総務部', '会計課', 'システム課', '外務部', '広報課', '渉外課', '内務部', '企画課', '会場課']);
  });

  it('stops following when told to, and uses the built-in order without the file or departments', () => {
    stop = followDepartmentOrder(store);
    expect(departmentOrderFromAssignments()).toBeNull();
    expect(departmentChoices()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
    preset('2027');
    expect(departmentChoices()[1]).toBe('内務部');
    stop();
    create('合成局');
    expect(departmentChoices()).not.toContain('合成局');
    stop = followDepartmentOrder(null);
    expect(departmentOrderFromAssignments()).toBeNull();
  });

  it('uses the built-in order when every department is retired, and when the file cannot be read', () => {
    preset('2026');
    for (const name of ['総務部', '内務部', '外務部']) update(name, { retired: true });
    expect(store.departmentOrder()).toBeNull();
    preset('2026');
    stop = followDepartmentOrder(store);
    expect(departmentOrderFromAssignments()).toEqual(ORDER_2026);
    stop();
    const closed = new AssignmentsStore(path.join(dir, 'other'));
    closed.close();
    stop = followDepartmentOrder(closed);
    expect(departmentOrderFromAssignments()).toBeNull();
  });
});

describe('one rule for the Bot and the screens', () => {
  it('gives the screens the names the Bot gets as in use, in the Bot’s order', () => {
    likeProduction();
    update('役員会', { retired: true });
    create('合成局');
    const bot = botOrgDepartments(store.units(), store.unitKeys());
    expect(store.departmentOrder()).toEqual(bot.filter((d) => !d.retired).map((d) => d.name));
    expect(store.departmentOrder()![0]).toBe('役員会');
  });

  it('gives the same list as the Bot’s list before 2026-12-11, for many made-up organisations', () => {
    const random = seeded(20261211);
    for (let round = 0; round < 3000; round++) {
      const { units, keys } = madeUp(random);
      expect(botOrgDepartments(units, keys)).toEqual(botOrgDepartmentsBefore(units, keys));
      const keyed = units.filter((u) => keys.has(u.id));
      const lead = keyed.find((u) => keys.get(u.id) === YAKUIN_KEY)?.id ?? null;
      const names = departmentNamesInUse(keyed, lead);
      if (keyed.some((u) => !u.retired)) expect(names).toEqual([...new Set(departmentList(keyed, lead).filter((d) => !d.retired).map((d) => d.name))]);
      else expect(names).toBeNull();
    }
  });
});

// ---- the Bot's list as written before 2026-12-11 (bot-org.ts of PR #219), kept here to show the shared rule is the same

function botOrgDepartmentsBefore(units: readonly AssignmentUnit[], keys: ReadonlyMap<string, string>): BotOrgDepartment[] {
  const keyed = units.filter((u) => keys.has(u.id));
  const byId = new Map(keyed.map((u) => [u.id, u]));
  const yakuin = keyed.find((u) => keys.get(u.id) === YAKUIN_KEY);
  const isTop = (u: AssignmentUnit) => u.parentId === null || !byId.has(u.parentId);
  const ordered = orderedUnits(keyed.map((u) => (u === yakuin && isTop(u) ? { ...u, order: -1 } : u)));
  const listed = new Set(ordered.map((u) => u.id));
  ordered.push(...keyed.filter((u) => !listed.has(u.id)));
  const at = ordered.findIndex((u) => u.id === yakuin?.id);
  if (at > 0) ordered.unshift(...ordered.splice(at, 1));
  const out: Omit<BotOrgDepartment, 'order'>[] = ordered.map((u) => {
    if (keys.get(u.id) === YAKUIN_KEY) return { key: YAKUIN_KEY, name: u.name, parent: null, retired: false };
    const parent = u.parentId !== null ? byId.get(u.parentId) : undefined;
    return { key: keys.get(u.id)!, name: u.name, parent: parent ? keys.get(parent.id)! : null, retired: u.retired || parent?.retired === true };
  });
  if (!yakuin) out.unshift({ key: YAKUIN_KEY, name: YAKUIN_NAME, parent: null, retired: false });
  return out.map((d, order) => ({ key: d.key, name: d.name, parent: d.parent, order, retired: d.retired }));
}

function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Up to 12 units: any parent (missing, a 課, itself a 課: three levels), equal orders, retired or not, some keyless. */
function madeUp(random: () => number): { units: AssignmentUnit[]; keys: Map<string, string> } {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  const count = Math.floor(random() * 13);
  const ids = Array.from({ length: count }, (_, i) => `du_${String(i).padStart(12, '0')}`);
  const names = ['役員会', '総務部', '会計課', '内務部', '企画課', '外務部', '広報課', '制作部', 'デザイン課', '会計局', '合成局', '合成課'];
  const units = ids.map((id, i): AssignmentUnit => ({
    id,
    name: names[i]!,
    parentId: random() < 0.45 ? (random() < 0.15 ? 'du_missing0000' : pick(ids)) : null,
    order: Math.floor(random() * 4),
    retired: random() < 0.3,
  }));
  const keys = new Map<string, string>();
  const yakuinAt = random() < 0.75 ? Math.floor(random() * Math.max(count, 1)) : -1;
  units.forEach((u, i) => {
    if (i === yakuinAt) keys.set(u.id, YAKUIN_KEY);
    else if (random() < 0.9) keys.set(u.id, `k${'abcdefghijkl'[i]}x`);
  });
  // The store hands units back in no particular order.
  for (let i = units.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [units[i], units[j]] = [units[j]!, units[i]!];
  }
  return { units, keys };
}
