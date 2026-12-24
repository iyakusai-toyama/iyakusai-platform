import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { LOW_COST_TEST_ONLY, PasswordHasher } from '../../src/server/login/password.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { TaskServiceError, type TaskBackend } from '../../src/server/tasks/client.js';
import { emptyLinkState, TaskLinkStore } from '../../src/server/tasks/links.js';
import type { TaskRuntime } from '../../src/server/tasks/routes.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from '../mailbox/helpers.js';
import { CHAIR, MEMBER, OTHER, PASSWORD, register, setup } from './helpers.js';

// /api/session's startup (2026-12-18, #314): what the home may start with before /api/tasks/context and
// /api/mail/status answer. Worked out in this process only: the Task service is never asked, and the answer is the
// one /api/mail/status gives. Synthetic accounts only.

const ORIGIN = `http://${TEST_HOST}`;
const HOUR = 3_600_000;

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore | null;
let app: FastifyInstance;
/** Calls that reached the Task service (it is down: every call fails). */
let taskCalls: number;
/** The principals with a task identity. */
let bound: Set<string>;

function downTaskRuntime(): TaskRuntime {
  const client = new Proxy({} as TaskBackend, {
    get: () => async () => {
      taskCalls += 1;
      throw new TaskServiceError('unavailable', 0, null);
    },
  });
  return { client, bridge: { taskUserFor: (id) => (bound.has(id) ? `discord-${id.length}` : null), taskUsers: () => [] }, links: new TaskLinkStore(emptyLinkState(), null) };
}

async function build(o: { mailbox?: boolean; tasks?: boolean; mailChanges?: Record<string, unknown> } = {}) {
  const config = o.mailbox === false ? null : testMailboxConfig(path.join(dir, 'mail'), { idleHours: 12, ...o.mailChanges }, randomBytes(32));
  mail = config ? new MailboxStore(config.dataDir, config.restrictedSenderDomains) : null;
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    ...(config && mail ? { mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), remoteImages: async () => null } } : {}),
    ...(o.tasks === false ? {} : { tasks: downTaskRuntime() }),
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-session-startup-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [OTHER]: '合成 花子' } }));
  ctx = setup();
  taskCalls = 0;
  bound = new Set();
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function get(url: string, cookie?: string) {
  const res = await app.inject({ method: 'GET', url, headers: { host: TEST_HOST, ...(cookie ? { cookie } : {}) } });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: res.json() as any };
}

async function signIn(uid: string, studentId: string) {
  const { initialLoginId } = await register(ctx, uid, studentId);
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: studentId, password: PASSWORD }) });
  expect(login.statusCode).toBe(200);
  const setCookie = login.headers['set-cookie'];
  return { cookie: String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!, id: initialLoginId };
}

describe('the session startup', () => {
  it('says the task identity and the mailbox as /api/mail/status does, without asking the Task service', async () => {
    await build();
    const member = await signIn(MEMBER, '21000002');
    const other = await signIn(OTHER, '21000003');
    bound.add(member.id);
    const session = await get('/api/session', member.cookie);
    const confirm = { hours: 12, remainingSeconds: 12 * 3600, passkey: false };
    expect(session.json.startup).toEqual({ tasks: { enabled: true, bound: true }, mail: { enabled: true, canOpen: true, reauthRequired: false }, confirm });
    expect((await get('/api/session', other.cookie)).json.startup).toEqual({ tasks: { enabled: true, bound: false }, mail: { enabled: true, canOpen: true, reauthRequired: false }, confirm });
    expect(taskCalls).toBe(0);
    const status = (await get('/api/mail/status', member.cookie)).json;
    expect({ canOpen: status.canOpen, reauthRequired: status.reauthRequired }).toEqual({ canOpen: true, reauthRequired: false });
    // The other items are as before.
    expect(session.json).toMatchObject({ demoAuthentication: false, authMode: 'discord', user: { id: member.id }, degraded: false, sessionDays: 14 });
  });

  it('follows the lock of the mail, and reading the session is not mail use', async () => {
    await build();
    const member = await signIn(MEMBER, '21000002');
    ctx.clock.now += 11 * HOUR;
    expect((await get('/api/session', member.cookie)).json.startup.mail.reauthRequired).toBe(false);
    ctx.clock.now += 2 * HOUR;
    expect((await get('/api/session', member.cookie)).json.startup.mail).toEqual({ enabled: true, canOpen: true, reauthRequired: true });
    expect((await get('/api/mail/status', member.cookie)).json).toMatchObject({ canOpen: true, reauthRequired: true });
  });

  it('says the mailbox is not open to an account outside the trial list', async () => {
    await build({ mailChanges: { previewDiscordUserIds: [CHAIR] } });
    const member = await signIn(MEMBER, '21000002');
    expect((await get('/api/session', member.cookie)).json.startup.mail).toEqual({ enabled: true, canOpen: false, reauthRequired: false });
    expect((await get('/api/mail/status', member.cookie)).json).toMatchObject({ canOpen: false, reauthRequired: false });
  });

  it('says there is no committee mailbox and no tasks where the server has none', async () => {
    await build({ mailbox: false, tasks: false });
    const member = await signIn(MEMBER, '21000002');
    expect((await get('/api/session', member.cookie)).json.startup).toEqual({ tasks: { enabled: false, bound: false }, mail: null, confirm: { hours: 12, remainingSeconds: 12 * 3600, passkey: false } });
    expect((await get('/api/mail/status', member.cookie)).status).toBe(404);
  });

  it('has none when signed out', async () => {
    await build();
    const session = await get('/api/session');
    expect(session.json.user).toBeNull();
    expect(session.json).not.toHaveProperty('startup');
  });

  it('still answers while the Bot host is unreachable (the last confirmed membership)', async () => {
    await build();
    const member = await signIn(MEMBER, '21000002');
    bound.add(member.id);
    ctx.host.down = true;
    ctx.clock.now += 1 * HOUR;
    const session = await get('/api/session', member.cookie);
    expect(session.status).toBe(200);
    expect(session.json).toMatchObject({ degraded: true, startup: { tasks: { enabled: true, bound: true }, mail: { canOpen: true, reauthRequired: false } } });
    expect(taskCalls).toBe(0);
  });
});

describe('temporary staff', () => {
  const savedRange = process.env.SMM_TEMPORARY_STAFF_RANGE;
  afterEach(() => {
    if (savedRange === undefined) delete process.env.SMM_TEMPORARY_STAFF_RANGE;
    else process.env.SMM_TEMPORARY_STAFF_RANGE = savedRange;
  });

  it('gets no startup (the session is as before)', async () => {
    process.env.SMM_TEMPORARY_STAFF_RANGE = '00000100-00000199';
    const password = await new PasswordHasher({ lowCostTestProfile: LOW_COST_TEST_ONLY }).hash(PASSWORD);
    const uid = 'staff:00000150';
    ctx.store.transact((s) => {
      s.accounts[uid] = {
        accountType: 'temporary_staff', initialLoginId: 'iy-00000150', guildId: null, discordUserId: uid, joinEpochMs: null, version: 1, status: 'active', password,
        taskUserId: null, existingRoleIds: [], issueTimes: [], loginFailures: [], registrationFailures: [], pending: null, studentId: '00000150', memberVerifiedAt: null,
      };
    });
    await build();
    bound.add('iy-00000150');
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: '00000150', password: PASSWORD }) });
    expect(login.statusCode).toBe(200);
    const setCookie = login.headers['set-cookie'];
    const session = await get('/api/session', String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!);
    expect(session.json).toMatchObject({ user: { id: 'iy-00000150' }, account: { temporaryStaff: true } });
    expect(session.json).not.toHaveProperty('startup');
  });
});
