import type { DatabaseSync } from 'node:sqlite';

// How the app's own SQLite files are opened (2026-12-18, #316): every store that writes one calls this right after
// new DatabaseSync(file), so the settings that last only as long as the connection are set every time it is opened.
//  - busy_timeout first, then journal_mode=WAL, synchronous=FULL and the store's own (foreign_keys, secure_delete):
//    the values each store had before, unchanged. Only the order is new (most stores set busy_timeout last), so a
//    file another process is writing now waits up to the busy timeout here instead of failing at once.
//  - journal_size_limit: SQLite never shrinks the -wal file by itself (its automatic checkpoint is PASSIVE), so one
//    large transaction, or a long reader that held the checkpoint back, left it at tens of MB for good. With the limit,
//    the next write after a full checkpoint truncates it back to WAL_SIZE_LIMIT_BYTES. No checkpoint on a timer: a
//    DatabaseSync call blocks the event loop.
//  - one wal_checkpoint(TRUNCATE) as the file is opened, without waiting: another process (the backup) that is
//    reading makes it give up at once (busy) instead of holding the start for the busy timeout, and the start goes on.
//    A file that cannot be opened still fails where it failed before (journal_mode or the store's schema).
// Read-only connections (ops/backup.ts) do not call this: they write nothing, and their settings change nothing.

/**
 * The size the -wal file is truncated back to. About twice what the automatic checkpoint lets it reach (1000 pages of
 * 4 KiB plus their frame headers, about 4.1 MB), so an ordinary cycle never truncates and grows it again, and the
 * 18 files together keep at most about 150 MB of -wal on the disk.
 */
export const WAL_SIZE_LIMIT_BYTES = 8 * 1024 * 1024;

export interface WalOptions {
  /** The store's busy_timeout in milliseconds (5000 for most, 15000 for the rental ledger). */
  busyTimeoutMs: number;
  foreignKeys?: boolean;
  secureDelete?: boolean;
}

/**
 * Empties the -wal file now, without waiting: the pages in it go into the file and what stood in it is gone. False when
 * another connection holds it back (that -wal is written over, and trimmed, at a later reset instead).
 */
export function truncateWal(db: DatabaseSync, busyTimeoutMs: number): boolean {
  db.exec('PRAGMA busy_timeout=0');
  try {
    return (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number } | undefined)?.busy === 0;
  } catch {
    // Not worth stopping for: the data stays in the -wal and is read from there.
    return false;
  } finally {
    db.exec(`PRAGMA busy_timeout=${Math.trunc(busyTimeoutMs)}`);
  }
}

export function openWal(db: DatabaseSync, options: WalOptions): void {
  const busy = Math.trunc(options.busyTimeoutMs);
  db.exec(
    `PRAGMA busy_timeout=${busy}; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;` +
      (options.foreignKeys ? ' PRAGMA foreign_keys=ON;' : '') +
      (options.secureDelete ? ' PRAGMA secure_delete=ON;' : '') +
      ` PRAGMA journal_size_limit=${WAL_SIZE_LIMIT_BYTES};`,
  );
  truncateWal(db, busy);
}
