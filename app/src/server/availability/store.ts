import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AvailabilityAudience, AvailabilityDetail } from '../../shared/availability.js';
import { openWal } from '../sqlite-wal.js';
import type { BusyPeriod, PhoneBusy } from './phone.js';

// Free/busy connections (2026-11-20): one SQLite file (availability.sqlite3) next to mail.sqlite3, so the backups of
// the mail folder carry it. It keeps each member's own choices only: which Google calendar, who may see it, how
// coarse. The busy periods themselves are never written here (the service keeps them in memory), so a backup holds
// no one's schedule. One calendar belongs to one member: the calendar's ID is unique.

export const AVAILABILITY_FILE = 'availability.sqlite3';
const SCHEMA_VERSION = '1';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS connections(
  user_id TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL UNIQUE,
  audience_json TEXT NOT NULL,
  detail TEXT NOT NULL,
  connected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS challenges(
  user_id TEXT PRIMARY KEY,
  calendar_id TEXT NOT NULL,
  slot_start TEXT NOT NULL,
  slot_end TEXT NOT NULL,
  audience_json TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS phones(
  user_id TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  key_issued_at TEXT NOT NULL,
  audience_json TEXT NOT NULL,
  detail TEXT NOT NULL,
  connected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  received_at TEXT
);
`;

/**
 * The busy periods iPhones sent (2026-12-28), in a file of their own: a phone sends once a day, so unlike Google's they
 * must outlive a restart. Only start and end times are in it. The backup (ops/backup.ts) does not copy this file; after
 * a restore each member's next request fills it again.
 */
export const AVAILABILITY_PHONE_FILE = 'availability-iphone.sqlite3';
const PHONE_SCHEMA = `
CREATE TABLE IF NOT EXISTS phone_busy(
  user_id TEXT PRIMARY KEY,
  received_at TEXT NOT NULL,
  from_date TEXT NOT NULL,
  to_date TEXT NOT NULL,
  busy_json TEXT NOT NULL
);
`;

export interface ConnectionRow {
  userId: string;
  calendarId: string;
  audience: AvailabilityAudience;
  detail: AvailabilityDetail;
  connectedAt: string;
  updatedAt: string;
}

/** A pending check that the calendar is the member's: an event the member puts in [slotStart, slotEnd). */
export interface ChallengeRow {
  userId: string;
  calendarId: string;
  slotStart: string;
  slotEnd: string;
  audience: AvailabilityAudience;
  detail: AvailabilityDetail;
  createdAt: string;
}

/** A member's iPhone: its key's hash (never the key) and the member's choices. */
export interface PhoneRow {
  userId: string;
  keyIssuedAt: string;
  audience: AvailabilityAudience;
  detail: AvailabilityDetail;
  connectedAt: string;
  updatedAt: string;
  receivedAt: string | null;
}

interface RawPhone {
  user_id: string;
  key_issued_at: string;
  audience_json: string;
  detail: string;
  connected_at: string;
  updated_at: string;
  received_at: string | null;
}

interface RawConnection {
  user_id: string;
  calendar_id: string;
  audience_json: string;
  detail: string;
  connected_at: string;
  updated_at: string;
}

interface RawChallenge {
  user_id: string;
  calendar_id: string;
  slot_start: string;
  slot_end: string;
  audience_json: string;
  detail: string;
  created_at: string;
}

const audienceOf = (json: string): AvailabilityAudience => {
  const o = JSON.parse(json) as Partial<AvailabilityAudience>;
  return { everyone: o.everyone === true, departments: Array.isArray(o.departments) ? o.departments.filter((d) => typeof d === 'string') : [], people: Array.isArray(o.people) ? o.people.filter((p) => typeof p === 'string') : [] };
};
const detailOf = (value: string): AvailabilityDetail => (value === 'blocks' ? 'blocks' : 'parts');

const connection = (r: RawConnection): ConnectionRow => ({ userId: r.user_id, calendarId: r.calendar_id, audience: audienceOf(r.audience_json), detail: detailOf(r.detail), connectedAt: r.connected_at, updatedAt: r.updated_at });
const challenge = (r: RawChallenge): ChallengeRow => ({ userId: r.user_id, calendarId: r.calendar_id, slotStart: r.slot_start, slotEnd: r.slot_end, audience: audienceOf(r.audience_json), detail: detailOf(r.detail), createdAt: r.created_at });

const phone = (r: RawPhone): PhoneRow => ({ userId: r.user_id, keyIssuedAt: r.key_issued_at, audience: audienceOf(r.audience_json), detail: detailOf(r.detail), connectedAt: r.connected_at, updatedAt: r.updated_at, receivedAt: r.received_at });

export class AvailabilityStore {
  readonly db: DatabaseSync;
  private readonly phoneDb: DatabaseSync;

  constructor(readonly root: string) {
    mkdirSync(root, { recursive: true });
    this.db = new DatabaseSync(path.join(root, AVAILABILITY_FILE));
    try {
      openWal(this.db, { busyTimeoutMs: 5000 });
      this.db.exec(SCHEMA);
      const version = this.db.prepare("SELECT value FROM meta WHERE key='schema'").get() as { value: string } | undefined;
      if (!version) this.db.prepare("INSERT INTO meta(key,value) VALUES('schema',?)").run(SCHEMA_VERSION);
      else if (version.value !== SCHEMA_VERSION) throw new Error('availability schema version');
    } catch (err) {
      this.db.close();
      throw err;
    }
    let phoneDb: DatabaseSync | null = null;
    try {
      phoneDb = new DatabaseSync(path.join(root, AVAILABILITY_PHONE_FILE));
      openWal(phoneDb, { busyTimeoutMs: 5000 });
      // Deleted times are overwritten in the file, not only unlinked.
      phoneDb.exec('PRAGMA secure_delete=ON');
      phoneDb.exec(PHONE_SCHEMA);
    } catch (err) {
      phoneDb?.close();
      this.db.close();
      throw err;
    }
    this.phoneDb = phoneDb;
  }

  close(): void {
    this.phoneDb.close();
    this.db.close();
  }

  connection(userId: string): ConnectionRow | null {
    const r = this.db.prepare('SELECT * FROM connections WHERE user_id=?').get(userId) as RawConnection | undefined;
    return r ? connection(r) : null;
  }

  connections(): ConnectionRow[] {
    return (this.db.prepare('SELECT * FROM connections ORDER BY connected_at, user_id').all() as unknown as RawConnection[]).map(connection);
  }

  /** The member who has connected this calendar, or null. */
  ownerOfCalendar(calendarId: string): string | null {
    const r = this.db.prepare('SELECT user_id FROM connections WHERE calendar_id=?').get(calendarId) as { user_id: string } | undefined;
    return r?.user_id ?? null;
  }

  challenge(userId: string): ChallengeRow | null {
    const r = this.db.prepare('SELECT * FROM challenges WHERE user_id=?').get(userId) as RawChallenge | undefined;
    return r ? challenge(r) : null;
  }

  putChallenge(row: ChallengeRow): void {
    this.db
      .prepare('INSERT INTO challenges(user_id,calendar_id,slot_start,slot_end,audience_json,detail,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET calendar_id=excluded.calendar_id, slot_start=excluded.slot_start, slot_end=excluded.slot_end, audience_json=excluded.audience_json, detail=excluded.detail, created_at=excluded.created_at')
      .run(row.userId, row.calendarId, row.slotStart, row.slotEnd, JSON.stringify(row.audience), row.detail, row.createdAt);
  }

  removeChallenge(userId: string): void {
    this.db.prepare('DELETE FROM challenges WHERE user_id=?').run(userId);
  }

  /**
   * Connects the calendar the challenge named and drops the challenge, in one transaction. 'taken': another member
   * connected the same calendar first (nothing changes).
   */
  connect(ch: ChallengeRow, now: string): ConnectionRow | 'taken' {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = this.ownerOfCalendar(ch.calendarId);
      if (owner !== null && owner !== ch.userId) {
        this.db.exec('ROLLBACK');
        return 'taken';
      }
      const before = this.connection(ch.userId);
      this.db.prepare('DELETE FROM connections WHERE user_id=?').run(ch.userId);
      this.db
        .prepare('INSERT INTO connections(user_id,calendar_id,audience_json,detail,connected_at,updated_at) VALUES(?,?,?,?,?,?)')
        .run(ch.userId, ch.calendarId, JSON.stringify(ch.audience), ch.detail, before && before.calendarId === ch.calendarId ? before.connectedAt : now, now);
      this.db.prepare('DELETE FROM challenges WHERE user_id=?').run(ch.userId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.connection(ch.userId)!;
  }

  /** Changes who may see and how coarse; null when the member has no connection. */
  updateSettings(userId: string, audience: AvailabilityAudience, detail: AvailabilityDetail, now: string): ConnectionRow | null {
    const res = this.db.prepare('UPDATE connections SET audience_json=?, detail=?, updated_at=? WHERE user_id=?').run(JSON.stringify(audience), detail, now, userId);
    return Number(res.changes) > 0 ? this.connection(userId) : null;
  }

  phone(userId: string): PhoneRow | null {
    const r = this.db.prepare('SELECT * FROM phones WHERE user_id=?').get(userId) as RawPhone | undefined;
    return r ? phone(r) : null;
  }

  phones(): PhoneRow[] {
    return (this.db.prepare('SELECT * FROM phones ORDER BY connected_at, user_id').all() as unknown as RawPhone[]).map(phone);
  }

  /** The member whose iPhone has this key (by its hash), or null. */
  phoneOfKey(keyHash: string): string | null {
    const r = this.db.prepare('SELECT user_id FROM phones WHERE key_hash=?').get(keyHash) as { user_id: string } | undefined;
    return r?.user_id ?? null;
  }

  /** Connects the member's iPhone with a new key and drops a pending Google check. The caller has seen there is no connection. */
  connectPhone(userId: string, keyHash: string, audience: AvailabilityAudience, detail: AvailabilityDetail, now: string): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('INSERT INTO phones(user_id,key_hash,key_issued_at,audience_json,detail,connected_at,updated_at,received_at) VALUES(?,?,?,?,?,?,?,NULL)').run(userId, keyHash, now, JSON.stringify(audience), detail, now, now);
      this.db.prepare('DELETE FROM challenges WHERE user_id=?').run(userId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** A new key for the member's iPhone: the one before stops at once. False when there is no iPhone. */
  replacePhoneKey(userId: string, keyHash: string, now: string): boolean {
    return Number(this.db.prepare('UPDATE phones SET key_hash=?, key_issued_at=?, updated_at=? WHERE user_id=?').run(keyHash, now, now, userId).changes) > 0;
  }

  updatePhoneSettings(userId: string, audience: AvailabilityAudience, detail: AvailabilityDetail, now: string): boolean {
    return Number(this.db.prepare('UPDATE phones SET audience_json=?, detail=?, updated_at=? WHERE user_id=?').run(JSON.stringify(audience), detail, now, userId).changes) > 0;
  }

  /** What the member's iPhone last sent, or null. */
  phoneBusy(userId: string): PhoneBusy | null {
    const r = this.phoneDb.prepare('SELECT * FROM phone_busy WHERE user_id=?').get(userId) as { received_at: string; from_date: string; to_date: string; busy_json: string } | undefined;
    if (!r) return null;
    return { receivedAt: r.received_at, from: r.from_date, to: r.to_date, busy: (JSON.parse(r.busy_json) as [number, number][]).map(([start, end]): BusyPeriod => ({ start, end })) };
  }

  putPhoneBusy(userId: string, kept: PhoneBusy): void {
    this.phoneDb
      .prepare('INSERT INTO phone_busy(user_id,received_at,from_date,to_date,busy_json) VALUES(?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET received_at=excluded.received_at, from_date=excluded.from_date, to_date=excluded.to_date, busy_json=excluded.busy_json')
      .run(userId, kept.receivedAt, kept.from, kept.to, JSON.stringify(kept.busy.map((p) => [p.start, p.end])));
    this.db.prepare('UPDATE phones SET received_at=? WHERE user_id=?').run(kept.receivedAt, userId);
  }

  /** Deletes the periods received before this instant (they are not shown any more). */
  dropPhoneBusyBefore(receivedBefore: string): void {
    this.phoneDb.prepare('DELETE FROM phone_busy WHERE received_at<?').run(receivedBefore);
  }

  /** Removes the member's connection (Google or iPhone), what the iPhone sent, and any pending challenge. */
  disconnect(userId: string): void {
    // The times first: if the rest fails, the member presses 停止 again and nothing is left behind meanwhile.
    this.phoneDb.prepare('DELETE FROM phone_busy WHERE user_id=?').run(userId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM connections WHERE user_id=?').run(userId);
      this.db.prepare('DELETE FROM phones WHERE user_id=?').run(userId);
      this.db.prepare('DELETE FROM challenges WHERE user_id=?').run(userId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
