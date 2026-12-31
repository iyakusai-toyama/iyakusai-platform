import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { ConnectStore } from '../../src/server/connect/store.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';

// The app's backup (run before every deployment) keeps the batches (2026-12-31).

it('copies connect.sqlite3 next to mail.sqlite3 and counts what is in it', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-connect-backup-'));
  try {
    const data = path.join(dir, 'data');
    const out = path.join(dir, 'backups');
    new MailboxStore(path.join(data, 'mailbox')).close();
    const store = new ConnectStore(path.join(data, 'mailbox'));
    const item = (idx: number) => ({ idx, line: idx + 2, title: `合成 ${idx}`, recipient_json: '["a@partner.example"]', cells_json: '[]', subject: '合成', body: '合成', token: `connect-synthetic-${idx}` });
    store.insert(
      { id: 'cb_0123456789abcdef', kind: 'mail', state: 'paused', authorId: 'iy-000001', boxId: 'contact', approval: false },
      { source: '', columns: [], subject: '合成の件名', body: '合成', options: {}, skipped: [], note: '', submitToken: 'synthetic-token-0001' },
      [item(0), item(1)],
      [{ filename: 'a.pdf', content_type: 'application/pdf', size: 3, content: Buffer.from('pdf') }],
      [{ actorId: 'iy-000001', action: 'started' }],
      '2026-12-31T00:00:00.000Z',
    );
    store.close();
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/ops/backup.ts')], { env: { ...process.env, BACKUP_DATA_DIR: data, BACKUP_OUT_DIR: out }, stdio: 'pipe' });
    const folder = path.join(out, readdirSync(out)[0]!);
    const manifest = JSON.parse(readFileSync(path.join(folder, 'manifest.json'), 'utf8')) as { files: Record<string, unknown>; counts: Record<string, number> };
    expect(Object.keys(manifest.files)).toContain('mailbox/connect.sqlite3');
    expect(manifest.counts).toMatchObject({ 'connect.batches': 1, 'connect.batch_items': 2, 'connect.batch_files': 1, 'connect.batch_history': 1 });
    const copy = new DatabaseSync(path.join(folder, 'mailbox', 'connect.sqlite3'), { readOnly: true });
    try {
      expect(copy.prepare('SELECT subject FROM batches').get()).toMatchObject({ subject: '合成の件名' });
    } finally {
      copy.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
