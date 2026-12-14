// With extensions, so that the unit tests (Node's module resolution) can import this file too.
import { RACI_ROLES, raciName, type Department, type RaciEntry, type RaciRef, type RaciRole, type TaskMember, type TaskView } from '../../../shared/tasks.js';

// RACI (2026-12-14): what the screens compute from the tasks already loaded. Nothing here asks the Task service.
// R is the assignee (主担当) and the helpers (副担当, R補) and, for a department, the task's departments (部局);
// A, C and I are the task's own entries (people and departments).

/** Whether the Task service keeps RACI (its tasks carry `raci`). */
export const hasRaci = (tasks: readonly TaskView[]): boolean => tasks.some((t) => t.raci !== undefined);

/** A select's value for an entry: "p:<id>" or "d:<key>". */
export const raciKey = (ref: RaciRef): string => (ref.kind === 'person' ? `p:${ref.id}` : `d:${ref.key}`);

export function parseRaciKey(value: string): RaciRef | null {
  if (value.startsWith('p:') && value.length > 2) return { kind: 'person', id: value.slice(2) };
  if (value.startsWith('d:') && value.length > 2) return { kind: 'department', key: value.slice(2) };
  return null;
}

export type RaciDraft = Record<RaciRole, RaciRef[]>;

/** The task's entries as refs (empty roles for a task without RACI). */
export function raciDraftOf(task: Pick<TaskView, 'raci'>): RaciDraft {
  return Object.fromEntries(RACI_ROLES.map((r) => [r, (task.raci?.[r] ?? []).map((e): RaciRef => (e.kind === 'person' ? { kind: 'person', id: e.id } : { kind: 'department', key: e.key }))])) as RaciDraft;
}

export const sameDraftRole = (a: RaciRef[], b: RaciRef[]): boolean => a.map(raciKey).join(',') === b.map(raciKey).join(',');

/** The roles whose entries differ from the task's (what a save sends). */
export function changedRoles(draft: RaciDraft, task: Pick<TaskView, 'raci'>): RaciRole[] {
  const saved = raciDraftOf(task);
  return RACI_ROLES.filter((r) => !sameDraftRole(draft[r], saved[r]));
}

/** The people a draft puts on a role who were not on it (they get the Bot's DM). */
export function newPeople(draft: RaciDraft, task: Pick<TaskView, 'raci'>, self: string | null): string[] {
  const saved = raciDraftOf(task);
  const ids = RACI_ROLES.flatMap((r) => draft[r].filter((e) => e.kind === 'person' && !saved[r].some((s) => s.kind === 'person' && s.id === e.id)).map((e) => (e as { id: string }).id));
  return [...new Set(ids)].filter((id) => id !== self);
}

/**
 * The name of an entry being edited: a member's or a department's, else the name the task already shows (a former
 * member, a retired department), else the bare ID.
 */
export function refName(ref: RaciRef, members: readonly TaskMember[], departments: readonly Department[], known: readonly RaciEntry[] = []): string {
  const same = known.find((k) => (k.kind === 'person' ? ref.kind === 'person' && k.id === ref.id : ref.kind === 'department' && k.key === ref.key));
  const shown = same ? raciName(same) : null;
  if (ref.kind === 'person') return members.find((m) => m.userId === ref.id)?.displayName ?? shown ?? ref.id;
  return departments.find((d) => d.key === ref.key)?.label ?? shown ?? ref.key;
}

/** "合成 花子、会計課": the names on a role. */
export const roleText = (task: Pick<TaskView, 'raci'>, role: RaciRole): string => (task.raci?.[role] ?? []).map(raciName).join('、');

// ---- the "自分が承認" and "自分に相談・報告" filters (people only, v1)

export const ME_ACCOUNTABLE = 'me:accountable';
export const ME_CONSULTED_INFORMED = 'me:consulted-informed';

export function involves(task: Pick<TaskView, 'raci'>, filter: typeof ME_ACCOUNTABLE | typeof ME_CONSULTED_INFORMED, userId: string | null): boolean {
  if (userId === null) return false;
  const roles: RaciRole[] = filter === ME_ACCOUNTABLE ? ['accountable'] : ['consulted', 'informed'];
  return roles.some((r) => (task.raci?.[r] ?? []).some((e) => e.kind === 'person' && e.id === userId));
}

// ---- the RACI table

export type RaciLetter = 'R' | 'R補' | 'A' | 'C' | 'I';
const LETTER: Record<RaciRole, RaciLetter> = { accountable: 'A', consulted: 'C', informed: 'I' };

/** A department's letters on a task: R for its own departments (部局), then A, C, I. */
export function departmentLetters(task: TaskView, key: string): RaciLetter[] {
  const out: RaciLetter[] = (task.tags ?? []).includes(key) ? ['R'] : [];
  for (const r of RACI_ROLES) if ((task.raci?.[r] ?? []).some((e) => e.kind === 'department' && e.key === key)) out.push(LETTER[r]);
  return out;
}

/** A person's letters on a task: R (主担当), R補 (副担当), then A, C, I. */
export function personLetters(task: TaskView, id: string): RaciLetter[] {
  const out: RaciLetter[] = task.assigneeId === id ? ['R'] : (task.helperIds ?? []).includes(id) ? ['R補'] : [];
  for (const r of RACI_ROLES) if ((task.raci?.[r] ?? []).some((e) => e.kind === 'person' && e.id === id)) out.push(LETTER[r]);
  return out;
}

/** Everyone with a letter on these tasks, by name. */
export function raciPeople(tasks: readonly TaskView[]): { id: string; name: string }[] {
  const names = new Map<string, string>();
  const add = (id: string, name: string | undefined) => {
    if (!names.has(id)) names.set(id, name || id);
  };
  for (const t of tasks) {
    if (t.assigneeId) add(t.assigneeId, t.assignee?.displayName);
    (t.helperIds ?? []).forEach((id) => add(id, t.helpers?.find((h) => h.id === id)?.displayName));
    for (const r of RACI_ROLES) for (const e of t.raci?.[r] ?? []) if (e.kind === 'person') add(e.id, e.displayName);
  }
  return [...names].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'ja') || a.id.localeCompare(b.id));
}
