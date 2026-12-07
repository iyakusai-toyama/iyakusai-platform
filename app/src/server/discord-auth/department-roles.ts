import { constants, copyFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEPARTMENT_ROLE_LIMITS, DISCORD_ROLE_ID, departmentNameProblem, departmentRoleChanges, roleShortName, type DepartmentRoleChange } from '../../shared/department-roles.js';
import { writeFileDurable } from '../durable-file.js';

// The table of Discord roles and departments (2026-12-07, ../../../docs/department-roles.md). A master administrator
// saves it on the settings screen; it is kept in `department-roles.json` beside the account file (the app's backup
// copies it), never inside accounts.json: a version from before does not know it, and an unknown field there would stop
// every sign-in after a rollback. Until the first save, discord-auth.json's `departmentRoleIds` apply (version 0).
// The table is read once at start and replaced in memory by each save, so a save applies at once.
// A file that cannot be read is not used at all (never a part of it): the configuration's values apply and the screen
// says why, so the departments never change without anyone seeing it. Saving again replaces it, keeping the unreadable
// file under another name.

export const DEPARTMENT_ROLES_FILE = 'department-roles.json';

export interface DepartmentRoleHistoryEntry {
  at: string;
  /** Discord user ID of the master administrator who saved (the name is looked up when shown). */
  actor: string;
  changes: DepartmentRoleChange[];
}

export interface DepartmentRoleTableState {
  source: 'saved' | 'config';
  /** 0 while the configuration's values apply. */
  version: number;
  map: Readonly<Record<string, string>>;
  updatedAt: string | null;
  updatedBy: string | null;
  /** Oldest first. */
  history: readonly DepartmentRoleHistoryEntry[];
  unreadable: string | null;
}

export class DepartmentRoleConflict extends Error {
  constructor() {
    super('conflict');
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Why `map` cannot be a table, or null. The keys are role IDs; the values are department names, already trimmed. */
export function departmentRoleTableProblem(map: Record<string, unknown>): string | null {
  const entries = Object.entries(map);
  if (entries.length > DEPARTMENT_ROLE_LIMITS.roles) return `ロールは ${DEPARTMENT_ROLE_LIMITS.roles} 個までです。`;
  for (const [roleId, label] of entries) {
    if (!DISCORD_ROLE_ID.test(roleId)) return `ロールの ID（${roleId.slice(0, 24)}）の形が正しくありません。`;
    if (typeof label !== 'string' || label !== label.trim()) return `${roleShortName(roleId)} の部署の名前が正しくありません。`;
    const problem = departmentNameProblem(label);
    if (problem) return `${roleShortName(roleId)}（${roleId}）：${problem}`;
  }
  return null;
}

function historyOf(value: unknown): DepartmentRoleHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const label = (v: unknown) => (typeof v === 'string' ? v : null);
  // The record never decides a permission: an entry not in its shape is left out rather than making the file unreadable.
  return value
    .filter((h): h is Record<string, unknown> => isObject(h) && typeof h.at === 'string' && typeof h.actor === 'string' && Array.isArray(h.changes))
    .map((h) => ({
      at: h.at as string,
      actor: h.actor as string,
      changes: (h.changes as unknown[]).filter(isObject).filter((c) => typeof c.roleId === 'string').map((c) => ({ roleId: c.roleId as string, before: label(c.before), after: label(c.after) })),
    }))
    .slice(-DEPARTMENT_ROLE_LIMITS.history);
}

/** The saved table in `text`, or why it cannot be used. */
function parseSaved(text: string): Omit<DepartmentRoleTableState, 'source' | 'unreadable'> | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'JSON として読めません。';
  }
  if (!isObject(raw)) return '中身の形が正しくありません。';
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return '版番号（version）がありません。';
  if (!isObject(raw.departmentRoleIds)) return '対応表（departmentRoleIds）がありません。';
  const problem = departmentRoleTableProblem(raw.departmentRoleIds);
  if (problem) return problem;
  return {
    version: raw.version,
    map: { ...(raw.departmentRoleIds as Record<string, string>) },
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : null,
    history: historyOf(raw.history),
  };
}

export class DepartmentRoleTable {
  private state: DepartmentRoleTableState;

  /**
   * `file` null: the configuration's values only, nothing can be saved (tests, and the screen is not offered).
   * `initial` is discord-auth.json's `departmentRoleIds`.
   */
  constructor(
    private readonly file: string | null,
    private readonly initial: Readonly<Record<string, string>>,
  ) {
    this.state = this.load();
  }

  /** The file beside the account file `stateFile`. */
  static besideAccounts(stateFile: string, initial: Readonly<Record<string, string>>): DepartmentRoleTable {
    return new DepartmentRoleTable(join(dirname(stateFile), DEPARTMENT_ROLES_FILE), initial);
  }

  get savable(): boolean {
    return this.file !== null;
  }

  current(): DepartmentRoleTableState {
    return this.state;
  }

  private fromConfig(unreadable: string | null): DepartmentRoleTableState {
    return { source: 'config', version: 0, map: { ...this.initial }, updatedAt: null, updatedBy: null, history: [], unreadable };
  }

  private load(): DepartmentRoleTableState {
    if (!this.file) return this.fromConfig(null);
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.fromConfig(null);
      return this.unreadable('ファイルを開けません。');
    }
    const saved = parseSaved(text);
    if (typeof saved === 'string') return this.unreadable(saved);
    return { ...saved, source: 'saved', unreadable: null };
  }

  private unreadable(reason: string): DepartmentRoleTableState {
    console.error(`${DEPARTMENT_ROLES_FILE} を読めないため、discord-auth.json の departmentRoleIds で部署を決めます（${reason}）。設定 › ロールと部署 から保存し直せます。`);
    return this.fromConfig(reason);
  }

  /**
   * Replaces the whole table, saved by `actor` (a Discord user ID) at `at`. `expectedVersion` is the version the screen
   * read. Nothing changes and nothing is written when the table is the same, unless the saved file is unreadable (the
   * save is how it is put right).
   */
  replace(next: Readonly<Record<string, string>>, actor: string, at: string, expectedVersion: number): DepartmentRoleTableState {
    if (!this.file) throw new Error('部署の対応表の保存先がありません。');
    const problem = departmentRoleTableProblem(next);
    if (problem) throw new Error(problem);
    const before = this.state;
    if (expectedVersion !== before.version) throw new DepartmentRoleConflict();
    const changes = departmentRoleChanges(before.map, next);
    if (changes.length === 0 && !before.unreadable) return before;
    if (before.unreadable) {
      // Kept for whoever wants to see what was there; a file of the same name is never overwritten.
      const aside = this.file.replace(/\.json$/, `.unreadable-${at.replace(/[-:.]/g, '')}.json`);
      try {
        copyFileSync(this.file, aside, constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    const history = changes.length ? [...before.history, { at, actor, changes }].slice(-DEPARTMENT_ROLE_LIMITS.history) : [...before.history];
    const saved = { version: before.version + 1, departmentRoleIds: { ...next }, updatedAt: at, updatedBy: actor, history };
    writeFileDurable(this.file, `${JSON.stringify(saved, null, 2)}\n`);
    this.state = { source: 'saved', version: saved.version, map: saved.departmentRoleIds, updatedAt: at, updatedBy: actor, history, unreadable: null };
    return this.state;
  }
}
