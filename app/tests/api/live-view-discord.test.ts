import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_SHOT_MAX_BYTES, type LiveShot } from '../../src/shared/live-view.js';
import { LoginAudit } from '../../src/server/discord-auth/audit.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CHAIR, makeSetters, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup, testConfig } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// 設定 › みんなの画面 (2027-01-01, docs/live-view.md) with the Discord login, the production composition: only a master
// administrator looks, after the confirmation of the last 12 hours, and it is noted. Synthetic accounts and text only.

// Every sign-in hashes the password (slow on purpose).
vi.setConfig({ testTimeout: 60_000 });

const ROLE_STAFF = '1000000000000002099';
const PAGE = 'a'.repeat(24);
const hello = { page: PAGE, title: '会計', width: 1280, height: 800, touch: false, idleSeconds: 0, watched: false, tooLarge: false };
const shot: LiveShot = { width: 1280, height: 800, touch: false, bareScroll: false, html: '<html><body>打ちかけの合成の文</body></html>' };

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;

async function call(token: string, method: 'GET' | 'POST', url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: `__Host-iy_session=${token}`, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), ...headers },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON (a gzip answer)
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: json as any, headers: res.headers, raw: res.rawPayload };
}
const watch = (token: string, look: string[] = []) => call(token, 'POST', '/api/live-view/watch', { look });
const sendShot = (token: string, body: unknown = shot) => call(token, 'POST', `/api/live-view/page/shot?page=${PAGE}`, Buffer.isBuffer(body) ? body : gzipSync(JSON.stringify(body)), { 'content-type': 'application/gzip' });
const seen = () => ctx.audit.page({ limit: 100 }).events.filter((e) => e.kind === 'screen_viewed');

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-live-view-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎' } }));
  ctx = setup({ config: testConfig({ departmentRoleIds: { [ROLE_GENERAL_AFFAIRS]: '総務部', [ROLE_PLANNING]: '企画部', [ROLE_STAFF]: '臨時スタッフ' } }) });
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
  });
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('みんなの画面 with the Discord login', () => {
  it('shows a member’s screen to a master administrator only, notes who looked once, and keeps nothing after', async () => {
    const chair = (await register(ctx, CHAIR, '21000001')).sessionToken;
    const taro = await register(ctx, MEMBER, '21000002', [ROLE_PLANNING]);
    const t = taro.sessionToken;
    expect((await call(chair, 'GET', '/api/session')).json.liveView).toEqual({ watch: true });
    expect((await call(t, 'GET', '/api/session')).json.liveView).toEqual({ watch: false });

    const held = call(t, 'POST', '/api/live-view/page', hello);
    let screens: { id: string; shot: number | null }[] = [];
    await vi.waitFor(async () => {
      screens = (await watch(chair)).json.screens;
      expect(screens).toHaveLength(1);
    });
    expect(screens[0]).toMatchObject({ person: taro.initialLoginId, name: '合成 太郎', role: '企画部', title: '会計', shot: null, own: false });
    // Nobody looks yet: a copy is refused, and there is none to get.
    expect((await sendShot(t)).status).toBe(409);
    const { id } = screens[0]!;
    expect((await call(chair, 'GET', `/api/live-view/watch/${id}/shot`)).status).toBe(404);

    await watch(chair, [id]);
    expect((await held).json).toEqual({ state: 'send' });
    expect((await sendShot(t)).status).toBe(200);
    expect((await watch(chair, [id])).json.screens[0].shot).toBe(1);
    const got = await call(chair, 'GET', `/api/live-view/watch/${id}/shot`);
    expect(got.headers).toMatchObject({ 'content-encoding': 'gzip', 'cache-control': 'no-store' });
    expect(JSON.parse(gunzipSync(got.raw).toString('utf8'))).toEqual(shot);

    // The same look is one line, whatever is fetched; the line says who and whose, and nothing of the screen.
    await call(chair, 'GET', `/api/live-view/watch/${id}/shot`);
    expect(seen()).toHaveLength(1);
    expect(seen()[0]).toMatchObject({ account: 'iy-00000001', target: taro.initialLoginId, loginId: null });
    expect(JSON.stringify(seen())).not.toContain('合成の文');
    const log = await call(chair, 'GET', `/api/auth/admin/activity/events/${new Date(ctx.clock.now + 1).toISOString()}`);
    expect(log.json.events.filter((e: { kind: string }) => e.kind === 'screen_viewed')).toMatchObject([{ name: '合成 委員長', target: { account: taro.initialLoginId, name: '合成 太郎' } }]);
    // Again after a while is another look.
    ctx.clock.now += 11 * 60_000;
    expect((await call(chair, 'GET', `/api/live-view/watch/${id}/shot`)).status).toBe(200);
    expect(seen()).toHaveLength(2);
  });

  it('shows nothing it could not note', async () => {
    const chair = (await register(ctx, CHAIR, '21000001')).sessionToken;
    const t = (await register(ctx, MEMBER, '21000002', [ROLE_PLANNING])).sessionToken;
    void call(t, 'POST', '/api/live-view/page', hello);
    let id = '';
    await vi.waitFor(async () => {
      id = (await watch(chair)).json.screens[0].id;
    });
    await watch(chair, [id]);
    await sendShot(t);
    const full = vi.spyOn(ctx.audit, 'record').mockReturnValue(false);
    for (let i = 0; i < 2; i += 1) {
      const got = await call(chair, 'GET', `/api/live-view/watch/${id}/shot`);
      expect(got).toMatchObject({ status: 503, json: { error: 'unavailable' } });
      expect(got.raw.toString('utf8')).not.toContain('合成の文');
    }
    full.mockRestore();
    expect((await call(chair, 'GET', `/api/live-view/watch/${id}/shot`)).status).toBe(200);
    expect(seen()).toHaveLength(1);
    // What a log that cannot be written says (a folder that is not there).
    expect(new LoginAudit(path.join(dir, 'none', 'events.jsonl')).record({ at: 0, kind: 'screen_viewed', loginId: null, account: null, client: null })).toBe(false);
  });

  it('answers everyone else as if it were not there', async () => {
    await register(ctx, CHAIR, '21000001');
    // An access administrator (a setter), but not a master.
    const setter = (await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS])).sessionToken;
    makeSetters(ctx, MEMBER);
    const member = (await register(ctx, OTHER, '21000003', [ROLE_PLANNING])).sessionToken;
    expect((await call(setter, 'GET', '/api/session')).json).toMatchObject({ user: { canManageAccess: true }, liveView: { watch: false } });
    for (const token of [setter, member]) {
      expect((await watch(token)).status).toBe(404);
      expect((await call(token, 'GET', `/api/live-view/watch/${'0'.repeat(24)}/shot`)).status).toBe(404);
    }
    expect((await watch('not-signed-in')).status).toBe(401);
    expect(seen()).toEqual([]);
  });

  it('asks the viewer for the confirmation of the last 12 hours, and the members for nothing', async () => {
    const chair = (await register(ctx, CHAIR, '21000001')).sessionToken;
    expect((await watch(chair)).status).toBe(200);
    ctx.clock.now += 12 * 3_600_000 + 1_000;
    const locked = await watch(chair);
    expect(locked).toMatchObject({ status: 401, json: { error: 'confirm_required' } });
    expect(locked.json.message).toContain('みんなの画面を開くには');
    expect((await call(chair, 'GET', `/api/live-view/watch/${'0'.repeat(24)}/shot`)).status).toBe(401);
    expect((await call(chair, 'POST', '/api/live-view/page', { ...hello, watched: true })).json).toEqual({ state: 'idle' });
    expect((await call(chair, 'POST', '/api/auth/reauth', { password: PASSWORD })).status).toBe(200);
  });

  it('has no part for temporary staff', async () => {
    const staff = (await register(ctx, OTHER, '21000003', [ROLE_STAFF])).sessionToken;
    expect((await call(staff, 'GET', '/api/session')).json.liveView).toBeUndefined();
    expect([403, 404]).toContain((await call(staff, 'POST', '/api/live-view/page', hello)).status);
    expect([403, 404]).toContain((await watch(staff)).status);
  });

  it('takes only a copy it can read, and no more than it says', async () => {
    const chair = (await register(ctx, CHAIR, '21000001')).sessionToken;
    const t = (await register(ctx, MEMBER, '21000002', [ROLE_PLANNING])).sessionToken;
    void call(t, 'POST', '/api/live-view/page', hello);
    let id = '';
    await vi.waitFor(async () => {
      id = (await watch(chair)).json.screens[0].id;
    });
    await watch(chair, [id]);
    expect((await sendShot(t, { ...shot, width: 'wide' })).status).toBe(400);
    expect((await sendShot(t, Buffer.from('not gzip'))).status).toBe(422);
    // Small when packed, too large unpacked.
    expect((await sendShot(t, { ...shot, html: 'あ'.repeat(LIVE_SHOT_MAX_BYTES / 2) })).status).toBe(422);
    // A browser that cannot pack sends it as it is.
    expect((await call(t, 'POST', `/api/live-view/page/shot?page=${PAGE}`, shot)).status).toBe(200);
    const got = await call(chair, 'GET', `/api/live-view/watch/${id}/shot`);
    expect(JSON.parse(gunzipSync(got.raw).toString('utf8'))).toEqual(shot);
  });
});
