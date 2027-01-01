import type { GasEventDetail, GasEventKind, GasEventState } from '../../shared/gasEvents.js';
import type { ConnectStore } from './store.js';

// Whom the app tells of mail and official LINE messages, and what is still to be told (2027-01-01, events.ts), in
// connect.sqlite3. Of an event only what it is about is kept: its text is read from the mailbox when it is told. The
// key of a listener is kept as it is, since the app signs with it.

export interface ListenerRow {
  id: string;
  name: string;
  url: string;
  secret: string;
  owner_id: string;
  events_json: string;
  mailbox_id: string | null;
  detail: GasEventDetail;
  created_at: string;
  /** Nothing from before this is told. */
  from_at: string;
  /** The mailbox and the official LINE were looked through until then. */
  scanned_at: string;
  /** 1: the program at this address showed that it holds this key; nothing is told before that. */
  proven: number;
  /** After a try that did not get through, nothing is tried before this. */
  hold_until: string | null;
  trouble: string | null;
  trouble_at: string | null;
  /** When the person in charge was last told of the trouble. */
  noticed_at: string | null;
  /** When others were told that it stopped; null while it goes. */
  stopped_at: string | null;
}

export interface EventRow {
  id: string;
  listener_id: string;
  kind: GasEventKind;
  /** The message in the mailbox or in the official LINE's store. */
  ref: string;
  at: string;
  title: string;
  state: GasEventState;
  tries: number;
  next_at: string;
  reason: string | null;
  done_at: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS event_listeners (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  events_json TEXT NOT NULL,
  mailbox_id TEXT,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL,
  from_at TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  proven INTEGER NOT NULL DEFAULT 0,
  hold_until TEXT,
  trouble TEXT,
  trouble_at TEXT,
  noticed_at TEXT,
  stopped_at TEXT
);
CREATE TABLE IF NOT EXISTS listener_events (
  id TEXT PRIMARY KEY,
  listener_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  at TEXT NOT NULL,
  title TEXT NOT NULL,
  state TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  reason TEXT,
  done_at TEXT,
  UNIQUE(listener_id, kind, ref)
);
CREATE INDEX IF NOT EXISTS listener_events_state ON listener_events(listener_id, state, next_at);
`;

export type ListenerChange = Partial<Omit<ListenerRow, 'id' | 'created_at'>>;

export class EventStore {
  constructor(private readonly store: ConnectStore) {
    this.store.db.exec(SCHEMA);
  }

  private get db() {
    return this.store.db;
  }

  listeners(): ListenerRow[] {
    return this.db.prepare('SELECT * FROM event_listeners ORDER BY created_at, rowid').all() as unknown as ListenerRow[];
  }

  listener(id: string): ListenerRow | null {
    return (this.db.prepare('SELECT * FROM event_listeners WHERE id=?').get(id) as unknown as ListenerRow | undefined) ?? null;
  }

  addListener(row: Omit<ListenerRow, 'proven' | 'hold_until' | 'trouble' | 'trouble_at' | 'noticed_at' | 'stopped_at'>): void {
    const fields = Object.entries(row);
    this.db.prepare(`INSERT INTO event_listeners(${fields.map(([k]) => k).join(',')}) VALUES(${fields.map(() => '?').join(',')})`).run(...fields.map(([, v]) => v));
  }

  changeListener(id: string, change: ListenerChange): void {
    const fields = Object.entries(change);
    this.db.prepare(`UPDATE event_listeners SET ${fields.map(([k]) => `${k}=?`).join(', ')} WHERE id=?`).run(...fields.map(([, v]) => v), id);
  }

  /** With what was still to be told. */
  removeListener(id: string): void {
    this.store.tx(() => {
      this.db.prepare('DELETE FROM listener_events WHERE listener_id=?').run(id);
      this.db.prepare('DELETE FROM event_listeners WHERE id=?').run(id);
    });
  }

  /** Whether this one was found before. */
  known(listenerId: string, kind: GasEventKind, ref: string): boolean {
    return this.db.prepare('SELECT 1 FROM listener_events WHERE listener_id=? AND kind=? AND ref=?').get(listenerId, kind, ref) !== undefined;
  }

  /** What was found since the last look, once each. */
  found(listenerId: string, scannedAt: string, events: readonly Pick<EventRow, 'id' | 'kind' | 'ref' | 'at' | 'title'>[]): void {
    this.store.tx(() => {
      const add = this.db.prepare("INSERT OR IGNORE INTO listener_events(id,listener_id,kind,ref,at,title,state,next_at) VALUES(?,?,?,?,?,?,'waiting',?)");
      for (const e of events) add.run(e.id, listenerId, e.kind, e.ref, e.at, e.title, scannedAt);
      this.db.prepare('UPDATE event_listeners SET scanned_at=? WHERE id=?').run(scannedAt, listenerId);
    });
  }

  /** Of these kinds, the oldest first; one that did not get through twice lets the others go before it. */
  due(listenerId: string, kinds: readonly GasEventKind[], now: string): EventRow | null {
    return (this.db.prepare(`SELECT * FROM listener_events WHERE listener_id=? AND state='waiting' AND next_at<=? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY tries>1, rowid LIMIT 1`).get(listenerId, now, ...kinds) as unknown as EventRow | undefined) ?? null;
  }

  nextDue(listenerId: string, kinds: readonly GasEventKind[]): string | null {
    return (this.db.prepare(`SELECT min(next_at) AS at FROM listener_events WHERE listener_id=? AND state='waiting' AND kind IN (${kinds.map(() => '?').join(',')})`).get(listenerId, ...kinds) as { at: string | null }).at;
  }

  settle(id: string, change: Partial<Pick<EventRow, 'title' | 'state' | 'tries' | 'next_at' | 'reason' | 'done_at'>>): void {
    const fields = Object.entries(change);
    this.db.prepare(`UPDATE listener_events SET ${fields.map(([k]) => `${k}=?`).join(', ')} WHERE id=? AND state='waiting'`).run(...fields.map(([, v]) => v), id);
  }

  /** The tries begin anew: the address, the key or the program was put right. */
  again(listenerId: string, states: readonly GasEventState[], now: string): number {
    return Number(this.db.prepare(`UPDATE listener_events SET state='waiting', tries=0, next_at=?, reason=NULL, done_at=NULL WHERE listener_id=? AND state IN (${states.map(() => '?').join(',')})`).run(now, listenerId, ...states).changes);
  }

  drop(listenerId: string, now: string): void {
    this.db.prepare("UPDATE listener_events SET state='dropped', done_at=? WHERE listener_id=? AND state='failed'").run(now, listenerId);
  }

  count(listenerId: string, state: GasEventState): number {
    return Number((this.db.prepare('SELECT count(*) AS n FROM listener_events WHERE listener_id=? AND state=?').get(listenerId, state) as { n: number }).n);
  }

  latest(listenerId: string, states: readonly GasEventState[], limit: number): EventRow[] {
    return this.db.prepare(`SELECT * FROM listener_events WHERE listener_id=? AND state IN (${states.map(() => '?').join(',')}) ORDER BY rowid DESC LIMIT ?`).all(listenerId, ...states, limit) as unknown as EventRow[];
  }

  forget(listenerId: string, before: string): void {
    this.db.prepare("DELETE FROM listener_events WHERE listener_id=? AND state IN ('sent','dropped') AND done_at<?").run(listenerId, before);
  }

  wipe(): void {
    this.db.exec('DELETE FROM listener_events; DELETE FROM event_listeners;');
  }
}
