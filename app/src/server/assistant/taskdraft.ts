import { z } from 'zod';
import type { AssignmentPosition, AssignmentUnit } from '../../shared/assignments.js';
import { departmentsOfLabel } from '../../shared/mailbox.js';
import { TASK_DRAFT_LIMITS, type TaskDraft } from '../../shared/assistant.js';
import { departmentKey, hasRaciPerson, isAssignedTo, RACI_ROLES, TASK_LIMITS, type RaciRole, type TaskContextResponse, type TaskMember, type TaskView } from '../../shared/tasks.js';
import type { User } from '../domain/types.js';

// Task drafting (taskdraft, 2026-11-09, contract §9). The browser sends only the outline; this server adds who the
// Bot may propose (the roster: active members who can edit, with their departments and how many open tasks they
// hold) and the open tasks, both read from the Task service as the person who asked. The Bot answers with Task
// users from that roster only; the draft is checked again here before a browser sees it.

/** One person the Bot may propose, as the Bot host's input takes it (contract §9-2). */
export interface RosterEntry {
  id: string;
  name: string;
  /** Department keys of the person's Discord roles (所属). */
  departments: string[];
  lead: number;
  helper: number;
  overdue: number;
  /** Department keys of tasks the person has held (any status). */
  history: string[];
}

export interface OpenTaskEntry {
  title: string;
  tags: string[];
  assigneeId: string | null;
  deadline: string | null;
}

const isOpen = (t: TaskView) => t.status !== 'done';
const cap = (n: number) => Math.min(n, 9999);
/** The longest name the Bot host takes, for a person and for a post (contract §9-2). */
const NAME_MAX = 100;

/** Department label (the workspace name, "企画課") to key ("kikaku"), from the Task service's own departments. */
export function departmentKeysByLabel(memberships: TaskContextResponse['memberships']): Map<string, string> {
  const map = new Map<string, string>();
  for (const m of memberships) {
    const key = departmentKey(m.workspace.id);
    if (key) map.set(m.workspace.name, key);
  }
  return map;
}

/**
 * The roster: active editors and officers (a viewer cannot take a task on). Departments come from the app's people
 * (Discord roles), matched through the identity bridge; someone the app does not know has none.
 */
export function buildRoster(input: {
  members: TaskMember[];
  tasks: TaskView[];
  people: User[];
  taskUserFor: (principalId: string) => string | null;
  labels: Map<string, string>;
  today: string;
}): RosterEntry[] {
  const departmentsOf = new Map<string, string[]>();
  for (const person of input.people) {
    if (person.disabled) continue;
    const taskUser = input.taskUserFor(person.id);
    if (!taskUser) continue;
    const keys = departmentsOfLabel(person.roleLabel)
      .map((label) => input.labels.get(label))
      .filter((k): k is string => k !== undefined);
    departmentsOf.set(taskUser, [...new Set(keys)]);
  }
  return input.members
    .filter((m) => m.active && m.role !== 'viewer')
    .map((m) => {
      const held = input.tasks.filter((t) => isAssignedTo(t, m.userId));
      const open = held.filter(isOpen);
      const history = [...new Set(held.flatMap((t) => t.tags ?? []))];
      return {
        id: m.userId,
        name: m.displayName.slice(0, NAME_MAX) || '（名前なし）',
        departments: departmentsOf.get(m.userId) ?? [],
        lead: cap(open.filter((t) => t.assigneeId === m.userId).length),
        helper: cap(open.filter((t) => t.assigneeId !== m.userId).length),
        overdue: cap(open.filter((t) => t.deadline !== null && t.deadline < input.today).length),
        history,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
    .slice(0, TASK_DRAFT_LIMITS.rosterMax);
}

/** A post (役職) of 部署の割り振り as the Bot takes it: its name and the key of the department it heads (null: the whole committee). */
export interface RosterPost {
  name: string;
  department: string | null;
}

/** The roster for the task candidates' RACI suggestions (2026-12-19): also where each person was on A, C or I, and (2026-12-27) their posts. */
export type ScreeningRosterEntry = RosterEntry & { raciHistory: Record<RaciRole, string[]>; posts?: RosterPost[] };

/** The drafting roster with the departments of the tasks each person approved, was consulted on or was told of. */
export function withRaciHistory(roster: RosterEntry[], tasks: TaskView[]): ScreeningRosterEntry[] {
  return roster.map((person) => ({
    ...person,
    raciHistory: Object.fromEntries(
      RACI_ROLES.map((role) => [role, [...new Set(tasks.filter((t) => hasRaciPerson(t, role, person.id)).flatMap((t) => t.tags ?? []))]]),
    ) as Record<RaciRole, string[]>,
  }));
}

/**
 * The posts people hold now (2026-12-27), by Task user: the approver of a task is most often the head of its department.
 * A post no longer used is left out, and so is one of a department the Task service does not know (the Bot would
 * refuse the whole roster over it; without its department it would read as a post of the whole committee).
 */
export function postsByTaskUser(input: {
  units: AssignmentUnit[];
  positions: AssignmentPosition[];
  people: ReadonlyMap<string, { positionIds: string[] }>;
  unitKeys: ReadonlyMap<string, string>;
  taskUserFor: (principalId: string) => string | null;
  known: ReadonlySet<string>;
}): Map<string, RosterPost[]> {
  const inUse = new Set(input.units.filter((u) => !u.retired).map((u) => u.id));
  const posts = new Map<string, RosterPost>();
  for (const p of input.positions) {
    if (p.retired) continue;
    const key = p.unitId === null ? null : inUse.has(p.unitId) ? input.unitKeys.get(p.unitId) : undefined;
    if (key === undefined || (key !== null && !input.known.has(key))) continue;
    posts.set(p.id, { name: p.name.slice(0, NAME_MAX), department: key });
  }
  const out = new Map<string, RosterPost[]>();
  for (const [principalId, person] of input.people) {
    const taskUser = input.taskUserFor(principalId);
    const held = person.positionIds.map((id) => posts.get(id)).filter((p): p is RosterPost => p !== undefined);
    if (taskUser && held.length > 0) out.set(taskUser, held);
  }
  return out;
}

/** Open tasks for the Bot to avoid repeating: those of the hinted departments first, then the nearest deadline. */
export function openTasksFor(tasks: TaskView[], hint: string[], roster: Set<string>): OpenTaskEntry[] {
  const near = (t: TaskView) => (hint.length > 0 && (t.tags ?? []).some((k) => hint.includes(k)) ? 0 : 1);
  return tasks
    .filter(isOpen)
    .sort((a, b) => near(a) - near(b) || (a.deadline ?? '9999').localeCompare(b.deadline ?? '9999') || a.id.localeCompare(b.id))
    .slice(0, TASK_DRAFT_LIMITS.openTasksMax)
    .map((t) => ({
      title: t.title.slice(0, TASK_LIMITS.titleMax),
      tags: t.tags ?? [],
      // Someone outside the roster is sent as "assigned" without a name the Bot could propose.
      assigneeId: t.assigneeId !== null && roster.has(t.assigneeId) ? t.assigneeId : null,
      deadline: t.deadline,
    }));
}

// ---- the draft as the browser may see it

const id = z.string().regex(/^[a-z0-9-]{1,64}$/);
const key = z.string().regex(/^[a-z]{2,16}$/);
// One field of an unexpected shape drops the whole draft, so the lengths here are well above what the Bot writes.
const line = (max: number) => z.string().max(max);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable();
const person = z.object({ id, name: line(200), facts: line(1000) });
const item = z.object({
  title: line(TASK_LIMITS.titleMax).min(1),
  tags: z.array(key).min(1),
  deadline: date,
  purpose: line(TASK_LIMITS.textMax),
  deliverable: line(TASK_LIMITS.textMax),
  completionCriteria: line(TASK_LIMITS.textMax),
  openQuestions: line(TASK_LIMITS.textMax),
  assigneeId: id.nullable(),
  assigneeName: line(200).nullable(),
  assigneeBy: z.enum(['ai', 'rule']).nullable(),
  assigneeFacts: line(1000),
  reason: line(TASK_LIMITS.textMax),
  helperIds: z.array(id),
  helperNames: z.array(line(200)),
  alternatives: z.array(person),
});
const draftSchema = z.object({
  parent: item.nullable(),
  items: z.array(item).min(1),
  notes: line(TASK_LIMITS.textMax),
  questions: z.array(line(TASK_LIMITS.textMax)),
  parentTask: z.object({ id, title: line(TASK_LIMITS.titleMax) }).nullable(),
  sources: z.array(z.object({ label: line(1000), excerpt: line(4000) })),
  model: line(200).optional(),
});

/** The Bot's draft, checked and stripped to the known fields; null when it does not have the expected shape. */
export function browserDraft(value: unknown): TaskDraft | null {
  const parsed = draftSchema.safeParse(value);
  return parsed.success ? (parsed.data as TaskDraft) : null;
}
