import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { DEPARTMENT_ROLES_FILE } from '../../src/server/discord-auth/department-roles.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, makeSetters, MEMBER, OTHER, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// ロールと部署 (2026-12-07) over HTTP: only the master administrators may use it (404 for everyone else); the
// roles are told apart by who holds them; a preview names whose departments a table would change; a save applies at
// once and sends the version it read. Synthetic Discord IDs, student IDs and names only.

const ROLE_NEW = '1000000000000002003';
const ROLE_UNHELD = '1000000000000002004';
const ROLE_STAFF = '1000000000000002099';

let dir: string;
let ctx: ReturnType<typeof setup>;
let assignments: AssignmentsStore;
let app: FastifyInstance;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function call(token: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Res> {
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

async function start(options: { saved?: string; savable?: boolean } = {}) {
  if (options.saved !== undefined) writeFileSync(path.join(dir, DEPARTMENT_ROLES_FILE), options.saved);
  ctx = setup({
    config: { departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_PLANNING]: '企画部', [ROLE_UNHELD]: '渉外課' } },
    ...(options.savable === false ? {} : { departmentRolesFile: path.join(dir, DEPARTMENT_ROLES_FILE) }),
  });
  assignments = new AssignmentsStore(path.join(dir, 'assignments'));
  for (const name of ['会計課', '会場・設備課']) assignments.createUnit({ name, parentId: null }, 'iy-00000001', '2026-12-07T00:00:00.000Z', assignments.version());
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    assignments,
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-department-roles-http-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } }));
});
afterEach(async () => {
  await app?.close();
  assignments?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('ロールと部署', () => {
  it('is for the master administrators only', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    // An access administrator (a setter), but not a master.
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);

    expect((await call(chair.sessionToken, 'GET', '/api/department-roles')).status).toBe(200);
    for (const token of [setter.sessionToken, member.sessionToken]) {
      expect((await call(token, 'GET', '/api/department-roles')).status).toBe(404);
      expect((await call(token, 'POST', '/api/department-roles/preview', { departmentRoleIds: {} })).status).toBe(404);
      expect((await call(token, 'PUT', '/api/department-roles', { departmentRoleIds: {}, expectedVersion: 0 })).status).toBe(404);
    }
    expect(ctx.service.departmentRoleTable().source).toBe('config');
  });

  it('is not there without a place to save the table', async () => {
    await start({ savable: false });
    const chair = await register(ctx, CHAIR, '21000001');
    expect((await call(chair.sessionToken, 'GET', '/api/department-roles')).status).toBe(404);
  });

  it('tells the roles apart by who holds them, keeps the roles nobody holds, and offers the departments in use', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001', [ROLE_GENERAL_AFFAIRS]);
    await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS, ROLE_NEW]);
    await register(ctx, OTHER, '21000003', [ROLE_NEW]);

    const res = await call(chair.sessionToken, 'GET', '/api/department-roles');
    expect(res.json).toMatchObject({ version: 0, source: 'config', unreadable: null, updatedAt: null, updatedByName: null });
    expect(res.json.departmentRoleIds).toEqual({ [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_PLANNING]: '企画部', [ROLE_UNHELD]: '渉外課' });
    // Roles with a department first (in the departments' order), then the others; a role of the table nobody holds stays.
    // The order is 部署の割り振り's (2026-12-11), which has none of 総務部・渉外課・企画部 here: they come in Japanese order.
    expect(res.json.roles).toEqual([
      { roleId: ROLE_PLANNING, holders: 0, examples: [] },
      { roleId: ROLE_UNHELD, holders: 0, examples: [] },
      { roleId: ROLE_GENERAL_AFFAIRS, holders: 2, examples: ['合成 総務', '合成 委員長'].sort((a, b) => a.localeCompare(b, 'ja')) },
      { roleId: ROLE_NEW, holders: 2, examples: ['合成 企画', '合成 総務'].sort((a, b) => a.localeCompare(b, 'ja')) },
    ]);
    // 部署の割り振り's 会計課 and the table's names; 会場・設備課 cannot be a department here (the app joins names with 「・」).
    // In 部署の割り振り's order (2026-12-11): its 会計課 first, the names it does not have after, in Japanese order.
    expect(res.json.candidates).toEqual(['会計課', '企画部', '渉外課', '総務部']);
    expect(res.json.unusableCandidates).toEqual(['会場・設備課']);
    expect(res.json.withoutDepartment).toEqual({ count: 1, examples: ['合成 企画'] });
  });

  it('previews, saves at once, refuses a stale version and a name the app cannot use, and keeps a record', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001', [ROLE_GENERAL_AFFAIRS]);
    const member = await register(ctx, OTHER, '21000003', [ROLE_NEW]);
    const t = chair.sessionToken;
    const roleLabel = async () => (await call(member.sessionToken, 'GET', '/api/session')).json.user.roleLabel as string;
    expect(await roleLabel()).toBe('委員');

    const next = { [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_PLANNING]: '企画部', [ROLE_UNHELD]: '渉外課', [ROLE_NEW]: '  会計課 ' };
    const preview = await call(t, 'POST', '/api/department-roles/preview', { departmentRoleIds: next });
    expect(preview.status).toBe(200);
    expect(preview.json).toEqual({ changes: [{ name: '合成 企画', before: [], after: ['会計課'] }] });

    expect((await call(t, 'PUT', '/api/department-roles', { departmentRoleIds: { ...next, [ROLE_NEW]: '会場・設備課' }, expectedVersion: 0 })).status).toBe(422);
    expect((await call(t, 'PUT', '/api/department-roles', { departmentRoleIds: { ...next, [ROLE_NEW]: '委員' }, expectedVersion: 0 })).status).toBe(422);
    expect((await call(t, 'PUT', '/api/department-roles', { departmentRoleIds: { 'role-1': '会計課' }, expectedVersion: 0 })).status).toBe(400);

    const saved = await call(t, 'PUT', '/api/department-roles', { departmentRoleIds: next, expectedVersion: 0 });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ version: 1, source: 'saved', updatedByName: '合成 委員長' });
    expect(saved.json.departmentRoleIds[ROLE_NEW]).toBe('会計課');
    expect(saved.json.history).toEqual([{ at: expect.any(String), actorName: '合成 委員長', changes: [{ roleId: ROLE_NEW, before: null, after: '会計課' }] }]);
    // The member's session has the new department without signing in again.
    expect(await roleLabel()).toBe('会計課');

    // Read before the save: refused. Taking the department off again is a save like any other.
    expect((await call(t, 'PUT', '/api/department-roles', { departmentRoleIds: {}, expectedVersion: 0 })).status).toBe(409);
    const removed = await call(t, 'PUT', '/api/department-roles', { departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '総務部' }, expectedVersion: 1 });
    expect(removed.json).toMatchObject({ version: 2, departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '総務部' } });
    expect(await roleLabel()).toBe('委員');
    expect(JSON.parse(readFileSync(path.join(dir, DEPARTMENT_ROLES_FILE), 'utf8'))).toMatchObject({ version: 2, departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '総務部' } });
  });

  it('refuses a table that would make the master saving 臨時スタッフ (the screen would close to them)', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001', [ROLE_STAFF]);
    const res = await call(chair.sessionToken, 'PUT', '/api/department-roles', { departmentRoleIds: { [ROLE_STAFF]: '臨時スタッフ' }, expectedVersion: 0 });
    expect(res.status).toBe(422);
    expect(res.json.message).toContain('臨時スタッフ');
    expect((await call(chair.sessionToken, 'GET', '/api/department-roles')).status).toBe(200);
  });

  it('says why a saved table cannot be read, works on the configuration’s meanwhile, and is put right by a save', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await start({ saved: '{"version": 4, "departmentRoleIds": {"x": "会計課"}}' });
      const chair = await register(ctx, CHAIR, '21000001', [ROLE_GENERAL_AFFAIRS]);
      const res = await call(chair.sessionToken, 'GET', '/api/department-roles');
      expect(res.json).toMatchObject({ version: 0, source: 'config', departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '総務部' } });
      expect(res.json.unreadable).toContain('ロールの ID');
      expect((await call(chair.sessionToken, 'GET', '/api/session')).json.user.roleLabel).toBe('総務部');

      const fixed = await call(chair.sessionToken, 'PUT', '/api/department-roles', { departmentRoleIds: res.json.departmentRoleIds, expectedVersion: 0 });
      expect(fixed.json).toMatchObject({ version: 1, source: 'saved', unreadable: null });
    } finally {
      error.mockRestore();
    }
  });
});
