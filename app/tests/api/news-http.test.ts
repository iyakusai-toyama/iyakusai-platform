import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BulletinStore } from '../../src/server/bulletin/store.js';
import { BOT_NEWS_PATH, parseBotNews } from '../../src/server/datasource/bot-news.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { NewsService, type NewsAnswer } from '../../src/server/news/service.js';
import { NewsStore } from '../../src/server/news/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { signRequest } from '../../src/server/tasks/signing.js';
import type { UpdateLogItem } from '../../src/shared/update-log.js';
import { setup } from '../discord-auth/helpers.js';
import { ADMIN, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// 事務 › News over HTTP: the members read it, only an access administrator corrects, hides, stops or retries (the demo
// composition, persona cookie), and the Bot's signed route gives the changes and takes the items (the Discord
// composition: the Bot's routes exist only there). Synthetic people, keys, changes and texts only.

const MEMBER = 'u-somu';
const TEMP = 'u-temp-staff';
const CLIENT = 'iyakusai-bot-datasource';
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const NOW = Date.parse('2026-12-28T03:00:00.000Z');
const ITEM = { area: '印刷', kind: 'new', title: '合成の記事', body: '一つ目の段落です。\n\n二つ目の段落です。', href: '#/print' };

let dir: string;
let board: BulletinStore;
let news: NewsService;
let changes: UpdateLogItem[];
let app: FastifyInstance;
let now: number;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function build(o: { news?: boolean } = {}) {
  const seed = await seedState();
  seed.users.push(
    { id: MEMBER, displayName: '合成 総務', roleLabel: '総務部', email: 'somu@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  app = await buildApp({
    store: new StateStore(seed, null),
    listenPort: TEST_PORT,
    clock: () => new Date(now).toISOString(),
    bulletin: board,
    ...(o.news === false ? {} : { news }),
  });
}

async function buildForBot(o: { news?: boolean; key?: boolean } = {}) {
  const ctx = setup();
  ctx.clock.now = now;
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    bulletin: board,
    ...(o.news === false ? {} : { news }),
    ...(o.key === false ? {} : { botDatasourceKey: KEY }),
  });
}

async function call(userId: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return { status: res.statusCode, json: res.headers['content-type']?.includes('json') ? res.json() : null };
}

async function bot(answer: unknown = null, o: { key?: Buffer; path?: string; body?: string } = {}): Promise<Res & { cache: unknown }> {
  const body = o.body ?? JSON.stringify({ answer });
  const timestamp = String(now);
  const nonce = randomBytes(18).toString('base64url');
  const signature = signRequest(o.key ?? KEY, { client: CLIENT, method: 'POST', path: o.path ?? BOT_NEWS_PATH, timestamp, nonce, actor: '', body });
  const res = await app.inject({
    method: 'POST',
    url: BOT_NEWS_PATH,
    headers: { host: TEST_HOST, 'content-type': 'application/json', 'x-svc-client': CLIENT, 'x-svc-timestamp': timestamp, 'x-svc-nonce': nonce, 'x-svc-signature': signature },
    payload: body,
  });
  return { status: res.statusCode, json: res.json(), cache: res.headers['cache-control'] };
}

const change = (id: string, at: string): UpdateLogItem =>
  ({ id, at, precision: 'minute', target: 'app', title: '合成の変更', detail: '合成の説明', from: 'aaaaaaa', to: 'bbbbbbb', prs: [{ number: 7, title: '合成の PR' }], result: 'done', how: 'manual', by: '合成 担当' }) as UpdateLogItem;
const answer = (releases: string[], over: Record<string, unknown> = {}) => ({ releases, outcome: 'written', items: [ITEM], reason: null, ...over }) as NewsAnswer;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-news-http-'));
  board = new BulletinStore(dir);
  now = NOW;
  changes = [change('20261227-app', '2026-12-27T05:00:00.000Z'), change('20261228-app', '2026-12-28T01:00:00.000Z')];
  news = new NewsService(new NewsStore(board.db, { now: '2026-12-20T00:00:00.000Z' }), { items: () => changes, aliasOf: () => null }, () => new Date(now).toISOString());
});
afterEach(async () => {
  await app?.close();
  board.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the Bot', () => {
  it('is given the changes without the versions or who made them, and what it hands in is on the board', async () => {
    await buildForBot();
    const first = await bot();
    expect(first.status).toBe(200);
    expect(first.cache).toBe('no-store');
    expect(first.json).toMatchObject({ version: 1, taken: null, batch: { day: '2026-12-27', problem: null, recent: [] }, guide: { limits: { title: 60, body: 500, paragraphs: 3 } } });
    expect(first.json.batch.releases).toEqual([{ id: '20261227-app', at: '2026-12-27T05:00:00.000Z', target: 'app', title: '合成の変更', detail: '合成の説明', prs: [{ number: 7, title: '合成の PR' }] }]);

    const second = await bot(answer(['20261227-app']));
    expect(second.json).toMatchObject({ taken: { ok: true, problem: null }, batch: { day: '2026-12-28', recent: [{ title: '合成の記事' }] } });
    expect((await bot(answer(['20261228-app'], { outcome: 'none', items: [] }))).json).toMatchObject({ taken: { ok: true }, batch: null });

    expect(news.store.list(10, true)).toMatchObject([{ ...ITEM, at: '2026-12-27T05:00:00.000Z' }]);
  });

  it('may hand in as many items as a day gives, at their longest', async () => {
    await buildForBot();
    const items = Array.from({ length: 40 }, (_, i) => ({ ...ITEM, title: `${i + 1} 件目${'題'.repeat(50)}`, body: '文'.repeat(500) }));
    expect((await bot(answer(['20261227-app'], { items }))).json).toMatchObject({ taken: { ok: true, problem: null } });
    expect(news.store.count(false)).toBe(40);
  });

  it('is told why a text was refused, and nothing is put on', async () => {
    await buildForBot();
    const res = await bot(answer(['20261227-app'], { items: [{ ...ITEM, body: '192.0.2.1 につなぎます。' }] }));
    expect(res.json).toMatchObject({ taken: { ok: false, problem: 'IP アドレスが入っています。' }, batch: { day: '2026-12-27', problem: 'IP アドレスが入っています。' } });
    expect(news.store.count(true)).toBe(0);
  });

  it('is refused with a wrong key, a signature for another route, or a body out of shape, and 404 without the key or News', async () => {
    await buildForBot();
    expect(await bot(null, { key: Buffer.alloc(32, 9) })).toMatchObject({ status: 401, json: { error: 'rejected' } });
    expect((await bot(null, { path: '/v1/bot/watch' })).status).toBe(401);
    for (const body of ['', '{}', '[]', '{"answer":1}', '{"answer":null,"x":1}']) expect((await bot(null, { body })).status, body).toBe(401);
    for (const bad of [
      answer([]),
      answer(['a', 'a']),
      answer(['../etc']),
      answer(['a'], { outcome: 'other' }),
      answer(['a'], { outcome: 'none' }),
      answer(['a'], { items: [{ ...ITEM, area: '知らない画面' }] }),
      answer(['a'], { items: [{ ...ITEM, extra: 1 }] }),
      answer(['a'], { reason: 'x'.repeat(301) }),
    ])
      expect(() => parseBotNews(JSON.stringify({ answer: bad }))).toThrow();
    await app.close();
    await buildForBot({ news: false });
    expect((await bot()).status).toBe(404);
    await app.close();
    await buildForBot({ key: false });
    expect((await bot()).status).toBe(404);
  });
});

describe('the members', () => {
  it('read it and take it off the home screen; temporary staff and strangers do not', async () => {
    await build();
    expect(news.take(answer(['20261227-app']))).toBeNull();
    expect((await call(null, 'GET', '/api/bulletin/news')).status).toBe(401);
    expect((await call(TEMP, 'GET', '/api/bulletin/news')).status).toBe(403);
    expect((await call(TEMP, 'POST', '/api/bulletin/news/seen', { upTo: new Date(now).toISOString() })).status).toBe(403);
    expect((await call(MEMBER, 'GET', '/api/bulletin/meta')).json).toMatchObject({ enabled: true, news: true });
    expect((await call(MEMBER, 'GET', '/api/bulletin/summary')).json).toMatchObject({ unreadTotal: 0, news: { unread: 1, items: [{ title: '合成の記事', area: '印刷', unread: true }] } });
    const list = (await call(MEMBER, 'GET', '/api/bulletin/news')).json;
    expect(list).toMatchObject({ total: 1, status: null, items: [{ ...ITEM, at: '2026-12-27T05:00:00.000Z', unread: true }] });
    expect(list.items[0]).not.toHaveProperty('revision');
    const { publishedAt } = list.items[0];
    expect((await call(MEMBER, 'POST', '/api/bulletin/news/seen', { upTo: publishedAt })).json).toMatchObject({ unread: 0, items: [{ title: '合成の記事', unread: false }] });
    expect((await call(MEMBER, 'GET', '/api/bulletin/summary')).json.news.unread).toBe(0);
    expect((await call(ADMIN, 'GET', '/api/bulletin/summary')).json.news.unread).toBe(1);
  });

  it('cannot mark what is still to come as seen', async () => {
    await build();
    await call(MEMBER, 'POST', '/api/bulletin/news/seen', { upTo: '2099-01-01T00:00:00.000Z' });
    now += 60_000;
    expect(news.take(answer(['20261227-app']))).toBeNull();
    expect((await call(MEMBER, 'GET', '/api/bulletin/summary')).json.news.unread).toBe(1);
  });

  it('the board without News says so, and its routes are not there', async () => {
    await build({ news: false });
    expect((await call(MEMBER, 'GET', '/api/bulletin/meta')).json).toMatchObject({ enabled: true, news: false });
    expect((await call(MEMBER, 'GET', '/api/bulletin/summary')).json.news).toBeNull();
    // The route of one notice answers it then: 'news' is no notice's ID.
    expect((await call(MEMBER, 'GET', '/api/bulletin/news')).status).toBe(400);
  });
});

describe('the access administrators', () => {
  it('correct and hide an item; a member cannot, and a second edit of the same item is told', async () => {
    await build();
    expect(news.take(answer(['20261227-app']))).toBeNull();
    const [made] = (await call(ADMIN, 'GET', '/api/bulletin/news')).json.items;
    expect(made).toMatchObject({ hidden: false, revision: 1, editedByName: null });
    const url = `/api/bulletin/news/${made.id}`;
    const edit = { ...ITEM, title: '直した題', hidden: true, expectedRevision: 1 };
    expect((await call(MEMBER, 'PUT', url, edit)).status).toBe(403);
    expect((await call(ADMIN, 'PUT', url, { ...edit, title: ' ' })).json.message ?? '').toContain('題');
    // A correction may be longer than what the Bot is asked to keep to; over its own limit, the answer says how long it is.
    expect((await call(ADMIN, 'PUT', url, { ...edit, title: '題'.repeat(301) })).json.message).toBe('題は 300 文字までです（いま 301 文字）。');
    const long = await call(ADMIN, 'PUT', url, { ...edit, title: '題'.repeat(61), body: ['一', '二', '三', '四', '五'.repeat(600)].join('\n\n'), hidden: false });
    expect(long).toMatchObject({ status: 200, json: { item: { title: '題'.repeat(61), revision: 2 } } });
    edit.expectedRevision = 2;
    const saved = await call(ADMIN, 'PUT', url, edit);
    expect(saved).toMatchObject({ status: 200, json: { item: { title: '直した題', hidden: true, revision: 3 } } });
    expect(saved.json.item.editedByName).toBeTruthy();
    expect((await call(ADMIN, 'PUT', url, edit)).status).toBe(409);
    expect((await call(ADMIN, 'PUT', '/api/bulletin/news/nw_ffffffffffffffff', edit)).status).toBe(404);
    expect((await call(MEMBER, 'GET', '/api/bulletin/news')).json).toMatchObject({ total: 0, items: [] });
    expect((await call(ADMIN, 'GET', '/api/bulletin/news')).json.total).toBe(1);
  });

  it('see how the writing goes, stop and start it, and have what was given up tried again', async () => {
    await build();
    expect((await call(ADMIN, 'GET', '/api/bulletin/news')).json.status).toEqual({ writing: true, waiting: 2, failed: 0, problem: null, botSeenAt: null });
    for (const url of ['/api/bulletin/news/writing', '/api/bulletin/news/retry']) expect((await call(MEMBER, 'POST', url, url.endsWith('writing') ? { on: false } : {})).status).toBe(403);
    expect((await call(ADMIN, 'POST', '/api/bulletin/news/writing', { on: false })).json.status.writing).toBe(false);
    expect(news.next()).toBeNull();
    await call(ADMIN, 'POST', '/api/bulletin/news/writing', { on: true });
    for (let i = 0; i < 3; i += 1) news.take(answer(['20261227-app'], { outcome: 'failed', items: [], reason: '合成の理由' }));
    news.botAsked();
    expect((await call(ADMIN, 'GET', '/api/bulletin/news')).json.status).toMatchObject({ waiting: 1, failed: 1, problem: '合成の理由', botSeenAt: new Date(now).toISOString() });
    expect((await call(ADMIN, 'POST', '/api/bulletin/news/retry', {})).json.status).toMatchObject({ waiting: 2, failed: 0 });
  });
});
