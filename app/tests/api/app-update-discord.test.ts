import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_UPDATE_REAUTH_REQUIRED } from '../../src/shared/app-update.js';
import { BOT_WATCH_PATH } from '../../src/server/datasource/bot-watch.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { APP_UPDATE_FILES, AppUpdateService } from '../../src/server/ops/app-update.js';
import { WatchService } from '../../src/server/ops/watch.js';
import { signRequest } from '../../src/server/tasks/signing.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, makeSetters, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// 設定 › システムの更新 (2026-12-11) over HTTP: the master administrators only (404 for an access administrator who is
// not one, and for everyone else), the password typed again just before the request, nothing written when a condition
// does not hold, the folder never created, and the result of a run posted once through the Bot's report
// (POST /v1/bot/watch). Synthetic Discord IDs, student IDs, names, keys, commits and dates only.

const CLIENT = 'iyakusai-bot-datasource';
const BOT_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const CURRENT = 'a'.repeat(40);
const MAIN = 'b'.repeat(40);

let root: string;
let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any; cookie: string | null };

async function call(token: string, method: 'GET' | 'POST', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      cookie: `__Host-iy_session=${token}`,
      ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  const set = res.headers['set-cookie'];
  const first = Array.isArray(set) ? set[0] : set;
  const cookie = first ? (/^__Host-iy_session=([^;]+)/.exec(first)?.[1] ?? null) : null;
  return { status: res.statusCode, json, cookie };
}

async function bot(delivered: string[] = []): Promise<Res> {
  const text = JSON.stringify({ ai: null, posting: true, delivered });
  const timestamp = String(ctx.clock.now);
  const nonce = randomBytes(18).toString('base64url');
  const signature = signRequest(BOT_KEY, { client: CLIENT, method: 'POST', path: BOT_WATCH_PATH, timestamp, nonce, actor: '', body: text });
  const res = await app.inject({
    method: 'POST',
    url: BOT_WATCH_PATH,
    headers: { host: TEST_HOST, 'content-type': 'application/json', 'x-svc-client': CLIENT, 'x-svc-timestamp': timestamp, 'x-svc-nonce': nonce, 'x-svc-signature': signature },
    payload: text,
  });
  return { status: res.statusCode, json: res.json(), cookie: null };
}

async function start(o: { appUpdate?: boolean } = {}) {
  ctx = setup();
  const watch = new WatchService({ dir: root, tlsTargets: [], backupDir: path.join(root, 'backups'), link: null, updateLink: 'https://app.example.invalid/#/settings/update', now: () => ctx.clock.now });
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(root, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    botDatasourceKey: BOT_KEY,
    watch,
    ...(o.appUpdate === false ? {} : { appUpdate: new AppUpdateService({ dir, now: () => ctx.clock.now }) }),
  });
}

const iso = (offsetMs: number) => new Date(ctx.clock.now + offsetMs).toISOString();
const put = (name: keyof typeof APP_UPDATE_FILES, value: unknown) => writeFileSync(path.join(dir, APP_UPDATE_FILES[name]), JSON.stringify(value));
const available = (changes: Record<string, unknown> = {}) => ({
  version: 1,
  checkedAt: iso(-60_000),
  current: { tag: 'app-1', commit: CURRENT },
  main: { commit: MAIN, committedAt: iso(-3_600_000), ci: 'success' },
  updatable: true,
  reason: '',
  changes: [{ commit: MAIN, pr: 231, title: '合成の変更' }],
  rentalChanged: true,
  swChanged: false,
  ...changes,
});
const requestFile = () => path.join(dir, APP_UPDATE_FILES.request);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'iyakusai-app-update-http-'));
  dir = path.join(root, 'updates');
  writeFileSync(path.join(root, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } }));
});
afterEach(async () => {
  await app?.close();
  rmSync(root, { recursive: true, force: true });
});

describe('who may use it', () => {
  it('is for the master administrators only: an access administrator who is not one and a member get 404', async () => {
    await start();
    mkdirSync(dir);
    put('available', available());
    const chair = await register(ctx, CHAIR, '21000001');
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);

    const seen = await call(chair.sessionToken, 'GET', '/api/app-update');
    expect(seen.status).toBe(200);
    expect(seen.json).toMatchObject({ installed: true, canRequest: true, available: { state: 'ok', value: { rentalChanged: true } } });
    for (const who of [setter, member]) {
      expect((await call(who.sessionToken, 'GET', '/api/app-update')).status).toBe(404);
      expect((await call(who.sessionToken, 'POST', '/api/app-update/request', { commit: MAIN })).status).toBe(404);
      expect((await call(who.sessionToken, 'POST', '/api/app-update/refresh', {})).status).toBe(404);
    }
    expect(existsSync(requestFile())).toBe(false);
    expect(existsSync(path.join(dir, APP_UPDATE_FILES.refresh))).toBe(false);
  });

  it('does not exist without the service', async () => {
    await start({ appUpdate: false });
    const chair = await register(ctx, CHAIR, '21000001');
    expect((await call(chair.sessionToken, 'GET', '/api/app-update')).status).toBe(404);
  });
});

describe('the request', () => {
  it('says the feature is not set up without the folder, writes nothing and does not create it', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const res = await call(chair.sessionToken, 'GET', '/api/app-update');
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ installed: false, canRequest: false, available: { state: 'missing' }, status: { state: 'missing' }, request: { state: 'missing' } });
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/request', { commit: MAIN })).status).toBe(409);
    expect(existsSync(dir)).toBe(false);
  });

  it('needs the password typed again just before, then writes request.json once', async () => {
    await start();
    mkdirSync(dir);
    put('available', available());
    const chair = await register(ctx, CHAIR, '21000001');
    // The sign-in was a while ago.
    ctx.clock.now += 10 * 60_000;
    put('available', available());
    const stale = await call(chair.sessionToken, 'POST', '/api/app-update/request', { commit: MAIN });
    expect(stale.status).toBe(401);
    expect(stale.json.error).toBe(APP_UPDATE_REAUTH_REQUIRED);
    expect(existsSync(requestFile())).toBe(false);

    const wrong = await call(chair.sessionToken, 'POST', '/api/auth/reauth', { password: 'まちがった合成のパスワード-9999' });
    expect(wrong.status).toBe(401);
    const again = await call(chair.sessionToken, 'POST', '/api/auth/reauth', { password: PASSWORD });
    expect(again.status).toBe(200);
    const token = again.cookie!;
    expect(token).toBeTruthy();

    // A commit that is not main's head as listed, or not a commit at all, writes nothing.
    expect((await call(token, 'POST', '/api/app-update/request', { commit: 'e'.repeat(40) })).status).toBe(409);
    expect((await call(token, 'POST', '/api/app-update/request', { commit: 'main' })).status).toBe(422);
    expect((await call(token, 'POST', '/api/app-update/request', { commit: MAIN, extra: 1 })).status).toBe(400);
    expect(existsSync(requestFile())).toBe(false);

    const ok = await call(token, 'POST', '/api/app-update/request', { commit: MAIN });
    expect(ok.status).toBe(200);
    const written = JSON.parse(readFileSync(requestFile(), 'utf8'));
    expect(written).toMatchObject({ version: 1, kind: 'update', commit: MAIN, requestedBy: { name: '合成 委員長' } });
    expect(written.requestedBy.userId).toMatch(/^iy-/);
    expect(ok.json).toMatchObject({ canRequest: false, request: { state: 'ok', value: { id: written.id } } });

    const second = await call(token, 'POST', '/api/app-update/request', { commit: MAIN });
    expect(second.status).toBe(409);
    expect(JSON.parse(readFileSync(requestFile(), 'utf8')).id).toBe(written.id);
  });

  it('writes nothing while a run goes on, when main is not updatable, or when status.json is broken', async () => {
    await start();
    mkdirSync(dir);
    const chair = await register(ctx, CHAIR, '21000001');
    const status = (phase: string) => ({
      version: 1,
      requestId: '0123456789abcdef0123456789abcdef',
      phase,
      message: '合成の状態',
      from: { tag: 'app-1', commit: CURRENT },
      to: null,
      requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
      startedAt: iso(-60_000),
      updatedAt: iso(0),
      finishedAt: null,
    });
    put('available', available());
    put('status', status('building'));
    const running = await call(chair.sessionToken, 'POST', '/api/app-update/request', { commit: MAIN });
    expect(running.status).toBe(409);
    expect(running.json.message).toContain('更新が進んでいます');
    writeFileSync(path.join(dir, APP_UPDATE_FILES.status), '{"version":1,"phase":"done"}');
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/request', { commit: MAIN })).status).toBe(409);
    put('status', status('done'));
    put('available', available({ updatable: false, reason: '合成：main の CI がまだ終わっていません。' }));
    const refused = await call(chair.sessionToken, 'POST', '/api/app-update/request', { commit: MAIN });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toBe('合成：main の CI がまだ終わっていません。');
    expect(existsSync(requestFile())).toBe(false);
  });
});

describe('今すぐ確かめる', () => {
  it('writes refresh.json for a master administrator without the password typed again, once a minute', async () => {
    await start();
    mkdirSync(dir);
    put('available', available({ refreshRequests: true }));
    const chair = await register(ctx, CHAIR, '21000001');
    // The sign-in was a while ago: the password is not asked again (nothing of the app changes).
    ctx.clock.now += 10 * 60_000;
    put('available', available({ refreshRequests: true }));
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/refresh', { extra: 1 })).status).toBe(400);
    const ok = await call(chair.sessionToken, 'POST', '/api/app-update/refresh', {});
    expect(ok.status).toBe(200);
    const file = path.join(dir, APP_UPDATE_FILES.refresh);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    expect(written).toMatchObject({ version: 1, requestedBy: { name: '合成 委員長' } });
    expect(ok.json).toMatchObject({ refreshPending: true, canRefresh: false });
    expect(existsSync(requestFile())).toBe(false);
    // Again before the host took it, then within the minute.
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/refresh', {})).status).toBe(409);
    rmSync(file);
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/refresh', {})).status).toBe(409);
    ctx.clock.now += 61_000;
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/refresh', {})).status).toBe(200);
  });

  it('is refused while the host does not take it', async () => {
    await start();
    mkdirSync(dir);
    const chair = await register(ctx, CHAIR, '21000001');
    ctx.clock.now += 10 * 60_000;
    put('available', available());
    const res = await call(chair.sessionToken, 'POST', '/api/app-update/refresh', {});
    expect(res.status).toBe(409);
    expect(res.json.message).toContain('まだ対応していません');
    expect(existsSync(path.join(dir, APP_UPDATE_FILES.refresh))).toBe(false);
  });
});

describe('取り消し: withdrawing a waiting request (§14)', () => {
  const ID = '0123456789abcdef0123456789abcdef';
  const waitingRequest = () =>
    writeFileSync(requestFile(), JSON.stringify({ version: 1, id: ID, kind: 'update', commit: MAIN, requestedAt: iso(0), requestedBy: { userId: 'iy-00000001', name: '合成 委員長' } }));

  it('is for the masters only, needs no password again, and removes request.json when the host says it can', async () => {
    await start();
    mkdirSync(dir);
    put('available', available({ refreshRequests: true, cancellable: true }));
    const chair = await register(ctx, CHAIR, '21000001');
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    waitingRequest();
    expect((await call(setter.sessionToken, 'POST', '/api/app-update/cancel', { id: ID })).status).toBe(404);
    // The sign-in was a while ago: withdrawing changes nothing on the server, so the password is not asked again.
    ctx.clock.now += 10 * 60_000;
    put('available', available({ refreshRequests: true, cancellable: true }));
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/cancel', { id: 'main' })).status).toBe(422);
    expect((await call(chair.sessionToken, 'POST', '/api/app-update/cancel', { id: ID, extra: 1 })).status).toBe(400);
    const other = await call(chair.sessionToken, 'POST', '/api/app-update/cancel', { id: 'f'.repeat(32) });
    expect(other.status).toBe(409);
    expect(other.json.message).toContain('待っている依頼が変わりました');
    expect(existsSync(requestFile())).toBe(true);

    const seen = await call(chair.sessionToken, 'GET', '/api/app-update');
    expect(seen.json).toMatchObject({ canCancel: true, cancelBlocked: null, request: { state: 'ok', value: { id: ID } } });
    const ok = await call(chair.sessionToken, 'POST', '/api/app-update/cancel', { id: ID });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ request: { state: 'missing' }, canCancel: false, canRequest: true, withdrawnId: ID });
    // Another screen reading now is told which request was withdrawn.
    expect((await call(chair.sessionToken, 'GET', '/api/app-update')).json.withdrawnId).toBe(ID);
    expect(existsSync(requestFile())).toBe(false);
    const again = await call(chair.sessionToken, 'POST', '/api/app-update/cancel', { id: ID });
    expect(again.status).toBe(409);
    expect(again.json.message).toContain('取り消す依頼がありません');
  });

  it('is not offered with a tool from before it (今すぐ確かめる or not), and the request stays', async () => {
    await start();
    mkdirSync(dir);
    put('available', available({ refreshRequests: true }));
    const chair = await register(ctx, CHAIR, '21000001');
    waitingRequest();
    const seen = await call(chair.sessionToken, 'GET', '/api/app-update');
    expect(seen.json).toMatchObject({ canCancel: false, available: { state: 'ok', value: { refreshRequests: true, cancellable: false } } });
    expect(seen.json.cancelBlocked).toContain('取り消しに対応していません');
    const refused = await call(chair.sessionToken, 'POST', '/api/app-update/cancel', { id: ID });
    expect(refused.status).toBe(409);
    expect(existsSync(requestFile())).toBe(true);
  });
});

describe('the notice', () => {
  it('posts a failed run once through the Bot, and nothing for a run that went well', async () => {
    await start();
    mkdirSync(dir);
    const run = {
      version: 1,
      requestId: 'fedcba9876543210fedcba9876543210',
      phase: 'done',
      message: '更新しました。',
      from: { tag: 'app-1', commit: CURRENT },
      to: { tag: 'app-2', commit: MAIN },
      requestedBy: { userId: 'iy-00000001', name: '合成 委員長' },
      startedAt: iso(-120_000),
      updatedAt: iso(-60_000),
      finishedAt: iso(-60_000),
    };
    put('status', run);
    const well = await bot();
    expect(well.status).toBe(200);
    expect(well.json.notices).toEqual([]);
    put('status', { ...run, phase: 'failed', to: null, message: '合成：前の版に戻しました。' });
    const first = await bot();
    expect(first.status).toBe(200);
    expect(first.json.notices).toEqual([
      { id: 'upd:fedcba9876543210fedcba9876543210:failed', level: 'alert', text: '【アプリの更新に失敗】アプリの更新に失敗しました（合成：前の版に戻しました。・合成 委員長）。更新前の版は aaaaaaa。 画面：https://app.example.invalid/#/settings/update', silent: true },
    ]);
    expect((await bot()).json.notices).toHaveLength(1);
    expect((await bot(['upd:fedcba9876543210fedcba9876543210:failed'])).json.notices).toEqual([]);
    expect((await bot()).json.notices).toEqual([]);
  });
});
