import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PassUseInput } from '../../shared/pass-uses.js';
import { DomainError } from '../domain/types.js';
import { openWal } from '../sqlite-wal.js';

// 白パスの使用報告 (2026-12-28): one SQLite file (pass-uses.sqlite3) next to mail.sqlite3, so the backups of the mail folder
// carry it. A report taken away stays in the file and can be put back; every change keeps the report as it was before.

export const PASS_USES_FILE = 'pass-uses.sqlite3';
export const PASS_USES_TABLES = ['uses', 'use_history'] as const;
const SCHEMA_VERSION = '1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS uses(
  id TEXT PRIMARY KEY,
  deleted INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL,
  start TEXT NOT NULL,
  end TEXT NOT NULL,
  number TEXT NOT NULL,
  name TEXT NOT NULL,
  affiliation TEXT NOT NULL,
  purpose TEXT NOT NULL,
  count INTEGER NOT NULL,
  client_token TEXT NOT NULL UNIQUE,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS uses_date ON uses(deleted, date, start);
CREATE TABLE IF NOT EXISTS use_history(id INTEGER PRIMARY KEY AUTOINCREMENT, use_id TEXT NOT NULL, at TEXT NOT NULL, actor_id TEXT NOT NULL, action TEXT NOT NULL, before_json TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS use_history_use ON use_history(use_id, id);
`;

export interface PassUseRow {
  id: string;
  deleted: boolean;
  input: PassUseInput;
  version: number;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

interface RawRow extends Omit<PassUseInput, 'group'> {
  id: string;
  deleted: number;
  affiliation: string;
  version: number;
  created_by: string;
  updated_at: string;
  updated_by: string;
}

const rowOf = (raw: RawRow): PassUseRow => ({
  id: raw.id,
  deleted: raw.deleted === 1,
  input: { date: raw.date, start: raw.start, end: raw.end, number: raw.number, name: raw.name, group: raw.affiliation, purpose: raw.purpose, count: raw.count },
  version: raw.version,
  createdBy: raw.created_by,
  updatedAt: raw.updated_at,
  updatedBy: raw.updated_by,
});

/** In the order of the table's columns. */
const valuesOf = (input: PassUseInput) => [input.date, input.start, input.end, input.number, input.name, input.group, input.purpose, input.count];
const sameUse = (a: PassUseInput, b: PassUseInput) => JSON.stringify(valuesOf(a)) === JSON.stringify(valuesOf(b));

export class PassUseStore {
  readonly db: DatabaseSync;

  constructor(root: string) {
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(path.join(root, PASS_USES_FILE));
    try {
      openWal(this.db, { busyTimeoutMs: 5000 });
      this.db.exec(SCHEMA);
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
      if (!version) this.db.prepare("INSERT INTO meta(key,value) VALUES('schema',?)").run(SCHEMA_VERSION);
      else if (version.value !== SCHEMA_VERSION) throw new Error('pass-uses schema version');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private one(where: 'id' | 'client_token', value: string): PassUseRow | null {
    const raw = this.db.prepare(`SELECT * FROM uses WHERE ${where}=?`).get(value) as unknown as RawRow | undefined;
    return raw ? rowOf(raw) : null;
  }

  isEmpty(): boolean {
    return this.db.prepare('SELECT 1 FROM uses LIMIT 1').get() === undefined;
  }

  /** The reports of a month (YYYY-MM), as the form lists them. */
  month(month: string): PassUseRow[] {
    return (this.db.prepare("SELECT * FROM uses WHERE deleted=0 AND date BETWEEN ? AND ? ORDER BY date, start, created_at, id").all(`${month}-01`, `${month}-31`) as unknown as RawRow[]).map(rowOf);
  }

  /** The reasons written lately, each once, the newest first. */
  purposes(limit: number): string[] {
    return (this.db.prepare('SELECT purpose FROM uses WHERE deleted=0 GROUP BY purpose ORDER BY max(created_at) DESC, purpose LIMIT ?').all(limit) as { purpose: string }[]).map((r) => r.purpose);
  }

  /** The same token again answers the report it made; with other words it is refused. */
  create(input: PassUseInput, actorId: string, now: string, token: string): PassUseRow {
    return this.tx(() => {
      const same = this.one('client_token', token);
      if (same) {
        if (!same.deleted && sameUse(same.input, input)) return same;
        throw new DomainError('conflict', 'この報告は、別の内容ですでに保存されています。一覧で確認し、変更は「編集」から行ってください。');
      }
      const id = `pu_${randomBytes(8).toString('hex')}`;
      this.db
        .prepare('INSERT INTO uses(id,date,start,end,number,name,affiliation,purpose,count,client_token,version,created_at,created_by,updated_at,updated_by) VALUES(?,?,?,?,?,?,?,?,?,?,1,?,?,?,?)')
        .run(id, ...valuesOf(input), token, now, actorId, now, actorId);
      return this.one('id', id)!;
    });
  }

  /**
   * Changes a report as it was at `version`: its words, or whether it is there. null: there is no such report;
   * 'conflict': someone changed it since.
   */
  private change(id: string, version: number, actorId: string, now: string, action: string, set: (before: PassUseRow) => { input: PassUseInput; deleted: boolean }): PassUseRow | 'conflict' | null {
    return this.tx(() => {
      const before = this.one('id', id);
      if (!before) return null;
      if (before.version !== version) return 'conflict';
      const { input, deleted } = set(before);
      if (deleted === before.deleted && sameUse(before.input, input)) return before;
      this.db
        .prepare('UPDATE uses SET date=?,start=?,end=?,number=?,name=?,affiliation=?,purpose=?,count=?,deleted=?,version=version+1,updated_at=?,updated_by=? WHERE id=?')
        .run(...valuesOf(input), deleted ? 1 : 0, now, actorId, id);
      this.db.prepare('INSERT INTO use_history(use_id,at,actor_id,action,before_json) VALUES(?,?,?,?,?)').run(id, now, actorId, action, JSON.stringify({ ...before.input, deleted: before.deleted }));
      return this.one('id', id)!;
    });
  }

  update(id: string, version: number, input: PassUseInput, actorId: string, now: string) {
    // One taken away since is a change too: its version has moved.
    return this.change(id, version, actorId, now, 'updated', ({ deleted }) => ({ input, deleted }));
  }

  setDeleted(id: string, version: number, deleted: boolean, actorId: string, now: string) {
    return this.change(id, version, actorId, now, deleted ? 'deleted' : 'restored', ({ input }) => ({ input, deleted }));
  }
}
