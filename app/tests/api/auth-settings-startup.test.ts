import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { AUTH_SETTINGS_FILE } from '../../src/server/discord-auth/auth-settings.js';
import { writeRestoreMasterRequest } from '../../src/server/discord-auth/restore-master.js';
import { AccountStore } from '../../src/server/discord-auth/store.js';
import { setSavedStaffRange } from '../../src/server/discord-auth/temporary-staff.js';
import { LOW_COST_TEST_ONLY, PasswordHasher } from '../../src/server/login/password.js';
import { composeServer } from '../../src/server/runtime.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from '../discord-auth/helpers.js';

// 登録と臨時スタッフ and the masters' way back at start-up (the real composition, Discord login, 2026-12-11): the staff
// range saved on the screen is in force before the account file is read, so a staff account outside the environment's
// range does not stop the start; a request of `cli.js restore-master` is carried out before anyone is served; and when
// auth-settings.json cannot be read, the refusal says why. Synthetic values only.

const STAFF = '99000150';
const dir = mkdtempSync(join(tmpdir(), 'iyakusai-auth-settings-startup-'));
const savedRange = process.env.SMM_TEMPORARY_STAFF_RANGE;
afterEach(() => {
  setSavedStaffRange(undefined);
  if (savedRange === undefined) delete process.env.SMM_TEMPORARY_STAFF_RANGE;
  else process.env.SMM_TEMPORARY_STAFF_RANGE = savedRange;
});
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

/**
 * The chair left the masters to a member; a master saved a staff range the environment's does not cover and a staff
 * account in it; the command asked for the chair back. Then a fresh process, with only the environment's range.
 */
async function prepared(): Promise<{ env: NodeJS.ProcessEnv; root: string; stateFile: string }> {
  n += 1;
  const root = join(dir, `env-${n}`);
  mkdirSync(root, { recursive: true });
  const stateFile = join(root, 'accounts.json');
  const login = join(root, 'discord-auth.json');
  writeFileSync(
    login,
    JSON.stringify({
      guildId: '1000000000000000001',
      bootstrapDiscordUserId: CHAIR,
      adminDiscordUserIds: [],
      adminRoleIds: [],
      registrationAudience: 'https://task.example.invalid',
      memberUrl: 'https://bot-host.example.invalid/v1/discord/member',
      registrationDmUrl: 'https://bot-host.example.invalid/v1/dm/registration-code',
      stateFile,
      pepperFile: keyFile(),
      bridgeKeyFile: keyFile(),
    }),
  );
  process.env.SMM_TEMPORARY_STAFF_RANGE = '99000100-99000199';
  const ctx = setup({ store: AccountStore.open(stateFile, { createIfMissing: true }), authSettingsFile: join(root, AUTH_SETTINGS_FILE) });
  await register(ctx, CHAIR, '21000001');
  await register(ctx, MEMBER, '21000002');
  ctx.service.setAccessManager(CHAIR, { initialLoginId: 'iy-00000002', role: 'master', expectedVersion: 0 });
  ctx.service.setAccessManager(MEMBER, { initialLoginId: 'iy-00000001', role: 'none', expectedVersion: 1 });
  ctx.service.setTemporaryStaffRange(MEMBER, [99000150, 99000199], 0);
  const password = await new PasswordHasher({ lowCostTestProfile: LOW_COST_TEST_ONLY }).hash(PASSWORD);
  ctx.store.transact((s) => {
    s.accounts[`staff:${STAFF}`] = {
      accountType: 'temporary_staff',
      initialLoginId: `iy-${STAFF}`,
      guildId: null,
      discordUserId: `staff:${STAFF}`,
      joinEpochMs: null,
      version: 1,
      status: 'active',
      password,
      taskUserId: null,
      existingRoleIds: [],
      issueTimes: [],
      loginFailures: [],
      registrationFailures: [],
      pending: null,
      studentId: STAFF,
      memberVerifiedAt: null,
    };
  });
  writeRestoreMasterRequest(stateFile, JSON.parse(readFileSync(stateFile, 'utf8')), CHAIR, Date.now());
  setSavedStaffRange(undefined);
  process.env.SMM_TEMPORARY_STAFF_RANGE = '99000100-99000149';
  const env: NodeJS.ProcessEnv = {
    SMM_AUTH_MODE: 'discord',
    SMM_HOST: '127.0.0.1',
    SMM_PUBLIC_ORIGIN: 'https://app.example.invalid',
    SMM_TRUSTED_PROXY_ADDRESSES: '127.0.0.1',
    SMM_DISCORD_AUTH_CONFIG: login,
    SMM_DATA_FILE: join(root, 'state', 'state.json'),
    SMM_TASK_SERVICE_URL: 'https://tasks.example.invalid',
    SMM_TASK_GATEWAY_KEY_FILE: keyFile(),
  };
  return { env, root, stateFile };
}

describe('the start of the app', () => {
  it('puts the saved staff range in force before reading the accounts, and makes the asked member a master again', async () => {
    const { env, root, stateFile } = await prepared();
    expect(() => AccountStore.open(stateFile)).toThrow();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const runtime = await composeServer(loadConfig(env));
    try {
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      expect(state.accessManagers.masters).toEqual([MEMBER, CHAIR]);
      expect(state.accounts[`staff:${STAFF}`].status).toBe('active');
      expect(readdirSync(root).some((name) => name.startsWith('restore-master.applied-'))).toBe(true);
      expect(readdirSync(root).some((name) => name.startsWith('accounts.before-restore-master-'))).toBe(true);
      expect(log.mock.calls.flat().join('\n')).toContain('マスター管理者に戻しました（ログイン ID iy-00000001）');
    } finally {
      log.mockRestore();
      await runtime.app.close();
    }
  }, 30_000);

  it('says that auth-settings.json cannot be read when the staff accounts are then out of range', async () => {
    const { env, root } = await prepared();
    writeFileSync(join(root, AUTH_SETTINGS_FILE), '{ "version": ');
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(composeServer(loadConfig(env))).rejects.toThrow('auth-settings.json');
    } finally {
      error.mockRestore();
    }
  }, 30_000);
});
