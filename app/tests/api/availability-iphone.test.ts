import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FreeBusySource } from '../../src/server/availability/google.js';
import type { AvailabilityService } from '../../src/server/availability/service.js';
import { AVAILABILITY_FILE, AVAILABILITY_PHONE_FILE, AvailabilityStore } from '../../src/server/availability/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { AVAILABILITY_PUSH_PATH } from '../../src/shared/availability.js';
import { CHAIR, MEMBER, register, ROLE_GENERAL_AFFAIRS, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// A member's iPhone as the source of the busy periods (2026-12-28): the key, what the shortcut sends (no cookie, no
// Origin), who sees it, how long it is kept, and stopping. Synthetic people, times and keys only.

const OWNER = 'u-owner';
const BOARD = 'u-board';
const NAIMU = 'u-naimu';
const TEMP = 'u-temp-staff';
const SA = 'iyakusai-test@test-project.iam.gserviceaccount.com';
const HOUR = 3600_000;

const google: FreeBusySource = { query: async (ids) => new Map(ids.map((id) => [id, { kind: 'ok', busy: [] }])) };

let dir: string;
let store: AvailabilityStore;
let app: FastifyInstance;
let stateStore: StateStore;
let service: AvailabilityService;
let now: number;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any; text: string };

const options = (iphone: boolean) => ({ store, source: google, serviceAccount: SA, refreshMinutes: 15, horizonDays: 42, iphone, autoRefresh: false, onService: (s: AvailabilityService) => (service = s) });

async function build(iphone = true) {
  const seed = await seedState();
  seed.users.push(
    { id: OWNER, displayName: '合成 持ち主', roleLabel: '総務部', email: 'owner@example.invalid', canManageAccess: false },
    { id: BOARD, displayName: '合成 役員', roleLabel: '役員会・総務部', email: 'board@example.invalid', canManageAccess: false },
    { id: NAIMU, displayName: '合成 内務', roleLabel: '内務部', email: 'naimu@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
  );
  stateStore = new StateStore(seed, null);
  app = await buildApp({ store: stateStore, listenPort: TEST_PORT, clock: () => new Date(now).toISOString(), availability: options(iphone) });
}

const answer = (res: { statusCode: number; body: string; json: () => unknown }): Res => {
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json, text: res.body };
};

async function call(userId: string | null, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, body?: unknown): Promise<Res> {
  return answer(
    await app.inject({
      method,
      url,
      headers: { host: TEST_HOST, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}), ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}) },
      ...(body !== undefined ? { payload: body as object } : {}),
    }),
  );
}

/** As the shortcut sends it: the key and JSON, nothing of a browser. */
async function push(key: string | null, body: unknown): Promise<Res> {
  return answer(await app.inject({ method: 'POST', url: AVAILABILITY_PUSH_PATH, headers: { host: TEST_HOST, 'content-type': 'application/json', ...(key === null ? {} : { authorization: `Bearer ${key}` }) }, payload: JSON.stringify(body) }));
}

const choices = (over: Record<string, unknown> = {}) => ({ audience: { everyone: false, departments: ['役員会'], people: [] }, detail: 'blocks', ...over });
const list = (userId: string, from = '2026-12-28', to = '2027-01-10') => call(userId, 'GET', `/api/availability?from=${from}&to=${to}`);
const LINE = '2026-12-29T14:00:00+09:00 2026-12-29T16:00:00+09:00';

async function connect(userId = OWNER, over: Record<string, unknown> = {}): Promise<string> {
  const res = await call(userId, 'POST', '/api/availability/me/iphone', choices(over));
  expect(res.status).toBe(200);
  return res.json.key as string;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-availability-iphone-'));
  store = new AvailabilityStore(dir);
  now = Date.parse('2026-12-28T00:00:00.000Z'); // 09:00 in Japan
});
afterEach(async () => {
  await app?.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('the switch and access', () => {
  it('is off unless configured: not offered, no key, and nothing is taken', async () => {
    await build(false);
    expect((await call(OWNER, 'GET', '/api/availability/me')).json).toMatchObject({ enabled: true, iphone: false });
    expect((await call(OWNER, 'POST', '/api/availability/me/iphone', choices())).status).toBe(404);
    expect((await call(OWNER, 'POST', '/api/availability/me/iphone/key', {})).status).toBe(404);
    expect((await push('A'.repeat(43), { busy: LINE, days: 42 })).status).toBe(404);
  });

  it('hides an iPhone connected before the switch was turned off', async () => {
    await build();
    const key = await connect();
    await push(key, { busy: LINE, days: 42 });
    await app.close();
    await build(false);
    expect((await call(OWNER, 'GET', '/api/availability/me')).json.connection).toBeNull();
    expect((await list(BOARD)).json.people).toEqual([]);
    expect((await push(key, { busy: LINE, days: 42 })).status).toBe(404);
  });

  it('gives keys to signed-in members only', async () => {
    await build();
    expect((await call(null, 'POST', '/api/availability/me/iphone', choices())).status).toBe(401);
    expect((await call(TEMP, 'POST', '/api/availability/me/iphone', choices())).status).toBe(403);
  });

  it('refuses a wrong key the same way every time, then slows it down; a key in use is never slowed', async () => {
    await build();
    const key = await connect();
    const wrong = await push('A'.repeat(43), { busy: LINE, days: 42 });
    expect(wrong.status).toBe(401);
    expect((await push(null, { busy: LINE, days: 42 })).json).toEqual(wrong.json);
    for (let i = 0; i < 18; i += 1) expect((await push('B'.repeat(43), {})).status).toBe(401);
    expect((await push('B'.repeat(43), {})).status).toBe(429);
    expect((await push(key, { busy: LINE, days: 42 })).status).toBe(200);
  });
});

describe('sending', () => {
  it('waits for the first request, then shows the times to the chosen audience only', async () => {
    await build();
    const key = await connect();
    expect((await call(OWNER, 'GET', '/api/availability/me')).json.connection).toMatchObject({ source: 'iphone', calendarId: null, state: 'pending', fetchedAt: null });
    expect((await list(BOARD)).json.people[0]).toMatchObject({ userId: OWNER, state: 'pending', days: [] });

    const sent = await push(key, { busy: LINE, days: 42 });
    expect(sent.status).toBe(200);
    expect(sent.json).toEqual({ received: 1, from: '2026-12-28', to: '2027-02-07', message: '予定あり 1 件を受け取りました（2027年2月7日（日）まで）。' });

    const seen = (await list(BOARD)).json.people;
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ userId: OWNER, source: 'iphone', state: 'ok', coveredFrom: '2026-12-28', coveredTo: '2027-02-07', days: [{ date: '2026-12-29', parts: ['pm'], blocks: [{ start: '14:00', end: '16:00' }] }] });
    expect((await list(NAIMU)).json.people).toEqual([]);
    expect((await call(OWNER, 'GET', '/api/availability/me')).json.connection).toMatchObject({ state: 'ok', iphone: { periods: 1, coveredTo: '2027-02-07' } });
  });

  it('gives no times when the member shares parts of the day, and follows a change of the choices', async () => {
    await build();
    const key = await connect(OWNER, { detail: 'parts' });
    await push(key, { busy: LINE, days: 42 });
    const res = await list(BOARD);
    expect(res.json.people[0].days).toEqual([{ date: '2026-12-29', parts: ['pm'] }]);
    expect(res.text).not.toContain('14:00');
    expect((await call(OWNER, 'PUT', '/api/availability/me', { audience: { everyone: false, departments: [], people: [NAIMU] }, detail: 'blocks' })).status).toBe(200);
    expect((await list(BOARD)).json.people).toEqual([]);
    expect((await list(NAIMU)).json.people[0].days[0].blocks).toEqual([{ start: '14:00', end: '16:00' }]);
  });

  it('keeps nothing of a request that holds a title, and what was kept before stays', async () => {
    await build();
    const key = await connect();
    await push(key, { busy: LINE, days: 42 });
    for (const body of [{ busy: `通院（例） ${LINE}`, days: 42 }, { busy: LINE, days: 42, title: '通院（例）' }]) {
      const res = await push(key, body);
      expect(res.status).toBe(422);
      expect(res.text).not.toContain('通院');
    }
    expect((await list(BOARD)).json.people[0].days).toHaveLength(1);
    store.close();
    for (const file of [AVAILABILITY_FILE, AVAILABILITY_PHONE_FILE]) expect(readFileSync(path.join(dir, file)).includes(Buffer.from('通院')), file).toBe(false);
    store = new AvailabilityStore(dir);
  });

  it('says a day outside the days sent is not known, never free', async () => {
    await build();
    const key = await connect();
    await push(key, { busy: '', days: 7 });
    expect((await list(BOARD, '2026-12-01', '2027-01-20')).json.people[0]).toMatchObject({ state: 'ok', coveredFrom: '2026-12-28', coveredTo: '2027-01-03', days: [] });
  });

  it('survives a restart, grows old in words, and is deleted after a week without a request', async () => {
    await build();
    const key = await connect();
    await push(key, { busy: LINE, days: 42 });
    await app.close();
    store.close();
    store = new AvailabilityStore(dir);
    await build();
    const state = async () => (await list(BOARD)).json.people[0] as { state: string; days: unknown[] };
    expect(await state()).toMatchObject({ state: 'ok', days: [{ date: '2026-12-29' }] });
    now += 37 * HOUR;
    expect((await state()).state).toBe('stale');
    now += 6 * 24 * HOUR;
    expect(await state()).toMatchObject({ state: 'error', days: [] });
    expect(store.phoneBusy(OWNER)).not.toBeNull();
    await service.refreshAll();
    expect(store.phoneBusy(OWNER)).toBeNull();
    expect((await state()).state).toBe('error');
    await push(key, { busy: '', days: 42 });
    expect((await state()).state).toBe('ok');
  });

  it('refuses a member who has left, and too many requests in an hour', async () => {
    await build();
    const key = await connect();
    for (let i = 0; i < 30; i += 1) expect((await push(key, { busy: '', days: 42 })).status).toBe(200);
    expect((await push(key, { busy: '', days: 42 })).status).toBe(429);
    now += 2 * HOUR;
    stateStore.current.users.find((u) => u.id === OWNER)!.disabled = true;
    expect((await push(key, { busy: LINE, days: 42 })).status).toBe(401);
    expect((await list(BOARD)).json.people).toEqual([]);
  });
});

describe('the key and stopping', () => {
  it('keeps the hash only; a new key stops the one before', async () => {
    await build();
    const key = await connect();
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify((await call(OWNER, 'GET', '/api/availability/me')).json)).not.toContain(key);
    expect(JSON.stringify(store.db.prepare('SELECT * FROM phones').all())).not.toContain(key);
    const again = await call(OWNER, 'POST', '/api/availability/me/iphone/key', {});
    expect(again.status).toBe(200);
    expect((await push(key, { busy: LINE, days: 42 })).status).toBe(401);
    expect((await push(again.json.key as string, { busy: LINE, days: 42 })).status).toBe(200);
  });

  it('stops at once: the key, the choices and the times go', async () => {
    await build();
    const key = await connect();
    await push(key, { busy: LINE, days: 42 });
    expect((await call(OWNER, 'DELETE', '/api/availability/me')).json.connection).toBeNull();
    expect(store.phone(OWNER)).toBeNull();
    expect(store.phoneBusy(OWNER)).toBeNull();
    expect((await push(key, { busy: LINE, days: 42 })).status).toBe(401);
  });

  it('is one calendar at a time: Google or an iPhone', async () => {
    await build();
    await connect();
    expect((await call(OWNER, 'POST', '/api/availability/me/iphone', choices())).status).toBe(409);
    expect((await call(OWNER, 'POST', '/api/availability/me/challenge', { calendarId: 'owner@example.invalid', ...choices() })).status).toBe(409);
    const at = new Date(now).toISOString();
    store.putChallenge({ userId: BOARD, calendarId: 'board@example.invalid', slotStart: at, slotEnd: at, audience: { everyone: true, departments: [], people: [] }, detail: 'parts', createdAt: at });
    store.connect(store.challenge(BOARD)!, at);
    expect((await call(BOARD, 'POST', '/api/availability/me/iphone', choices())).status).toBe(409);
  });
});

describe('in the Discord login', () => {
  it('takes the request without a session, an Origin or the CSRF header; the other routes still need them', async () => {
    const ctx = setup();
    writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 総務' } }));
    app = await buildApp({
      store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
      listenPort: TEST_PORT,
      clock: () => new Date(ctx.clock.now).toISOString(),
      auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
      discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
      availability: options(true),
    });
    const member = await register(ctx, MEMBER, '21000002', [ROLE_GENERAL_AFFAIRS]);
    const headers = { host: TEST_HOST, cookie: `__Host-iy_session=${member.sessionToken}` };
    const bare = await app.inject({ method: 'POST', url: '/api/availability/me/iphone', headers, payload: choices() });
    expect(bare.statusCode).toBe(403);
    const made = await app.inject({ method: 'POST', url: '/api/availability/me/iphone', headers: { ...headers, origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' }, payload: choices() });
    expect(made.statusCode).toBe(200);
    expect(made.headers['cache-control']).toBe('no-store');
    const sent = await push((made.json() as { key: string }).key, { busy: '', days: 42 });
    expect(sent.status).toBe(200);
    expect((await push('A'.repeat(43), { busy: '', days: 42 })).status).toBe(401);
  });
});
