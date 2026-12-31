/**
 * ロールと部署 (2026-12-07): which department of the app each Discord role stands for. The roles stay where
 * the permissions come from (the chair's decision, 2026-12-07): a person's departments are the departments of their
 * roles, as before. Only the place of the table moved, from the private configuration (discord-auth.json
 * `departmentRoleIds`, now the first values) to a screen of the master administrators (マスター管理者).
 * Rules and reasons: ../../docs/department-roles.md.
 */

export const DEPARTMENT_ROLE_LIMITS = {
  /** Characters of a department's name (the same as discord-auth.json's check). */
  label: 80,
  /** Roles in the table (a Discord server has at most 250). */
  roles: 250,
  /** Names shown for each role, to tell the roles apart (the app does not know their names). */
  examples: 5,
  /** Saves kept in the record (2026-12-31; 30 before): years of them. */
  history: 1000,
} as const;

export const DISCORD_ROLE_ID = /^[1-9]\d{16,19}$/;

/** Joins a person's departments in the label the app keeps for them ("総務部・会計課"), so a name cannot hold it. */
export const DEPARTMENT_JOINER = '・';
/** The label of a person with no department: a department of that name would read as none. */
export const NO_DEPARTMENT_LABEL = '委員';

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Why `name` (already trimmed) cannot be a department's name here, or null when it can. */
export function departmentNameProblem(name: string): string | null {
  if (!name) return '部署の名前を入力してください。';
  if (name.length > DEPARTMENT_ROLE_LIMITS.label) return `部署の名前は ${DEPARTMENT_ROLE_LIMITS.label} 文字までです。`;
  if (CONTROL.test(name)) return '部署の名前に使えない文字が入っています。';
  if (name.includes(DEPARTMENT_JOINER)) return `「${DEPARTMENT_JOINER}」は部署の名前には使えません。`;
  if (name === NO_DEPARTMENT_LABEL) return `「${NO_DEPARTMENT_LABEL}」は部署の名前には使えません。`;
  return null;
}

/** The last digits of a role ID: how the screen names a role (its name is not known to the app). */
export const roleShortName = (roleId: string): string => `ロール …${roleId.slice(-4)}`;

export interface DepartmentRoleChange {
  roleId: string;
  /** The department before the save; null when the role had none. */
  before: string | null;
  after: string | null;
}

/** The roles whose department differs between two tables, in role ID order. */
export function departmentRoleChanges(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): DepartmentRoleChange[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .map((roleId) => ({ roleId, before: before[roleId] ?? null, after: after[roleId] ?? null }))
    .filter((c) => c.before !== c.after);
}

/** GET /api/department-roles (master administrators only; 404 for everyone else and without the Discord login). */
export interface DepartmentRolesResponse {
  /** 0 while the configuration's first values apply; every save moves it, and a save sends the one it read. */
  version: number;
  /** Where the table in use comes from: saved on this screen, or the configuration's first values. */
  source: 'saved' | 'config';
  /** Why the saved table cannot be read (the configuration's first values apply meanwhile); null when there is none to read or it reads. */
  unreadable: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
  /** Role ID -> department, the table in use. */
  departmentRoleIds: Record<string, string>;
  /**
   * Every role a current member holds and every role of the table (also those nobody holds), with how many hold it
   * and some of their names. From each member's roles as last seen (at their last use of the app).
   */
  roles: { roleId: string; holders: number; examples: string[] }[];
  /** Department names to choose from: those of 部署の割り振り in use and those of the table, in the departments' order. */
  candidates: string[];
  /** Names of 部署の割り振り that cannot be chosen here (their reason is departmentNameProblem's). */
  unusableCandidates: string[];
  /** Current members none of whose roles has a department (they get no department's permissions). */
  withoutDepartment: { count: number; examples: string[] };
  /** Newest first. */
  history: { at: string; actorName: string; changes: DepartmentRoleChange[] }[];
}

/** POST /api/department-roles/preview: the members whose departments a table would change, by name. */
export interface DepartmentRolesPreview {
  changes: { name: string; before: string[]; after: string[] }[];
}
