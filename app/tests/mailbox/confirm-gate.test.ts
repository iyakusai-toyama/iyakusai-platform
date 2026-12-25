import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDemoBooks, type DemoBooks } from '../../src/server/payments/demo.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { confirmLeft, confirmScope } from '../../src/server/http/confirm-gate.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { VaultCipher } from '../../src/server/vault/cipher.js';
import { VaultStore } from '../../src/server/vault/store.js';
import { FakeAuthenticator } from '../discord-auth/fake-authenticator.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from './helpers.js';

// 会計・連絡先 behind the confirmation of the last 12 hours (2026-12-25), by the password or a passkey in its place, with
// the Discord login (the production composition). Synthetic accounts, addresses and figures only.

const ORIGIN = `http://${TEST_HOST}`;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const MAIL_IDLE_HOURS = 12;
const REVEAL_MINUTES = 60;
// Every sign-in hashes the password (slow on purpose).
vi.setConfig({ testTimeout: 60_000 });

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let vault: VaultStore;
let books: DemoBooks;
let app: FastifyInstance;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-confirm-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎' } }));
  ctx = setup({ emailLogin: true });
  const config = testMailboxConfig(path.join(dir, 'mail'), { idleHours: MAIL_IDLE_HOURS }, randomBytes(32));
  mail = new MailboxStore(config.dataDir, config.restrictedSenderDomains);
  vault = new VaultStore(config.dataDir);
  const seed = await seedState();
  books = openDemoBooks(path.join(dir, 'books'), seed.users, new Date(ctx.clock.now).toISOString(), { bookVersion: '2' })!;
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), books: books.ledger },
    vault: { store: vault, cipher: new VaultCipher(randomBytes(32)), revealMinutes: REVEAL_MINUTES },
  });
});
afterEach(async () => {
  await app?.close();
  for (const s of [mail, vault, books?.contacts, books?.organizations, books?.payments, books?.ledger]) {
    try {
      s?.close();
    } catch {
      // closed with the app already
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

interface Browser {
  cookie: string;
}
async function call(b: Browser, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: b.cookie, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  const session = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('__Host-iy_session='));
  if (session) b.cookie = session.split(';')[0]!;
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: json as any };
}
const left = async (b: Browser) => (await call(b, 'GET', '/api/session')).json.startup.confirm;
const retype = (b: Browser) => call(b, 'POST', '/api/auth/reauth', { password: PASSWORD });

async function member(): Promise<Browser> {
  await register(ctx, CHAIR, '21110001');
  return { cookie: `__Host-iy_session=${(await register(ctx, MEMBER, '21110002')).sessionToken}` };
}
/** A passkey for the member, registered as the settings screen does. */
async function addPasskey(b: Browser): Promise<FakeAuthenticator> {
  ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: 'member@example.invalid' }], true);
  const setupId = (await call(b, 'POST', '/api/auth/mfa/setup', { password: PASSWORD })).json.setupId as string;
  expect((await call(b, 'POST', '/api/auth/mfa/setup/prove', { setupId, code: ctx.mail.lastCode() })).status).toBe(200);
  const key = new FakeAuthenticator();
  const options = (await call(b, 'POST', '/api/auth/mfa/passkey/begin', { setupId })).json;
  expect((await call(b, 'POST', '/api/auth/mfa/passkey/finish', { setupId, label: '合成の端末', credential: key.register(options, ORIGIN) })).status).toBe(200);
  return key;
}
const challenge = async (b: Browser) => (await call(b, 'POST', '/api/auth/reauth/passkey/options', {})).json.passkey;
const usePasskey = async (b: Browser, key: FakeAuthenticator) => call(b, 'POST', '/api/auth/reauth/passkey', { credential: key.assert(await challenge(b), ORIGIN) });

const LOCKED = ['/api/books/me', '/api/books/ledger/report', '/api/payments/me', '/api/contacts', '/api/contacts/export.csv', '/api/organizations', '/api/organizations/meta'];
const HELPERS = ['/api/contacts/suggest?q=x', '/api/contacts/recipients', '/api/contacts/by-address?addresses=a%40example.invalid', '/api/organizations/names?q=x'];

describe('what is behind the confirmation', () => {
  it('takes every route of the two tabs by its prefix, and leaves the settings and other screens alone', () => {
    for (const route of ['/api/books/me', '/api/books/ledger/tx/:txId', '/api/books/added-later', '/api/payments/invoices', '/api/contacts', '/api/contacts/:contactId', '/api/organizations/:orgId']) expect(confirmScope(route), route).toBe('locked');
    for (const route of ['/api/contacts/suggest', '/api/contacts/recipients', '/api/contacts/by-address', '/api/organizations/names']) expect(confirmScope(route), route).toBe('locked_or_mail');
    for (const route of ['/api/payments/admin/access', '/api/bank/status', '/api/home/master-files', '/api/home/books', '/api/bookshelf', '/api/contacts-other', '/api/tasks', '/api/inbox', '/api/vault/meta', '/api/session', '/*', undefined]) expect(confirmScope(route), route).toBeNull();
  });

  it('counts from the last confirmation and rounds what is left up', () => {
    expect(confirmLeft({ confirmedAt: 1_000_000, hasPasskey: true }, 1_000_000)).toEqual({ hours: 12, remainingSeconds: 43_200, passkey: true });
    expect(confirmLeft({ confirmedAt: 0, hasPasskey: false }, 12 * HOUR - 1).remainingSeconds).toBe(1);
    expect(confirmLeft({ confirmedAt: 0, hasPasskey: false }, 12 * HOUR).remainingSeconds).toBe(0);
  });
});

describe('会計・連絡先 on the Discord login', () => {
  it('opens for 12 hours after the password, whatever is used meanwhile, then asks for it; one confirmation opens both', async () => {
    const b = await member();
    for (const url of [...LOCKED, ...HELPERS]) expect((await call(b, 'GET', url)).json?.error, url).not.toBe('confirm_required');
    // Using it does not make it longer.
    ctx.clock.now += 11 * HOUR;
    expect((await call(b, 'GET', '/api/books/me')).status).toBe(200);
    expect(await left(b)).toEqual({ hours: 12, remainingSeconds: 3600, passkey: false });
    ctx.clock.now += HOUR;
    for (const url of LOCKED) expect(await call(b, 'GET', url), url).toMatchObject({ status: 401, json: { error: 'confirm_required' } });
    // A write is refused before its content is looked at.
    expect(await call(b, 'POST', '/api/contacts', { nonsense: true })).toMatchObject({ status: 401, json: { error: 'confirm_required' } });
    expect((await left(b)).remainingSeconds).toBe(0);
    // The sign-in and the settings of 会計 stay.
    expect((await call(b, 'GET', '/api/session')).json.user).not.toBeNull();
    expect((await call(b, 'GET', '/api/payments/admin/access')).json?.error).not.toBe('confirm_required');

    expect((await call(b, 'POST', '/api/auth/reauth', { password: 'wrong password 0000' })).status).toBe(401);
    expect((await call(b, 'GET', '/api/books/me')).status).toBe(401);
    expect((await retype(b)).status).toBe(200);
    expect((await call(b, 'GET', '/api/books/me')).status).toBe(200);
    expect((await call(b, 'GET', '/api/contacts')).status).toBe(200);
    expect((await left(b)).remainingSeconds).toBe(12 * 3600);
  });

  it('lets the mail screens read recipients and names while the mail is open, and only those', async () => {
    const b = await member();
    ctx.clock.now += 11 * HOUR;
    expect((await call(b, 'GET', '/api/inbox')).status).toBe(200);
    ctx.clock.now += 2 * HOUR;
    for (const url of HELPERS) expect((await call(b, 'GET', url)).status, url).toBe(200);
    expect((await call(b, 'GET', '/api/contacts')).status).toBe(401);
    // The mail locked too: nothing of the two ledgers.
    ctx.clock.now += MAIL_IDLE_HOURS * HOUR;
    for (const url of HELPERS) expect(await call(b, 'GET', url), url).toMatchObject({ status: 401, json: { error: 'confirm_required' } });
  });

  it('gives a LINE label the names of the organizations only', async () => {
    const b = await member();
    const made = await call(b, 'POST', '/api/organizations', { kind: 'sponsor', fiscalYear: 2026, name: '合成商店', department: '渉外課', ownerId: null, contactId: null, status: '請求済み', amountYen: 12_345, content: '', nextAction: '', nextDue: null, notes: '名前のほかの備考' });
    expect(made.status).toBeLessThan(300);
    const names = await call(b, 'GET', '/api/organizations/names?q=' + encodeURIComponent('合成'));
    expect(names).toMatchObject({ status: 200, json: ['合成商店'] });
  });

  it('a sign-in by a code to the e-mail types no password: asked at once', async () => {
    await member();
    ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: 'member@example.invalid' }], true);
    const asked = await app.inject({ method: 'POST', url: '/api/auth/email/code', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ email: 'member@example.invalid' }) });
    const binding = String(([] as string[]).concat(asked.headers['set-cookie'] ?? [])[0]).split(';')[0]!;
    await vi.waitFor(() => expect(ctx.mail.lastCode()).toMatch(/^\d{8}$/));
    const b: Browser = { cookie: binding };
    expect((await call(b, 'POST', '/api/auth/email/login', { challengeId: asked.json().challengeId, code: ctx.mail.lastCode() })).status).toBe(200);
    expect((await call(b, 'GET', '/api/session')).json.user).not.toBeNull();
    expect((await left(b)).remainingSeconds).toBe(0);
    expect((await call(b, 'GET', '/api/books/me')).json.error).toBe('confirm_required');
    expect((await retype(b)).status).toBe(200);
    expect((await call(b, 'GET', '/api/books/me')).status).toBe(200);
  });
});

describe('a passkey in place of the password', () => {
  it('opens 会計・連絡先, the mail and パスワード帳 at once, and also counts as the second factor', async () => {
    const b = await member();
    const key = await addPasskey(b);
    ctx.clock.now += 13 * HOUR;
    expect(await left(b)).toEqual({ hours: 12, remainingSeconds: 0, passkey: true });
    expect((await call(b, 'GET', '/api/inbox')).json.error).toBe('reauth_required');
    expect((await call(b, 'GET', '/api/vault/meta')).json.freshUntil).toBeNull();

    const options = await challenge(b);
    expect(options).toMatchObject({ userVerification: 'required', allowCredentials: [{ id: key.id }] });
    const old = b.cookie;
    expect((await call(b, 'POST', '/api/auth/reauth/passkey', { credential: key.assert(options, ORIGIN) })).status).toBe(200);
    expect(b.cookie).not.toBe(old);
    expect((await call({ cookie: old }, 'GET', '/api/session')).json.user).toBeNull();

    expect((await left(b)).remainingSeconds).toBe(12 * 3600);
    for (const url of ['/api/books/me', '/api/contacts', '/api/inbox']) expect((await call(b, 'GET', url)).status, url).toBe(200);
    expect((await call(b, 'GET', '/api/vault/meta')).json.freshUntil).toBe(new Date(ctx.clock.now + REVEAL_MINUTES * MINUTE).toISOString());
    const identity = await ctx.service.authenticate(b.cookie.split('=')[1]!);
    expect(identity).toMatchObject({ confirmedAt: ctx.clock.now, mfaAt: ctx.clock.now, mfaMethod: 'hwk' });
    // What asks for the password itself (the app's update, another site's consent) is not satisfied by it.
    expect(identity.passwordAt).toBeLessThan(ctx.clock.now - 12 * HOUR);
  });

  it('opens パスワード帳 in one step where the second factor is required at every opening', async () => {
    const b = await member();
    const key = await addPasskey(b);
    ctx.clock.now += 2 * HOUR;
    const chair: Browser = { cookie: `__Host-iy_session=${(await ctx.service.login({ loginId: '21110001', password: PASSWORD })).sessionToken}` };
    const made = await call(chair, 'POST', '/api/vault/sections', { name: '合成の区分', note: '' });
    expect(made).toMatchObject({ json: { section: { id: expect.any(String) } } });
    const section = made.json.section;
    const target = ((await call(chair, 'GET', `/api/vault/sections/${section.id}/members`)).json.choices.people as { id: string; name: string }[]).find((p) => p.name === '合成 太郎')!.id;
    expect((await call(chair, 'PUT', `/api/vault/sections/${section.id}/members`, { kind: 'user', target, role: 'view', expectedVersion: section.version })).status).toBe(200);
    vault.setSecondFactorRequired(true, 'synthetic', new Date(ctx.clock.now).toISOString());
    expect((await call(b, 'POST', '/api/vault/open', {})).json).toEqual({ opened: false, needs: 'password' });
    expect((await usePasskey(b, key)).status).toBe(200);
    expect((await call(b, 'POST', '/api/vault/open', {})).json).toMatchObject({ opened: true });
  });

  it('refuses one made without checking the person, for another origin, used twice, late, or of another account', async () => {
    const b = await member();
    const key = await addPasskey(b);
    ctx.clock.now += 13 * HOUR;
    const refused = async (credential: unknown) => {
      expect(await call(b, 'POST', '/api/auth/reauth/passkey', { credential })).toMatchObject({ status: 401, json: { message: expect.stringContaining('パスキーを確認できませんでした') } });
      expect((await call(b, 'GET', '/api/books/me')).json.error).toBe('confirm_required');
    };
    await refused(key.assert(await challenge(b), ORIGIN, { personUnchecked: true }));
    await refused(key.assert(await challenge(b), 'https://evil.example.invalid'));
    await refused(new FakeAuthenticator().assert(await challenge(b), ORIGIN));
    const late = await challenge(b);
    ctx.clock.now += 11 * MINUTE;
    await refused(key.assert(late, ORIGIN));
    const once = key.assert(await challenge(b), ORIGIN);
    expect((await call(b, 'POST', '/api/auth/reauth/passkey', { credential: once })).status).toBe(200);
    ctx.clock.now += 13 * HOUR;
    await refused(once);
    // Passing the second factor alone (a passkey without the check, there) does not open them.
    const options = (await call(b, 'POST', '/api/auth/mfa/verify/options', {})).json.passkey;
    expect((await call(b, 'POST', '/api/auth/mfa/verify', { factor: { method: 'passkey', credential: key.assert(options, ORIGIN) } })).status).toBe(200);
    expect((await call(b, 'GET', '/api/books/me')).json.error).toBe('confirm_required');
  });

  it('is not offered without a passkey, and what it opened closes when it is removed', async () => {
    const b = await member();
    expect((await call(b, 'POST', '/api/auth/reauth/passkey/options', {})).json).toEqual({ passkey: null });
    const key = await addPasskey(b);
    ctx.clock.now += 13 * HOUR;
    expect((await usePasskey(b, key)).status).toBe(200);
    expect((await call(b, 'GET', '/api/books/me')).status).toBe(200);
    // Removed (a lost phone, say): the confirmation it gave ends with it.
    ctx.service['o'].store.transact((s) => {
      s.accounts[MEMBER]!.mfa = null;
    });
    expect((await call(b, 'GET', '/api/books/me')).json.error).toBe('confirm_required');
    expect(await left(b)).toMatchObject({ remainingSeconds: 0, passkey: false });
  });
});
