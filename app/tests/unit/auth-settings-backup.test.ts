import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AuthSettings } from '../../src/server/discord-auth/auth-settings.js';
import { setSavedStaffRange } from '../../src/server/discord-auth/temporary-staff.js';

// The app's backup keeps 登録と臨時スタッフ (auth-settings.json beside accounts.json, 2026-12-11): the staff range in it
// decides whether a restored accounts.json can be read. The backup runs as a child process, so the test allows more time
// than a plain unit test. Synthetic Discord IDs only.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-auth-settings-backup-'));
});
afterEach(() => {
  setSavedStaffRange(undefined);
  rmSync(dir, { recursive: true, force: true });
});

const config = { bootstrapDiscordUserId: '1000000000000001001', bulkRegistrationUntil: null, excludedSharedDiscordUserIds: [] };

it('copies auth-settings.json beside accounts.json', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  const settings = AuthSettings.besideAccounts(path.join(data, 'accounts', 'accounts.json'), config);
  settings.save({ kind: 'staff', range: [99000100, 99000199] }, '1000000000000001001', '2026-12-11T00:00:00.000Z', 0);
  settings.save({ kind: 'shared', accounts: [{ discordUserId: '1000000000000001999', note: '合成の共用 PC' }] }, '1000000000000001001', '2026-12-11T00:00:01.000Z', 1);

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown> };
  expect(Object.keys(manifest.files)).toContain('accounts/auth-settings.json');
  setSavedStaffRange(undefined);
  const copy = AuthSettings.besideAccounts(path.join(out, folder!, 'accounts', 'accounts.json'), config);
  expect(copy.current()).toMatchObject({ version: 2, staff: { source: 'saved', range: [99000100, 99000199] }, shared: { source: 'saved', accounts: [{ discordUserId: '1000000000000001999', note: '合成の共用 PC' }] } });
}, 30_000);
