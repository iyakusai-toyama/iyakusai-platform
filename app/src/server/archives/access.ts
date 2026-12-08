import { existsSync, readFileSync, renameSync } from 'node:fs';
import { ARCHIVE_DEFAULT_DEPARTMENTS, type ArchivesAccess } from '../../shared/archives.js';
import { writeFileDurable } from '../durable-file.js';

// Who may read the past chat logs besides the administrators (2026-12-08): departments and people, chosen on the ログ
// tab by the access administrators. Kept in `archives-access.json` beside the logs' folder (the mail folder in
// production). Its own file, so going back to a version without it changes nothing. Until the first save the 役員会
// may read (version 0). A file that cannot be read is not used in part: the default applies, the file is kept as
// `archives-access.unreadable-<time>.json` and the screen says so (as department-roles.json).

export const ARCHIVES_ACCESS_FILE = 'archives-access.json';

interface Stored {
  version: number;
  departments: string[];
  userIds: string[];
  updatedAt: string;
  updatedBy: string;
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []);

export class ArchivesAccessStore {
  /** Why the saved file was not used, when it could not be read (shown to the administrators). */
  unreadable: string | null = null;

  constructor(private readonly file: string, private readonly clock: () => string = () => new Date().toISOString()) {}

  read(): Stored | null {
    if (!existsSync(this.file)) return null;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, unknown>;
      if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) throw new Error('版番号がありません');
      if (!Array.isArray(raw.departments) || !Array.isArray(raw.userIds)) throw new Error('部署か人の一覧がありません');
      this.unreadable = null;
      return {
        version: raw.version,
        departments: strings(raw.departments),
        userIds: strings(raw.userIds),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
        updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : '',
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      const kept = this.file.replace(/\.json$/, `.unreadable-${this.clock().replace(/[:.]/g, '-')}.json`);
      try {
        renameSync(this.file, kept);
      } catch {
        // Left where it is; the default applies all the same.
      }
      this.unreadable = reason;
      console.error(`${ARCHIVES_ACCESS_FILE} を読めないため、既定（役員会）で動きます（${reason}）。`);
      return null;
    }
  }

  write(next: { departments: string[]; userIds: string[]; updatedBy: string }, version: number): void {
    writeFileDurable(this.file, `${JSON.stringify({ version, departments: next.departments, userIds: next.userIds, updatedAt: this.clock(), updatedBy: next.updatedBy }, null, 2)}\n`);
    this.unreadable = null;
  }
}

/** The choice that applies now: the saved one, else the default (the 役員会, version 0). */
export function effectiveArchivesAccess(store: ArchivesAccessStore | null, nameOf: (userId: string) => string): ArchivesAccess {
  const saved = store?.read() ?? null;
  if (saved) {
    return { departments: saved.departments, userIds: saved.userIds, version: saved.version, updatedAt: saved.updatedAt || null, updatedByName: saved.updatedBy ? nameOf(saved.updatedBy) : null };
  }
  return { departments: [...ARCHIVE_DEFAULT_DEPARTMENTS], userIds: [], version: 0, updatedAt: null, updatedByName: null };
}
