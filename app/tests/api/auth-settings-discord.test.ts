import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AUTH_SETTINGS_FILE } from '../../src/server/discord-auth/auth-settings.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { setSavedStaffRange } from '../../src/server/discord-auth/temporary-staff.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { LOW_COST_TEST_ONLY, PasswordHasher } from '../../src/server/login/password.js';
import { signedHeaders } from '../../src/server/tasks/signing.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, GUILD, makeSetters, MEMBER, OTHER, PASSWORD, register, ROLE_PLANNING, setup, SHARED_PC } from '../discord-auth/helpers.js';

// 登録と臨時スタッフ (2026-12-11) over HTTP: only the master administrators may use it (404 for everyone else); with
// nothing saved it shows the first values and where they come from; each save applies at once (the Bot host's bulk
// issue, sign-ins of a shared account), sends the version it read, and is refused with the reason when it would lock
// people out or stop the app. Synthetic IDs, names and numbers only.

const DAY = 86_400_000;
const HOUR = 3_600_000;
const STAFF = '99000150';

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;
const savedRange = process.env.SMM_TEMPORARY_STAFF_RANGE;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function call(token: string, method: 'GET' | 'PUT', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: `__Host-iy_session=${token}`, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
}

/** The Bot host's signed bulk issue (dry run) for a member who has not registered, as http.test.ts sends it. */
async function bulkIssue(): Promise<number> {
  const newcomer = '1000000000000001007';
  ctx.host.join(newcomer);
  const text = JSON.stringify({ guildId: GUILD, discordUserId: newcomer, source: 'committee_bulk_issue', expiresAt: ctx.clock.now + 4 * DAY, dryRun: true });
  const headers = signedHeaders(ctx.config.bridgeKey, { client: 'iyakusai-bot', method: 'POST', path: '/v1/registration/bulk-issue', body: text, actor: '' });
  const res = await app.inject({ method: 'POST', url: '/v1/registration/bulk-issue', headers: { host: TEST_HOST, 'content-type': 'application/json', ...headers }, payload: text });
  return res.statusCode;
}

async function start(options: { savable?: boolean } = {}) {
  ctx = setup(options.savable === false ? {} : { authSettingsFile: path.join(dir, AUTH_SETTINGS_FILE) });
  // The Bot host's route reads the real clock: the service uses the same here.
  ctx.clock.now = Date.now();
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-auth-settings-http-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [OTHER]: '合成 企画' } }));
  process.env.SMM_TEMPORARY_STAFF_RANGE = '99000100-99000199';
});
afterEach(async () => {
  await app?.close();
  setSavedStaffRange(undefined);
  if (savedRange === undefined) delete process.env.SMM_TEMPORARY_STAFF_RANGE;
  else process.env.SMM_TEMPORARY_STAFF_RANGE = savedRange;
  rmSync(dir, { recursive: true, force: true });
});

describe('登録と臨時スタッフ', () => {
  it('is for the master administrators only', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    // An access administrator (a setter), but not a master.
    const setter = await register(ctx, MEMBER, '21000002');
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);
    expect((await call(chair.sessionToken, 'GET', '/api/auth-settings')).status).toBe(200);
    for (const token of [setter.sessionToken, member.sessionToken]) {
      expect((await call(token, 'GET', '/api/auth-settings')).status).toBe(404);
      expect((await call(token, 'PUT', '/api/auth-settings/bulk-registration', { until: null, expectedVersion: 0 })).status).toBe(404);
      expect((await call(token, 'PUT', '/api/auth-settings/shared-accounts', { accounts: [], expectedVersion: 0 })).status).toBe(404);
      expect((await call(token, 'PUT', '/api/auth-settings/temporary-staff-range', { range: null, expectedVersion: 0 })).status).toBe(404);
    }
    expect(existsSync(path.join(dir, AUTH_SETTINGS_FILE))).toBe(false);
  });

  it('is not there without a place to save the settings', async () => {
    await start({ savable: false });
    const chair = await register(ctx, CHAIR, '21000001');
    expect((await call(chair.sessionToken, 'GET', '/api/auth-settings')).status).toBe(404);
  });

  it('shows the first values, where they come from and the staff accounts there are', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const res = await call(chair.sessionToken, 'GET', '/api/auth-settings');
    expect(res.json).toEqual({
      version: 0,
      unreadable: null,
      bulkRegistration: { source: 'config', until: null, open: false, updatedAt: null, updatedByName: null },
      sharedAccounts: { source: 'config', accounts: [{ discordUserId: SHARED_PC, note: '', account: null }], updatedAt: null, updatedByName: null },
      temporaryStaff: {
        source: 'environment',
        range: { first: '99000100', last: '99000199' },
        disabled: false,
        accounts: { total: 0, active: 0, lowest: null, highest: null },
        updatedAt: null,
        updatedByName: null,
      },
      history: [],
    });
  });

  it('opens the bulk issue to the Bot host at once, for eight days at most, and closes it', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const t = chair.sessionToken;
    expect(await bulkIssue()).toBe(401);
    const until = new Date(ctx.clock.now + 2 * HOUR);
    expect((await call(t, 'PUT', '/api/auth-settings/bulk-registration', { until: new Date(ctx.clock.now + 193 * HOUR).toISOString(), expectedVersion: 0 })).status).toBe(422);
    expect((await call(t, 'PUT', '/api/auth-settings/bulk-registration', { until: '2026-12-11 23:59', expectedVersion: 0 })).status).toBe(422);
    const opened = await call(t, 'PUT', '/api/auth-settings/bulk-registration', { until: until.toISOString(), expectedVersion: 0 });
    expect(opened.status).toBe(200);
    expect(opened.json).toMatchObject({ version: 1, bulkRegistration: { source: 'saved', until: until.toISOString(), open: true, updatedByName: '合成 委員長' } });
    expect(opened.json.history).toEqual([{ at: expect.any(String), actorName: '合成 委員長', kind: 'bulk', before: null, after: until.toISOString() }]);
    expect(await bulkIssue()).toBe(200);
    expect((await call(t, 'PUT', '/api/auth-settings/bulk-registration', { until: null, expectedVersion: 0 })).status).toBe(409);
    const closed = await call(t, 'PUT', '/api/auth-settings/bulk-registration', { until: null, expectedVersion: 1 });
    expect(closed.json.bulkRegistration).toMatchObject({ until: null, open: false });
    expect(await bulkIssue()).toBe(401);
  });

  it('keeps a shared account out at once, and refuses a master with the reason', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const other = await register(ctx, OTHER, '21000003');
    const t = chair.sessionToken;
    expect((await call(other.sessionToken, 'GET', '/api/session')).json.user).not.toBeNull();
    const saved = await call(t, 'PUT', '/api/auth-settings/shared-accounts', { accounts: [{ discordUserId: ` ${OTHER} `, note: ' 合成の部室 PC ' }], expectedVersion: 0 });
    expect(saved.status).toBe(200);
    expect(saved.json.sharedAccounts).toMatchObject({ source: 'saved', accounts: [{ discordUserId: OTHER, note: '合成の部室 PC', account: { name: '合成 企画', status: 'active' } }] });
    expect(saved.json.history[0]).toMatchObject({ kind: 'shared', added: [OTHER], removed: [SHARED_PC] });
    // Signed out on the next request: the account may no longer sign in.
    expect((await call(other.sessionToken, 'GET', '/api/session')).json.user ?? null).toBeNull();

    const master = await call(t, 'PUT', '/api/auth-settings/shared-accounts', { accounts: [{ discordUserId: CHAIR, note: '' }], expectedVersion: 1 });
    expect(master.status).toBe(422);
    expect(master.json.message).toContain('委員長');
    expect((await call(t, 'PUT', '/api/auth-settings/shared-accounts', { accounts: [{ discordUserId: '12345', note: '' }], expectedVersion: 1 })).status).toBe(422);
    expect(JSON.parse(readFileSync(path.join(dir, AUTH_SETTINGS_FILE), 'utf8')).sharedAccounts.accounts).toEqual([{ discordUserId: OTHER, note: '合成の部室 PC' }]);
  });

  it('refuses a staff range that would take in a member or leave out a staff account, and saves one that keeps them', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const t = chair.sessionToken;
    const members = await call(t, 'PUT', '/api/auth-settings/temporary-staff-range', { range: { first: '21000000', last: '21000009' }, expectedVersion: 0 });
    expect(members.status).toBe(422);
    expect(members.json.message).toContain('学籍番号');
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
    const outside = await call(t, 'PUT', '/api/auth-settings/temporary-staff-range', { range: { first: '99000160', last: '99000199' }, expectedVersion: 0 });
    expect(outside.status).toBe(422);
    expect(outside.json.message).toContain('外れます');
    expect((await call(t, 'PUT', '/api/auth-settings/temporary-staff-range', { range: { first: '9900015', last: '99000199' }, expectedVersion: 0 })).status).toBe(422);
    const saved = await call(t, 'PUT', '/api/auth-settings/temporary-staff-range', { range: { first: '９９０００１５０', last: '99000150' }, expectedVersion: 0 });
    expect(saved.status).toBe(200);
    expect(saved.json.temporaryStaff).toMatchObject({ source: 'saved', range: { first: STAFF, last: STAFF }, accounts: { total: 1, active: 1, lowest: STAFF, highest: STAFF }, updatedByName: '合成 委員長' });
  });
});
