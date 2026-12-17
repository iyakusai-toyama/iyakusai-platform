import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { AccountStore } from '../../src/server/discord-auth/store.js';
import { composeServer } from '../../src/server/runtime.js';

// The app's stop closes every SQLite file it opened in the mail folder (2026-12-18, #316): the last connection's close
// copies the -wal back into the file and removes it, so no -wal is left after app.close(). mail.sqlite3 was left open
// before. Synthetic values only.

const dir = mkdtempSync(join(tmpdir(), 'iyakusai-sqlite-close-'));
afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // an SQLite file may still be open on Windows
  }
});

let n = 0;
function keyFile(): string {
  n += 1;
  const file = join(dir, `key-${n}.key`);
  writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
  return file;
}

function discordEnv(): { env: NodeJS.ProcessEnv; mailDir: string } {
  const root = join(dir, 'env');
  mkdirSync(root, { recursive: true });
  const login = join(root, 'discord-auth.json');
  writeFileSync(
    login,
    JSON.stringify({
      guildId: '1000000000000000001',
      bootstrapDiscordUserId: '1000000000000001001',
      registrationAudience: 'https://task.example.invalid',
      memberUrl: 'https://bot-host.example.invalid/v1/discord/member',
      registrationDmUrl: 'https://bot-host.example.invalid/v1/dm/registration-code',
      stateFile: join(root, 'accounts.json'),
      pepperFile: keyFile(),
      bridgeKeyFile: keyFile(),
    }),
  );
  AccountStore.open(join(root, 'accounts.json'), { createIfMissing: true });
  const mailConfig = join(root, 'mailbox.json');
  writeFileSync(mailConfig, JSON.stringify({ version: 1, mailboxes: [{ id: 'taro', name: '委員会共用', address: 'taro@committee.example', catchAll: true }], ingestKeyFile: keyFile() }));
  const mailDir = join(root, 'mailbox');
  const env: NodeJS.ProcessEnv = {
    SMM_AUTH_MODE: 'discord',
    SMM_HOST: '127.0.0.1',
    SMM_PUBLIC_ORIGIN: 'https://app.example.invalid',
    SMM_TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    SMM_DISCORD_AUTH_CONFIG: login,
    SMM_DATA_FILE: join(root, 'state', 'state.json'),
    SMM_TASK_SERVICE_URL: 'https://tasks.example.invalid',
    SMM_TASK_GATEWAY_KEY_FILE: keyFile(),
    SMM_MAIL_DIR: mailDir,
    SMM_MAIL_CONFIG: mailConfig,
  };
  return { env, mailDir };
}

const wals = (folder: string) => (existsSync(folder) ? readdirSync(folder).filter((name) => name.endsWith('-wal')).sort() : []);

describe('the app stop', () => {
  it('closes every SQLite file in the mail folder: no -wal is left', async () => {
    const { env, mailDir } = discordEnv();
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let runtime: Awaited<ReturnType<typeof composeServer>> | null = null;
    try {
      runtime = await composeServer(loadConfig(env));
      expect(wals(mailDir)).toContain('mail.sqlite3-wal');
    } finally {
      said.mockRestore();
      await runtime?.app.close();
    }
    expect(wals(mailDir)).toEqual([]);
  }, 30_000);
});
