import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BulletinStore } from '../../src/server/bulletin/store.js';
import { BoardCandidates, type BoardSearchAnswer } from '../../src/server/bulletin/candidates.js';
import { BOT_BOARD_PATH, parseBotBoard } from '../../src/server/datasource/bot-board.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { signRequest } from '../../src/server/tasks/signing.js';
import { setup } from '../discord-auth/helpers.js';
import { ADMIN, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// お知らせの候補 over HTTP: every member sees the drafts, marks one as not needed and makes a notice of it (the demo
// composition, persona cookie), and the Bot's signed route gives the search and takes the drafts (the Discord
// composition: the Bot's routes exist only there). Synthetic people, keys and texts only.

const MEMBER = 'u-somu';
const TEMP = 'u-temp-staff';
const CLIENT = 'iyakusai-bot-datasource';
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const NOW = Date.parse('2026-12-28T03:00:00.000Z');
const ITEM = {
  title: '合成の会議は1月14日です',
  body: '合成の本文です。',
  important: true,
  departments: [],
  endsOn: '2027-01-14',
  reason: '全員に関わるため。',
  replaces: null,
  sources: [{ kind: 'discord', label: '#全体連絡', author: '合成 太郎', at: '2026-12-27T09:00:00+09:00', excerpt: '元の文', url: 'https://discord.com/channels/1/2/3' }],
};
const answer = (over: Record<string, unknown> = {}) => ({ search: 1, outcome: 'done', items: [ITEM], cursor: { mail: '2026-12-28T11:00:00+09:00', '123456789012345678': '2026-12-28T10:00:00+09:00' }, messages: 5, backlog: 0, reason: null, ...over });

let dir: string;
let board: BulletinStore;
let candidates: BoardCandidates;
let app: FastifyInstance;
let now: number;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function build(o: { candidates?: boolean } = {}) {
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
    ...(o.candidates === false ? {} : { boardCandidates: candidates }),
  });
}

async function buildForBot(o: { candidates?: boolean; key?: boolean } = {}) {
  const ctx = setup();
  ctx.clock.now = now;
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    bulletin: board,
    ...(o.candidates === false ? {} : { boardCandidates: candidates }),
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
  const signature = signRequest(o.key ?? KEY, { client: CLIENT, method: 'POST', path: o.path ?? BOT_BOARD_PATH, timestamp, nonce, actor: '', body });
  const res = await app.inject({
    method: 'POST',
    url: BOT_BOARD_PATH,
    headers: { host: TEST_HOST, 'content-type': 'application/json', 'x-svc-client': CLIENT, 'x-svc-timestamp': timestamp, 'x-svc-nonce': nonce, 'x-svc-signature': signature },
    payload: body,
  });
  return { status: res.statusCode, json: res.json(), cache: res.headers['cache-control'] };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-board-candidates-http-'));
  board = new BulletinStore(dir);
  now = NOW;
  candidates = new BoardCandidates(board, () => new Date(now).toISOString());
});
afterEach(async () => {
  await app?.close();
  board.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the Bot', () => {
  it('is given the search a member asked for, and what it hands in waits for a member', async () => {
    await buildForBot();
    const idle = await bot();
    expect(idle).toMatchObject({ status: 200, cache: 'no-store', json: { version: 1, taken: null, revise: null, search: null, limits: { items: 1000, title: 80, body: 4000, reason: 120, sources: 100, excerpt: 4000, note: 4000 }, sourceKinds: ['discord', 'mail', 'file'] } });
    candidates.request(MEMBER);
    expect((await bot()).json.search).toEqual({ id: 1, cursor: {}, departments: [], known: [] });
    // Another search asked for meanwhile is not lost in the answer to this one.
    expect((await bot(answer())).json).toMatchObject({ taken: { ok: true, problem: null }, search: null });
    expect((await bot(answer())).json).toMatchObject({ taken: { ok: false }, search: null });
    expect(candidates.list('open')).toMatchObject([{ title: ITEM.title, important: true, sources: [{ at: '2026-12-27T00:00:00.000Z', url: 'https://discord.com/channels/1/2/3' }] }]);
    expect(board.count()).toBe(0);
    candidates.request(MEMBER);
    expect((await bot()).json.search.cursor).toEqual({ mail: '2026-12-28T02:00:00.000Z', '123456789012345678': '2026-12-28T01:00:00.000Z' });
  });

  it('may hand in a busy week whole, letters outside the basic plane too', async () => {
    await buildForBot();
    candidates.request(MEMBER);
    await bot();
    const source = { ...ITEM.sources[0], excerpt: '\u{1F989}'.repeat(4000) };
    const items = Array.from({ length: 80 }, (_, i) => ({ ...ITEM, title: `合成の候補 ${i + 1}`, sources: [source, source] }));
    expect((await bot(answer({ items }))).json.taken).toEqual({ ok: true, problem: null });
    expect(candidates.openTotal()).toBe(80);
  });

  it('is given a draft a member gave back before any search, and its correction takes the draft\'s place', async () => {
    await buildForBot();
    candidates.request(MEMBER);
    await bot();
    await bot(answer());
    const { id } = candidates.list('open')[0]!;
    candidates.giveBack(id, '場所も入れて', MEMBER);
    candidates.request(MEMBER);
    const got = (await bot()).json;
    expect(got).toMatchObject({ search: null, revise: { id: 1, comment: '場所も入れて', by: '委員', earlier: [], departments: [], draft: { title: ITEM.title, sources: [{ label: '#全体連絡' }] } } });
    const corrected = { revise: 1, outcome: 'done', items: [{ ...ITEM, title: '合成の会議は集会室です' }], note: '場所を入れました。', reason: null };
    for (const bad of [{ ...corrected, revise: '1' }, { ...corrected, outcome: 'failed' }, { ...corrected, note: 1 }, { ...corrected, cursor: {} }, { ...corrected, items: [{ ...ITEM, sources: null }] }]) expect((await bot(bad)).status, JSON.stringify(bad)).toBe(401);
    expect((await bot(corrected)).json).toMatchObject({ taken: { ok: true, problem: null }, revise: null, search: null });
    expect((await bot(corrected)).json.taken.ok).toBe(false);
    expect(candidates.list('open')).toMatchObject([{ id, title: '合成の会議は集会室です' }]);
    // The search asked for meanwhile comes after it.
    expect((await bot()).json).toMatchObject({ revise: null, search: { id: 2 } });
  });

  it('is refused with a wrong key, a signature for another route, or a body out of shape, and 404 without the key or the candidates', async () => {
    await buildForBot();
    expect(await bot(null, { key: Buffer.alloc(32, 9) })).toMatchObject({ status: 401, json: { error: 'rejected' } });
    expect((await bot(null, { path: '/v1/bot/news' })).status).toBe(401);
    for (const body of ['', '{}', '[]', '{"answer":1}', '{"answer":null,"x":1}']) expect((await bot(null, { body })).status, body).toBe(401);
    for (const bad of [
      answer({ outcome: 'x' }),
      answer({ search: '1' }),
      answer({ outcome: 'failed' }),
      answer({ cursor: { 'state.json': '2026-12-28T00:00:00Z' } }),
      answer({ cursor: { mail: 'いつか' } }),
      answer({ items: [{ ...ITEM, extra: 1 }] }),
      answer({ items: [{ ...ITEM, replaces: 'bb_0123456789abcdef' }] }),
      answer({ items: [{ ...ITEM, sources: [{ ...ITEM.sources[0], kind: 'line' }] }] }),
      answer({ items: [{ ...ITEM, sources: [{ ...ITEM.sources[0], at: null }] }] }),
    ]) expect((await bot(bad)).status, JSON.stringify(bad)).toBe(401);
    await app.close();
    await buildForBot({ candidates: false });
    expect((await bot()).status).toBe(404);
    await app.close();
    await buildForBot({ key: false });
    expect((await bot()).status).toBe(404);
  });

  it('cannot place a link that is not a message of Discord, or for a file one of Google Drive', () => {
    const source = (over: object) => parseBotBoard(JSON.stringify({ answer: answer({ items: [{ ...ITEM, sources: [{ ...ITEM.sources[0], ...over }] }] }) }))!.items[0]!.sources[0]!;
    const message = 'https://discord.com/channels/1/2/3';
    const file = 'https://drive.google.com/open?id=synthetic_1-a';
    expect(source({ url: message }).url).toBe(message);
    for (const bad of [file, 'https://discord.com.example.invalid/channels/1/2/3', 'javascript:alert(1)', `${message}?x=1`]) expect(source({ url: bad }).url, bad).toBeNull();
    for (const good of [file, 'https://docs.google.com/spreadsheets/d/synthetic/edit?gid=0']) expect(source({ kind: 'file', url: good }).url).toBe(good);
    for (const bad of [message, 'https://drive.google.com.example.invalid/open?id=a', 'https://drive.google.com@example.invalid/a', 'http://drive.google.com/open?id=a']) expect(source({ kind: 'file', url: bad }).url, bad).toBeNull();
    // The day of a file may not be known, and no passage of it may have been copied.
    expect(source({ kind: 'file', author: '', at: null, excerpt: '', url: null })).toEqual({ kind: 'file', label: '#全体連絡', author: '', at: null, excerpt: '', url: null });
  });
});

describe('the members', () => {
  const notice = (over: Record<string, unknown> = {}) => ({ title: '直した件名', body: '本文', important: false, departments: [], startsOn: null, endsOn: null, clientToken: 'token-0123456789abcdef', ...over });
  const found = () => {
    candidates.request(ADMIN);
    const order = candidates.next([])!;
    candidates.take(parseBotBoard(JSON.stringify({ answer: answer({ search: order.id, items: [ITEM, { ...ITEM, title: '二つ目' }] }) })) as BoardSearchAnswer, []);
    return candidates.list('open').map((c) => c.id) as [string, string];
  };

  it('see the drafts, and mark one as not needed and back', async () => {
    await build();
    const [one] = found();
    expect((await call(MEMBER, 'GET', '/api/bulletin/meta')).json).toMatchObject({ candidates: true });
    expect((await call(MEMBER, 'GET', '/api/bulletin/summary')).json).toMatchObject({ candidates: 2 });
    const list = await call(MEMBER, 'GET', '/api/bulletin/candidates');
    expect(list.json).toMatchObject({ list: 'open', openTotal: 2, search: { available: false, state: 'done', messages: 5, found: 2 } });
    expect(list.json.items[0]).toMatchObject({ id: one, status: 'open', title: ITEM.title, decidedByName: null, postId: null });

    const url = `/api/bulletin/candidates/${one}`;
    expect((await call(MEMBER, 'POST', `${url}/dismiss`, {})).json.candidate).toMatchObject({ status: 'dismissed', decidedByName: '合成 総務' });
    expect((await call(MEMBER, 'GET', '/api/bulletin/candidates?list=handled')).json).toMatchObject({ openTotal: 1, items: [{ id: one }] });
    expect((await call(MEMBER, 'POST', `${url}/reopen`, {})).json.candidate).toMatchObject({ status: 'open', decidedByName: null });
    expect((await call(MEMBER, 'POST', '/api/bulletin/candidates/bc_ffffffffffffffff/dismiss', {})).status).toBe(404);
    // No Bot in this composition.
    expect((await call(MEMBER, 'POST', '/api/bulletin/candidates/search', {})).status).toBe(409);
  });

  it('give one back with a comment where the Bot is connected', async () => {
    await build();
    const [one] = found();
    const url = `/api/bulletin/candidates/${one}/return`;
    expect(await call(MEMBER, 'POST', url, { comment: '直して' })).toMatchObject({ status: 409, json: { message: 'この環境では、Bot がつながっていないため差し戻せません。' } });
    for (const comment of [' \n', 'あ'.repeat(10_001)]) expect((await call(MEMBER, 'POST', url, { comment })).status).toBe(422);
    expect((await call(MEMBER, 'POST', url, {})).status).toBe(400);
    expect((await call(TEMP, 'POST', url, { comment: '直して' })).status).toBe(403);
    // As the list tells it.
    candidates.giveBack(one, '場所も入れて', MEMBER);
    expect((await call(ADMIN, 'GET', '/api/bulletin/candidates')).json.items[0].returned).toEqual({ state: 'waiting', comment: '場所も入れて', byName: '合成 総務', at: new Date(NOW).toISOString(), note: null, problem: null, before: null });
    expect((await call(ADMIN, 'GET', '/api/bulletin/candidates')).json.items[1].returned).toBeNull();
  });

  it('make a notice of one, once', async () => {
    await build();
    const [one] = found();
    const first = await call(MEMBER, 'POST', '/api/bulletin', notice({ candidateId: one }));
    expect(first.status).toBe(201);
    // The same save again (its answer was lost) is the same notice; another one is told who made it.
    expect(await call(MEMBER, 'POST', '/api/bulletin', notice({ candidateId: one }))).toMatchObject({ status: 200, json: { replayed: true } });
    expect(await call(ADMIN, 'POST', '/api/bulletin', notice({ candidateId: one, clientToken: 'token-ffffffffffffffff' }))).toMatchObject({ status: 409, json: { message: 'この候補は、合成 総務さんがすでにお知らせにしました。' } });
    expect((await call(ADMIN, 'POST', '/api/bulletin', notice({ candidateId: 'bc_ffffffffffffffff', clientToken: 'token-ffffffffffffffff' }))).status).toBe(409);
    expect(board.count()).toBe(1);
    expect((await call(ADMIN, 'GET', `/api/bulletin/candidates/${one}`)).json.candidate).toMatchObject({ status: 'posted', postId: first.json.post.id });
  });

  it('are not told of the notice when it is for other departments', async () => {
    await build();
    const [one] = found();
    await call(ADMIN, 'POST', '/api/bulletin', notice({ candidateId: one, departments: ['役員会'] }));
    expect((await call(MEMBER, 'GET', `/api/bulletin/candidates/${one}`)).json.candidate).toMatchObject({ status: 'posted', postId: null });
  });

  it('are the only ones: temporary staff and people who are not signed in are refused, and there is nothing without the candidates', async () => {
    await build();
    const [one] = found();
    for (const [method, url] of [['GET', ''], ['GET', `/${one}`], ['POST', `/${one}/dismiss`], ['POST', '/search']] as const) {
      const body = method === 'POST' ? {} : undefined;
      expect((await call(TEMP, method, `/api/bulletin/candidates${url}`, body)).status, url).toBe(403);
      expect((await call(null, method, `/api/bulletin/candidates${url}`, body)).status, url).toBe(401);
    }
    await app.close();
    await build({ candidates: false });
    expect((await call(MEMBER, 'GET', '/api/bulletin/meta')).json).toMatchObject({ enabled: true, candidates: false });
    // The address is then one of a notice, and it is none.
    expect((await call(MEMBER, 'GET', '/api/bulletin/candidates')).status).toBe(400);
    expect((await call(MEMBER, 'POST', '/api/bulletin', notice({ candidateId: one }))).status).toBe(409);
  });
});
