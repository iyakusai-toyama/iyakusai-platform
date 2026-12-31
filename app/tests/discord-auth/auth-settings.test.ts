import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTH_SETTINGS_FILE, AuthSettings } from '../../src/server/discord-auth/auth-settings.js';
import { AuthSettingsError } from '../../src/server/discord-auth/service.js';
import { AccountStore } from '../../src/server/discord-auth/store.js';
import { isStaffStudentId, isTemporaryStaffId, setSavedStaffRange } from '../../src/server/discord-auth/temporary-staff.js';
import { LOW_COST_TEST_ONLY, PasswordHasher } from '../../src/server/login/password.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, setup, SHARED_PC } from './helpers.js';

// 登録と臨時スタッフ (2026-12-11): the bulk issue's window, the shared accounts and the temporary staff range, saved by a
// master on the settings screen. Before any save the first values apply unchanged (discord-auth.json and the
// environment); a save applies at once and stays after a restart; values that would lock people out or stop the app are
// refused. Synthetic IDs and numbers only.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ENV_RANGE = '99000100-99000199';
const STAFF = '99000150';
const NEW_SHARED = '1000000000000001888';

let dir: string;
const savedEnv = { range: process.env.SMM_TEMPORARY_STAFF_RANGE, disabled: process.env.SMM_TEMPORARY_STAFF_DISABLED };
const file = () => path.join(dir, AUTH_SETTINGS_FILE);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-auth-settings-'));
  process.env.SMM_TEMPORARY_STAFF_RANGE = ENV_RANGE;
  delete process.env.SMM_TEMPORARY_STAFF_DISABLED;
});
afterEach(() => {
  setSavedStaffRange(undefined);
  for (const [name, value] of [['SMM_TEMPORARY_STAFF_RANGE', savedEnv.range], ['SMM_TEMPORARY_STAFF_DISABLED', savedEnv.disabled]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

async function staffAccount(ctx: ReturnType<typeof setup>, number: string) {
  const password = await new PasswordHasher({ lowCostTestProfile: LOW_COST_TEST_ONLY }).hash(PASSWORD);
  ctx.store.transact((s) => {
    s.accounts[`staff:${number}`] = {
      accountType: 'temporary_staff',
      initialLoginId: `iy-${number}`,
      guildId: null,
      discordUserId: `staff:${number}`,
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
      studentId: number,
      memberVerifiedAt: null,
    };
  });
}

const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof AuthSettingsError) return err.code;
    throw err;
  }
  return 'saved';
};

describe('before anything is saved here', () => {
  it('applies the first values as they are and writes nothing', async () => {
    const ctx = setup({ authSettingsFile: file(), config: { bulkRegistrationUntil: 1_760_000_000_000 + HOUR } });
    await register(ctx, CHAIR, '21000001');
    const s = ctx.service.authSettingsState();
    expect(s).toMatchObject({ version: 0, unreadable: null, history: [] });
    expect(s.bulk).toEqual({ source: 'config', until: 1_760_000_000_000 + HOUR, updatedAt: null, updatedBy: null });
    expect(s.shared).toMatchObject({ source: 'config', accounts: [{ discordUserId: SHARED_PC, note: '' }] });
    expect(s.staff).toMatchObject({ source: 'environment', range: [99000100, 99000199] });
    expect(ctx.service.bulkRegistrationOpen()).toBe(true);
    expect(ctx.service.permitsRegistrationSubject(SHARED_PC)).toBe(false);
    expect(ctx.service.permitsRegistrationSubject(NEW_SHARED)).toBe(true);
    expect(isStaffStudentId(STAFF)).toBe(true);
    // A change of the first values still applies while nothing is saved (the configuration is read on every use).
    ctx.config.bulkRegistrationUntil = null;
    expect(ctx.service.bulkRegistrationOpen()).toBe(false);
    expect(existsSync(file())).toBe(false);
  });
});

describe('the bulk issue window', () => {
  it('opens for at most eight days, closes, applies at once and stays after a restart', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    const now = ctx.clock.now;
    expect(ctx.service.bulkRegistrationOpen()).toBe(false);
    expect(refusal(() => ctx.service.setBulkRegistration(CHAIR, now + 8 * DAY + 1, 0))).toBe('invalid');
    expect(refusal(() => ctx.service.setBulkRegistration(CHAIR, now - 1, 0))).toBe('invalid');
    ctx.service.setBulkRegistration(CHAIR, now + 8 * DAY, 0);
    expect(ctx.service.bulkRegistrationOpen()).toBe(true);
    expect(ctx.service.authSettingsState().bulk).toMatchObject({ source: 'saved', until: now + 8 * DAY, updatedBy: CHAIR });
    // The configuration no longer applies once saved here.
    ctx.config.bulkRegistrationUntil = null;
    expect(ctx.service.bulkRegistrationOpen()).toBe(true);
    ctx.clock.now += 8 * DAY;
    expect(ctx.service.bulkRegistrationOpen()).toBe(false);
    expect(refusal(() => ctx.service.setBulkRegistration(CHAIR, null, 0))).toBe('conflict');
    ctx.service.setBulkRegistration(CHAIR, null, 1);
    const again = new AuthSettings(file(), ctx.config);
    expect(again.current()).toMatchObject({ version: 2, bulk: { source: 'saved', until: null } });
    expect(again.current().history.map((h) => h.change)).toEqual([
      { kind: 'bulk', before: null, after: new Date(now + 8 * DAY).toISOString() },
      { kind: 'bulk', before: new Date(now + 8 * DAY).toISOString(), after: null },
    ]);
  });

  it('is changed by a master only, and not where there is no file', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    await register(ctx, MEMBER, '21000002');
    expect(refusal(() => ctx.service.setBulkRegistration(MEMBER, ctx.clock.now + HOUR, 0))).toBe('forbidden');
    const plain = setup();
    await register(plain, CHAIR, '21000001');
    expect(plain.service.authSettingsSavable).toBe(false);
    expect(refusal(() => plain.service.setBulkRegistration(CHAIR, plain.clock.now + HOUR, 0))).toBe('forbidden');
    expect(existsSync(file())).toBe(false);
  });
});

describe('the shared accounts', () => {
  it('replace the first list, keep people out of registration and sign-in at once, and come back after a restart', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    const other = await register(ctx, OTHER, '21000003');
    ctx.service.setSharedAccounts(CHAIR, [{ discordUserId: OTHER, note: '部室の PC' }], 0);
    expect(ctx.service.permitsRegistrationSubject(OTHER)).toBe(false);
    // The first list's account may register now.
    expect(ctx.service.permitsRegistrationSubject(SHARED_PC)).toBe(true);
    await expect(ctx.service.authenticate(other.sessionToken)).rejects.toThrow();
    expect(new AuthSettings(file(), ctx.config).excludedSharedIds()).toEqual([OTHER]);
    expect(ctx.service.authSettingsState().history.at(-1)!.change).toEqual({ kind: 'shared', added: [OTHER], removed: [SHARED_PC] });
  });

  it('refuse a master (oneself too), the first master and IDs or notes the app cannot keep', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    await register(ctx, MEMBER, '21000002');
    ctx.service.setAccessManager(CHAIR, { initialLoginId: 'iy-00000002', role: 'master', expectedVersion: 0 });
    expect(refusal(() => ctx.service.setSharedAccounts(CHAIR, [{ discordUserId: MEMBER, note: '' }], 0))).toBe('locks_out');
    expect(refusal(() => ctx.service.setSharedAccounts(MEMBER, [{ discordUserId: MEMBER, note: '' }], 0))).toBe('locks_out');
    // The chair is no longer a master here, yet the first master is never a shared account.
    ctx.service.setAccessManager(MEMBER, { initialLoginId: 'iy-00000001', role: 'none', expectedVersion: 1 });
    expect(refusal(() => ctx.service.setSharedAccounts(MEMBER, [{ discordUserId: CHAIR, note: '' }], 0))).toBe('invalid');
    expect(refusal(() => ctx.service.setSharedAccounts(MEMBER, [{ discordUserId: '12', note: '' }], 0))).toBe('invalid');
    expect(refusal(() => ctx.service.setSharedAccounts(MEMBER, [{ discordUserId: NEW_SHARED, note: '' }, { discordUserId: NEW_SHARED, note: '' }], 0))).toBe('invalid');
    expect(refusal(() => ctx.service.setSharedAccounts(MEMBER, [{ discordUserId: NEW_SHARED, note: 'あ'.repeat(1_001) }], 0))).toBe('invalid');
    expect(refusal(() => ctx.service.setSharedAccounts(MEMBER, [{ discordUserId: NEW_SHARED, note: '' }], 0))).toBe('saved');
    expect(existsSync(file())).toBe(true);
  });

  it('take any number of accounts and long notes, written so that an older version still reads the file', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    const accounts = Array.from({ length: 60 }, (_, i) => ({ discordUserId: `10000000000000030${String(i).padStart(2, '0')}`, note: i === 0 ? `${'あ'.repeat(39)} ${'い'.repeat(200)}` : '' }));
    ctx.service.setSharedAccounts(CHAIR, accounts, 0);
    expect(new AuthSettings(file(), ctx.config).current().shared.accounts).toEqual(accounts);
    // The versions before 2026-12-31 refuse the whole file past 50 accounts or 40 characters of a note.
    const written = (JSON.parse(readFileSync(file(), 'utf8')) as { sharedAccounts: { accounts: { note: string }[] } }).sharedAccounts.accounts;
    expect(written).toHaveLength(50);
    expect(written.every((a) => a.note.length <= 40 && a.note === a.note.trim())).toBe(true);
  });
});

describe('the temporary staff range', () => {
  it('is refused when a committee account would fall inside it or a staff account outside it', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    await register(ctx, MEMBER, '21000002');
    const save = (range: readonly [number, number] | null) => refusal(() => ctx.service.setTemporaryStaffRange(CHAIR, range, 0));
    // A member's student ID; a member's login ID (iy-00000002); the next login IDs to be given.
    expect(save([21000000, 21000009])).toBe('members_inside');
    expect(save([1, 99])).toBe('members_inside');
    expect(save([500, 600])).toBe('members_inside');
    // More than ten million numbers (a tenth of the eight-digit ones).
    expect(save([80000000, 90000000])).toBe('invalid');
    await staffAccount(ctx, STAFF);
    expect(save([99000160, 99000199])).toBe('staff_outside');
    expect(save(null)).toBe('staff_outside');
    expect(existsSync(file())).toBe(false);
    expect(isStaffStudentId('99000100')).toBe(true);
  });

  it('applies at once to the whole process, keeps the staff signing in and puts itself in force before the accounts are read at start', async () => {
    const stateFile = path.join(dir, 'accounts.json');
    const store = AccountStore.open(stateFile, { createIfMissing: true });
    const ctx = setup({ authSettingsFile: file(), store });
    await register(ctx, CHAIR, '21000001');
    await staffAccount(ctx, STAFF);
    ctx.service.setTemporaryStaffRange(CHAIR, [99000150, 99000150], 0);
    expect(isStaffStudentId('99000100')).toBe(false);
    expect(isTemporaryStaffId(`staff:${STAFF}`)).toBe(true);
    expect(ctx.service.authSettingsState().staff).toMatchObject({ source: 'saved', range: [99000150, 99000150] });
    const { sessionToken } = await ctx.service.login({ loginId: STAFF, password: PASSWORD });
    expect((await ctx.service.authenticate(sessionToken)).temporaryStaff).toBe(true);
    // Every write is checked against the range in force: still fine.
    await register(ctx, MEMBER, '21000002');

    // A restart: the environment's range alone would not take the staff account any more...
    setSavedStaffRange(undefined);
    process.env.SMM_TEMPORARY_STAFF_RANGE = '99000100-99000149';
    expect(() => AccountStore.open(stateFile)).toThrow();
    // ...the settings made first put the saved range in force, as the start does (runtime.ts).
    const settings = new AuthSettings(file(), ctx.config);
    expect(settings.current().staff).toMatchObject({ source: 'saved', range: [99000150, 99000150] });
    expect(() => AccountStore.open(stateFile)).not.toThrow();
  });

  it('saves a range of a million numbers and more, up to ten million', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    await staffAccount(ctx, STAFF);
    // 1,000,001 numbers, the staff account inside.
    ctx.service.setTemporaryStaffRange(CHAIR, [98500000, 99500000], 0);
    expect(ctx.service.authSettingsState().staff).toMatchObject({ source: 'saved', range: [98500000, 99500000] });
    // Exactly ten million.
    ctx.service.setTemporaryStaffRange(CHAIR, [89500000, 99499999], 1);
    expect(isStaffStudentId('89500000')).toBe(true);
    expect(refusal(() => ctx.service.setTemporaryStaffRange(CHAIR, [89500000, 99500000], 2))).toBe('invalid');
  });

  it('still answers to SMM_TEMPORARY_STAFF_DISABLED=1, whatever was saved', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    await staffAccount(ctx, STAFF);
    ctx.service.setTemporaryStaffRange(CHAIR, [99000100, 99000199], 0);
    process.env.SMM_TEMPORARY_STAFF_DISABLED = '1';
    await expect(ctx.service.login({ loginId: STAFF, password: PASSWORD })).rejects.toThrow();
  });

  it('can be taken away when there are no staff accounts, and the summary counts them', async () => {
    const ctx = setup({ authSettingsFile: file() });
    await register(ctx, CHAIR, '21000001');
    expect(ctx.service.temporaryStaffSummary()).toEqual({ total: 0, active: 0, lowest: null, highest: null });
    ctx.service.setTemporaryStaffRange(CHAIR, null, 0);
    expect(isStaffStudentId(STAFF)).toBe(false);
    expect(ctx.service.authSettingsState().staff).toMatchObject({ source: 'saved', range: null });
    ctx.service.setTemporaryStaffRange(CHAIR, [99000100, 99000199], 1);
    await staffAccount(ctx, STAFF);
    await staffAccount(ctx, '99000101');
    expect(ctx.service.temporaryStaffSummary()).toEqual({ total: 2, active: 2, lowest: '99000101', highest: STAFF });
  });
});

describe('a saved file that cannot be read', () => {
  it('is not used at all: the first values apply, the reason is given, and a save replaces it keeping a copy', async () => {
    writeFileSync(file(), JSON.stringify({ version: 2, bulkRegistration: { until: '2026-12-11T00:00:00Z', updatedAt: 'x', updatedBy: CHAIR }, sharedAccounts: { accounts: [{ discordUserId: CHAIR, note: '' }], updatedAt: 'x', updatedBy: CHAIR } }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const ctx = setup({ authSettingsFile: file() });
      await register(ctx, CHAIR, '21000001');
      const s = ctx.service.authSettingsState();
      expect(s).toMatchObject({ version: 0, unreadable: '初めのマスター管理者（委員長）の Discord ID は入れられません。' });
      expect(s.bulk.source).toBe('config');
      expect(s.shared.source).toBe('config');
      expect(error).toHaveBeenCalledTimes(1);
      ctx.service.setBulkRegistration(CHAIR, ctx.clock.now + HOUR, 0);
      expect(ctx.service.authSettingsState()).toMatchObject({ version: 1, unreadable: null, bulk: { source: 'saved' }, shared: { source: 'config' } });
      expect(readdirSync(dir).filter((n) => n.includes('.unreadable-'))).toHaveLength(1);
      expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ version: 1, bulkRegistration: { until: new Date(ctx.clock.now + HOUR).toISOString() } });
    } finally {
      error.mockRestore();
    }
  });
});
