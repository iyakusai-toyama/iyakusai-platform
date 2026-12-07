import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';

// The app's backup keeps the roster of names saved on the screen (member-names.json beside accounts.json, 2026-12-07),
// so a restore keeps the names entered there. The backup runs as a child process, so the test allows more time than a
// plain unit test. Synthetic IDs and names only.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-member-names-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies member-names.json beside accounts.json', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  const roster = NameRoster.besideAccounts(path.join(data, 'accounts', 'accounts.json'), null);
  roster.setName('1000000000000001002', '合成 総務', '1000000000000001001', '2026-12-07T00:00:00.000Z', 0);

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown> };
  expect(Object.keys(manifest.files)).toContain('accounts/member-names.json');
  const copy = NameRoster.besideAccounts(path.join(out, folder!, 'accounts', 'accounts.json'), null);
  expect(copy.current()).toMatchObject({ source: 'saved', version: 1 });
  expect(copy.nameOf('1000000000000001002')).toBe('合成 総務');
}, 30_000);
