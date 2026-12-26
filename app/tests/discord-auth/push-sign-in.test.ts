import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { SIGNED_OUT_PUSH } from '../../src/server/push/service.js';
import { PUSH_FILE, PushStore } from '../../src/server/push/store.js';
import type { PushMessage } from '../../src/shared/push.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { fakeDevice, fakePushService, type FakeDevice } from '../push-helpers.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from './helpers.js';

// A device gets notifications only while the sign-in on it stands (2026-12-26), with the Discord login's own sessions:
// a sign-in that ran out on a shared PC is told once, without anything of the notice, and starts again with the next
// sign-in there. Synthetic people and text only.

const ORIGIN = `http://${TEST_HOST}`;
const DAY = 86_400_000;
const NEW_PASSWORD = '合成テスト用のパスワード-0002';
const NOTICE: PushMessage = { title: 'メールの承認依頼', body: '合成の件名', url: '/#/all', tag: 'approval-x' };

let dir: string;
let ctx: ReturnType<typeof setup>;
let store: PushStore;
let push: ReturnType<typeof fakePushService>;
let app: FastifyInstance;
const devices = new Map<string, FakeDevice>();

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-push-sign-in-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎', [CHAIR]: '合成 花子' } }));
  ctx = setup();
  store = new PushStore(dir);
  devices.clear();
  push = fakePushService(store, devices, { now: () => ctx.clock.now });
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    push: push.service,
  });
});
afterEach(async () => {
  await app.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST', url: string, cookie: string, body?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  const set = res.headers['set-cookie'];
  const session = (Array.isArray(set) ? set : [String(set ?? '')]).find((c) => c.startsWith('__Host-iy_session=') && !c.startsWith('__Host-iy_session=;'))?.split(';')[0] ?? null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: (res.body ? res.json() : null) as any, session };
}

const cookieFor = (token: string) => `__Host-iy_session=${token}`;
const device = (name: string) => {
  const d = devices.get(name) ?? fakeDevice(name);
  devices.set(name, d);
  return d;
};
const turnOn = async (cookie: string, name: string) => {
  const d = device(name);
  const res = await call('POST', '/api/push/subscriptions', cookie, { endpoint: d.endpoint, keys: d.keys, label: name });
  expect(res.status).toBe(200);
  return res.json.devices as { label: string; signedOut: boolean }[];
};
/** What opening the app does on a device with a subscription. */
const openOn = (cookie: string, name: string) => call('POST', '/api/push/subscriptions/check', cookie, { endpoint: device(name).endpoint });
const signIn = async (loginId: string) => cookieFor((await ctx.service.login({ loginId, password: PASSWORD })).sessionToken);

/** Sends the notice and gives what each device got. */
async function got(userId: string): Promise<Record<string, PushMessage[]>> {
  push.delivered.length = 0;
  await push.service.notify([userId], 'mail_approval', NOTICE);
  const out: Record<string, PushMessage[]> = {};
  for (const { endpoint, message } of push.delivered) {
    const name = [...devices].find(([, d]) => d.endpoint === endpoint)![0];
    (out[name] ??= []).push(message);
  }
  return out;
}

describe('notifications follow the sign-in on the device', () => {
  it('tells a device whose sign-in ran out once, without the notice, and goes on after the next sign-in there', async () => {
    const member = await register(ctx, MEMBER, '21112222');
    await turnOn(cookieFor(member.sessionToken), 'shared');
    expect(await got(member.initialLoginId)).toEqual({ shared: [NOTICE] });

    // The person signs in on their own phone later; the shared PC's sign-in runs out first.
    ctx.clock.now += 10 * DAY;
    const phone = await signIn('21112222');
    await turnOn(phone, 'phone');
    ctx.clock.now += 5 * DAY;
    expect(await got(member.initialLoginId)).toEqual({ phone: [NOTICE], shared: [SIGNED_OUT_PUSH] });
    expect(JSON.stringify(SIGNED_OUT_PUSH)).not.toContain(NOTICE.body);
    // Once only.
    expect(await got(member.initialLoginId)).toEqual({ phone: [NOTICE] });
    const list = (await call('GET', '/api/push/meta', phone)).json.devices as { label: string; signedOut: boolean }[];
    expect(Object.fromEntries(list.map((d) => [d.label, d.signedOut]))).toEqual({ phone: false, shared: true });
    // The test button reaches the devices signed in only.
    expect((await call('POST', '/api/push/test', phone, {})).json).toEqual({ sent: 1, failed: 0 });

    // The same person signs in on it again: it goes on without being turned on again.
    const again = await signIn('21112222');
    expect((await openOn(again, 'shared')).json).toEqual({ mine: true });
    expect(await got(member.initialLoginId)).toEqual({ phone: [NOTICE], shared: [NOTICE] });
  });

  it('keeps a device through the password typed again and a new password, which end the other sign-ins only', async () => {
    const member = await register(ctx, MEMBER, '21112222');
    let here = cookieFor(member.sessionToken);
    await turnOn(here, 'here');
    await turnOn(await signIn('21112222'), 'other');

    for (let i = 0; i < 2; i += 1) {
      ctx.clock.now += 60_000;
      const typed = await call('POST', '/api/auth/reauth', here, { password: PASSWORD });
      expect(typed.status).toBe(200);
      expect(typed.session).not.toBe(here);
      here = typed.session!;
      expect(await got(member.initialLoginId)).toEqual({ here: [NOTICE], other: [NOTICE] });
    }

    // The screen also takes the other devices off the list; here that did not happen (offline).
    const changed = await call('POST', '/api/auth/password', here, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(changed.status).toBe(200);
    expect(await got(member.initialLoginId)).toEqual({ here: [NOTICE], other: [SIGNED_OUT_PUSH] });
    expect(await got(member.initialLoginId)).toEqual({ here: [NOTICE] });
  });

  it('stops a device that signed out without reaching the list, and one passed to another person', async () => {
    const member = await register(ctx, MEMBER, '21112222');
    const chair = await register(ctx, CHAIR, '21113333');
    const shared = cookieFor(member.sessionToken);
    await turnOn(shared, 'shared');
    expect((await call('POST', '/api/auth/logout', shared, {})).status).toBe(200);
    expect(await got(member.initialLoginId)).toEqual({ shared: [SIGNED_OUT_PUSH] });
    // Another person signs in on it: it is off the first person's list, as before.
    expect((await openOn(cookieFor(chair.sessionToken), 'shared')).json).toEqual({ mine: false });
    expect(await got(member.initialLoginId)).toEqual({});
    expect(store.devices(member.initialLoginId)).toEqual([]);
  });

  it('tries the telling again with the next notice when the push service could not take it', async () => {
    const member = await register(ctx, MEMBER, '21112222');
    await turnOn(cookieFor(member.sessionToken), 'shared');
    ctx.clock.now += 15 * DAY;
    push.answers.set(device('shared').endpoint, 429);
    expect(await got(member.initialLoginId)).toEqual({});
    push.answers.clear();
    expect(await got(member.initialLoginId)).toEqual({ shared: [SIGNED_OUT_PUSH] });
    expect(await got(member.initialLoginId)).toEqual({});
  });
});

describe('the file of the earlier version', () => {
  it('gets the columns, and a device in it counts as signed out until the app is opened there', async () => {
    const member = await register(ctx, MEMBER, '21112222');
    const old = mkdtempSync(path.join(dir, 'old-'));
    const db = new DatabaseSync(path.join(old, PUSH_FILE));
    db.exec(`CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES('schema','1');
      CREATE TABLE subscriptions(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL, created_at TEXT NOT NULL, last_success_at TEXT, last_failure_at TEXT, last_failure TEXT);
      CREATE TABLE prefs(user_id TEXT PRIMARY KEY, kinds_json TEXT NOT NULL, updated_at TEXT NOT NULL);`);
    db.prepare("INSERT INTO subscriptions(id,user_id,endpoint,p256dh,auth,label,created_at) VALUES('ps_0000000000000001',?,'https://fcm.googleapis.com/fcm/send/old','p','a','合成の端末','2026-12-04T00:00:00.000Z')").run(member.initialLoginId);
    db.close();
    const opened = new PushStore(old);
    try {
      expect(opened.targetsOf([member.initialLoginId])).toMatchObject([{ id: 'ps_0000000000000001', signIn: null }]);
      expect(opened.devices(member.initialLoginId, (signInKey) => signInKey !== null)).toMatchObject([{ signedOut: true }]);
      opened.seen('https://fcm.googleapis.com/fcm/send/old', 'k');
      expect(opened.targetsOf([member.initialLoginId])).toMatchObject([{ signIn: 'k' }]);
    } finally {
      opened.close();
    }
    // Opening it again changes nothing.
    new PushStore(old).close();
  });
});
