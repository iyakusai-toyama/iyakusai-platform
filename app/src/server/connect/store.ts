import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { emptyCounts, type BatchAction, type BatchCounts, type BatchItemStatus, type BatchKind, type BatchSkipped, type BatchState } from '../../shared/connect.js';
import type { LinePublicDays } from '../../shared/line.js';
import { openWal } from '../sqlite-wal.js';

// Batches (差し込み送信, 2026-12-31, batches.ts): one SQLite file beside mail.sqlite3, apart from it so that the
// mailbox's own file and the official LINE's are not changed. Every message is written when the batch is made and kept
// as it was confirmed; of the table only the columns the texts use are kept. A person's steps carry the batch's
// version; the progress of its messages does not raise it, so a pause pressed while they go out is no conflict.

export const CONNECT_DB_FILE = 'connect.sqlite3';
const SCHEMA_VERSION = '1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS batches(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  box_id TEXT NOT NULL,
  approval INTEGER NOT NULL,
  source TEXT NOT NULL,
  columns_json TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  options_json TEXT NOT NULL,
  skipped_json TEXT NOT NULL,
  note TEXT NOT NULL,
  comment TEXT,
  decided_by TEXT,
  submit_token TEXT NOT NULL UNIQUE,
  reason TEXT,
  next_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS batches_state ON batches(kind, state);
CREATE INDEX IF NOT EXISTS batches_author ON batches(author_id, kind, updated_at);
CREATE TABLE IF NOT EXISTS batch_items(
  batch_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  line INTEGER NOT NULL,
  title TEXT NOT NULL,
  recipient_json TEXT NOT NULL,
  cells_json TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL,
  error TEXT,
  ref TEXT,
  at TEXT,
  PRIMARY KEY(batch_id, idx)
);
CREATE INDEX IF NOT EXISTS batch_items_status ON batch_items(batch_id, status, idx);
CREATE TABLE IF NOT EXISTS batch_files(
  batch_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  content BLOB,
  PRIMARY KEY(batch_id, idx)
);
CREATE TABLE IF NOT EXISTS batch_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id TEXT NOT NULL,
  at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS batch_history_batch ON batch_history(batch_id, id);
`;

/** The history's actor for a step the app took by itself. */
export const APP_ACTOR = '';

/** The submit tokens of the connections' requests (gas.ts, isGasToken). */
const GAS_TOKENS = `gr_${'[0-9a-f]'.repeat(32)}_[0-9]*`;

/** What goes with every message of a batch; `mail` or `line` by its kind. */
export interface BatchOptions {
  mail?: { cc: string[]; bcc: string[]; replyTo: string | null; replyDue: string | null; automated?: true };
  line?: { imageIds: string[]; fileIds: string[]; publicDays: LinePublicDays; until: string | null };
}

export interface BatchRow {
  id: string;
  kind: BatchKind;
  state: BatchState;
  version: number;
  author_id: string;
  /** The mailbox, or the official LINE account. */
  box_id: string;
  /** 1: it needed a reviewer's approval. */
  approval: number;
  source: string;
  columns_json: string;
  subject: string;
  body: string;
  options_json: string;
  skipped_json: string;
  note: string;
  comment: string | null;
  decided_by: string | null;
  submit_token: string;
  reason: string | null;
  next_at: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface BatchItemRow {
  batch_id: string;
  idx: number;
  line: number;
  title: string;
  /** Mail: the addresses as typed (string[]). LINE: the conversation's ID in a list of one. */
  recipient_json: string;
  cells_json: string;
  subject: string;
  body: string;
  /** Names this one message to the mail server's record or to LINE: with it, it is never sent twice. */
  token: string;
  status: BatchItemStatus;
  error: string | null;
  ref: string | null;
  at: string | null;
}

export interface BatchFileRow {
  idx: number;
  filename: string;
  content_type: string;
  size: number;
}

export type NewItem = Omit<BatchItemRow, 'batch_id' | 'status' | 'error' | 'ref' | 'at'>;
export type NewFile = Omit<BatchFileRow, 'idx'> & { content: Buffer | Uint8Array };
export interface NewHistory {
  actorId: string;
  action: BatchAction;
  detail?: string | null;
}

export interface BatchContent {
  source: string;
  columns: string[];
  subject: string;
  body: string;
  options: BatchOptions;
  skipped: BatchSkipped[];
  note: string;
  submitToken: string;
}

type Change = Partial<Pick<BatchRow, 'state' | 'comment' | 'decided_by' | 'reason' | 'next_at' | 'finished_at'>>;

const COUNTS = 'SELECT status, count(*) AS n FROM batch_items WHERE batch_id=? GROUP BY status';

export class ConnectStore {
  readonly db: DatabaseSync;

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(path.join(root, CONNECT_DB_FILE));
    try {
      openWal(this.db, { busyTimeoutMs: 5000 });
      this.db.exec(SCHEMA);
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
      if (!version) this.db.prepare("INSERT INTO meta(key,value) VALUES('schema',?)").run(SCHEMA_VERSION);
      else if (version.value !== SCHEMA_VERSION) throw new Error('connect schema version');
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }

  tx<T>(fn: () => T): T {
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

  // ---- reading

  batch(id: string): BatchRow | null {
    return (this.db.prepare('SELECT * FROM batches WHERE id=?').get(id) as unknown as BatchRow | undefined) ?? null;
  }

  byToken(submitToken: string): BatchRow | null {
    return (this.db.prepare('SELECT * FROM batches WHERE submit_token=?').get(submitToken) as unknown as BatchRow | undefined) ?? null;
  }

  /** The token of the form (or the connection's request) that made the batch of this message. */
  submitTokenOf(itemToken: string): string | null {
    return (this.db.prepare('SELECT b.submit_token AS t FROM batch_items i JOIN batches b ON b.id=i.batch_id WHERE i.token=?').get(itemToken) as { t: string } | undefined)?.t ?? null;
  }

  counts(id: string): BatchCounts {
    const out = emptyCounts();
    for (const r of this.db.prepare(COUNTS).all(id) as { status: BatchItemStatus; n: number }[]) out[r.status] = Number(r.n);
    return out;
  }

  items(id: string): BatchItemRow[] {
    return this.db.prepare('SELECT * FROM batch_items WHERE batch_id=? ORDER BY idx').all(id) as unknown as BatchItemRow[];
  }

  item(id: string, idx: number): BatchItemRow | null {
    return (this.db.prepare('SELECT * FROM batch_items WHERE batch_id=? AND idx=?').get(id, idx) as unknown as BatchItemRow | undefined) ?? null;
  }

  files(id: string): BatchFileRow[] {
    return this.db.prepare('SELECT idx, filename, content_type, size FROM batch_files WHERE batch_id=? ORDER BY idx').all(id) as unknown as BatchFileRow[];
  }

  /** The files with their contents; none once they were deleted (every message went out, or it was withdrawn). */
  fileContents(id: string): (BatchFileRow & { content: Buffer })[] {
    const rows = this.db.prepare('SELECT idx, filename, content_type, size, content FROM batch_files WHERE batch_id=? AND content IS NOT NULL ORDER BY idx').all(id) as unknown as (BatchFileRow & { content: Uint8Array })[];
    return rows.map((r) => ({ ...r, content: Buffer.from(r.content) }));
  }

  history(id: string): { at: string; actor_id: string; action: BatchAction; detail: string | null }[] {
    return this.db.prepare('SELECT at, actor_id, action, detail FROM batch_history WHERE batch_id=? ORDER BY id').all(id) as { at: string; actor_id: string; action: BatchAction; detail: string | null }[];
  }

  /** Batches in these states, the oldest first. */
  inStates(kind: BatchKind, states: readonly BatchState[]): BatchRow[] {
    return this.db.prepare(`SELECT * FROM batches WHERE kind=? AND state IN (${states.map(() => '?').join(',')}) ORDER BY created_at, id`).all(kind, ...states) as unknown as BatchRow[];
  }

  /** This person's batches in these states (theirs, or approved by them), the last changed first. */
  /** Without the one-message batches of the connections (gas.ts), except while they wait for an approval. */
  ofPerson(kind: BatchKind, userId: string, states: readonly BatchState[], limit: number): BatchRow[] {
    return this.db
      .prepare(`SELECT * FROM batches WHERE kind=? AND (author_id=? OR decided_by=?) AND state IN (${states.map(() => '?').join(',')}) AND (state='pending' OR submit_token NOT GLOB ?) ORDER BY updated_at DESC, id LIMIT ?`)
      .all(kind, userId, userId, ...states, GAS_TOKENS, limit) as unknown as BatchRow[];
  }

  // ---- a person's steps

  private putContent(id: string, items: readonly NewItem[], files: readonly NewFile[]): void {
    const item = this.db.prepare("INSERT INTO batch_items(batch_id,idx,line,title,recipient_json,cells_json,subject,body,token,status) VALUES(?,?,?,?,?,?,?,?,?,'waiting')");
    for (const i of items) item.run(id, i.idx, i.line, i.title, i.recipient_json, i.cells_json, i.subject, i.body, i.token);
    const file = this.db.prepare('INSERT INTO batch_files(batch_id,idx,filename,content_type,size,content) VALUES(?,?,?,?,?,?)');
    files.forEach((f, idx) => file.run(id, idx, f.filename, f.content_type, f.size, f.content));
  }

  private log(id: string, at: string, history: readonly NewHistory[]): void {
    const add = this.db.prepare('INSERT INTO batch_history(batch_id,at,actor_id,action,detail) VALUES(?,?,?,?,?)');
    for (const h of history) add.run(id, at, h.actorId, h.action, h.detail ?? null);
  }

  insert(row: { id: string; kind: BatchKind; state: BatchState; authorId: string; boxId: string; approval: boolean }, content: BatchContent, items: readonly NewItem[], files: readonly NewFile[], history: readonly NewHistory[], now: string): void {
    this.tx(() => {
      this.db
        .prepare(
          'INSERT INTO batches(id,kind,state,version,author_id,box_id,approval,source,columns_json,subject,body,options_json,skipped_json,note,submit_token,created_at,updated_at) VALUES(?,?,?,1,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(row.id, row.kind, row.state, row.authorId, row.boxId, row.approval ? 1 : 0, content.source, JSON.stringify(content.columns), content.subject, content.body, JSON.stringify(content.options), JSON.stringify(content.skipped), content.note, content.submitToken, now, now);
      this.putContent(row.id, items, files);
      this.log(row.id, now, history);
    });
  }

  /** The author's new version of a returned batch: its messages and files are written anew. False: changed meanwhile. */
  replace(id: string, version: number, next: { state: BatchState; boxId: string; approval: boolean }, content: BatchContent, items: readonly NewItem[], files: readonly NewFile[], history: readonly NewHistory[], now: string): boolean {
    return this.tx(() => {
      const done = this.db
        .prepare(
          "UPDATE batches SET state=?, box_id=?, approval=?, version=version+1, source=?, columns_json=?, subject=?, body=?, options_json=?, skipped_json=?, note=?, submit_token=?, comment=NULL, decided_by=NULL, reason=NULL, next_at=NULL, updated_at=? WHERE id=? AND version=? AND state='returned'",
        )
        .run(next.state, next.boxId, next.approval ? 1 : 0, content.source, JSON.stringify(content.columns), content.subject, content.body, JSON.stringify(content.options), JSON.stringify(content.skipped), content.note, content.submitToken, now, id, version).changes;
      if (Number(done) === 0) return false;
      this.db.prepare('DELETE FROM batch_items WHERE batch_id=?').run(id);
      this.db.prepare('DELETE FROM batch_files WHERE batch_id=?').run(id);
      this.putContent(id, items, files);
      this.log(id, now, history);
      return true;
    });
  }

  /**
   * One step of the batch: to be taken only from these states and, when a person took it, at the version they read.
   * `items`: statuses that change with it (from → to). `dropFiles`: the contents of the files are deleted.
   * `also`: written after those, and kept or undone together with them.
   */
  change(id: string, version: number | null, from: readonly BatchState[], change: Change, history: readonly NewHistory[], now: string, more: { items?: [BatchItemStatus, BatchItemStatus][]; dropFiles?: boolean; also?: () => void } = {}): boolean {
    return this.tx(() => {
      const fields = Object.entries(change) as [keyof Change, string | null][];
      const set = [...fields.map(([k]) => `${k}=?`), 'version=version+1', 'updated_at=?'].join(', ');
      const done = this.db
        .prepare(`UPDATE batches SET ${set} WHERE id=? AND state IN (${from.map(() => '?').join(',')})${version === null ? '' : ' AND version=?'}`)
        .run(...fields.map(([, v]) => v), now, id, ...from, ...(version === null ? [] : [version])).changes;
      if (Number(done) === 0) return false;
      for (const [a, b] of more.items ?? []) this.db.prepare('UPDATE batch_items SET status=?, error=NULL, at=NULL WHERE batch_id=? AND status=?').run(b, id, a);
      if (more.dropFiles) this.db.prepare('UPDATE batch_files SET content=NULL WHERE batch_id=?').run(id);
      more.also?.();
      this.log(id, now, history);
      return true;
    });
  }

  // ---- the progress of its messages (batches.ts's lanes)

  /**
   * The next message of a batch that is being sent, now marked as handed over; null: none is left, or it was stopped.
   * `last`: the ones refused for now, taken after all the others and in this order.
   */
  take(id: string, last: readonly number[] = []): BatchItemRow | null {
    return this.tx(() => {
      const next = this.db
        .prepare("SELECT i.idx FROM batch_items i JOIN batches b ON b.id=i.batch_id LEFT JOIN json_each(?) l ON l.value=i.idx WHERE i.batch_id=? AND i.status='waiting' AND b.state='sending' ORDER BY l.key, i.idx LIMIT 1")
        .get(JSON.stringify(last), id) as { idx: number } | undefined;
      if (!next) return null;
      this.db.prepare("UPDATE batch_items SET status='sending', error=NULL WHERE batch_id=? AND idx=?").run(id, next.idx);
      return this.item(id, next.idx);
    });
  }

  settle(id: string, idx: number, status: BatchItemStatus, now: string, more: { error?: string | null; ref?: string | null } = {}): void {
    // Not sent after all, and the rest was stopped meanwhile: it is one of the rest.
    const to = status === 'waiting' && this.batch(id)?.state === 'stopped' ? 'canceled' : status;
    this.db.prepare('UPDATE batch_items SET status=?, error=?, ref=?, at=? WHERE batch_id=? AND idx=?').run(to, more.error ?? null, more.ref ?? null, to === 'sent' ? now : null, id, idx);
  }

  /** Why it waits and until when (the mail server refused for now), or null: it goes on. The version stays. */
  setWait(id: string, reason: string | null, nextAt: string | null): void {
    this.db.prepare("UPDATE batches SET reason=?, next_at=? WHERE id=? AND state='sending'").run(reason, nextAt, id);
  }

  /** Messages that were being handed over when the app stopped. */
  cutOff(kind: BatchKind): BatchItemRow[] {
    return this.db.prepare("SELECT i.* FROM batch_items i JOIN batches b ON b.id=i.batch_id WHERE b.kind=? AND i.status='sending' ORDER BY i.batch_id, i.idx").all(kind) as unknown as BatchItemRow[];
  }

  /** Everything (the demo's reset). */
  wipe(): void {
    this.tx(() => {
      for (const t of ['batch_history', 'batch_files', 'batch_items', 'batches']) this.db.exec(`DELETE FROM ${t}`);
    });
  }
}

/** Opens the batches beside mail.sqlite3; a file that cannot be opened turns off the batches only. */
export function openConnectStore(root: string): ConnectStore | null {
  try {
    return new ConnectStore(root);
  } catch {
    console.error('差し込み送信の保存ファイル（connect.sqlite3）を開けないか、形式が正しくないため、シートの読み込みと差し込み送信だけを止めました。ファイルは変更していません。ほかの機能は動きます。');
    return null;
  }
}
