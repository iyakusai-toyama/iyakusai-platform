import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { setDepartmentOrder } from '../../src/shared/departments.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, OTHER, register, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// The order of departments from 部署の割り振り (2026-12-11) under the Discord login, over HTTP: the session carries it,
// and a change made on the screen orders the server's lists and the next session at once (one app, no restart).
// Synthetic Discord IDs, student IDs and names only.

const ORDER_2026 = ['役員会', '総務部', '会計課', 'システム課', '内務部', '企画課', '会場課', '外務部', '広報課', '渉外課'];

let dir: string;
let ctx: ReturnType<typeof setup>;
let store: AssignmentsStore;
let apps: FastifyInstance[];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function build(o: { assignments?: boolean } = {}): Promise<FastifyInstance> {
  const app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    ...(o.assignments === false ? {} : { assignments: store }),
  });
  apps.push(app);
  return app;
}

async function call(app: FastifyInstance, token: string, method: 'GET' | 'POST' | 'PATCH', url: string, body?: unknown): Promise<Res> {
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

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-department-order-http-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } }));
  // The table of ロールと部署 needs a place to be saved for its screen (one of the lists the server sorts) to exist.
  ctx = setup({ departmentRolesFile: path.join(dir, 'department-roles.json') });
  store = new AssignmentsStore(path.join(dir, 'assignments'));
  apps = [];
});
afterEach(async () => {
  for (const app of apps) await app.close();
  store.close();
  setDepartmentOrder(null);
  rmSync(dir, { recursive: true, force: true });
});

const unitId = (data: { units: { id: string; name: string }[] }, name: string) => data.units.find((u) => u.name === name)!.id;

describe('the order of departments over HTTP', () => {
  it('is not in the session while 部署の割り振り has no department, nor without it', async () => {
    const app = await build();
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);
    const session = await call(app, member.sessionToken, 'GET', '/api/session');
    expect(session.status).toBe(200);
    expect(session.json.user).not.toHaveProperty('departmentOrder');

    store.applyPreset('2026', 'u-test', '2026-12-11T00:00:00.000Z', store.version());
    const without = await build({ assignments: false });
    expect((await call(without, member.sessionToken, 'GET', '/api/session')).json.user).not.toHaveProperty('departmentOrder');
  });

  it('comes in the session, and a change on the screen reaches the server’s lists and the next session at once', async () => {
    const app = await build();
    const chair = await register(ctx, CHAIR, '21000001');
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);
    const t = chair.sessionToken;

    // Production's organisation: 2027's then 2026's buttons, then 役員会 made by hand (placed last).
    const y27 = await call(app, t, 'POST', '/api/assignments/presets/2027', { expectedVersion: 1 });
    const y26 = await call(app, t, 'POST', '/api/assignments/presets/2026', { expectedVersion: y27.json.data.version });
    const yakuin = await call(app, t, 'POST', '/api/assignments/units', { name: '役員会', parentId: null, expectedVersion: y26.json.data.version });
    expect(yakuin.status).toBe(200);
    expect(yakuin.json.units).toHaveLength(16);
    expect((await call(app, member.sessionToken, 'GET', '/api/session')).json.user.departmentOrder).toEqual(ORDER_2026);
    // The candidates of ロールと部署 are one of the lists the server sorts.
    const roles = await call(app, t, 'GET', '/api/department-roles');
    expect(roles.status).toBe(200);
    expect(roles.json.candidates.filter((n: string) => ORDER_2026.includes(n))).toEqual(ORDER_2026.filter((n) => roles.json.candidates.includes(n)));

    // Renamed and moved on the screen.
    const renamed = await call(app, t, 'PATCH', `/api/assignments/units/${unitId(yakuin.json, '広報課')}`, { name: '宣伝課', expectedVersion: yakuin.json.version });
    expect(renamed.status).toBe(200);
    const moved = await call(app, t, 'PATCH', `/api/assignments/units/${unitId(renamed.json, '渉外課')}`, { move: -1, expectedVersion: renamed.json.version });
    expect(moved.status).toBe(200);
    const next = ['役員会', '総務部', '会計課', 'システム課', '内務部', '企画課', '会場課', '外務部', '渉外課', '宣伝課'];
    expect((await call(app, member.sessionToken, 'GET', '/api/session')).json.user.departmentOrder).toEqual(next);
    const after = await call(app, t, 'GET', '/api/department-roles');
    expect(after.json.candidates.filter((n: string) => next.includes(n))).toEqual(next.filter((n) => after.json.candidates.includes(n)));
    expect(after.json.candidates.indexOf('渉外課')).toBeLessThan(after.json.candidates.indexOf('宣伝課'));

    // Retired: no longer offered.
    const retired = await call(app, t, 'PATCH', `/api/assignments/units/${unitId(moved.json, '宣伝課')}`, { retired: true, expectedVersion: moved.json.version });
    expect(retired.status).toBe(200);
    expect((await call(app, member.sessionToken, 'GET', '/api/session')).json.user.departmentOrder).toEqual(next.slice(0, -1));
  });
});
