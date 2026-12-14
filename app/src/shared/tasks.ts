// Task contract as seen by the common Web entry. The Task service owns the data;
// these types mirror its integration API (discord-task-manager, /api/integration/v1)
// plus the gateway's own provenance and case-link views.

// unconfirmed(未確認, 2026-12-04): AI が起票し、まだ人が中身を確かめていないタスク。未完了として扱う。
export const TASK_STATUSES = ['unconfirmed', 'todo', 'in_progress', 'blocked', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  unconfirmed: '未確認',
  todo: '未着手',
  in_progress: '進行中',
  blocked: '保留',
  done: '完了',
};

export type TaskRole = 'viewer' | 'editor' | 'admin';
export const TASK_ROLE_LABELS: Record<TaskRole, string> = { viewer: '閲覧者', editor: '編集者', admin: '管理者' };

export const REQUIREMENT_FIELDS = ['purpose', 'deliverable', 'completionCriteria', 'openQuestions'] as const;
export type RequirementField = (typeof REQUIREMENT_FIELDS)[number];
export type Requirements = Record<RequirementField, string>;

export const REQUIREMENT_LABELS: Record<RequirementField, string> = {
  purpose: '目的',
  deliverable: '成果物',
  completionCriteria: '完了条件',
  openQuestions: '不明点',
};

/**
 * RACI (2026-12-14, the chair's decision): R (実行) stays the assignee and the helpers; a task also names who
 * approves it (A, 承認: one person or department), whom to consult before acting (C, 相談) and whom to tell (I,
 * 報告), people and departments alike. A shows and filters only: it does not change how the status moves. The
 * Bot sends a person a Discord DM when they are put on A, C or I, and the informed people when the task is done.
 * Words follow the committee's 2027 RACI chart.
 */
export const RACI_ROLES = ['accountable', 'consulted', 'informed'] as const;
export type RaciRole = (typeof RACI_ROLES)[number];
export const RACI_LABELS: Record<RaciRole, string> = { accountable: '承認', consulted: '相談', informed: '報告' };
export const RACI_LETTERS: Record<RaciRole, string> = { accountable: 'A', consulted: 'C', informed: 'I' };
/** What each role asks of the one on it, in the words the Bot's DM uses too. */
export const RACI_HINTS: Record<RaciRole, string> = {
  accountable: '結果を確かめて、最後に責任を持つ人・部署（1 つ）',
  consulted: '進める前に意見を聞く相手',
  informed: '決まったことや終わったことを知らせる相手',
};
/** How many each role takes (the Bot's RACI_MAX). */
export const RACI_MAX: Record<RaciRole, number> = { accountable: 1, consulted: 10, informed: 10 };
/** One entry as sent to the Task API. */
export type RaciRef = { kind: 'person'; id: string } | { kind: 'department'; key: string };
/** One entry as the Task API shows it. */
export type RaciEntry = { kind: 'person'; id: string; displayName: string; active: boolean } | { kind: 'department'; key: string; label: string };
export type TaskRaci = Record<RaciRole, RaciEntry[]>;

export const raciLabel = (role: RaciRole): string => `${RACI_LABELS[role]}（${RACI_LETTERS[role]}）`;
export const raciRef = (entry: RaciEntry): RaciRef => (entry.kind === 'person' ? { kind: 'person', id: entry.id } : { kind: 'department', key: entry.key });
export const raciName = (entry: RaciEntry): string => (entry.kind === 'person' ? entry.displayName : entry.label);
/** The same entry (a person by ID, a department by key). */
export const sameRaci = (a: RaciRef, b: RaciRef): boolean => (a.kind === 'person' ? b.kind === 'person' && a.id === b.id : b.kind === 'department' && a.key === b.key);
/** Whether this person is on the role as a person (a department they belong to is not counted, v1). */
export const hasRaciPerson = (task: Pick<TaskView, 'raci'>, role: RaciRole, userId: string): boolean =>
  (task.raci?.[role] ?? []).some((e) => e.kind === 'person' && e.id === userId);

export const TASK_FIELD_LABELS: Record<string, string> = {
  title: 'タイトル',
  description: '説明',
  assigneeId: '担当者',
  helperIds: '副担当',
  deadline: '期限',
  status: '状態',
  tags: '部局',
  parentId: '親タスク',
  ...REQUIREMENT_LABELS,
  accountable: raciLabel('accountable'),
  consulted: raciLabel('consulted'),
  informed: raciLabel('informed'),
};

/**
 * Department tags (2026-10-14). The Bot-host Task API files tasks under departments instead of
 * channels: its workspaces are the departments (`dept-<key>`) and a task carries one or more
 * department keys in `tags`. Other Task services (the in-process one) have no tags.
 */
export const DEPARTMENT_WORKSPACE_PREFIX = 'dept-';
export const departmentKey = (workspaceId: string): string | null =>
  workspaceId.startsWith(DEPARTMENT_WORKSPACE_PREFIX) ? workspaceId.slice(DEPARTMENT_WORKSPACE_PREFIX.length) : null;
export interface Department {
  key: string;
  label: string;
  /** The department a section (課) belongs to; null for a top-level one. Absent from an older Task API. */
  parent?: string | null;
}

export const TASK_SOURCE_LABELS: Record<string, string> = {
  web: 'Web',
  'mock-bot': '模擬Bot',
  discord: 'Discord',
  system: 'サンプル初期化',
};

export const TASK_LIMITS = { titleMax: 120, textMax: 2000, tagsMax: 5, helpersMax: 10 } as const;

export interface TaskWorkspace {
  id: string;
  name: string;
  description: string;
  /** Department tags (2026-10-25): the department workspace a section belongs to, null for a department. */
  parentId?: string | null;
}

export interface TaskView {
  id: string;
  workspaceId: string;
  title: string;
  description: string;
  assigneeId: string | null;
  deadline: string | null;
  status: TaskStatus;
  requirements: Requirements;
  version: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  assignee: { id: string; displayName: string; active: boolean } | null;
  /** Who made the task (起票者, 2026-11-03), shaped like the assignee. Absent from an older Task service. */
  creator?: { id: string; displayName: string; active: boolean };
  overdue: boolean;
  missingRequirements: RequirementField[];
  /** Department keys (only from a Task service with department tags). */
  tags?: string[];
  tagLabels?: string[];
  /**
   * The parent task (2026-10-25; one level: a child has no children). Null for a task without one;
   * absent from a Task service that has no parent tasks.
   */
  parentId?: string | null;
  /**
   * Helpers (副担当, 2026-10-28): members who help the assignee (the main one), in the order they were
   * added. Only on a task with an assignee, and never the assignee. Absent from a Task service without them.
   */
  helperIds?: string[];
  helpers?: { id: string; displayName: string; active: boolean }[];
  /** Approve, consult, inform (RACI, 2026-12-14), each in the order given. Absent from a Task service without them. */
  raci?: TaskRaci;
}

/** The assignee or one of the helpers (what "自分の担当" and the assignee filter match). */
export const isAssignedTo = (task: Pick<TaskView, 'assigneeId' | 'helperIds'>, userId: string): boolean =>
  task.assigneeId === userId || (task.helperIds ?? []).includes(userId);

/** "#12" for the Task API's "task-12" (what Discord's /todo shows); other IDs as they are. */
export const taskNumber = (taskId: string): string => {
  const m = /^task-(\d+)$/.exec(taskId);
  return m ? `#${m[1]}` : taskId;
};

export interface TaskHistoryEntry {
  id: string;
  version: number;
  action: 'created' | 'updated' | 'reopened';
  actorName: string;
  at: string;
  source: string;
  displayChanges: { field: string; before: string | null; after: string | null }[];
}

export interface TaskMember {
  userId: string;
  displayName: string;
  role: TaskRole;
  active: boolean;
}

export interface TaskContextResponse {
  /** A Task service is configured for this server. */
  enabled: boolean;
  /** The signed-in user has a task identity binding. */
  bound: boolean;
  memberships: { workspace: TaskWorkspace; role: TaskRole }[];
  /** The workspaces are departments and tasks can carry several of them (department tags). */
  tagging?: boolean;
  /**
   * The signed-in user's own ID in the Task service (2026-10-25), which is what a task's assigneeId holds:
   * with the Discord login it is discord-<Discord user ID>, not the app's login ID. Absent from an older server.
   */
  self?: string;
}

/** Shown only to a viewer who may currently read the source case. */
export interface TaskProvenance {
  kind: 'mail' | 'line';
  label: string;
  href: string;
}

export interface TaskDetailResponse {
  task: TaskView;
  provenance: TaskProvenance[];
}

export interface TaskMutationResponse {
  task: TaskView;
  replayed: boolean;
}

export interface CaseTaskFields {
  workspaceId: string;
  title: string;
  assigneeId: string | null;
  deadline: string | null;
  requirements: Requirements;
}

export interface CaseTaskInput extends CaseTaskFields {
  /** Generated once per form submission and reused for retries of the same submission. */
  clientOperationId: string;
}

export interface CaseTasksResponse {
  canCreate: boolean;
  tasks: { id: string; title: string; status: TaskStatus; workspaceId: string }[];
  /** Linked tasks could not be confirmed because the Task service did not answer. */
  unavailable: boolean;
  /** This user's own unconfirmed submissions for this case (retry resolves them without duplicates). */
  pending: { clientOperationId: string; requestedAt: string; input: CaseTaskFields }[];
}

export interface CaseTaskResponse extends TaskMutationResponse {
  linked: true;
}

export type CaseKind = 'mail' | 'line';
