import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { UPDATE_LOG_FILE, UPDATE_RUNS_FILE } from '../../src/server/ops/update-log.js';

// The app's backup keeps ログ › システムの更新's two files in the mail folder (2026-12-12): the record the host's tool
// placed and the button's runs the app recorded. The backup runs as a child process. Synthetic content only.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-update-log-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies update-log.json and update-runs.json from the mail folder', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  const mailbox = path.join(data, 'mailbox');
  mkdirSync(mailbox, { recursive: true });
  const log = `${JSON.stringify({ version: 1, entries: [{ id: 'a-1', at: '2026-12-01T10:00:00+09:00', target: 'app', title: '合成の変更' }] })}\n`;
  writeFileSync(path.join(mailbox, UPDATE_LOG_FILE), log);
  writeFileSync(path.join(mailbox, UPDATE_RUNS_FILE), `${JSON.stringify({ version: 1, runs: [], pending: [] })}\n`);

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown> };
  expect(Object.keys(manifest.files)).toEqual(expect.arrayContaining(['mailbox/update-log.json', 'mailbox/update-runs.json']));
  expect(readFileSync(path.join(out, folder!, 'mailbox', UPDATE_LOG_FILE), 'utf8')).toBe(log);
}, 30_000);
