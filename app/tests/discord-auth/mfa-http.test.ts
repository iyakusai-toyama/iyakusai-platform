import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { base32Decode, hotp, totpStep } from '../../src/server/discord-auth/mfa/totp.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { FakeAuthenticator } from './fake-authenticator.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from './helpers.js';

// The second factor over HTTP on loopback (2026-12-12): the sign-in's second step and its cookies, the settings, and
// the administrators' list. Synthetic people, addresses and keys only.

const ORIGIN = `http://${TEST_HOST}`;
const MAIL = 'member@example.invalid';

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;

async function build() {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-mfa-http-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎', [CHAIR]: '合成 委員長' } }));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>common</title>');
  ctx = setup({ emailLogin: true });
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
  });
}

afterEach(async () => {
  await app?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: 'GET' | 'POST', url: string, options: { body?: unknown; cookie?: string } = {}) {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, headers: res.headers, json: json as any };
}

/** Cookies set by a response, as one Cookie header (name=value pairs). */
const cookiesOf = (setCookie: string | string[] | undefined): Record<string, string> =>
  Object.fromEntries((Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []).map((c) => c.split(';')[0]!.split('=')).map(([k, ...v]) => [k!, v.join('=')]));
const header = (cookies: Record<string, string>) =>
  Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

/** The member with an authenticator app set over HTTP; returns its secret and the session cookie. */
async function enrolled() {
  await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: MAIL }], true);
  let cookie = `__Host-iy_session=${member.sessionToken}`;
  const setupRes = await call('POST', '/api/auth/mfa/setup', { cookie, body: { password: PASSWORD } });
  expect(setupRes.status).toBe(200);
  expect(setupRes.json).toMatchObject({ proof: 'email' });
  const setupId = setupRes.json.setupId as string;
  expect((await call('POST', '/api/auth/mfa/setup/prove', { cookie, body: { setupId, code: ctx.mail.lastCode() } })).status).toBe(200);
  const begin = await call('POST', '/api/auth/mfa/totp/begin', { cookie, body: { setupId } });
  expect(begin.headers['cache-control']).toBe('no-store');
  const secret = begin.json.secret as string;
  const finish = await call('POST', '/api/auth/mfa/totp/finish', { cookie, body: { setupId, code: hotp(base32Decode(secret)!, totpStep(ctx.clock.now)) } });
  expect(finish.status).toBe(200);
  expect(finish.json.backupCodes).toHaveLength(10);
  cookie = header(cookiesOf(finish.headers['set-cookie']));
  ctx.clock.now += 30_000;
  return { secret, cookie, backupCodes: finish.json.backupCodes as string[] };
}

describe('the second factor over HTTP', () => {
  it('stops a password sign-in at the second factor, finished only in the same browser, then remembered', async () => {
    await build();
    const { secret, cookie } = await enrolled();
    expect((await call('GET', '/api/session', { cookie })).json.account.mfaEnrolled).toBe(true);
    const first = await call('POST', '/api/auth/login', { body: { loginId: '21110002', password: PASSWORD } });
    expect(first.status).toBe(200);
    expect(first.json.mfa).toMatchObject({ methods: ['totp', 'backup'], passkey: null });
    const firstCookies = cookiesOf(first.headers['set-cookie']);
    expect(Object.keys(firstCookies)).toEqual(['__Host-iy_mfa_login']);
    const code = hotp(base32Decode(secret)!, totpStep(ctx.clock.now));
    // Without the binding cookie (another browser): refused.
    expect((await call('POST', '/api/auth/mfa/login', { body: { challengeId: first.json.mfa.challengeId, factor: { method: 'totp', code } } })).status).toBe(401);
    const second = await call('POST', '/api/auth/mfa/login', { cookie: header(firstCookies), body: { challengeId: first.json.mfa.challengeId, factor: { method: 'totp', code } } });
    expect(second.status).toBe(200);
    const signedIn = cookiesOf(second.headers['set-cookie']);
    expect(signedIn['__Host-iy_session']).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(signedIn['__Host-iy_mfa_device']).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(String(second.headers['set-cookie'])).toMatch(/__Host-iy_mfa_device=[^;]+; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Strict/);
    // The remembered browser signs in with the password alone.
    const again = await call('POST', '/api/auth/login', { cookie: `__Host-iy_mfa_device=${signedIn['__Host-iy_mfa_device']}`, body: { loginId: '21110002', password: PASSWORD } });
    expect(again.json).toMatchObject({ ok: true, signIn: expect.any(Object) });
    const status = await call('GET', '/api/auth/mfa', { cookie: `__Host-iy_session=${cookiesOf(again.headers['set-cookie'])['__Host-iy_session']}; __Host-iy_mfa_device=${signedIn['__Host-iy_mfa_device']}` });
    expect(status.json).toMatchObject({ enrolled: true, thisDeviceRemembered: true, rememberedDevices: 1, backupCodesLeft: 10, rememberDays: 30 });
  });

  it('adds a passkey for the page origin after the current factor, and lists it', async () => {
    await build();
    const { cookie, backupCodes } = await enrolled();
    const setupRes = await call('POST', '/api/auth/mfa/setup', { cookie, body: { password: PASSWORD } });
    expect(setupRes.json).toMatchObject({ proof: 'mfa', methods: ['totp', 'backup'] });
    const setupId = setupRes.json.setupId as string;
    expect((await call('POST', '/api/auth/mfa/passkey/begin', { cookie, body: { setupId } })).status).toBe(409);
    expect((await call('POST', '/api/auth/mfa/setup/prove', { cookie, body: { setupId, factor: { method: 'backup', code: backupCodes[0] } } })).status).toBe(200);
    const options = await call('POST', '/api/auth/mfa/passkey/begin', { cookie, body: { setupId } });
    expect(options.json).toMatchObject({ rp: { id: new URL(ORIGIN).hostname }, attestation: 'none', user: { name: '21110002', displayName: '合成 太郎' } });
    const authenticator = new FakeAuthenticator();
    // A passkey made for another origin is refused; the right one is saved.
    const wrong = await call('POST', '/api/auth/mfa/passkey/finish', { cookie, body: { setupId, label: 'x', credential: authenticator.register(options.json, 'https://evil.example.invalid') } });
    expect(wrong.status).toBe(400);
    const again = await call('POST', '/api/auth/mfa/passkey/begin', { cookie, body: { setupId } });
    const saved = await call('POST', '/api/auth/mfa/passkey/finish', { cookie, body: { setupId, label: '手元のスマホ', credential: authenticator.register(again.json, ORIGIN) } });
    expect(saved.status).toBe(200);
    expect(saved.json.backupCodes).toBeNull();
    // Adding a factor raises the session: it goes on with a new key.
    const status = await call('GET', '/api/auth/mfa', { cookie: header(cookiesOf(saved.headers['set-cookie'])) });
    expect((await call('GET', '/api/auth/mfa', { cookie })).status).toBe(401);
    expect(status.json.passkeys).toEqual([expect.objectContaining({ id: authenticator.id, label: '手元のスマホ', synced: false })]);
    expect(status.json.backupCodesLeft).toBe(9);
  });

  it('keeps the administrators\' list and the settings from those who may not see them', async () => {
    await build();
    await register(ctx, CHAIR, '21110001');
    const member = await register(ctx, MEMBER, '21110002');
    const cookie = `__Host-iy_session=${member.sessionToken}`;
    expect((await call('GET', '/api/auth/admin/mfa', { cookie })).status).toBe(403);
    expect((await call('GET', '/api/auth/mfa')).status).toBe(401);
    expect((await call('GET', '/api/auth/mfa', { cookie })).json).toMatchObject({ enrolled: false, canEnroll: false });
    // Without a login e-mail the first factor cannot be set (the code goes there).
    expect((await call('POST', '/api/auth/mfa/setup', { cookie, body: { password: PASSWORD } })).json.error).toBe('mfa_email_required');
    expect((await call('POST', '/api/auth/admin/mfa/remove', { cookie, body: { account: 'iy-00000001', password: PASSWORD, confirmed: true } })).status).toBe(403);
  });

  it('lets an access administrator remove a member\'s lost second factor, with the check that the request is their own ticked', async () => {
    await build();
    const { cookie: memberCookie } = await enrolled();
    const chair = await ctx.service.login({ loginId: '21110001', password: PASSWORD });
    const cookie = `__Host-iy_session=${chair.sessionToken}`;
    const list = await call('GET', '/api/auth/admin/mfa', { cookie });
    expect(list.json.people.find((p: { account: string }) => p.account === 'iy-00000002')).toMatchObject({ enrolled: true, removable: true, name: '合成 太郎' });
    expect(list.json.people.find((p: { account: string }) => p.account === 'iy-00000001')).toMatchObject({ self: true, removable: false });
    expect((await call('POST', '/api/auth/admin/mfa/remove', { cookie, body: { account: 'iy-00000002', password: PASSWORD } })).status).toBe(400);
    const removed = await call('POST', '/api/auth/admin/mfa/remove', { cookie, body: { account: 'iy-00000002', password: PASSWORD, confirmed: true } });
    expect(removed.status).toBe(200);
    expect(removed.json.notice).toBe('sending');
    expect(list.json.people.find((p: { account: string }) => p.account === 'iy-00000002').hasLoginEmail).toBe(true);
    expect((await call('GET', '/api/session', { cookie: memberCookie })).json.account.mfaEnrolled).toBe(false);
  });
});
