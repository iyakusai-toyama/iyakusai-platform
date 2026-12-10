/**
 * The order departments are shown in. A person's departments ("総務部・会計課"), the lists of departments the server
 * sends and the department choices of the screens follow it. Names outside it (a retired department, a name found
 * only in old data) come after it, in Japanese order.
 *
 * Since 2026-12-11 the order is the one of 部署の割り振り: the departments in use, 役員会 first, each 部 followed by its
 * 課 (departmentNamesInUse in assignments.ts, the same rule as the Bot's list GET /v1/bot/org), so a new year's
 * organisation needs no change here. The server sets it when it starts and after every change kept in 部署の割り振り
 * (server/assignments/order.ts); the browser takes it from /api/session (client/api.ts), so a change reaches a screen
 * the next time it reads the session (a reload). Until then, and wherever 部署の割り振り has no department in use (the
 * demo before 「Discord のロールから取り込む」, the tests, the account login, a file that cannot be read), the built-in
 * order below is used.
 */

/**
 * The built-in order (2026-11-05): the organisation of 2026, each 部 followed by its 課, the same as the Bot's task
 * departments (bot/src/iyakusai_bot/task_domain.py). Only the fallback: screens use departmentChoices().
 */
export const BUILTIN_DEPARTMENT_ORDER: readonly string[] = [
  '役員会',
  '総務部', '会計課', 'システム課',
  '内務部', '企画課', '会場課',
  '外務部', '広報課', '渉外課',
];

/** More names than 部署の割り振り can hold (60 departments and the stand-in 役員会): anything beyond is not a list of ours. */
const MAX_NAMES = 100;

let fromAssignments: readonly string[] | null = null;
let ranks = new Map(BUILTIN_DEPARTMENT_ORDER.map((name, i) => [name, i]));

/**
 * Replaces the order: the server's, read from 部署の割り振り; the browser's, read from the session. Anything that is not
 * a list of names (null, an empty list, a value of another shape) puts the built-in order back.
 */
export function setDepartmentOrder(names: unknown): void {
  const clean = Array.isArray(names) ? [...new Set(names.filter((n): n is string => typeof n === 'string' && n !== ''))] : [];
  fromAssignments = clean.length > 0 && clean.length <= MAX_NAMES ? clean : null;
  ranks = new Map((fromAssignments ?? BUILTIN_DEPARTMENT_ORDER).map((name, i) => [name, i]));
}

/** The order set from 部署の割り振り, or null while the built-in order is used. */
export function departmentOrderFromAssignments(): readonly string[] | null {
  return fromAssignments;
}

/** The departments in use, in order: the choices the screens offer (retired departments are not among them). */
export function departmentChoices(): string[] {
  return [...(fromAssignments ?? BUILTIN_DEPARTMENT_ORDER)];
}

const rank = (name: string): number => ranks.get(name) ?? ranks.size;

export function compareDepartments(a: string, b: string): number {
  return rank(a) - rank(b) || a.localeCompare(b, 'ja');
}
