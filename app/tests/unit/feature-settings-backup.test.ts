import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FeatureSettings } from '../../src/server/ops/feature-settings.js';

// The app's backup keeps 設定 › 機能の設定's file (feature-settings.json in the mail folder, 2026-12-11), so a restore
// keeps the senders hidden on the screen and the lower limit. The backup runs as a child process, so the test allows
// more time than a plain unit test. Synthetic domains only.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-feature-settings-backup-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('copies feature-settings.json from the mail folder', () => {
  const data = path.join(dir, 'data');
  const out = path.join(dir, 'backups');
  const mailbox = path.join(data, 'mailbox');
  mkdirSync(mailbox, { recursive: true });
  const base = { line: { monthlyLimit: 200, allowGroups: true }, minutes: null, restrictedSenderDomains: [], ownDomains: ['committee.example'] };
  new FeatureSettings(mailbox, base).save({ kind: 'restrictedSenderDomains', add: 'pay.example.net' }, 'iy-000001', '2026-12-11T00:00:00.000Z', 0);

  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], {
    env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out },
    stdio: 'pipe',
  });
  const [folder] = readdirSync(out);
  const manifest = JSON.parse(readFileSync(path.join(out, folder!, 'manifest.json'), 'utf8')) as { files: Record<string, unknown> };
  expect(Object.keys(manifest.files)).toContain('mailbox/feature-settings.json');
  expect(new FeatureSettings(path.join(out, folder!, 'mailbox'), base).effective().restrictedSenderDomains).toEqual(['pay.example.net']);
}, 30_000);
