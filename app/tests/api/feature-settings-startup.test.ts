import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { AccountStore } from '../../src/server/discord-auth/store.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { FEATURE_SETTINGS_FILE, FeatureSettings } from '../../src/server/ops/feature-settings.js';
import { composeServer } from '../../src/server/runtime.js';

// 設定 › 機能の設定 (2026-12-11) in the real composition (Discord login, the mail folder, line.json with sending): the
// official LINE starts with the limit saved on the screen, a save changes the running account and the mailbox's hidden
// senders at once, and the values are never looser than the files'. Synthetic values only.

const dir = mkdtempSync(join(tmpdir(), 'iyakusai-feature-settings-startup-'));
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

function secretFile(value: string): string {
  n += 1;
  const file = join(dir, `secret-${n}.txt`);
  writeFileSync(file, value, { mode: 0o600 });
  return file;
}

function discordEnv(): { env: NodeJS.ProcessEnv; configDir: string; mailDir: string } {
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
  writeFileSync(
    mailConfig,
    JSON.stringify({ version: 1, mailboxes: [{ id: 'taro', name: '委員会共用', address: 'taro@committee.example', catchAll: true }], ingestKeyFile: keyFile(), restrictedSenderDomains: ['bank.example.jp'] }),
  );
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
  return { env, configDir: root, mailDir };
}

describe('the values saved on the screen at the start', () => {
  it('start the official LINE with them, and a save changes the running account and the hidden senders at once', async () => {
    const { env, configDir, mailDir } = discordEnv();
    // The receiver is a closed loopback port: the feed fails at once and changes nothing.
    writeFileSync(
      join(configDir, 'line.json'),
      JSON.stringify({
        version: 1,
        account: { id: 'oa', name: '合成 公式LINE' },
        receiver: { url: 'http://127.0.0.1:9', pullTokenFile: secretFile('pull-token-synthetic-0001') },
        send: { accessTokenFile: secretFile('access-token-synthetic-0001'), monthlyLimit: 300, allowGroups: true },
      }),
    );
    mkdirSync(mailDir, { recursive: true });
    const at = '2026-12-11T03:00:00.000Z';
    writeFileSync(
      join(mailDir, FEATURE_SETTINGS_FILE),
      JSON.stringify({
        version: 2,
        // An administrator's saved monthly limit can be higher than line.json's default.
        lineMonthlyLimit: { value: 500, updatedAt: at, updatedBy: 'iy-00000001' },
        lineGroupSending: { stopped: true, updatedAt: at, updatedBy: 'iy-00000001' },
        restrictedSenderDomains: { added: ['pay.example.net'], updatedAt: at, updatedBy: 'iy-00000001' },
        history: [],
      }),
    );

    const made = vi.spyOn(FeatureSettings.prototype, 'onChange');
    const senders = vi.spyOn(MailboxStore.prototype, 'setSignInSenders');
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let runtime: Awaited<ReturnType<typeof composeServer>> | null = null;
    try {
      runtime = await composeServer(loadConfig(env));
      const settings = made.mock.contexts[0] as FeatureSettings;
      expect(settings).toBeInstanceOf(FeatureSettings);
      expect(settings.effective()).toEqual({ line: { monthlyLimit: 500, allowGroups: false }, minutes: null, restrictedSenderDomains: ['bank.example.jp', 'pay.example.net'] });
      const account = () => (JSON.parse(readFileSync(join(mailDir, 'line-state.json'), 'utf8')) as { accounts: { id: string; monthlyLimit?: number; allowGroups?: boolean }[] }).accounts.find((a) => a.id === 'oa');
      expect(account()).toMatchObject({ monthlyLimit: 500, allowGroups: false });

      settings.save({ kind: 'lineMonthlyLimit', value: 120 }, 'iy-00000001', at, 2);
      expect(account()).toMatchObject({ monthlyLimit: 120, allowGroups: false });
      settings.save({ kind: 'restrictedSenderDomains', add: 'shop.example.org' }, 'iy-00000001', at, 3);
      expect(senders).toHaveBeenLastCalledWith(['bank.example.jp', 'pay.example.net', 'shop.example.org']);
    } finally {
      made.mockRestore();
      senders.mockRestore();
      said.mockRestore();
      await runtime?.app.close();
    }
  }, 30_000);
});
