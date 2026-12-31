import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BOT_WATCH_PATH } from '../../src/server/datasource/bot-watch.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { FeatureStatusBoard } from '../../src/server/ops/feature-status.js';
import { WatchService } from '../../src/server/ops/watch.js';
import { WATCH_DEADLINES_FILE, WATCH_STATE_FILE } from '../../src/server/ops/watch-store.js';
import { signRequest } from '../../src/server/tasks/signing.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, makeSetters, MEMBER, OTHER, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// 設定 › 期限と見張り (2026-12-11) over HTTP: the access administrators see it (404 for the others) and
// change the outside deadlines (version, 409, 422), and the Bot's signed report (POST /v1/bot/watch)
// gets each notice once. Synthetic Discord IDs, student IDs, names, keys and dates only.

const CLIENT = 'iyakusai-bot-datasource';
const BOT_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const DAY = 86_400_000;

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;
let watch: WatchService;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

const parse = (res: { statusCode: number; json: () => unknown }): Res => {
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
};

async function call(token: string, method: 'GET' | 'PUT', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: `__Host-iy_session=${token}`, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return parse(res);
}

async function bot(body: unknown, o: { key?: Buffer; unsigned?: boolean } = {}): Promise<Res> {
  const text = JSON.stringify(body);
  const timestamp = String(ctx.clock.now);
  const nonce = randomBytes(18).toString('base64url');
  const signature = signRequest(o.key ?? BOT_KEY, { client: CLIENT, method: 'POST', path: BOT_WATCH_PATH, timestamp, nonce, actor: '', body: text });
  const res = await app.inject({
    method: 'POST',
    url: BOT_WATCH_PATH,
    headers: { host: TEST_HOST, 'content-type': 'application/json', ...(o.unsigned ? {} : { 'x-svc-client': CLIENT, 'x-svc-timestamp': timestamp, 'x-svc-nonce': nonce, 'x-svc-signature': signature }) },
    payload: text,
  });
  return parse(res);
}

async function start(o: { watch?: boolean; features?: FeatureStatusBoard } = {}) {
  ctx = setup();
  watch = new WatchService({ dir, features: o.features ?? null, tlsTargets: [], backupDir: path.join(dir, 'backups'), link: 'https://app.example.invalid/#/settings/watch', now: () => ctx.clock.now });
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    botDatasourceKey: BOT_KEY,
    ...(o.watch === false ? {} : { watch }),
  });
}

/** YYYY-MM-DD in Japan, `days` after the test clock's day. */
const day = (days: number) => new Date(ctx.clock.now + 9 * 3_600_000 + days * DAY).toISOString().slice(0, 10);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-watch-http-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務', [OTHER]: '合成 企画' } }));
});
afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the screen', () => {
  it('is for the access administrators, who change the outside deadlines too', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    // An access administrator (a setter), but not a master.
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);

    const seen = await call(chair.sessionToken, 'GET', '/api/system/watch');
    expect(seen.status).toBe(200);
    expect(seen.json.deadlines).toMatchObject({ available: true, version: 0, items: [] });
    const bySetter = await call(setter.sessionToken, 'GET', '/api/system/watch');
    expect(bySetter.status).toBe(200);
    expect((await call(member.sessionToken, 'GET', '/api/system/watch')).status).toBe(404);

    const item = { id: null, name: '合成ドメイン', date: day(40), note: '' };
    expect((await call(member.sessionToken, 'PUT', '/api/system/deadlines', { items: [item], expectedVersion: 0 })).status).toBe(404);
    expect(watch.deadlines!.current().version).toBe(0);
    const many = Array.from({ length: 80 }, (_, i) => ({ ...item, name: `合成ドメイン ${i}`, note: 'あ'.repeat(2_000) }));
    const saved = await call(setter.sessionToken, 'PUT', '/api/system/deadlines', { items: many, expectedVersion: 0 });
    expect(saved.status).toBe(200);
    expect(saved.json.deadlines.items).toHaveLength(80);
    expect((await call(setter.sessionToken, 'PUT', '/api/system/deadlines', { items: [{ ...item, note: 'あ'.repeat(2_001) }], expectedVersion: 1 })).status).toBe(422);
  });

  it('shows the optional features as the start saw them, to the access administrators only, with no path or value', async () => {
    const features = new FeatureStatusBoard(
      [
        { key: 'line', state: 'config_error', reason: 'receiver.pullTokenFile（受け口の読み出し用トークン）のファイルが無いか、読み込めません。' },
        { key: 'minutes', state: 'read', reason: null },
        { key: 'vault', state: 'read', reason: null },
        { key: 'bank', state: 'off', reason: null },
      ],
      '2026-12-11T03:00:00.000Z',
    );
    features.started('minutes');
    features.stopped('vault', `パスワード帳の保存ファイル（${path.join(dir, 'vault.sqlite3')}）を開けません。`);
    await start({ features });
    const chair = await register(ctx, CHAIR, '21000001');
    const setter = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    makeSetters(ctx, MEMBER);
    const member = await register(ctx, OTHER, '21000003', [ROLE_PLANNING]);

    const seen = await call(chair.sessionToken, 'GET', '/api/system/watch');
    expect(seen.status).toBe(200);
    expect(seen.json.features.items.map((i: { key: string; state: string }) => [i.key, i.state])).toEqual([
      ['line', 'config_error'],
      ['minutes', 'on'],
      ['bank', 'off'],
      ['vault', 'start_error'],
    ]);
    expect(seen.json.features.items[0]).toEqual({ key: 'line', label: '公式LINE', file: 'line.json', state: 'config_error', reason: 'receiver.pullTokenFile（受け口の読み出し用トークン）のファイルが無いか、読み込めません。' });
    expect(seen.json.features.items[3].reason).toBe('パスワード帳の保存ファイル（（パス））を開けません。');
    expect(JSON.stringify(seen.json.features)).not.toContain(path.basename(dir));
    // The checks of the server are not changed by them (the notices read the checks only).
    expect(seen.json.items.map((i: { key: string }) => i.key)).toEqual(['ai', 'backup']);
    expect((await call(setter.sessionToken, 'GET', '/api/system/watch')).json.features.items).toHaveLength(4);
    expect((await call(member.sessionToken, 'GET', '/api/system/watch')).status).toBe(404);
  });

  it('has no optional features without the mail configuration', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    expect((await call(chair.sessionToken, 'GET', '/api/system/watch')).json.features).toBeNull();
  });

  it('says 分からない for the AI and the backup before anything was seen, and lists only this server’s checks', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const res = await call(chair.sessionToken, 'GET', '/api/system/watch');
    expect(res.json.items.map((i: { key: string; level: string }) => [i.key, i.level])).toEqual([
      ['ai', 'unknown'],
      ['backup', 'unknown'],
    ]);
    expect(res.json.notices).toEqual({ botSeenAt: null, posting: null, pending: [], lastSent: null });
  });

  it('adds, edits and deletes with the version read, refusing an old version and a wrong date', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const add = await call(chair.sessionToken, 'PUT', '/api/system/deadlines', { items: [{ id: null, name: '合成ドメイン', date: day(20), note: '合成の管理画面で更新' }], expectedVersion: 0 });
    expect(add.status).toBe(200);
    expect(add.json.deadlines).toMatchObject({ version: 1, updatedByName: '合成 委員長' });
    const [saved] = add.json.deadlines.items;
    expect(saved).toMatchObject({ name: '合成ドメイン', date: day(20), daysLeft: 20, level: 'warn' });
    expect(saved.id).toMatch(/^d-[0-9a-f]{12}$/);

    expect((await call(chair.sessionToken, 'PUT', '/api/system/deadlines', { items: [], expectedVersion: 0 })).status).toBe(409);
    expect((await call(chair.sessionToken, 'PUT', '/api/system/deadlines', { items: [{ id: null, name: '合成', date: '2026-02-30', note: '' }], expectedVersion: 1 })).status).toBe(422);
    expect((await call(chair.sessionToken, 'PUT', '/api/system/deadlines', { items: [{ id: null, name: ' ', date: day(3), note: '' }], expectedVersion: 1 })).status).toBe(422);

    const edit = await call(chair.sessionToken, 'PUT', '/api/system/deadlines', { items: [{ ...saved, date: day(5), daysLeft: undefined, level: undefined }].map(({ id, name, date, note }) => ({ id, name, date, note })), expectedVersion: 1 });
    expect(edit.json.deadlines.items[0]).toMatchObject({ id: saved.id, daysLeft: 5, level: 'alert' });
    const file = JSON.parse(readFileSync(path.join(dir, WATCH_DEADLINES_FILE), 'utf8'));
    expect(file.history.map((h: { action: string }) => h.action)).toEqual(['add', 'edit']);

    const removed = await call(chair.sessionToken, 'PUT', '/api/system/deadlines', { items: [], expectedVersion: 2 });
    expect(removed.json.deadlines).toMatchObject({ version: 3, items: [] });
  });

  it('shows a saved file that cannot be read and does not use it', async () => {
    writeFileSync(path.join(dir, WATCH_DEADLINES_FILE), '{ broken');
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const res = await call(chair.sessionToken, 'GET', '/api/system/watch');
    expect(res.json.deadlines).toMatchObject({ version: 0, items: [], unreadable: 'JSON として読めません。' });
  });
});

describe('the Bot’s report (POST /v1/bot/watch)', () => {
  const report = (o: { ai?: unknown; posting?: boolean; delivered?: string[] } = {}) => ({ ai: o.ai ?? null, posting: o.posting ?? true, delivered: o.delivered ?? [] });

  it('answers the notices due, each until the Bot says it posted it', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    await call(chair.sessionToken, 'PUT', '/api/system/deadlines', { items: [{ id: null, name: '合成ドメイン', date: day(5), note: '合成のメモ' }], expectedVersion: 0 });

    const first = await bot(report());
    expect(first.status).toBe(200);
    expect(first.json.version).toBe(1);
    expect(first.json.notices).toHaveLength(1);
    const [notice] = first.json.notices;
    expect(notice.id).toMatch(/^dl:ext:d-[0-9a-f]{12}:\d{4}-\d{2}-\d{2}:7$/);
    expect(notice.text).toContain('合成ドメイン');
    expect(notice.text).not.toContain('合成のメモ');
    // Not posted yet: given again.
    expect((await bot(report())).json.notices.map((n: { id: string }) => n.id)).toEqual([notice.id]);
    // Posted: never again.
    expect((await bot(report({ delivered: [notice.id] }))).json.notices).toEqual([]);
    expect((await bot(report())).json.notices).toEqual([]);

    const screen = await call(chair.sessionToken, 'GET', '/api/system/watch');
    expect(screen.json.notices).toMatchObject({ posting: true, pending: [], lastSent: { text: notice.text } });
    const state = JSON.parse(readFileSync(path.join(dir, WATCH_STATE_FILE), 'utf8'));
    expect(Object.keys(state.delivered)).toEqual([notice.id]);
  });

  it('tells the AI’s 認証切れ and its end, and shows the report on the screen', async () => {
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const at = (ms: number) => new Date(ctx.clock.now + ms).toISOString();
    const down = { lastOkAt: at(-DAY), lastFailure: { at: at(-60_000), kind: 'auth' }, failingSince: at(-120_000), failures: 2 };
    const res = await bot(report({ ai: down }));
    expect(res.json.notices).toHaveLength(1);
    expect(res.json.notices[0]).toMatchObject({ id: `ai:${at(-120_000)}:down`, level: 'alert' });
    expect(res.json.notices[0].text).toContain('認証切れ');
    await bot(report({ ai: down, delivered: [res.json.notices[0].id] }));

    const screen = await call(chair.sessionToken, 'GET', '/api/system/watch');
    expect(screen.json.items[0]).toMatchObject({ key: 'ai', level: 'alert' });

    ctx.clock.now += 60_000;
    const back = await bot(report({ ai: { lastOkAt: at(0), lastFailure: down.lastFailure, failingSince: null, failures: 0 } }));
    expect(back.json.notices.map((n: { id: string }) => n.id)).toEqual([`ai:${down.failingSince}:up`]);
  });

  it('refuses a request that is not signed, not well formed or too large, like every other refusal', async () => {
    await start();
    expect((await bot(report(), { unsigned: true })).status).toBe(401);
    expect((await bot(report(), { key: Buffer.alloc(32, 7) })).status).toBe(401);
    expect((await bot({ ...report(), extra: 1 })).status).toBe(401);
    expect((await bot(report({ delivered: ['a b'] }))).status).toBe(401);
    expect((await bot(report({ ai: { lastOkAt: 'yesterday', lastFailure: null, failingSince: null, failures: 0 } }))).status).toBe(401);
    expect((await bot({ ai: null, posting: true, delivered: Array.from({ length: 21 }, (_, i) => `x${i}`) })).status).toBe(401);
  });

  it('is not there without the page', async () => {
    await start({ watch: false });
    expect((await bot(report())).status).toBe(404);
    const chair = await register(ctx, CHAIR, '21000001');
    expect((await call(chair.sessionToken, 'GET', '/api/system/watch')).status).toBe(404);
  });
});

describe('the backup', () => {
  it('reads the newest backup of this app', async () => {
    mkdirSync(path.join(dir, 'backups', 'iyakusai-app-20251009T060000Z'), { recursive: true });
    writeFileSync(path.join(dir, 'backups', 'iyakusai-app-20251009T060000Z', 'manifest.json'), '{}');
    mkdirSync(path.join(dir, 'backups', 'iyakusai-app-20251009T070000Z'), { recursive: true }); // no manifest: not finished
    await start();
    const chair = await register(ctx, CHAIR, '21000001');
    const res = await call(chair.sessionToken, 'GET', '/api/system/watch');
    expect(res.json.items.find((i: { key: string }) => i.key === 'backup')).toMatchObject({ level: 'ok', checkedAt: '2025-10-09T06:00:00Z' });
  });
});
