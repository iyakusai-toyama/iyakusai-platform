import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LINE_READS_FILE, LineReadStore } from '../../src/server/line/reads.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';

// The app's backup (dist/server/ops/backup.js, run before every deployment) keeps where each person last read each
// official LINE conversation (line-reads.sqlite3 beside line-state.json, 2026-12-11). Synthetic IDs only.

const SINCE = '2026-11-13T04:52:00.000Z';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-line-reads-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runBackup(data: string, out: string) {
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown>; counts: Record<string, number> };
  return { folder: path.join(out, folder!), manifest };
}

/** The copy's places and its "since", read back the way the app reads them. */
function readCopy(file: string) {
  const copy = new DatabaseSync(file, { readOnly: true });
  try {
    const since = (copy.prepare("SELECT value FROM meta WHERE key='since'").get() as { value: string }).value;
    const rows = copy.prepare('SELECT user_id, conversation_id, read_at FROM reads ORDER BY user_id, conversation_id').all() as { user_id: string; conversation_id: string; read_at: string }[];
    return { since, rows: rows.map((r) => ({ ...r })) };
  } finally {
    copy.close();
  }
}

it('copies line-reads.sqlite3 next to mail.sqlite3, with its places and the time the unread counts began', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  new MailboxStore(path.join(data, 'mailbox')).close();
  const reads = new LineReadStore(path.join(data, 'mailbox'), SINCE);
  reads.advance('iy-000001', 'line-conv-0001', '2026-12-01T01:00:00.000Z', '2026-12-01T01:00:01.000Z');
  reads.advance('iy-000002', 'line-conv-0001', '2026-12-01T02:00:00.000Z', '2026-12-01T02:00:01.000Z');
  reads.close();

  const { folder, manifest } = runBackup(data, out);
  expect(Object.keys(manifest.files)).toContain(`mailbox/${LINE_READS_FILE}`);
  expect(manifest.counts).toMatchObject({ 'lineReads.reads': 2 });
  expect(readCopy(path.join(folder, 'mailbox', LINE_READS_FILE))).toEqual({
    since: SINCE,
    rows: [
      { user_id: 'iy-000001', conversation_id: 'line-conv-0001', read_at: '2026-12-01T01:00:00.000Z' },
      { user_id: 'iy-000002', conversation_id: 'line-conv-0001', read_at: '2026-12-01T02:00:00.000Z' },
    ],
  });
}, 60_000);

it('takes the places still in the write-ahead log while the app has the file open', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  new MailboxStore(path.join(data, 'mailbox')).close();
  // The app keeps the file open in WAL mode: a place written just now may not be in the main file yet.
  const reads = new LineReadStore(path.join(data, 'mailbox'), SINCE);
  try {
    reads.advance('iy-000003', 'line-conv-0002', '2026-12-02T03:00:00.000Z', '2026-12-02T03:00:01.000Z');
    expect(statSync(path.join(data, 'mailbox', `${LINE_READS_FILE}-wal`)).size).toBeGreaterThan(0);
    const { folder, manifest } = runBackup(data, out);
    expect(manifest.counts).toMatchObject({ 'lineReads.reads': 1 });
    expect(readCopy(path.join(folder, 'mailbox', LINE_READS_FILE)).rows).toEqual([{ user_id: 'iy-000003', conversation_id: 'line-conv-0002', read_at: '2026-12-02T03:00:00.000Z' }]);
  } finally {
    reads.close();
  }
}, 60_000);

it('a backup without the file (LINE off, or no place yet) is the same as before', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  new MailboxStore(path.join(data, 'mailbox')).close();
  const { manifest } = runBackup(data, out);
  expect(Object.keys(manifest.files)).not.toContain(`mailbox/${LINE_READS_FILE}`);
  expect(Object.keys(manifest.counts).some((k) => k.startsWith('lineReads.'))).toBe(false);
}, 60_000);
