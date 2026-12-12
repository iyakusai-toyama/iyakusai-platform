import type { DatabaseSync } from 'node:sqlite';
import { newId, type BooksStore } from '../store.js';

// The rows of 口座：明細から記帳 (stmt_imports, stmt_lines; schema.ts). The book's links (登録済み) are read through
// ledger/read.ts by the routes; this file reads and writes the statement's own rows only. Writes run inside the
// caller's BooksStore.tx.

export interface StatementImportRow {
  id: string;
  accountId: string;
  label: string;
  added: number;
  at: string;
  actorId: string;
  removedAt: string | null;
  removedBy: string | null;
}

export interface StatementLineRow {
  id: string;
  accountId: string;
  importId: string;
  line: number;
  date: string;
  direction: 'in' | 'out';
  description: string;
  amountYen: number;
  balanceYen: number | null;
  dupKey: string;
  lineKey: string;
  excludedAt: string | null;
  excludedBy: string | null;
  excludeNote: string;
  version: number;
  createdAt: string;
  removedAt: string | null;
}

export interface NewStatementLine {
  line: number;
  date: string;
  direction: 'in' | 'out';
  description: string;
  amountYen: number;
  balanceYen: number | null;
  dupKey: string;
  lineKey: string;
}

type Raw = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? null : String(v));

const importOf = (r: Raw): StatementImportRow => ({
  id: String(r.id),
  accountId: String(r.account_id),
  label: String(r.label),
  added: Number(r.added),
  at: String(r.at),
  actorId: String(r.actor_id),
  removedAt: str(r.removed_at),
  removedBy: str(r.removed_by),
});

const lineOf = (r: Raw): StatementLineRow => ({
  id: String(r.id),
  accountId: String(r.account_id),
  importId: String(r.import_id),
  line: Number(r.line),
  date: String(r.date),
  direction: String(r.direction) as StatementLineRow['direction'],
  description: String(r.description),
  amountYen: Number(r.amount_yen),
  balanceYen: r.balance_yen === null || r.balance_yen === undefined ? null : Number(r.balance_yen),
  dupKey: String(r.dup_key),
  lineKey: String(r.line_key),
  excludedAt: str(r.excluded_at),
  excludedBy: str(r.excluded_by),
  excludeNote: String(r.exclude_note ?? ''),
  version: Number(r.version),
  createdAt: String(r.created_at),
  removedAt: str(r.removed_at),
});

/**
 * The days in order, and within a day the imports in the order they were made, then the line in the file. A file that
 * lists the newest line first is turned the other way within each day by inBankOrder (below), so a day's last line is
 * always its latest (the balance at its end).
 */
const ORDER = 'ORDER BY l.date, i.at, l.import_id, l.line, l.id';

const signed = (r: Raw) => (String(r.direction) === 'in' ? 1 : -1) * Number(r.amount_yen);
const LIVE = 'l.removed_at IS NULL';
const CHUNK = 500;

export class StatementsStore {
  readonly db: DatabaseSync;

  constructor(readonly books: BooksStore) {
    this.db = books.db;
  }

  // ---- imports

  import(id: string): StatementImportRow | null {
    const r = this.db.prepare('SELECT * FROM stmt_imports WHERE id=?').get(id) as Raw | undefined;
    return r ? importOf(r) : null;
  }

  /** The latest imports, newest first (taken back ones too). */
  imports(limit: number): StatementImportRow[] {
    return (this.db.prepare('SELECT * FROM stmt_imports ORDER BY at DESC, id DESC LIMIT ?').all(limit) as Raw[]).map(importOf);
  }

  /** The time of each account's latest import (not taken back). */
  lastImportAt(): Map<string, string> {
    const rows = this.db.prepare('SELECT account_id, MAX(at) AS at FROM stmt_imports WHERE removed_at IS NULL GROUP BY account_id').all() as Raw[];
    return new Map(rows.map((r) => [String(r.account_id), String(r.at)]));
  }

  addImport(accountId: string, label: string, lines: NewStatementLine[], actor: string, now: string): string {
    const id = newId('sm');
    this.db.prepare('INSERT INTO stmt_imports(id,account_id,label,added,at,actor_id) VALUES(?,?,?,?,?,?)').run(id, accountId, label, lines.length, now, actor);
    const insert = this.db.prepare(
      'INSERT INTO stmt_lines(id,account_id,import_id,line,date,direction,description,amount_yen,balance_yen,dup_key,line_key,version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?)',
    );
    for (const l of lines) insert.run(newId('sl'), accountId, id, l.line, l.date, l.direction, l.description, l.amountYen, l.balanceYen, l.dupKey, l.lineKey, now);
    return id;
  }

  /** Marks an import and its lines as taken back (the routes check first that nothing was done with them). */
  removeImport(id: string, actor: string, now: string): void {
    this.db.prepare('UPDATE stmt_imports SET removed_at=?, removed_by=? WHERE id=? AND removed_at IS NULL').run(now, actor, id);
    this.db.prepare('UPDATE stmt_lines SET removed_at=?, version=version+1 WHERE import_id=? AND removed_at IS NULL').run(now, id);
  }

  // ---- lines

  line(id: string): StatementLineRow | null {
    const r = this.db.prepare('SELECT * FROM stmt_lines WHERE id=?').get(id) as Raw | undefined;
    return r ? lineOf(r) : null;
  }

  /**
   * The imports whose file lists the newest line first (2026-12-12). GMO's 入出金明細 comes both ways: the export of
   * 2026-08 was oldest first, that of 2026-12 newest first (both read from the real files, their order only). Told by
   * the days of the file's first and last lines; when they are one day, by which way the balances follow on (the line
   * after the first one adds its amount to the first one's balance: oldest first; the other way round: newest first).
   * Neither said (one line, or no balance): oldest first, as before.
   */
  private newestFirst(importIds: Iterable<string>): Set<string> {
    const out = new Set<string>();
    const rowsOf = this.db.prepare('SELECT line, date, direction, amount_yen, balance_yen FROM stmt_lines WHERE import_id=? ORDER BY line, id');
    for (const id of new Set(importIds)) {
      const rows = rowsOf.all(id) as Raw[];
      if (rows.length < 2) continue;
      const first = String(rows[0]!.date);
      const last = String(rows[rows.length - 1]!.date);
      if (first !== last) {
        if (first > last) out.add(id);
        continue;
      }
      const [a, b] = [rows[0]!, rows[1]!];
      if (a.balance_yen === null || a.balance_yen === undefined || b.balance_yen === null || b.balance_yen === undefined) continue;
      if (Number(b.balance_yen) === Number(a.balance_yen) + signed(b)) continue;
      if (Number(a.balance_yen) === Number(b.balance_yen) + signed(a)) out.add(id);
    }
    return out;
  }

  /** Rows in ORDER, with the lines of a newest-first import turned round within each of its days (oldest first). */
  private inBankOrder(rows: StatementLineRow[]): StatementLineRow[] {
    const flip = this.newestFirst(rows.map((r) => r.importId));
    if (flip.size === 0) return rows;
    const out: StatementLineRow[] = [];
    for (let i = 0; i < rows.length; ) {
      let j = i;
      while (j < rows.length && rows[j]!.date === rows[i]!.date && rows[j]!.importId === rows[i]!.importId) j += 1;
      const day = rows.slice(i, j);
      out.push(...(flip.has(rows[i]!.importId) ? day.reverse() : day));
      i = j;
    }
    return out;
  }

  /** An account's lines (not taken back), oldest first; with days, those between them. */
  linesOf(accountId: string, range: { from?: string; to?: string } = {}): StatementLineRow[] {
    const where = ['l.account_id=?', LIVE];
    const params: string[] = [accountId];
    if (range.from) {
      where.push('l.date>=?');
      params.push(range.from);
    }
    if (range.to) {
      where.push('l.date<=?');
      params.push(range.to);
    }
    const sql = `SELECT l.* FROM stmt_lines l LEFT JOIN stmt_imports i ON i.id=l.import_id WHERE ${where.join(' AND ')} ${ORDER}`;
    return this.inBankOrder((this.db.prepare(sql).all(...params) as Raw[]).map(lineOf));
  }

  /** Every line not taken back (the overview's counts). */
  liveLines(): StatementLineRow[] {
    return this.inBankOrder((this.db.prepare(`SELECT l.* FROM stmt_lines l LEFT JOIN stmt_imports i ON i.id=l.import_id WHERE ${LIVE} ${ORDER}`).all() as Raw[]).map(lineOf));
  }

  /** The lines of an import (not taken back). */
  linesOfImport(importId: string): StatementLineRow[] {
    return this.inBankOrder((this.db.prepare(`SELECT l.* FROM stmt_lines l LEFT JOIN stmt_imports i ON i.id=l.import_id WHERE l.import_id=? AND ${LIVE} ${ORDER}`).all(importId) as Raw[]).map(lineOf));
  }

  /** The keys of the account's lines (not taken back), by their key without the occurrence. */
  liveKeys(accountId: string, dupKeys: string[]): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    const unique = [...new Set(dupKeys)];
    for (let i = 0; i < unique.length; i += CHUNK) {
      const part = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(`SELECT dup_key, line_key FROM stmt_lines WHERE account_id=? AND removed_at IS NULL AND dup_key IN (${part.map(() => '?').join(',')})`)
        .all(accountId, ...part) as Raw[];
      for (const r of rows) {
        const keys = out.get(String(r.dup_key)) ?? new Set<string>();
        keys.add(String(r.line_key));
        out.set(String(r.dup_key), keys);
      }
    }
    return out;
  }

  /** The other accounts (not taken back) that have a line of each key: the first one found. */
  otherAccounts(accountId: string, lineKeys: string[]): Map<string, string> {
    const out = new Map<string, string>();
    const unique = [...new Set(lineKeys)];
    for (let i = 0; i < unique.length; i += CHUNK) {
      const part = unique.slice(i, i + CHUNK);
      const rows = this.db
        .prepare(`SELECT line_key, MIN(account_id) AS account_id FROM stmt_lines WHERE account_id<>? AND removed_at IS NULL AND line_key IN (${part.map(() => '?').join(',')}) GROUP BY line_key`)
        .all(accountId, ...part) as Raw[];
      for (const r of rows) out.set(String(r.line_key), String(r.account_id));
    }
    return out;
  }

  /** Earlier lines (not taken back) of the same 摘要 and way, newest first: where 前例 are looked for. */
  sameDescription(description: string, direction: 'in' | 'out', exceptId: string, limit: number): StatementLineRow[] {
    return (
      this.db
        .prepare('SELECT * FROM stmt_lines WHERE description=? AND direction=? AND id<>? AND removed_at IS NULL ORDER BY date DESC, created_at DESC, line DESC LIMIT ?')
        .all(description, direction, exceptId, limit) as Raw[]
    ).map(lineOf);
  }

  /** A line's tie to the book changed (registered, matched, marked, untied): its version moves, as a screen's check. */
  touch(id: string): void {
    this.db.prepare('UPDATE stmt_lines SET version=version+1 WHERE id=?').run(id);
  }

  setExcluded(id: string, note: string, actor: string, now: string): void {
    this.db.prepare('UPDATE stmt_lines SET excluded_at=?, excluded_by=?, exclude_note=?, version=version+1 WHERE id=?').run(now, actor, note, id);
  }

  clearExcluded(id: string): void {
    this.db.prepare("UPDATE stmt_lines SET excluded_at=NULL, excluded_by=NULL, exclude_note='', version=version+1 WHERE id=?").run(id);
  }
}
