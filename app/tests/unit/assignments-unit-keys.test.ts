import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssignmentUnit } from '../../src/shared/assignments.js';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { BOT_DEPARTMENT_KEYS, chooseUnitKeys, randomUnitKey, UNIT_KEY } from '../../src/server/assignments/unit-keys.js';
import { botOrgDepartments } from '../../src/server/datasource/bot-org.js';

// The Bot's key of each department of 部署の割り振り (2026-12-10) and the list GET /v1/bot/org builds from them.
// The expected list is written out from the Bot's task_domain.DEPARTMENTS (keys, names, parents, order) as of 2026-12.

const AT = '2026-12-10T00:00:00.000Z';
const ACTOR = 'u-test';
const RANDOM = /^u[a-z]{9}$/;

/** bot/src/iyakusai_bot/task_domain.py DEPARTMENTS, in its order. */
const BOT_DEPARTMENTS = [
  { key: 'yakuin', name: '役員会', parent: null },
  { key: 'soumu', name: '総務部', parent: null },
  { key: 'kaikei', name: '会計課', parent: 'soumu' },
  { key: 'system', name: 'システム課', parent: 'soumu' },
  { key: 'naimu', name: '内務部', parent: null },
  { key: 'kikaku', name: '企画課', parent: 'naimu' },
  { key: 'kaijo', name: '会場課', parent: 'naimu' },
  { key: 'gaimu', name: '外務部', parent: null },
  { key: 'koho', name: '広報課', parent: 'gaimu' },
  { key: 'shogai', name: '渉外課', parent: 'gaimu' },
].map((d, order) => ({ ...d, order, retired: false }));

/** The 2027 organisation's departments that are not in 2026's (retired once 2026's is chosen again). */
const ONLY_2027 = ['出展管理課', '会場・設備課', '制作部', 'デザイン課', 'システム局', '会計局'];

let dir: string;
let store: AssignmentsStore;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-unit-keys-'));
  store = new AssignmentsStore(dir);
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const preset = (key: '2026' | '2027') => store.applyPreset(key, ACTOR, AT, store.version());
const create = (name: string, parentId: string | null = null) => store.createUnit({ name, parentId }, ACTOR, AT, store.version());
const unitNamed = (name: string) => store.units().find((u) => u.name === name)!;
const keyOf = (name: string) => store.unitKeys().get(unitNamed(name).id);
const list = () => botOrgDepartments(store.units(), store.unitKeys());
const unit = (id: string, name: string, o: Partial<AssignmentUnit> = {}): AssignmentUnit => ({ id, name, parentId: null, order: 0, retired: false, ...o });

describe('the keys of the departments', () => {
  it('gives the Bot’s ten keys to the departments of those names', () => {
    preset('2026');
    create('役員会');
    const byName = Object.fromEntries(store.units().map((u) => [u.name, store.unitKeys().get(u.id)]));
    expect(byName).toEqual(Object.fromEntries(BOT_DEPARTMENT_KEYS));
    expect(Object.fromEntries(BOT_DEPARTMENT_KEYS)).toEqual(Object.fromEntries(BOT_DEPARTMENTS.map((d) => [d.name, d.key])));
  });

  it('gives any other department a fresh key of lower-case letters, never one already used', () => {
    preset('2027');
    for (let i = 0; i < 30; i++) create(`合成${i}課`);
    const keys = store.unitKeys();
    expect(keys.size).toBe(store.units().length);
    expect(new Set(keys.values()).size).toBe(keys.size);
    for (const u of store.units()) {
      const key = keys.get(u.id)!;
      expect(key).toMatch(UNIT_KEY);
      expect(key).toBe(BOT_DEPARTMENT_KEYS.get(u.name) ?? key);
      if (!BOT_DEPARTMENT_KEYS.has(u.name)) expect(key).toMatch(RANDOM);
    }
    expect(keyOf('内務部')).toBe('naimu');
    expect(keyOf('広報課')).toBe('koho');
    expect(keyOf('会計局')).toMatch(RANDOM);
    for (let i = 0; i < 200; i++) expect(randomUnitKey()).toMatch(RANDOM);
  });

  it('skips a candidate that is taken or out of form', () => {
    const tries = ['soumu', 'Bad-Key', 'x', 'kaikei', 'okkey'];
    const chosen = chooseUnitKeys([unit('du_000000000001', '合成課')], new Set(['soumu', 'kaikei']), () => tries.shift()!);
    expect(chosen.get('du_000000000001')).toBe('okkey');
    expect(() => chooseUnitKeys([unit('du_000000000001', '合成課')], new Set(['soumu']), () => 'soumu')).toThrow();
  });

  it('gives a named key to one department only: the one in use, then the one placed first', () => {
    const units = [
      unit('du_00000000000a', '総務部', { retired: true, order: 0 }),
      unit('du_00000000000b', '総務部', { order: 3 }),
      unit('du_00000000000c', '総務部', { order: 1 }),
      unit('du_00000000000d', '総務部', { order: 1, parentId: 'du_00000000000z' }),
    ];
    const chosen = chooseUnitKeys(units, new Set());
    expect(chosen.get('du_00000000000c')).toBe('soumu');
    for (const id of ['du_00000000000a', 'du_00000000000b', 'du_00000000000d']) expect(chosen.get(id)).toMatch(RANDOM);
    // The order of the input does not matter.
    expect(chooseUnitKeys([...units].reverse(), new Set()).get('du_00000000000c')).toBe('soumu');
    // A key already held by another department is not given again by name.
    expect(chooseUnitKeys([unit('du_00000000000e', '総務部')], new Set(['soumu'])).get('du_00000000000e')).toMatch(RANDOM);
  });

  it('keeps a key when the department is renamed, moved or retired', () => {
    preset('2026');
    create('役員会');
    const before = store.unitKeys();
    const somu = unitNamed('総務部');
    store.updateUnit(somu.id, { name: '総務局' }, ACTOR, AT, store.version());
    store.updateUnit(unitNamed('広報課').id, { parentId: unitNamed('内務部').id }, ACTOR, AT, store.version());
    store.updateUnit(unitNamed('外務部').id, { retired: true }, ACTOR, AT, store.version());
    expect(store.ensureUnitKeys()).toBe(0);
    expect(store.unitKeys()).toEqual(before);
    expect(store.unitKeys().get(somu.id)).toBe('soumu');
    // A new department under the old name does not take the key the renamed one keeps.
    create('総務部');
    expect(keyOf('総務部')).toMatch(RANDOM);
    expect(keyOf('総務局')).toBe('soumu');
    // Back to 2026's organisation: every department keeps its key (総務局 is retired, the new 総務部 is used).
    preset('2026');
    expect(keyOf('総務局')).toBe('soumu');
    expect(keyOf('外務部')).toBe('gaimu');
  });

  it('gives keys without moving the version or the history, and only once', () => {
    preset('2026');
    const version = store.version();
    const history = store.history(1000).length;
    store.db.prepare('DELETE FROM unit_keys').run();
    expect(store.ensureUnitKeys()).toBe(9);
    expect(store.ensureUnitKeys()).toBe(0);
    expect(store.version()).toBe(version);
    expect(store.history(1000).length).toBe(history);
  });

  it('opens a file of an earlier version (no unit_keys) and gives its departments their keys, keeping the schema number', () => {
    preset('2026');
    store.db.exec('DROP TABLE unit_keys');
    store.db.prepare("INSERT INTO units(id, name, parent_id, sort_order, retired, created_at, created_by) VALUES('du_0123456789ab','役員会',NULL,9,0,?,?)").run(AT, ACTOR);
    store.close();
    store = new AssignmentsStore(dir);
    expect(keyOf('役員会')).toBe('yakuin');
    expect(keyOf('渉外課')).toBe('shogai');
    expect(store.unitKeys().size).toBe(10);
    // The schema number and the units table stay as an earlier version expects them.
    const db = new DatabaseSync(path.join(dir, 'assignments.sqlite3'), { readOnly: true });
    try {
      expect((db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string }).value).toBe('2');
      expect((db.prepare('PRAGMA table_info(units)').all() as { name: string }[]).map((c) => c.name)).toEqual(['id', 'name', 'parent_id', 'sort_order', 'retired', 'created_at', 'created_by']);
    } finally {
      db.close();
    }
  });
});

describe('the list for the Bot', () => {
  it('is the Bot’s list exactly for 2026’s organisation and 役員会', () => {
    preset('2026');
    create('役員会');
    expect(list()).toEqual(BOT_DEPARTMENTS);
  });

  it('puts the retired departments after, for 2027 → 2026 → 役員会 (役員会 placed last)', () => {
    preset('2027');
    preset('2026');
    create('役員会');
    expect(unitNamed('役員会').order).toBe(5);
    const all = list();
    expect(all.slice(0, 10)).toEqual(BOT_DEPARTMENTS);
    const rest = all.slice(10);
    expect(rest.map((d) => d.name).sort()).toEqual([...ONLY_2027].sort());
    expect(all.map((d) => d.order)).toEqual(all.map((_, i) => i));
    for (const d of rest) {
      expect(d.retired).toBe(true);
      expect(d.key).toMatch(RANDOM);
      expect(d.parent).toBe(d.name === 'デザイン課' ? keyOf('制作部') : null);
    }
    // Each 課 comes after its 部.
    const at = new Map(all.map((d, i) => [d.key, i]));
    for (const d of all) if (d.parent) expect(at.get(d.parent)!).toBeLessThan(at.get(d.key)!);
  });

  it('always starts with yakuin, even when no department has it', () => {
    preset('2026');
    const all = list();
    expect(all[0]).toEqual({ key: 'yakuin', name: '役員会', parent: null, order: 0, retired: false });
    expect(all.slice(1).map((d) => d.key)).toEqual(BOT_DEPARTMENTS.slice(1).map((d) => d.key));
    expect(all.map((d) => d.order)).toEqual(all.map((_, i) => i));
    expect(botOrgDepartments([], new Map())).toEqual([{ key: 'yakuin', name: '役員会', parent: null, order: 0, retired: false }]);
  });

  it('keeps yakuin first, once, in use and on top when 役員会 is retired, renamed or put under a 部', () => {
    preset('2026');
    create('役員会');
    const yakuin = unitNamed('役員会');
    store.updateUnit(yakuin.id, { retired: true }, ACTOR, AT, store.version());
    let all = list();
    expect(all[0]).toEqual({ key: 'yakuin', name: '役員会', parent: null, order: 0, retired: false });
    expect(all.filter((d) => d.key === 'yakuin')).toHaveLength(1);
    expect(all.slice(1)).toEqual(BOT_DEPARTMENTS.slice(1).map((d, i) => ({ ...d, order: i + 1 })));

    store.updateUnit(yakuin.id, { retired: false, name: '役員会議' }, ACTOR, AT, store.version());
    store.updateUnit(yakuin.id, { parentId: unitNamed('総務部').id }, ACTOR, AT, store.version());
    all = list();
    expect(all[0]).toEqual({ key: 'yakuin', name: '役員会議', parent: null, order: 0, retired: false });
    expect(all.filter((d) => d.key === 'yakuin')).toHaveLength(1);
    expect(all).toHaveLength(10);
  });

  it('still sends yakuin as in use when a year’s organisation switches 役員会 off, since neither list has it', () => {
    preset('2026');
    create('役員会');
    preset('2026');
    expect(unitNamed('役員会').retired).toBe(true);
    expect(list()[0]).toEqual({ key: 'yakuin', name: '役員会', parent: null, order: 0, retired: false });
    preset('2027');
    expect(list()[0]).toMatchObject({ key: 'yakuin', retired: false });
    expect(keyOf('役員会')).toBe('yakuin');
  });

  it('marks a 課 retired with its 部, and lists the retired ones in the same shape', () => {
    preset('2026');
    create('役員会');
    store.updateUnit(unitNamed('内務部').id, { retired: true }, ACTOR, AT, store.version());
    store.updateUnit(unitNamed('会計課').id, { retired: true }, ACTOR, AT, store.version());
    expect(list().map((d) => [d.key, d.parent, d.retired])).toEqual([
      ['yakuin', null, false],
      ['soumu', null, false],
      ['system', 'soumu', false],
      ['gaimu', null, false],
      ['koho', 'gaimu', false],
      ['shogai', 'gaimu', false],
      ['kaikei', 'soumu', true],
      ['naimu', null, true],
      ['kikaku', 'naimu', true],
      ['kaijo', 'naimu', true],
    ]);
  });

  it('carries the five fields only', () => {
    preset('2026');
    for (const d of list()) expect(Object.keys(d)).toEqual(['key', 'name', 'parent', 'order', 'retired']);
  });
});
