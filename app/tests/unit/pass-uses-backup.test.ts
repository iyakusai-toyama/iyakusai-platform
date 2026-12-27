import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { PassUseStore } from '../../src/server/pass-uses/store.js';

// The app's backup (src/server/ops/backup.ts) keeps 白パスの使用報告 next to mail.sqlite3, with what stood there before.
// The backup runs as a child process, so the test allows more time than a plain unit test.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-pass-uses-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies pass-uses.sqlite3 next to mail.sqlite3 and counts its reports and their history', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  new MailboxStore(path.join(data, 'mailbox')).close();
  const uses = new PassUseStore(path.join(data, 'mailbox'));
  const at = '2026-12-28T01:00:00.000Z';
  const { id } = uses.create({ date: '2026-12-28', start: '09:00', end: '12:30', number: '10000001', name: '合成 一郎', group: '', purpose: '備品の搬入', count: 1 }, 'u1', at, 'tok-0123456789abcdef');
  uses.setDeleted(id, 1, true, 'u2', at);
  uses.close();

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown>; counts: Record<string, number> };
  expect(Object.keys(manifest.files)).toContain('mailbox/pass-uses.sqlite3');
  expect(manifest.counts).toMatchObject({ 'passUses.uses': 1, 'passUses.use_history': 1 });
  const copy = new DatabaseSync(path.join(out, folder!, 'mailbox', 'pass-uses.sqlite3'), { readOnly: true });
  try {
    expect(copy.prepare('SELECT name, deleted FROM uses').get()).toMatchObject({ name: '合成 一郎', deleted: 1 });
  } finally {
    copy.close();
  }
}, 30_000);
