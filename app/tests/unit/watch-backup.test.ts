import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DeadlinesStore, WATCH_STATE_FILE } from '../../src/server/ops/watch-store.js';

// The app's backup keeps 設定 › 期限と見張り's files beside the notice board (watch-deadlines.json and watch-state.json
// in the mail folder, 2026-12-11), so a restore keeps the deadlines entered on the screen and which notices were posted.
// The backup runs as a child process, so the test allows more time than a plain unit test. Synthetic names only.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-watch-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies watch-deadlines.json and watch-state.json from the mail folder', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  const mailbox = path.join(data, 'mailbox');
  new DeadlinesStore(mailbox).replace([{ id: 'd-000000000001', name: '合成ドメイン', date: '2027-01-10', note: '' }], 'iy-000001', '2026-12-11T00:00:00.000Z', 0);
  writeFileSync(path.join(mailbox, WATCH_STATE_FILE), `${JSON.stringify({ version: 1, bot: null, aiDown: null, delivered: {}, lastSent: null })}\n`);

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown> };
  expect(Object.keys(manifest.files)).toEqual(expect.arrayContaining(['mailbox/watch-deadlines.json', 'mailbox/watch-state.json']));
  expect(new DeadlinesStore(path.join(out, folder!, 'mailbox')).current()).toMatchObject({ version: 1, items: [{ name: '合成ドメイン' }] });
}, 30_000);
