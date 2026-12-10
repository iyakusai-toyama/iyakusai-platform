import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_SETTINGS_FILE } from '../../src/server/discord-auth/auth-settings.js';
import { applyRestoreMasterRequest, RESTORE_MASTER_REQUEST, restoreMasterRequestFile, writeRestoreMasterRequest } from '../../src/server/discord-auth/restore-master.js';
import { AccountStore } from '../../src/server/discord-auth/store.js';
import { setSavedStaffRange } from '../../src/server/discord-auth/temporary-staff.js';
import { LOW_COST_TEST_ONLY, PasswordHasher } from '../../src/server/login/password.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, setup } from './helpers.js';

// The way back when nobody can open the settings (2026-12-11): `cli.js restore-master <state file> <Discord ID>` checks
// the account and leaves a request; the app carries it out at its next start, after copying the account file. The
// running app's writes are never undone by it. Synthetic IDs only.

let dir: string;
let stateFile: string;
const quiet = { log: () => undefined, error: () => undefined };

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-restore-master-'));
  stateFile = path.join(dir, 'accounts.json');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The chair, then a member made the only master by the chair, who then leaves the masters to them. */
async function lockedOut() {
  const ctx = setup({ store: AccountStore.open(stateFile, { createIfMissing: true }) });
  const chair = await register(ctx, CHAIR, '21000001');
  const member = await register(ctx, MEMBER, '21000002');
  ctx.service.setAccessManager(CHAIR, { initialLoginId: member.initialLoginId, role: 'master', expectedVersion: 0 });
  ctx.service.setAccessManager(MEMBER, { initialLoginId: chair.initialLoginId, role: 'none', expectedVersion: 1 });
  return { ctx, chair, member };
}

const stateOf = () => JSON.parse(readFileSync(stateFile, 'utf8'));

describe('the command', () => {
  it('leaves a request for an active committee account and refuses anyone else, reading the account file only', async () => {
    const { ctx } = await lockedOut();
    ctx.host.join(OTHER);
    await ctx.service.issueRegistration(OTHER);
    const before = readFileSync(stateFile, 'utf8');
    expect(() => writeRestoreMasterRequest(stateFile, stateOf(), '1000000000000009999', 1)).toThrow('アカウントがありません');
    expect(() => writeRestoreMasterRequest(stateFile, stateOf(), OTHER, 1)).toThrow('登録の途中');
    expect(() => writeRestoreMasterRequest(stateFile, stateOf(), 'chair', 1)).toThrow('Discord の ID');
    expect(existsSync(restoreMasterRequestFile(stateFile))).toBe(false);
    // A master already: nothing is left.
    expect(writeRestoreMasterRequest(stateFile, stateOf(), MEMBER, 1)).toEqual({ initialLoginId: 'iy-00000002', alreadyMaster: true });
    expect(existsSync(restoreMasterRequestFile(stateFile))).toBe(false);
    expect(writeRestoreMasterRequest(stateFile, stateOf(), CHAIR, 1)).toEqual({ initialLoginId: 'iy-00000001', alreadyMaster: false });
    expect(JSON.parse(readFileSync(restoreMasterRequestFile(stateFile), 'utf8'))).toMatchObject({ version: 1, discordUserId: CHAIR });
    expect(readFileSync(stateFile, 'utf8')).toBe(before);
  });

  it('runs as the operator types it, and check says a request is waiting', async () => {
    await lockedOut();
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/discord-auth/cli.ts'), ...args], { encoding: 'utf8', stdio: 'pipe' });
    const out = cli('restore-master', stateFile, CHAIR);
    expect(out).toContain('iy-00000001');
    expect(out).not.toContain(CHAIR);
    expect(existsSync(restoreMasterRequestFile(stateFile))).toBe(true);
    const checked = cli('check', stateFile);
    expect(checked).toContain('マスター管理者 1 人');
    expect(checked).toContain('次の起動を待っています');
    expect(() => cli('restore-master', stateFile, '1000000000000009999')).toThrow();
  }, 60_000);

  it('checks the staff accounts against the range saved on the settings screen, not only the environment’s', async () => {
    const env = { ...process.env, SMM_TEMPORARY_STAFF_RANGE: '99000100-99000149' };
    const ctx = setup({ store: AccountStore.open(stateFile, { createIfMissing: true }), authSettingsFile: path.join(dir, AUTH_SETTINGS_FILE) });
    try {
      await register(ctx, CHAIR, '21000001');
      await register(ctx, MEMBER, '21000002');
      ctx.service.setTemporaryStaffRange(CHAIR, [99000150, 99000199], 0);
      const password = await new PasswordHasher({ lowCostTestProfile: LOW_COST_TEST_ONLY }).hash(PASSWORD);
      ctx.store.transact((s) => {
        s.accounts['staff:99000150'] = {
          accountType: 'temporary_staff',
          initialLoginId: 'iy-99000150',
          guildId: null,
          discordUserId: 'staff:99000150',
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
          studentId: '99000150',
          memberVerifiedAt: null,
        };
      });
    } finally {
      setSavedStaffRange(undefined);
    }
    // The command runs in a process of its own, with the environment's range only (as `docker exec` does).
    const cli = (...args: string[]) =>
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', 'tsx', path.resolve('src/server/discord-auth/cli.ts'), ...args], { encoding: 'utf8', stdio: 'pipe', env });
    expect(cli('check', stateFile)).toContain('形式は正しいです');
    expect(cli('restore-master', stateFile, MEMBER)).toContain('iy-00000002');
  }, 60_000);
});

describe('the start of the app', () => {
  it('makes the member a master after copying the account file, and sets the request aside', async () => {
    const { ctx, chair } = await lockedOut();
    writeRestoreMasterRequest(stateFile, stateOf(), CHAIR, 1);
    // The running app goes on writing after the command: nothing it wrote is lost.
    ctx.clock.now += 1000;
    await ctx.service.login({ loginId: '21000002', password: PASSWORD });
    const written = stateOf().revision;

    // The next start (the same file opened again).
    const started = setup({ store: AccountStore.open(stateFile) });
    expect(applyRestoreMasterRequest({ stateFile, service: started.service, now: () => started.clock.now, log: quiet })).toEqual({ kind: 'restored', initialLoginId: chair.initialLoginId });
    expect(started.service.isMasterAccount(CHAIR)).toBe(true);
    expect(started.service.isMasterAccount(MEMBER)).toBe(true);
    const after = stateOf();
    expect(after.revision).toBe(written + 1);
    expect(after.accessManagers.history.at(-1)).toMatchObject({ actor: CHAIR, target: CHAIR, before: 'none', after: 'master', via: 'restore' });
    const names = readdirSync(dir);
    const copy = names.find((n) => n.startsWith('accounts.before-restore-master-'));
    expect(copy).toBeDefined();
    expect(JSON.parse(readFileSync(path.join(dir, copy!), 'utf8')).revision).toBe(written);
    expect(names).not.toContain(RESTORE_MASTER_REQUEST);
    expect(names.some((n) => n.startsWith('restore-master.applied-'))).toBe(true);
    // Nothing more at the start after.
    expect(applyRestoreMasterRequest({ stateFile, service: started.service, log: quiet })).toEqual({ kind: 'none' });
  });

  it('sets aside a request it cannot carry out, starting as it is', async () => {
    const { ctx } = await lockedOut();
    writeRestoreMasterRequest(stateFile, stateOf(), CHAIR, 1);
    // The chair left the server meanwhile.
    ctx.host.members.get(CHAIR)!.active = false;
    ctx.clock.now += 600_001;
    await expect(ctx.service.login({ loginId: '21000001', password: PASSWORD })).rejects.toThrow();
    const started = setup({ store: AccountStore.open(stateFile) });
    expect(applyRestoreMasterRequest({ stateFile, service: started.service, log: quiet })).toEqual({ kind: 'refused', reason: 'inactive' });
    expect(started.service.isMasterAccount(CHAIR)).toBe(false);
    expect(readdirSync(dir).some((n) => n.startsWith('restore-master.refused-'))).toBe(true);
    expect(readdirSync(dir).some((n) => n.startsWith('accounts.before-restore-master-'))).toBe(false);

    writeFileSync(restoreMasterRequestFile(stateFile), '{');
    expect(applyRestoreMasterRequest({ stateFile, service: started.service, log: quiet })).toEqual({ kind: 'refused', reason: 'unreadable' });
  });
});
