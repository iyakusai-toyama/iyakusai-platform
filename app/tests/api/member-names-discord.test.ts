import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MEMBER_NAMES_FILE, NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { PassUseStore } from '../../src/server/pass-uses/store.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, makeSetters, MEMBER, OTHER, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// 委員の氏名 (2026-12-07) over HTTP: only the master administrators may use it (404 for everyone else); the members
// are listed with their roster names, those without one first; a save sets one name, applies at once, copies the roster
// file the first time and sends the version it read; no error message repeats a name. Synthetic IDs and names only.

const NEWCOMER = '1000000000000001004';
const LEAVER = '1000000000000001005';
const NOT_REGISTERED = '1000000000000001006';

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;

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

const rosterFile = () => path.join(dir, 'names.json');
const savedFile = () => path.join(dir, MEMBER_NAMES_FILE);

async function start(options: { savable?: boolean; saved?: string; passUses?: PassUseStore } = {}) {
  if (options.saved !== undefined) writeFileSync(savedFile(), options.saved);
  ctx = setup();
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    passUses: options.passUses ?? null,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: {
      service: ctx.service,
      store: ctx.store,
      config: ctx.config,
      names: options.savable === false ? new NameRoster(rosterFile()) : new NameRoster(rosterFile(), savedFile()),
      audit: ctx.audit,
      publicOrigin: null,
      publicHost: null,
      trustedProxies: new Set(),
    },
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-member-names-http-'));
  writeFileSync(rosterFile(), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [NOT_REGISTERED]: '合成 未登録' } }));
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('委員の氏名', () => {
  it('is for the master administrators only', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    // An access administrator (a setter), but not a master.
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);

    expect((await call(chair.sessionToken, 'GET', '/api/member-names')).status).toBe(200);
    for (const token of [setter.sessionToken, member.sessionToken]) {
      expect((await call(token, 'GET', '/api/member-names')).status).toBe(404);
      expect((await call(token, 'PUT', '/api/member-names', { discordUserId: OTHER, name: '合成 企画', expectedVersion: 0 })).status).toBe(404);
    }
    expect(existsSync(savedFile())).toBe(false);
  });

  it('is not there without a place to save the roster', async () => {
    await start({ savable: false });
    const chair = await register(ctx, CHAIR, '21000001');
    expect((await call(chair.sessionToken, 'GET', '/api/member-names')).status).toBe(404);
  });

  it('lists the members, those without a name first, and the names of people who are not members', async () => {
    writeFileSync(rosterFile(), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [NOT_REGISTERED]: '合成 未登録', [LEAVER]: '合成 退会' } }));
    await start();
    const chair = await register(ctx, CHAIR, '21000001', [ROLE_GENERAL_AFFAIRS]);
    await register(ctx, MEMBER, '21000002', [ROLE_PLANNING]);
    await register(ctx, OTHER, '21000003');
    // Registering now (pending) is a member too; someone who left is not.
    ctx.host.join(NEWCOMER, [ROLE_PLANNING]);
    await ctx.service.issueRegistration(NEWCOMER);
    const leaver = await register(ctx, LEAVER, '21000005');
    ctx.host.members.get(LEAVER)!.active = false;
    ctx.clock.now += 600_001;
    await expect(ctx.service.authenticate(leaver.sessionToken)).rejects.toThrow();
    const t = chair.sessionToken;
    // Someone who left is given no name here; the name they had is listed among the others.
    expect((await call(t, 'PUT', '/api/member-names', { discordUserId: LEAVER, name: '合成 別名', expectedVersion: 0 })).status).toBe(404);

    const res = await call(t, 'GET', '/api/member-names');
    expect(res.json).toMatchObject({ version: 0, source: 'config', unreadable: null, initialUnreadable: null, updatedAt: null, updatedByName: null, history: [] });
    expect(res.json.members.map((m: { discordUserId: string; name: string | null; pending: boolean }) => [m.discordUserId, m.name, m.pending])).toEqual([
      // Without a name first (by student ID; the pending one has none yet, then its login ID), then by name.
      [OTHER, null, false],
      [NEWCOMER, null, true],
      [CHAIR, '合成 委員長', false],
      [MEMBER, '合成 総務', false],
    ]);
    expect(res.json.members.find((m: { discordUserId: string }) => m.discordUserId === CHAIR)).toMatchObject({ studentId: '21000001', departments: ['総務部'] });
    expect(res.json.others).toEqual([
      { discordUserId: LEAVER, name: '合成 退会', studentId: '21000005', account: 'retired' },
      { discordUserId: NOT_REGISTERED, name: '合成 未登録', studentId: null, account: 'none' },
    ]);
  });

  it('gives every member the names and student IDs to choose from in 印刷, and nothing else about them', async () => {
    writeFileSync(rosterFile(), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [NOT_REGISTERED]: '合成 未登録', [LEAVER]: '合成 退会' } }));
    await start();
    await register(ctx, CHAIR, '21000001', [ROLE_GENERAL_AFFAIRS]);
    await register(ctx, MEMBER, '21000002', [ROLE_PLANNING]);
    // An ordinary member, without a name in the roster: not among the choices, and may choose.
    const ordinary = await register(ctx, OTHER, '21000003');
    const leaver = await register(ctx, LEAVER, '21000005');
    ctx.host.members.get(LEAVER)!.active = false;
    ctx.clock.now += 600_001;
    await expect(ctx.service.authenticate(leaver.sessionToken)).rejects.toThrow();

    const res = await call(ordinary.sessionToken, 'GET', '/api/print-forms/members');
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      members: [
        { name: '合成 委員長', studentId: '21000001', departments: ['総務部'] },
        { name: '合成 総務', studentId: '21000002', departments: ['企画部'] },
      ],
    });
    expect((await call('nobody', 'GET', '/api/print-forms/members')).status).toBe(401);
  });

  it('says who the person themselves is for 白パスの使用報告, by their name and student ID', async () => {
    const passUses = new PassUseStore(dir);
    try {
      await start({ passUses });
      const member = await register(ctx, MEMBER, '21000002', [ROLE_PLANNING]);
      const unnamed = await register(ctx, OTHER, '21000003');
      const me = { name: '合成 総務', studentId: '21000002', departments: ['企画部'] };
      expect((await call(member.sessionToken, 'GET', '/api/pass-uses')).json).toMatchObject({ uses: [], me });
      expect((await call(unnamed.sessionToken, 'GET', '/api/pass-uses')).json).toMatchObject({ uses: [], me: null });
      expect((await call('nobody', 'GET', '/api/pass-uses')).status).toBe(401);
    } finally {
      await app.close();
      passUses.close();
    }
  });

  it('saves one name at once, copying the roster file the first time, and refuses a stale version and a name it cannot keep', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const member = await register(ctx, OTHER, '21000003');
    const t = chair.sessionToken;
    const displayName = async () => (await call(member.sessionToken, 'GET', '/api/session')).json.user.displayName as string;
    expect(await displayName()).toBe('21000003');

    for (const name of ['   ', '合成\n企画', `合成${'長'.repeat(60)}`]) {
      const refused = await call(t, 'PUT', '/api/member-names', { discordUserId: OTHER, name, expectedVersion: 0 });
      expect(refused.status).toBe(422);
      // The reason, never the name.
      expect(refused.json.message).not.toContain('合成');
    }
    expect((await call(t, 'PUT', '/api/member-names', { discordUserId: 'someone', name: '合成 企画', expectedVersion: 0 })).status).toBe(400);
    expect((await call(t, 'PUT', '/api/member-names', { discordUserId: NEWCOMER, name: '合成 新人', expectedVersion: 0 })).status).toBe(404);

    const saved = await call(t, 'PUT', '/api/member-names', { discordUserId: OTHER, name: '  合成 企画 ', expectedVersion: 0 });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ version: 1, source: 'saved', updatedByName: '合成 委員長' });
    expect(saved.json.history).toEqual([{ at: expect.any(String), actorName: '合成 委員長', discordUserId: OTHER, studentId: '21000003', before: null, after: '合成 企画' }]);
    // Applies at once, without signing in again; the others' names were copied from the roster file.
    expect(await displayName()).toBe('合成 企画');
    expect(JSON.parse(readFileSync(savedFile(), 'utf8')).names).toEqual({ [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画', [NOT_REGISTERED]: '合成 未登録' });

    expect((await call(t, 'PUT', '/api/member-names', { discordUserId: OTHER, name: '合成 別名', expectedVersion: 0 })).status).toBe(409);

    // A name of someone who is not a member can be taken out; one not in the roster cannot.
    const removed = await call(t, 'PUT', '/api/member-names', { discordUserId: NOT_REGISTERED, name: null, expectedVersion: 1 });
    expect(removed.json.version).toBe(2);
    // 合成 総務 has no account in this test: still listed among the others.
    expect(removed.json.others.map((o: { discordUserId: string }) => o.discordUserId)).toEqual([MEMBER]);
    expect((await call(t, 'PUT', '/api/member-names', { discordUserId: NOT_REGISTERED, name: null, expectedVersion: 2 })).status).toBe(404);
  });

  it('starts from an empty roster only when told to, when the roster file cannot be read', async () => {
    writeFileSync(rosterFile(), '{ "version": 1, "names": ');
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const t = chair.sessionToken;
    const res = await call(t, 'GET', '/api/member-names');
    expect(res.json).toMatchObject({ source: 'config', initialUnreadable: 'JSON として読めません。' });

    const refused = await call(t, 'PUT', '/api/member-names', { discordUserId: CHAIR, name: '合成 委員長', expectedVersion: 0 });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('名簿の初期値');
    const saved = await call(t, 'PUT', '/api/member-names', { discordUserId: CHAIR, name: '合成 委員長', expectedVersion: 0, startEmpty: true });
    expect(saved.json).toMatchObject({ version: 1, source: 'saved', initialUnreadable: null });
  });

  it('says why a saved roster cannot be read, without a name, and shows the roster file’s names meanwhile', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await start({ saved: JSON.stringify({ version: 3, names: { [OTHER]: ' 合成 企画' } }) });
      const chair = await register(ctx, CHAIR, '21000001');
      const res = await call(chair.sessionToken, 'GET', '/api/member-names');
      expect(res.json).toMatchObject({ version: 0, source: 'config' });
      expect(res.json.unreadable).toContain('名前の形が正しくない項目');
      expect(res.json.unreadable).not.toContain('合成');
      expect(error.mock.calls.flat().join('\n')).not.toContain('合成');
      expect((await call(chair.sessionToken, 'GET', '/api/session')).json.user.displayName).toBe('合成 委員長');
    } finally {
      error.mockRestore();
    }
  });
});
