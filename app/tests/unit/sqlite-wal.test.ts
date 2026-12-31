import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { AvailabilityStore } from '../../src/server/availability/store.js';
import { BooksStore } from '../../src/server/books/store.js';
import { BulletinStore } from '../../src/server/bulletin/store.js';
import { CalendarStore } from '../../src/server/calendar/store.js';
import { ContactsStore } from '../../src/server/contacts/store.js';
import { DayOfStore } from '../../src/server/dayof/store.js';
import { DecisionsStore } from '../../src/server/decisions/store.js';
import { LineReadStore } from '../../src/server/line/reads.js';
import { MailDraftStore } from '../../src/server/mailbox/drafts.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { MinutesStore } from '../../src/server/minutes/store.js';
import { OrganizationsStore } from '../../src/server/organizations/store.js';
import { PaymentsStore } from '../../src/server/payments/store.js';
import { PushStore } from '../../src/server/push/store.js';
import { RentalStore } from '../../src/server/rental/store.js';
import { RolloverStore } from '../../src/server/rollover/store.js';
import { openWal, WAL_SIZE_LIMIT_BYTES } from '../../src/server/sqlite-wal.js';
import { VaultStore } from '../../src/server/vault/store.js';

// How the app's SQLite files are opened (2026-12-18, #316): every writing store goes through openWal, which keeps each
// store's settings, limits the -wal file and trims it once as the file is opened, without waiting for another reader.
// Synthetic data only.

const dir = mkdtempSync(join(tmpdir(), 'iyakusai-sqlite-wal-'));
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // an SQLite file may still be open on Windows
  }
});

let n = 0;
function fresh(): string {
  n += 1;
  const folder = join(dir, `case-${n}`);
  mkdirSync(folder, { recursive: true });
  return folder;
}
const walSize = (file: string) => (existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0);
const pragma = (db: DatabaseSync, name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>)[0];
const count = (db: DatabaseSync) => (db.prepare('SELECT count(*) AS n FROM t').get() as { n: number }).n;

/** Writes about 26 MB in one transaction: the -wal file grows well past the automatic checkpoint and the limit. */
function bigWrite(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, b BLOB)');
  const insert = db.prepare('INSERT INTO t(b) VALUES (?)');
  db.exec('BEGIN');
  for (let i = 0; i < 400; i += 1) insert.run(Buffer.alloc(64 * 1024, i % 251));
  db.exec('COMMIT');
}

function opened(file: string, busyTimeoutMs = 5000): DatabaseSync {
  const db = new DatabaseSync(file);
  openWal(db, { busyTimeoutMs });
  return db;
}

describe('openWal', () => {
  it('trims a -wal file that one large write left to the limit, at the next write after a full checkpoint', () => {
    const file = join(fresh(), 'x.sqlite3');
    const db = opened(file);
    try {
      bigWrite(db);
      expect(walSize(file)).toBeGreaterThan(WAL_SIZE_LIMIT_BYTES * 2);
      // A full checkpoint (the automatic one is the same PASSIVE), then one more write restarts the -wal from its start.
      expect((db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get() as { busy: number }).busy).toBe(0);
      db.prepare('INSERT INTO t(b) VALUES (?)').run(Buffer.alloc(16, 1));
      expect(walSize(file)).toBeLessThanOrEqual(WAL_SIZE_LIMIT_BYTES);
      expect(count(db)).toBe(401);
    } finally {
      db.close();
    }
  });

  it('empties the -wal file that a connection never closed left, as the file is opened again', () => {
    const file = join(fresh(), 'x.sqlite3');
    const left = opened(file);
    try {
      bigWrite(left); // still open, like a process that stopped without closing it
      expect(walSize(file)).toBeGreaterThan(WAL_SIZE_LIMIT_BYTES);
      const again = opened(file);
      try {
        expect(walSize(file)).toBe(0);
        expect(count(again)).toBe(400);
      } finally {
        again.close();
      }
    } finally {
      left.close();
    }
  });

  it('opens while another connection reads: gives the trim up, keeps the data and the store busy timeout', () => {
    const file = join(fresh(), 'x.sqlite3');
    const writer = opened(file);
    // No automatic checkpoint: the reader then reads its snapshot from the -wal (as after a restart, when SQLite
    // rebuilds the -wal index and counts nothing as copied back yet).
    writer.exec('PRAGMA wal_autocheckpoint=0');
    bigWrite(writer);
    const reader = new DatabaseSync(file, { readOnly: true });
    try {
      reader.exec('BEGIN');
      expect(count(reader)).toBe(400); // holds its snapshot, like the backup reading
      const before = walSize(file);
      expect(before).toBeGreaterThan(WAL_SIZE_LIMIT_BYTES);
      const db = opened(file, 15000);
      try {
        expect(walSize(file)).toBe(before); // not trimmed: the reader still uses it
        expect(pragma(db, 'busy_timeout')).toBe(15000);
        expect(count(db)).toBe(400);
      } finally {
        db.close();
      }
      reader.exec('COMMIT');
    } finally {
      reader.close();
      writer.close();
    }
  });

  it('tries the trim with no busy wait, then gives the store its busy timeout back', () => {
    const real = new DatabaseSync(join(fresh(), 'x.sqlite3'));
    const calls: string[] = [];
    const recording = {
      exec: (sql: string) => {
        calls.push(sql);
        real.exec(sql);
      },
      prepare: (sql: string) => {
        calls.push(sql);
        return real.prepare(sql);
      },
    } as unknown as DatabaseSync;
    try {
      openWal(recording, { busyTimeoutMs: 5000 });
      const trim = calls.findIndex((c) => /wal_checkpoint\s*\(\s*truncate\s*\)/i.test(c));
      expect(trim).toBeGreaterThan(0);
      expect(calls[trim - 1]).toMatch(/^PRAGMA busy_timeout=0$/);
      expect(calls[trim + 1]).toMatch(/^PRAGMA busy_timeout=5000$/);
      expect(pragma(real, 'busy_timeout')).toBe(5000);
    } finally {
      real.close();
    }
  });
});

describe('every store that writes an SQLite file', () => {
  // [name, open, busy_timeout, foreign_keys, secure_delete]: the values each store had before 2026-12-18, unchanged, but
  // for the two mail stores, which write over what they delete since 個人情報送信モード (2026-12-31).
  type Opened = { db: DatabaseSync; close(): void };
  const stores: [string, (root: string) => Opened, number, number, number][] = [
    ['assignments', (r) => new AssignmentsStore(r), 5000, 1, 0],
    ['availability', (r) => new AvailabilityStore(r), 5000, 1, 0],
    ['books', (r) => new BooksStore(r), 5000, 1, 0],
    ['bulletin', (r) => new BulletinStore(r), 5000, 1, 0],
    ['calendar', (r) => new CalendarStore(r), 5000, 1, 0],
    ['contacts', (r) => new ContactsStore(r), 5000, 1, 0],
    ['dayof', (r) => new DayOfStore(r), 5000, 1, 0],
    ['decisions', (r) => new DecisionsStore(r), 5000, 1, 0],
    ['line reads', (r) => new LineReadStore(r, '2026-12-18T00:00:00.000Z'), 5000, 1, 0],
    ['mail drafts', (r) => new MailDraftStore(r), 5000, 1, 1],
    ['mailbox', (r) => new MailboxStore(r), 5000, 1, 1],
    ['minutes', (r) => new MinutesStore(r), 5000, 1, 0],
    ['organizations', (r) => new OrganizationsStore(r), 5000, 1, 0],
    ['payments', (r) => new PaymentsStore(r), 5000, 1, 0],
    ['push', (r) => new PushStore(r), 5000, 1, 0],
    ['rental', (r) => new RentalStore(r), 15000, 1, 0],
    ['rollover', (r) => new RolloverStore(r), 5000, 1, 0],
    ['vault', (r) => new VaultStore(r), 5000, 1, 1],
  ];

  it.each(stores)('%s keeps its settings and limits its -wal file', (_name, open, busy, foreignKeys, secureDelete) => {
    const store = open(fresh());
    try {
      expect({
        journal_mode: pragma(store.db, 'journal_mode'),
        synchronous: pragma(store.db, 'synchronous'),
        busy_timeout: pragma(store.db, 'busy_timeout'),
        foreign_keys: pragma(store.db, 'foreign_keys'),
        secure_delete: pragma(store.db, 'secure_delete'),
        journal_size_limit: pragma(store.db, 'journal_size_limit'),
      }).toEqual({ journal_mode: 'wal', synchronous: 2, busy_timeout: busy, foreign_keys: foreignKeys, secure_delete: secureDelete, journal_size_limit: WAL_SIZE_LIMIT_BYTES });
    } finally {
      store.close();
    }
  });

  it('opens its file through openWal: no journal_mode=WAL is written anywhere else in the server', () => {
    const server = join(__dirname, '../../src/server');
    const files: string[] = [];
    const walk = (folder: string) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const full = join(folder, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.ts')) files.push(full);
      }
    };
    walk(server);
    const direct: string[] = [];
    const notThrough: string[] = [];
    for (const file of files) {
      const name = relative(server, file).replaceAll('\\', '/');
      if (name === 'sqlite-wal.ts') continue;
      const text = readFileSync(file, 'utf8');
      if (/journal_mode\s*=\s*['"]?wal/i.test(text)) direct.push(name);
      // A connection that may write (no readOnly) must be set up by openWal.
      const writable = [...text.matchAll(/new DatabaseSync\(([^)]*)\)/g)].some((m) => !/readOnly/.test(m[1] ?? ''));
      if (writable && !/openWal\(/.test(text)) notThrough.push(name);
    }
    expect(direct).toEqual([]);
    expect(notThrough).toEqual([]);
    expect(files.length).toBeGreaterThan(18);
  });
});
