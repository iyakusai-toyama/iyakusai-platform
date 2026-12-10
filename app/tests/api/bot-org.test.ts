import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AssignmentsStore } from '../../src/server/assignments/store.js';
import { BOT_DATASOURCE_PATH } from '../../src/server/datasource/bot-datasource.js';
import { BOT_ORG_PATH } from '../../src/server/datasource/bot-org.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { canonicalString, signRequest, verifySignature, type SignatureInput } from '../../src/server/tasks/signing.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, OTHER, register, ROLE_GENERAL_AFFAIRS, ROLE_PLANNING, setup } from '../discord-auth/helpers.js';

// GET /v1/bot/org (../../../docs/contracts/bot-datasource.md §6): the departments of 部署の割り振り for the Bot's task
// tags, signed like the data source but a route of its own. Synthetic people, IDs and names only. The expected list
// is written out from the Bot's task_domain.DEPARTMENTS as of 2026-12.

const CLIENT = 'iyakusai-bot-datasource';
// The Bot's key in these tests: the 32 bytes 0x01..0x20 (as in bot-datasource.test.ts, also the key of the vector).
const BOT_KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i + 1));
const AT = '2026-12-10T00:00:00.000Z';
const STUDENT_IDS = { chair: '21111111', member: '21222222', other: '21333333' };
const NAMES = { chair: '合成 委員長', member: '合成 総務', other: '合成 企画' };

const BOT_DEPARTMENTS = [
  { key: 'yakuin', name: '役員会', parent: null },
  { key: 'soumu', name: '総務部', parent: null },
  { key: 'kaikei', name: '会計課', parent: 'soumu' },
  { key: 'system', name: 'システム課', parent: 'soumu' },
  { key: 'naimu', name: '内務部', parent: null },
  { key: 'kikaku', name: '企画課', parent: 'naimu' },
  { key: 'kaijo', name: '会場課', parent: 'naimu' },
  { key: 'gaimu', name: '外務部', parent: null },
  { key: 'koho', name: '広報課', parent: 'gaimu' },
  { key: 'shogai', name: '渉外課', parent: 'gaimu' },
].map((d, order) => ({ ...d, order, retired: false }));

let dir: string;
let ctx: ReturnType<typeof setup>;
let store: AssignmentsStore;
let apps: FastifyInstance[];
let app: FastifyInstance;

async function build(o: { key?: Buffer | null; assignments?: boolean } = {}): Promise<FastifyInstance> {
  const built = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    ...(o.assignments === false ? {} : { assignments: store }),
    botDatasourceKey: o.key === undefined ? BOT_KEY : o.key,
  });
  apps.push(built);
  return built;
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-bot-org-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: NAMES.chair, [MEMBER]: NAMES.member, [OTHER]: NAMES.other } }));
  ctx = setup();
  store = new AssignmentsStore(path.join(dir, 'assignments'));
  apps = [];
  app = await build();
});

afterEach(async () => {
  for (const a of apps) await a.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

interface Call {
  method?: 'GET' | 'POST';
  /** What is signed (default: the method sent). */
  signedMethod?: string;
  url?: string;
  /** What is signed (default: the URL). */
  signedPath?: string;
  body?: string;
  key?: Buffer;
  client?: string;
  actor?: string;
  at?: number;
  nonce?: string;
  headers?: Record<string, string>;
  unsigned?: boolean;
  on?: FastifyInstance;
}

async function get(o: Call = {}) {
  const method = o.method ?? 'GET';
  const url = o.url ?? BOT_ORG_PATH;
  const body = o.body ?? '';
  const timestamp = String(o.at ?? ctx.clock.now);
  const nonce = o.nonce ?? randomBytes(18).toString('base64url');
  const client = o.client ?? CLIENT;
  const actor = o.actor ?? '';
  const signature = signRequest(o.key ?? BOT_KEY, { client, method: o.signedMethod ?? method, path: o.signedPath ?? url, timestamp, nonce, actor, body });
  const res = await (o.on ?? app).inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(o.unsigned ? {} : { 'x-svc-client': client, 'x-svc-timestamp': timestamp, 'x-svc-nonce': nonce, 'x-svc-signature': signature }),
      ...(actor ? { 'x-svc-actor': actor } : {}),
      ...o.headers,
    },
    ...(body ? { payload: body } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: json as any, text: res.body, headers: res.headers };
}

const expectRejected = async (o: Call) => {
  const res = await get(o);
  expect(res.status).toBe(401);
  expect(res.json).toEqual({ error: 'rejected' });
};

const preset = (key: '2026' | '2027') => store.applyPreset(key, 'u-test', AT, store.version());
const create = (name: string, parentId: string | null = null) => store.createUnit({ name, parentId }, 'u-test', AT, store.version());

describe('the response', () => {
  it('is the Bot’s list of departments exactly, for 2026’s organisation and 役員会', async () => {
    preset('2026');
    create('役員会');
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.json)).toEqual(['version', 'generatedAt', 'departments']);
    expect(res.json.version).toBe(1);
    expect(res.json.generatedAt).toBe(new Date(ctx.clock.now).toISOString());
    expect(res.json.departments).toEqual(BOT_DEPARTMENTS);
  });

  it('starts with the Bot’s list and puts the retired departments after it (2027 → 2026 → 役員会)', async () => {
    preset('2027');
    preset('2026');
    create('役員会');
    const res = await get();
    expect(res.status).toBe(200);
    const departments = res.json.departments as { key: string; name: string; parent: string | null; order: number; retired: boolean }[];
    expect(departments.slice(0, 10)).toEqual(BOT_DEPARTMENTS);
    expect(departments).toHaveLength(16);
    expect(departments.slice(10).every((d) => d.retired && /^u[a-z]{9}$/.test(d.key))).toBe(true);
    expect(departments.map((d) => d.order)).toEqual(departments.map((_, i) => i));
  });

  it('gives yakuin first when no department has it, and nothing else when the list is empty', async () => {
    expect((await get()).json.departments).toEqual([{ key: 'yakuin', name: '役員会', parent: null, order: 0, retired: false }]);
    preset('2026');
    const departments = (await get()).json.departments as { key: string }[];
    expect(departments.map((d) => d.key)).toEqual(BOT_DEPARTMENTS.map((d) => d.key));
    expect(departments[0]).toEqual({ key: 'yakuin', name: '役員会', parent: null, order: 0, retired: false });
  });

  it('gives a key to a department made without one (by an earlier version of the app) when the Bot reads', async () => {
    preset('2026');
    store.db.prepare("INSERT INTO units(id, name, parent_id, sort_order, retired, created_at, created_by) VALUES('du_0123456789ab','役員会',NULL,7,0,?,'u-test')").run(AT);
    store.db.prepare("INSERT INTO units(id, name, parent_id, sort_order, retired, created_at, created_by) VALUES('du_0123456789ac','合成局',NULL,8,0,?,'u-test')").run(AT);
    expect(store.unitKeys().has('du_0123456789ab')).toBe(false);
    const departments = (await get()).json.departments as { key: string; name: string }[];
    expect(departments[0]).toMatchObject({ key: 'yakuin', name: '役員会' });
    expect(departments.at(-1)).toMatchObject({ name: '合成局' });
    expect(departments.at(-1)!.key).toMatch(/^u[a-z]{9}$/);
    expect(store.unitKeys().get('du_0123456789ab')).toBe('yakuin');
  });

  it('carries no person, no ID and no permission, with people, posts and history in the file', async () => {
    const chair = await register(ctx, CHAIR, STUDENT_IDS.chair, [ROLE_GENERAL_AFFAIRS]);
    const member = await register(ctx, MEMBER, STUDENT_IDS.member, [ROLE_GENERAL_AFFAIRS]);
    const other = await register(ctx, OTHER, STUDENT_IDS.other, [ROLE_PLANNING]);
    preset('2026');
    create('役員会');
    const unitId = (name: string) => store.units().find((u) => u.name === name)!.id;
    const positionId = (name: string) => store.positions().find((p) => p.name === name)!.id;
    store.setPerson(chair.initialLoginId, NAMES.chair, { unitIds: [unitId('役員会')], positionIds: [positionId('委員長')] }, chair.initialLoginId, AT, store.version());
    store.setPerson(member.initialLoginId, NAMES.member, { unitIds: [unitId('会計課')], positionIds: [positionId('会計課長')] }, chair.initialLoginId, AT, store.version());
    store.setPerson(other.initialLoginId, NAMES.other, { unitIds: [unitId('企画課')], positionIds: [] }, chair.initialLoginId, AT, store.version());
    expect(store.history().length).toBeGreaterThan(0);

    const res = await get();
    expect(res.status).toBe(200);
    expect(res.json.departments).toEqual(BOT_DEPARTMENTS);
    for (const d of res.json.departments) expect(Object.keys(d)).toEqual(['key', 'name', 'parent', 'order', 'retired']);
    const forbidden = [
      'du_',
      'dp_',
      '委員長',
      '会計課長',
      CHAIR,
      MEMBER,
      OTHER,
      ROLE_GENERAL_AFFAIRS,
      ROLE_PLANNING,
      chair.initialLoginId,
      member.initialLoginId,
      other.initialLoginId,
      ...Object.values(STUDENT_IDS),
      ...Object.values(NAMES),
    ];
    for (const mark of forbidden) expect(res.text).not.toContain(mark);
  });
});

describe('signing', () => {
  // Computed independently in Python (hmac + hashlib) for the Bot side: GET signs the empty body.
  const VECTOR: SignatureInput = {
    client: CLIENT,
    method: 'GET',
    path: '/v1/bot/org',
    timestamp: '1760000000000',
    nonce: 'nnnnnnnnnnnnnnnnnnnnnnnn',
    actor: '',
    body: '',
  };
  const VECTOR_CANONICAL = 'svc-auth/v1\niyakusai-bot-datasource\nGET\n/v1/bot/org\n1760000000000\nnnnnnnnnnnnnnnnnnnnnnnnn\n\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const VECTOR_SIGNATURE = '41735d8124d62a4e5987f170ca714be34f2c77ff2c3b4f136e9ab98c66870f0a';

  it('computes the fixed vector as the Bot side does and accepts it over HTTP', async () => {
    expect(canonicalString(VECTOR)).toBe(VECTOR_CANONICAL);
    expect(signRequest(BOT_KEY, VECTOR)).toBe(VECTOR_SIGNATURE);
    expect(verifySignature(BOT_KEY, VECTOR, VECTOR_SIGNATURE)).toBe(true);
    expect(ctx.clock.now).toBe(1_760_000_000_000);
    const res = await app.inject({
      method: 'GET',
      url: VECTOR.path,
      headers: { host: TEST_HOST, 'x-svc-client': VECTOR.client, 'x-svc-timestamp': VECTOR.timestamp, 'x-svc-nonce': VECTOR.nonce, 'x-svc-signature': VECTOR_SIGNATURE },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().version).toBe(1);
  });
});

describe('rejection (always the same 401)', () => {
  it('refuses an unsigned request, a wrong key, another client and an actor', async () => {
    await expectRejected({ unsigned: true });
    await expectRejected({ key: randomBytes(32) });
    await expectRejected({ key: ctx.config.bridgeKey });
    await expectRejected({ key: ctx.config.pepper });
    await expectRejected({ client: 'iyakusai-bot' });
    await expectRejected({ actor: 'someone' });
    await expectRejected({ headers: { 'x-svc-signature': '0'.repeat(64) } });
    await expectRejected({ headers: { 'x-svc-nonce': 'short' } });
  });

  it('refuses a query, a body, a browser Origin, an old clock and a nonce used twice', async () => {
    await expectRejected({ url: `${BOT_ORG_PATH}?all=1` });
    await expectRejected({ url: `${BOT_ORG_PATH}?all=1`, signedPath: BOT_ORG_PATH });
    await expectRejected({ body: '{}' });
    await expectRejected({ headers: { origin: 'https://app.example.invalid' } });
    await expectRejected({ at: ctx.clock.now - 31_000 });
    const nonce = randomBytes(18).toString('base64url');
    expect((await get({ nonce })).status).toBe(200);
    await expectRejected({ nonce });
  });

  it('keeps the two routes apart: a signature for one is refused by the other', async () => {
    // Signed for the data source, sent to the organisation, and the other way round.
    await expectRejected({ signedMethod: 'POST', signedPath: BOT_DATASOURCE_PATH });
    const res = await get({ method: 'POST', url: BOT_DATASOURCE_PATH, body: '{"sources":["rental"]}', signedMethod: 'GET', signedPath: BOT_ORG_PATH });
    expect(res.status).toBe(401);
    // The nonce memory is shared: a nonce spent on one route cannot be spent on the other.
    const nonce = randomBytes(18).toString('base64url');
    expect((await get({ method: 'POST', url: BOT_DATASOURCE_PATH, body: '{"sources":["rental"]}', nonce })).status).toBe(200);
    await expectRejected({ nonce });
  });

  it('serves nothing but GET', async () => {
    expect((await app.inject({ method: 'HEAD', url: BOT_ORG_PATH, headers: { host: TEST_HOST } })).statusCode).toBe(404);
    for (const method of ['POST', 'PUT', 'DELETE'] as const) expect((await app.inject({ method, url: BOT_ORG_PATH, headers: { host: TEST_HOST } })).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe('when it is off', () => {
  it('has no such route without 部署の割り振り (404), while the data source still answers', async () => {
    const off = await build({ assignments: false });
    const res = await get({ on: off });
    expect(res.status).toBe(404);
    expect(res.text).not.toContain('departments');
    expect((await get({ on: off, method: 'POST', url: BOT_DATASOURCE_PATH, body: '{"sources":["rental"]}' })).status).toBe(200);
  });

  it('has no such route without the key (404)', async () => {
    const off = await build({ key: null });
    for (const key of [BOT_KEY, ctx.config.bridgeKey]) expect((await get({ on: off, key })).status).toBe(404);
  });
});
