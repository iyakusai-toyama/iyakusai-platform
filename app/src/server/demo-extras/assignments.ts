import { LEAD_DEPARTMENT_NAME } from '../../shared/assignments.js';
import type { AssignmentsStore } from '../assignments/store.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層：部署の割り振り（demo では「Discord のロールから取り込む」まで空）。
// 2026年度の組織（ORGANIZATION_PRESETS['2026']）を一つのボタンと同じ手順で入れ、役員会を手で作る。この並びは組み込みの
// 並び（BUILTIN_DEPARTMENT_ORDER）と同じなので、アプリ全体の部署の並び（departmentOrder）は、出どころが割り振りに
// 変わるだけで順も選択肢も変わらない（tests/unit/demo-extras-assignments.test.ts で確かめる）。
// デモの利用者の roleLabel は u-full の「役員会」のほかは部署の形でない（looksLikeDepartment に通らない）ので、画面の
// 「Discord のロールとの差」には、u-full 以外の全員に「アプリだけ」の部署が出る。

const DAY = 86_400_000;

/** 合成の割り振り（ctx.users にいる人だけ）。部署は課か役員会だけ（課のある部には直接は入れない）。 */
const PLAN: readonly { userId: string; units: readonly string[]; positions: readonly string[] }[] = [
  { userId: FULL_USER_ID, units: [LEAD_DEPARTMENT_NAME], positions: ['委員長'] },
  { userId: 'u-editor-a', units: ['広報課'], positions: ['広報課長'] },
  { userId: 'u-viewer-b', units: ['会計課'], positions: [] },
  { userId: 'u-editor-c', units: ['企画課', '会場課'], positions: ['会場課長'] },
  { userId: 'u-noaccess-d', units: ['渉外課'], positions: [] },
  { userId: 'u-admin', units: ['システム課'], positions: ['システム課長'] },
];

/**
 * 部署の割り振りに足す：2026年度の組織（部署 9・役職 12）と役員会（部署 1）、6 人の所属と役職（兼任 1 人）。
 * 冪等：部署が 1 つでもあれば（無効を含む）何もしない（誰かが作った組織に重ねない）。
 */
export function addAssignmentsDemoExtras(store: AssignmentsStore, ctx: DemoExtrasContext): boolean {
  if (store.units().length > 0) return false;
  const now = Date.parse(ctx.now);
  const iso = (daysAgo: number, minutes = 0) => new Date(now - daysAgo * DAY + minutes * 60_000).toISOString();
  store.applyPreset('2026', FULL_USER_ID, iso(14), store.version());
  store.createUnit({ name: LEAD_DEPARTMENT_NAME, parentId: null }, FULL_USER_ID, iso(14, 3), store.version());
  const unitIds = new Map(store.units().map((u) => [u.name, u.id]));
  const positionIds = new Map(store.positions().map((p) => [p.name, p.id]));
  PLAN.forEach((plan, i) => {
    const user = ctx.users.find((u) => u.id === plan.userId && !u.disabled);
    if (!user) return;
    const ids = (names: readonly string[], known: Map<string, string>) => names.map((n) => known.get(n)).filter((id): id is string => !!id);
    store.setPerson(user.id, user.displayName, { unitIds: ids(plan.units, unitIds), positionIds: ids(plan.positions, positionIds) }, FULL_USER_ID, iso(13, i * 2), store.version());
  });
  return true;
}
