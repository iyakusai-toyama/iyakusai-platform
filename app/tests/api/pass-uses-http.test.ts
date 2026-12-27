import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { seedPassUsesDemo } from '../../src/server/pass-uses/seed.js';
import { PassUseStore } from '../../src/server/pass-uses/store.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// 白パスの使用報告 (2026-12-28) over HTTP in the demo composition (persona cookie). Synthetic people and text only.

const ICHIRO = 'u-ichiro';
const HANAKO = 'u-hanako';
const TEMP = 'u-temp-staff';
const TOKEN = 'tok-0123456789abcdef';

let dir: string;
let uses: PassUseStore;
let app: FastifyInstance;
let now: number;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any };

async function build(store: PassUseStore | null = uses) {
  const seed = await seedState();
  seed.users.push(
    { id: ICHIRO, displayName: '合成 一郎', roleLabel: '総務部', email: 'ichiro@example.invalid', canManageAccess: false },
    { id: HANAKO, displayName: '合成 花子', roleLabel: '内務部', email: 'hanako@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date((now += 1000)).toISOString(), passUses: store });
}

async function call(userId: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  return { status: res.statusCode, json: res.json() };
}

const words = (over: Record<string, unknown> = {}) => ({ date: '2026-12-28', start: '09:00', end: '12:30', number: '10000001', name: '合成 一郎', group: '', purpose: '備品の搬入', count: 1, ...over });
const report = (over: Record<string, unknown> = {}, token = TOKEN, userId = ICHIRO) => call(userId, 'POST', '/api/pass-uses', { ...words(over), clientToken: token });
const month = async (query = '', userId = ICHIRO) => (await call(userId, 'GET', `/api/pass-uses${query}`)).json;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-pass-uses-http-'));
  uses = new PassUseStore(dir);
  // 2026-12-28 10:00 in Japan.
  now = Date.parse('2026-12-28T01:00:00.000Z');
});
afterEach(async () => {
  await app?.close();
  uses.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('who may use the reports', () => {
  it('needs a sign-in; temporary staff are refused; without its file only the reports are off', async () => {
    await build();
    for (const [who, status] of [[null, 401], [TEMP, 403]] as const) {
      expect((await call(who, 'GET', '/api/pass-uses')).status).toBe(status);
      expect((await call(who, 'POST', '/api/pass-uses', { ...words(), clientToken: TOKEN })).status).toBe(status);
      expect((await call(who, 'POST', '/api/pass-uses/pu_0123456789abcdef/delete', { expectedVersion: 1 })).status).toBe(status);
    }
    await app.close();
    await build(null);
    expect((await call(ICHIRO, 'GET', '/api/pass-uses')).status).toBe(404);
    expect((await call(ICHIRO, 'GET', '/api/session')).status).toBe(200);
  });
});

describe('a report', () => {
  it('is in its month for every member, in the order of the form, with who wrote it', async () => {
    await build();
    expect(await month()).toEqual({ month: '2026-12', today: '2026-12-28', uses: [], me: { name: '合成 一郎', studentId: null, departments: [] }, purposes: [] });
    const saved = await report({ purpose: ' 備品の搬入 ' });
    expect(saved).toMatchObject({ status: 201, json: { use: { ...words(), version: 1, reportedBy: '合成 一郎', edited: null } } });
    await report({ date: '2026-12-05', start: '13:00', end: '17:00', number: '', name: '合成 太郎', group: '見本音響', purpose: '下見', count: 2 }, 'tok-0123456789abcde2', HANAKO);
    await report({ date: '2026-12-28', start: '08:00' }, 'tok-0123456789abcde3');
    await report({ date: '2026-11-30' }, 'tok-0123456789abcde4');
    const seen = await month('?month=2026-12', HANAKO);
    expect(seen.uses.map((u: { date: string; start: string; reportedBy: string }) => [u.date, u.start, u.reportedBy])).toEqual([
      ['2026-12-05', '13:00', '合成 花子'],
      ['2026-12-28', '08:00', '合成 一郎'],
      ['2026-12-28', '09:00', '合成 一郎'],
    ]);
    // Each reason once, the one written last first.
    expect(seen.purposes).toEqual(['備品の搬入', '下見']);
    expect((await month('?month=2026-11')).uses).toHaveLength(1);
    expect((await call(ICHIRO, 'GET', '/api/pass-uses?month=2026-13')).status).toBe(400);
  });

  it('sent twice is one report; with other words the second is refused', async () => {
    await build();
    const first = await report();
    expect((await report()).json.use.id).toBe(first.json.use.id);
    expect((await report({ count: 2 })).status).toBe(409);
    expect((await month()).uses).toHaveLength(1);
  });

  it.each([
    ['date', { date: '2026-12-29' }],
    ['date', { date: '2026-02-30' }],
    ['date', { date: '2018-12-01' }],
    ['start', { start: '' }],
    ['end', { end: '08:59' }],
    ['purpose', { purpose: ' ' }],
    ['count', { count: 0 }],
    ['count', { count: 1.5 }],
    ['name', { name: '' }],
    ['number', { number: '', group: '' }],
  ])('is refused for its %s: %j', async (field, over) => {
    await build();
    const refused = await report(over);
    expect(refused).toMatchObject({ status: 422, json: { details: { field } } });
    expect((await month()).uses).toEqual([]);
  });

  it('takes one line only, and nothing it does not know', async () => {
    await build();
    expect((await report({ purpose: '搬入\n搬出' })).status).toBe(400);
    expect((await report({ reportedBy: '合成 花子' })).status).toBe(400);
    expect((await report({}, 'short')).status).toBe(400);
  });
});

describe('a report corrected or taken away', () => {
  it('by any member, with who did it; the version before is kept, and an old one is not written over', async () => {
    await build();
    const { id } = (await report()).json.use;
    const changed = await call(HANAKO, 'PUT', `/api/pass-uses/${id}`, { ...words({ end: '13:00' }), expectedVersion: 1 });
    expect(changed).toMatchObject({ status: 200, json: { use: { id, end: '13:00', version: 2, reportedBy: '合成 一郎', edited: { by: '合成 花子' } } } });
    expect((await call(ICHIRO, 'PUT', `/api/pass-uses/${id}`, { ...words({ end: '14:00' }), expectedVersion: 1 })).status).toBe(409);
    expect((await call(ICHIRO, 'PUT', `/api/pass-uses/${id}`, { ...words({ end: '08:00' }), expectedVersion: 2 })).status).toBe(422);
    // The same words again change nothing.
    expect((await call(ICHIRO, 'PUT', `/api/pass-uses/${id}`, { ...words({ end: '13:00' }), expectedVersion: 2 })).json.use).toMatchObject({ version: 2, edited: { by: '合成 花子' } });

    const gone = await call(HANAKO, 'POST', `/api/pass-uses/${id}/delete`, { expectedVersion: 2 });
    expect(gone).toMatchObject({ status: 200, json: { use: { id, version: 3 } } });
    expect(await month()).toMatchObject({ uses: [], purposes: [] });
    expect((await call(ICHIRO, 'POST', `/api/pass-uses/${id}/restore`, { expectedVersion: 2 })).status).toBe(409);
    expect((await call(ICHIRO, 'POST', `/api/pass-uses/${id}/restore`, { expectedVersion: 3 })).status).toBe(200);
    expect((await month()).uses).toMatchObject([{ id, end: '13:00', version: 4 }]);

    const history = uses.db.prepare('SELECT actor_id AS who, action, before_json AS was FROM use_history ORDER BY id').all() as { who: string; action: string; was: string }[];
    expect(history.map((h) => [h.who, h.action, JSON.parse(h.was).end])).toEqual([[HANAKO, 'updated', '12:30'], [HANAKO, 'deleted', '13:00'], [ICHIRO, 'restored', '13:00']]);
  });

  it('that is not there is not found', async () => {
    await build();
    expect((await call(ICHIRO, 'POST', '/api/pass-uses/pu_0123456789abcdef/delete', { expectedVersion: 1 })).status).toBe(404);
    expect((await call(ICHIRO, 'PUT', '/api/pass-uses/other', { ...words(), expectedVersion: 1 })).status).toBe(400);
  });
});

it('the demo has reports of this month and the one before, once', async () => {
  await build();
  for (let i = 0; i < 2; i += 1) seedPassUsesDemo(uses, [ICHIRO, HANAKO], new Date(now).toISOString());
  expect((await month()).uses).toHaveLength(5);
  expect((await month('?month=2026-11')).uses).toHaveLength(2);
});
