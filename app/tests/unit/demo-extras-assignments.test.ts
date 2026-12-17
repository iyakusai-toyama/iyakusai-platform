import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { assignmentDifference, assignedNames, ORGANIZATION_PRESETS } from '../../src/shared/assignments.js';
import { BUILTIN_DEPARTMENT_ORDER, departmentChoices, departmentOrderFromAssignments, setDepartmentOrder } from '../../src/shared/departments.js';
import { departmentsOfLabel } from '../../src/shared/mailbox.js';
import { followDepartmentOrder } from '../../src/server/assignments/order.js';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { addAssignmentsDemoExtras } from '../../src/server/demo-extras/assignments.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';

// デモの追加層（部署の割り振り）。2026年度の組織と役員会、6 人の所属を入れ、アプリ全体の部署の並びが組み込みと同じで
// あること、2 回目は何もしないこと。すべて合成データ。

const NOW = new Date().toISOString();
const users = [...SAMPLE_USERS, FULL_USER];
const ctx: DemoExtrasContext = { now: NOW, users };

let dir: string;
let store: AssignmentsStore;
let stop: () => void = () => {};
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-assignments-'));
  store = new AssignmentsStore(dir);
});
afterEach(() => {
  stop();
  stop = () => {};
  setDepartmentOrder(null);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it('2026年度の組織と役員会を入れ、部署の並びは組み込みと同じ', () => {
  expect(addAssignmentsDemoExtras(store, ctx)).toBe(true);
  const units = store.units();
  expect(units.filter((u) => !u.retired)).toHaveLength(10);
  expect(store.positions()).toHaveLength(ORGANIZATION_PRESETS['2026'].positions.length);
  expect(store.departmentOrder()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
  // アプリ全体の並び：出どころは割り振りに変わるが、順と選択肢は変わらない。
  stop = followDepartmentOrder(store);
  expect(departmentOrderFromAssignments()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
  expect(departmentChoices()).toEqual([...BUILTIN_DEPARTMENT_ORDER]);
});

it('6 人に所属と役職を付ける（兼任 1 人、u-full は役員会・委員長）', () => {
  addAssignmentsDemoExtras(store, ctx);
  const units = store.units();
  const positions = new Map(store.positions().map((p) => [p.id, p.name]));
  const people = store.people();
  expect(people.size).toBe(6);
  const of = (id: string) => ({ units: assignedNames(people.get(id)!.unitIds, units), positions: people.get(id)!.positionIds.map((p) => positions.get(p)) });
  expect(of(FULL_USER_ID)).toEqual({ units: ['役員会'], positions: ['委員長'] });
  expect(of('u-editor-c')).toEqual({ units: ['企画課', '会場課'], positions: ['会場課長'] });
  expect(of('u-viewer-b')).toEqual({ units: ['会計課'], positions: [] });
  // 「Discord のロールとの差」：u-full だけが一致し、ほかの人はロールが部署の形でないので「アプリだけ」が出る。
  expect(assignmentDifference(of(FULL_USER_ID).units, departmentsOfLabel(FULL_USER.roleLabel))).toEqual({ onlyApp: [], onlyDiscord: [] });
  const editorA = SAMPLE_USERS.find((u) => u.id === 'u-editor-a')!;
  expect(assignmentDifference(of('u-editor-a').units, departmentsOfLabel(editorA.roleLabel))).toEqual({ onlyApp: ['広報課'], onlyDiscord: [] });
  // 記録は ctx.now より前。
  for (const h of store.history()) expect(Date.parse(h.at)).toBeLessThan(Date.parse(NOW));
  expect(store.history().every((h) => h.actorId === FULL_USER_ID)).toBe(true);
});

it('2 回目は何もしない', () => {
  addAssignmentsDemoExtras(store, ctx);
  const version = store.version();
  const history = store.history().length;
  expect(addAssignmentsDemoExtras(store, ctx)).toBe(false);
  expect(store.version()).toBe(version);
  expect(store.history()).toHaveLength(history);
});

it('部署が 1 つでもあれば（誰かが作った組織）重ねない', () => {
  store.createUnit({ name: '合成部', parentId: null }, 'u-admin', NOW, store.version());
  expect(addAssignmentsDemoExtras(store, ctx)).toBe(false);
  expect(store.units().map((u) => u.name)).toEqual(['合成部']);
});
