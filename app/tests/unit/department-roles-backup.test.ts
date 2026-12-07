import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DepartmentRoleTable } from '../../src/server/discord-auth/department-roles.js';

// The app's backup keeps the table of Discord roles and departments (department-roles.json beside accounts.json,
// 2026-12-07), so a restore keeps the departments chosen on the screen. The backup runs as a child process, so the test
// allows more time than a plain unit test. Synthetic Discord IDs only.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-department-roles-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies department-roles.json beside accounts.json', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  const table = DepartmentRoleTable.besideAccounts(path.join(data, 'accounts', 'accounts.json'), {});
  table.replace({ '1000000000000002001': '総務部' }, '1000000000000001001', '2026-12-07T00:00:00.000Z', 0);

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown> };
  expect(Object.keys(manifest.files)).toContain('accounts/department-roles.json');
  const copy = DepartmentRoleTable.besideAccounts(path.join(out, folder!, 'accounts', 'accounts.json'), {});
  expect(copy.current()).toMatchObject({ source: 'saved', version: 1, map: { '1000000000000002001': '総務部' } });
}, 30_000);
