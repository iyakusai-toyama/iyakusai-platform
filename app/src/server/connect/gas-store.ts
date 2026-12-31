import type { BatchKind } from '../../shared/connect.js';
import type { GasMessage, GasMode } from '../../shared/gasConnect.js';
import type { ConnectStore } from './store.js';

// The connections and what they were asked to send (2027-01-01, gas.ts), in connect.sqlite3 beside the batches. Of a
// key only its hash is kept. The text of a request is kept while it waits for a person; once it is handed on, the
// batch has it, and a discarded one is gone.

export interface ConnectionRow {
  id: string;
  name: string;
  kind: BatchKind;
  account_id: string;
  owner_id: string;
  mode: GasMode;
  key_hash: string;
  created_at: string;
  /** When its people were last told that something waits. */
  noticed_at: string | null;
}

export type RequestState = 'waiting' | 'launching' | 'queued' | 'discarded';
export interface RequestRow {
  id: string;
  connection_id: string;
  external_id: string;
  created_at: string;
  /** Whom it is for, as it was asked: kept for the list. */
  recipient: string;
  /** Null once it was handed on or discarded. */
  message: string | null;
  /** Raised by each step. With the ID it names the batch, so one step never makes two. */
  version: number;
  state: RequestState;
  /** Who had it sent (or discarded); null: it went by itself. */
  decided_by: string | null;
  batch_id: string | null;
  reason: string | null;
  /** 結果不明, and a person said that they looked into it. */
  seen_at: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS gas_connections (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  account_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  noticed_at TEXT,
  deleted_at TEXT
);
CREATE TABLE IF NOT EXISTS gas_requests (
  id TEXT PRIMARY KEY,
  connection_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  recipient TEXT NOT NULL,
  message TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  state TEXT NOT NULL,
  decided_by TEXT,
  batch_id TEXT,
  reason TEXT,
  seen_at TEXT,
  UNIQUE(connection_id, external_id)
);
CREATE INDEX IF NOT EXISTS gas_requests_time ON gas_requests(connection_id, created_at);
CREATE INDEX IF NOT EXISTS gas_requests_state ON gas_requests(state, created_at);
CREATE INDEX IF NOT EXISTS gas_requests_batch ON gas_requests(batch_id);
`;

export class GasStore {
  constructor(private readonly store: ConnectStore) {
    this.store.db.exec(SCHEMA);
  }

  private get db() {
    return this.store.db;
  }

  // ---- connections

  connections(): ConnectionRow[] {
    return this.db.prepare('SELECT * FROM gas_connections WHERE deleted_at IS NULL ORDER BY created_at, rowid').all() as unknown as ConnectionRow[];
  }

  connection(id: string): ConnectionRow | null {
    return (this.db.prepare('SELECT * FROM gas_connections WHERE id=? AND deleted_at IS NULL').get(id) as unknown as ConnectionRow | undefined) ?? null;
  }

  /** Also of a deleted connection: what it asked for before still waits, or is being sent. */
  connectionOf(row: Pick<RequestRow, 'connection_id'>): ConnectionRow & { deleted_at: string | null } {
    return this.db.prepare('SELECT * FROM gas_connections WHERE id=?').get(row.connection_id) as unknown as ConnectionRow & { deleted_at: string | null };
  }

  addConnection(row: Omit<ConnectionRow, 'noticed_at'>): void {
    this.db.prepare('INSERT INTO gas_connections(id,name,kind,account_id,owner_id,mode,key_hash,created_at) VALUES(?,?,?,?,?,?,?,?)').run(row.id, row.name, row.kind, row.account_id, row.owner_id, row.mode, row.key_hash, row.created_at);
  }

  changeConnection(id: string, change: Partial<Pick<ConnectionRow, 'owner_id' | 'mode' | 'key_hash' | 'noticed_at'>> & { deleted_at?: string }): void {
    const fields = Object.entries(change) as [string, string | null][];
    this.db.prepare(`UPDATE gas_connections SET ${fields.map(([k]) => `${k}=?`).join(', ')} WHERE id=?`).run(...fields.map(([, v]) => v), id);
  }

  // ---- requests

  request(id: string): RequestRow | null {
    return (this.db.prepare('SELECT * FROM gas_requests WHERE id=?').get(id) as unknown as RequestRow | undefined) ?? null;
  }

  byExternal(connectionId: string, externalId: string): RequestRow | null {
    return (this.db.prepare('SELECT * FROM gas_requests WHERE connection_id=? AND external_id=?').get(connectionId, externalId) as unknown as RequestRow | undefined) ?? null;
  }

  inState(state: RequestState): RequestRow[] {
    return this.db.prepare('SELECT * FROM gas_requests WHERE state=? ORDER BY created_at, rowid').all(state) as unknown as RequestRow[];
  }

  /** Handed on, and not at its end yet. */
  sending(kind: BatchKind): RequestRow[] {
    const handed = this.db.prepare("SELECT r.* FROM batches b JOIN gas_requests r ON r.batch_id=b.id WHERE b.kind=? AND b.state IN ('sending','paused') AND r.state='queued'").all(kind) as unknown as RequestRow[];
    return [...handed, ...this.inState('launching')].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  /** Handed on, and nobody can tell whether it went out. */
  unknown(kind: BatchKind): (RequestRow & { subject: string; at: string; error: string | null })[] {
    return this.db.prepare("SELECT r.*, i.subject AS subject, b.updated_at AS at, i.error AS error FROM batch_items i JOIN batches b ON b.id=i.batch_id JOIN gas_requests r ON r.batch_id=b.id WHERE i.status='unknown' AND b.kind=? AND r.state='queued' AND r.seen_at IS NULL ORDER BY r.created_at, r.rowid").all(kind) as unknown as (RequestRow & { subject: string; at: string; error: string | null })[];
  }

  seen(id: string, version: number, at: string): boolean {
    return Number(this.db.prepare("UPDATE gas_requests SET seen_at=? WHERE id=? AND version=? AND state='queued' AND seen_at IS NULL AND batch_id IN (SELECT batch_id FROM batch_items WHERE status='unknown')").run(at, id, version).changes) === 1;
  }

  recent(connectionId: string, limit: number): RequestRow[] {
    return this.db.prepare('SELECT * FROM gas_requests WHERE connection_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(connectionId, limit) as unknown as RequestRow[];
  }

  /** How many of each connection need a person (they wait, or nobody can tell whether they went out), without reading them. */
  openCounts(): { connection_id: string; n: number }[] {
    const waiting = this.db.prepare("SELECT connection_id, count(*) AS n FROM gas_requests WHERE state='waiting' GROUP BY connection_id").all();
    const unknown = this.db.prepare("SELECT r.connection_id AS connection_id, count(*) AS n FROM batch_items i JOIN gas_requests r ON r.batch_id=i.batch_id WHERE i.status='unknown' AND r.state='queued' AND r.seen_at IS NULL GROUP BY r.connection_id").all();
    return ([...waiting, ...unknown] as { connection_id: string; n: number }[]).map((r) => ({ connection_id: r.connection_id, n: Number(r.n) }));
  }

  waitingOf(connectionId: string): number {
    return Number((this.db.prepare("SELECT count(*) AS n FROM gas_requests WHERE connection_id=? AND state='waiting'").get(connectionId) as { n: number }).n);
  }

  since(connectionId: string, at: string): number {
    return Number((this.db.prepare('SELECT count(*) AS n FROM gas_requests WHERE connection_id=? AND created_at>?').get(connectionId, at) as { n: number }).n);
  }

  add(row: Pick<RequestRow, 'id' | 'connection_id' | 'external_id' | 'created_at' | 'recipient' | 'state' | 'reason'>, message: GasMessage): void {
    this.db.prepare('INSERT INTO gas_requests(id,connection_id,external_id,created_at,recipient,message,state,reason) VALUES(?,?,?,?,?,?,?,?)').run(row.id, row.connection_id, row.external_id, row.created_at, row.recipient, JSON.stringify(message), row.state, row.reason);
  }

  /** A person's step with a waiting one, at the version they read. `message` null: as it is. */
  decide(id: string, version: number, state: 'launching' | 'discarded', by: string, message: GasMessage | null): boolean {
    const text = state === 'discarded' ? 'NULL' : message ? '?' : 'message';
    return Number(this.db.prepare(`UPDATE gas_requests SET state=?, decided_by=?, message=${text}, reason=NULL, batch_id=NULL, version=version+1 WHERE id=? AND version=? AND state='waiting'`).run(state, by, ...(state === 'launching' && message ? [JSON.stringify(message)] : []), id, version).changes) === 1;
  }

  /** The batch has it now. */
  queued(id: string, version: number, batchId: string): void {
    this.db.prepare("UPDATE gas_requests SET state='queued', batch_id=?, message=NULL WHERE id=? AND version=? AND state='launching'").run(batchId, id, version);
  }

  /** It did not go out: it waits for a person (again). `message` null: the one that is kept. */
  wait(id: string, version: number, reason: string, message: GasMessage | null): boolean {
    return Number(this.db.prepare(`UPDATE gas_requests SET state='waiting', reason=?, message=${message ? '?' : 'message'}, version=version+1 WHERE id=? AND version=? AND state IN ('launching','queued')`).run(reason, ...(message ? [JSON.stringify(message)] : []), id, version).changes) === 1;
  }

  wipe(): void {
    this.db.exec('DELETE FROM gas_requests; DELETE FROM gas_connections;');
  }
}
