import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { AccountStore } from '../../src/server/discord-auth/store.js';
import { FeatureStatusBoard } from '../../src/server/ops/feature-status.js';
import { composeServer } from '../../src/server/runtime.js';
import type { FeatureConfigView } from '../../src/shared/feature-config.js';

// 設定 › 期限と見張り › 任意の機能の設定 (2026-12-11) in the real composition (Discord login, the mail folder): a feature
// whose file was read is 有効 once it started, and 起動できずに停止中 when its storage file cannot be opened; a file
// that cannot be used is 設定の誤りで停止中; no file is 設定なし. Synthetic values only.

const dir = mkdtempSync(join(tmpdir(), 'iyakusai-feature-startup-'));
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
  return { env, configDir: root, mailDir };
}

describe('the optional features at the start', () => {
  it('says which started, which could not, and which have no file', async () => {
    const { env, configDir, mailDir } = discordEnv();
    writeFileSync(join(configDir, 'minutes.json'), JSON.stringify({ version: 1, workerKeyFile: keyFile() }));
    writeFileSync(join(configDir, 'vault.json'), JSON.stringify({ version: 1, keyFile: keyFile() }));
    writeFileSync(join(configDir, 'books-refund.json'), JSON.stringify({ version: 1, keyFile: keyFile() }));
    writeFileSync(join(configDir, 'line.json'), JSON.stringify({ version: 1, account: { id: 'oa', name: '合成 公式LINE' }, receiver: { url: 'http://line-receiver:8788', pullTokenFile: join(configDir, 'missing.token') } }));
    writeFileSync(join(configDir, 'tag-manager.json'), JSON.stringify({ version: 1, containerId: 'GTM-TEST0001' }));
    // The password book's file is there, but it is not a database: the password book cannot start (the file is kept).
    mkdirSync(mailDir, { recursive: true });
    const broken = join(mailDir, 'vault.sqlite3');
    const garbage = Buffer.from('this is not an SQLite database, only synthetic bytes for the test\n'.repeat(64));
    writeFileSync(broken, garbage);

    const started = vi.spyOn(FeatureStatusBoard.prototype, 'started');
    const said = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let runtime: Awaited<ReturnType<typeof composeServer>> | null = null;
    let view: FeatureConfigView;
    try {
      runtime = await composeServer(loadConfig(env));
      const board = started.mock.contexts[0] as FeatureStatusBoard;
      expect(board).toBeInstanceOf(FeatureStatusBoard);
      view = board.view();
      // Google Tag Manager's file reaches the app as the server composed it (2026-12-11).
      const gtm = await runtime.app.inject({ method: 'GET', url: '/tag-manager.js', headers: { host: 'app.example.invalid' }, remoteAddress: '127.0.0.1' });
      expect(gtm.statusCode).toBe(200);
      expect(gtm.body).toContain('gtm.js?id=GTM-TEST0001');
      expect(String(gtm.headers['content-security-policy'])).toContain("script-src 'self' https://www.googletagmanager.com;");
    } finally {
      started.mockRestore();
      said.mockRestore();
      await runtime?.app.close();
    }
    expect(Object.fromEntries(view.items.map((i) => [i.key, i.state]))).toEqual({
      line: 'config_error',
      minutes: 'on',
      booksSheets: 'off',
      connect: 'off',
      booksRefund: 'on',
      booksFileboxIngest: 'off',
      bank: 'off',
      availability: 'off',
      vault: 'start_error',
      siteEditor: 'off',
      push: 'off',
      tagManager: 'on',
      siteStats: 'off',
      mcp: 'off',
      mailPrivate: 'off',
    });
    expect(view.items.find((i) => i.key === 'vault')?.reason).toMatch(/vault\.sqlite3/);
    expect(view.items.find((i) => i.key === 'line')?.reason).toMatch(/receiver\.pullTokenFile/);
    expect(JSON.stringify(view)).not.toContain('iyakusai-feature-startup-');
    expect(readFileSync(broken).equals(garbage)).toBe(true);
  }, 30_000);
});
