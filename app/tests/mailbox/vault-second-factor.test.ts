import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { base32Decode, hotp, totpStep } from '../../src/server/discord-auth/mfa/totp.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { VaultCipher } from '../../src/server/vault/cipher.js';
import { VaultOpenings } from '../../src/server/vault/openings.js';
import { VaultStore } from '../../src/server/vault/store.js';
import { CHAIR, makeSetters, MEMBER, OTHER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from './helpers.js';

// 開くたびに2段階認証 (2026-12-24) with the Discord login (the production composition): each opening of the password book
// takes a second factor passed for it. Synthetic accounts, names, addresses and values only.

const ORIGIN = `http://${TEST_HOST}`;
const MINUTE = 60_000;
const REVEAL_MINUTES = 60;

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let vault: VaultStore;
let app: FastifyInstance;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-vault-mfa-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎', [OTHER]: '合成 花子', [CHAIR]: '合成 委員長' } }));
  ctx = setup({ emailLogin: true });
  const config = testMailboxConfig(path.join(dir, 'mail'), {}, randomBytes(32));
  mail = new MailboxStore(config.dataDir, config.restrictedSenderDomains);
  vault = new VaultStore(config.dataDir);
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases) },
    vault: { store: vault, cipher: new VaultCipher(randomBytes(32)), revealMinutes: REVEAL_MINUTES },
  });
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  vault?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A signed-in browser: its cookie, the opening its page holds, and the secret of its owner's authenticator app. */
interface Browser {
  cookie: string;
  opening?: string | null;
  secret?: string;
}

async function call(b: Browser, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown) {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      cookie: b.cookie,
      ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(b.opening ? { 'x-vault-opening': b.opening } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  const session = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((c) => c.startsWith('__Host-iy_session='));
  if (session) b.cookie = session.split(';')[0]!;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, json: res.json() as any };
}

async function signedUp(uid: string, studentId: string, roles: string[] = []): Promise<Browser> {
  return { cookie: `__Host-iy_session=${(await register(ctx, uid, studentId, roles)).sessionToken}` };
}
const code = (b: Browser) => hotp(base32Decode(b.secret!)!, totpStep(ctx.clock.now));

/** Sets an authenticator app for the person of this browser; the clock ends past its code (a code works once). */
async function enroll(b: Browser, studentId: string, email: string) {
  ctx.service.setLoginEmails(CHAIR, [{ loginId: studentId, email }], true);
  const setupId = (await call(b, 'POST', '/api/auth/mfa/setup', { password: PASSWORD })).json.setupId as string;
  expect((await call(b, 'POST', '/api/auth/mfa/setup/prove', { setupId, code: ctx.mail.lastCode() })).status).toBe(200);
  b.secret = (await call(b, 'POST', '/api/auth/mfa/totp/begin', { setupId })).json.secret as string;
  expect((await call(b, 'POST', '/api/auth/mfa/totp/finish', { setupId, code: code(b) })).status).toBe(200);
  ctx.clock.now += 3 * MINUTE;
}
const pass = (b: Browser) => call(b, 'POST', '/api/auth/mfa/verify', { factor: { method: 'totp', code: code(b) } });
/** Passes the second factor and opens the book, as the screen does. */
async function openBook(b: Browser) {
  ctx.clock.now += MINUTE;
  expect((await pass(b)).status).toBe(200);
  const answer = await call(b, 'POST', '/api/vault/open', {});
  expect(answer.json).toMatchObject({ opened: true, opening: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  b.opening = answer.json.opening;
  return answer.json as { opening: string; until: string };
}

/** An administrator and a viewer with a second factor each, one entry, and the setting turned on. */
async function world() {
  await register(ctx, CHAIR, '21110001');
  const admin = await signedUp(OTHER, '21110003', [ROLE_GENERAL_AFFAIRS]);
  makeSetters(ctx, OTHER);
  const member = await signedUp(MEMBER, '21110002');
  const section = (await call(admin, 'POST', '/api/vault/sections', { name: '合成の区分', note: '' })).json.section;
  const people = (await call(admin, 'GET', `/api/vault/sections/${section.id}/members`)).json.choices.people as { id: string; name: string }[];
  const target = people.find((p) => p.name === '合成 太郎')!.id;
  expect((await call(admin, 'PUT', `/api/vault/sections/${section.id}/members`, { kind: 'user', target, role: 'view', expectedVersion: section.version })).status).toBe(200);
  const entry = (await call(admin, 'POST', '/api/vault/entries', { sectionId: section.id, name: '合成の管理画面', url: '', username: 'synthetic', password: 'Synthetic-Pass-0001', notes: '', clientToken: 'tok-synthetic-second-01' })).json.entry;
  return { admin, member, section, entry };
}
const reveal = (b: Browser, id: string) => call(b, 'POST', `/api/vault/entries/${id}/reveal`, { field: 'password', purpose: 'show' });

describe('the setting', () => {
  it('is off at first and changes nothing; an administrator without a second factor of their own cannot turn it on', async () => {
    const { admin, member, entry } = await world();
    expect((await call(member, 'GET', '/api/vault/meta')).json.secondFactor).toEqual({ available: true, required: false });
    expect((await reveal(member, entry.id)).status).toBe(200);
    expect((await call(member, 'POST', '/api/vault/open', {})).json).toMatchObject({ opened: true, opening: null });
    // Not the viewer's to see or change.
    expect((await call(member, 'GET', '/api/vault/settings')).status).toBe(403);
    expect((await call(member, 'PUT', '/api/vault/settings', { secondFactorRequired: true })).status).toBe(403);
    const before = (await call(admin, 'GET', '/api/vault/settings')).json;
    expect(before).toMatchObject({ secondFactorRequired: false, viewerEnrolled: false, changedAt: null });
    expect(before.notEnrolled).toEqual(expect.arrayContaining(['合成 太郎', '合成 花子']));
    const refused = await call(admin, 'PUT', '/api/vault/settings', { secondFactorRequired: true });
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain('先に自分の2段階認証を登録');
    expect((await call(admin, 'GET', '/api/vault/meta')).json.secondFactor.required).toBe(false);
  });

  it('on, it names who has no second factor, stays over a restart, is recorded, and is turned off only with the book open', async () => {
    const { admin } = await world();
    await enroll(admin, '21110003', 'other@example.invalid');
    const on = await call(admin, 'PUT', '/api/vault/settings', { secondFactorRequired: true });
    expect(on.status).toBe(200);
    expect(on.json).toMatchObject({ secondFactorRequired: true, viewerEnrolled: true, changedByName: '合成 花子' });
    expect(on.json.notEnrolled).toContain('合成 太郎');
    expect(on.json.notEnrolled).not.toContain('合成 花子');
    const again = new VaultStore(path.join(dir, 'mail'));
    expect(again.secondFactorSetting()?.required).toBe(true);
    again.close();
    // The password alone does not turn it off.
    expect((await call(admin, 'PUT', '/api/vault/settings', { secondFactorRequired: false })).json.error).toBe('mfa_required');
    await openBook(admin);
    expect((await call(admin, 'PUT', '/api/vault/settings', { secondFactorRequired: false })).json.secondFactorRequired).toBe(false);
    const actions = (vault.db.prepare('SELECT action FROM events WHERE section_id IS NULL ORDER BY id').all() as { action: string }[]).map((r) => r.action);
    expect(actions).toEqual(['second_factor_on', 'second_factor_off']);
  });
});

describe('opening the book with the setting on', () => {
  it('each opening takes its own second factor, on this page only', async () => {
    const { admin, member, section, entry } = await world();
    await enroll(admin, '21110003', 'other@example.invalid');
    await enroll(member, '21110002', 'member@example.invalid');
    expect((await call(admin, 'PUT', '/api/vault/settings', { secondFactorRequired: true })).status).toBe(200);
    expect((await call(member, 'GET', '/api/vault/meta')).json.secondFactor).toEqual({ available: true, required: true });

    // The password typed a moment ago does not open it any more: every way in or out of the entries asks.
    for (const [method, url, body] of [
      ['GET', '/api/vault/entries', undefined],
      ['POST', `/api/vault/entries/${entry.id}/reveal`, { field: 'password', purpose: 'copy' }],
      ['POST', `/api/vault/sections/${section.id}/print`, {}],
    ] as const) {
      const refused = await call(member, method, url, body);
      expect([refused.status, refused.json.error], url).toEqual([403, 'mfa_required']);
    }
    const adminWrites = [
      await call(admin, 'POST', '/api/vault/sections', { name: '合成の別の区分', note: '' }),
      await call(admin, 'POST', '/api/vault/entries', { sectionId: section.id, name: '合成', url: '', username: '', password: 'x', notes: '', clientToken: 'tok-synthetic-second-02' }),
    ];
    expect(adminWrites.map((r) => r.json.error)).toEqual(['mfa_required', 'mfa_required']);

    // The enrolment's own pass is minutes old: the factor is asked for.
    expect((await call(member, 'POST', '/api/vault/open', {})).json).toEqual({ opened: false, needs: 'second_factor' });
    const first = await openBook(member);
    expect(first.until).toBe(new Date(ctx.clock.now + REVEAL_MINUTES * MINUTE).toISOString());
    expect((await reveal(member, entry.id)).json.value).toBe('Synthetic-Pass-0001');

    // One pass opens the book once: another tab or a reload (no mark) is asked again.
    expect((await call({ ...member, opening: null }, 'POST', '/api/vault/open', {})).json).toEqual({ opened: false, needs: 'second_factor' });
    expect((await reveal({ ...member, opening: null }, entry.id)).json.error).toBe('mfa_required');
    // The mark is the member's own, and nothing else is taken for one.
    await openBook(admin);
    expect((await reveal({ ...admin, opening: member.opening }, entry.id)).json.error).toBe('mfa_required');
    expect((await reveal({ ...member, opening: 'A'.repeat(43) }, entry.id)).json.error).toBe('mfa_required');

    // The password typed again (a new session) keeps this page's opening; 閉じる ends it.
    expect((await call(member, 'POST', '/api/auth/reauth', { password: PASSWORD })).status).toBe(200);
    expect((await reveal(member, entry.id)).status).toBe(200);
    expect((await call(member, 'POST', '/api/vault/close', {})).json).toEqual({ closed: true });
    expect((await reveal(member, entry.id)).json.error).toBe('mfa_required');
  });

  it('ends after the window, needs the password as before, and a removed second factor closes it', async () => {
    const { admin, member, entry } = await world();
    await enroll(admin, '21110003', 'other@example.invalid');
    await enroll(member, '21110002', 'member@example.invalid');
    await call(admin, 'PUT', '/api/vault/settings', { secondFactorRequired: true });
    await openBook(member);
    ctx.clock.now += (REVEAL_MINUTES + 1) * MINUTE;
    // The password first, as without the setting; then the second factor.
    expect((await reveal(member, entry.id)).json.error).toBe('vault_reauth_required');
    expect((await call(member, 'POST', '/api/vault/open', {})).json).toEqual({ opened: false, needs: 'password' });
    expect((await call(member, 'POST', '/api/auth/reauth', { password: PASSWORD })).status).toBe(200);
    expect((await reveal(member, entry.id)).json.error).toBe('mfa_required');
    await openBook(member);
    expect((await reveal(member, entry.id)).status).toBe(200);
    // Removed by an administrator (a lost phone, say): the open page closes at once.
    ctx.service['o'].store.transact((s) => {
      s.accounts[MEMBER]!.mfa = null;
    });
    expect((await reveal(member, entry.id)).json).toMatchObject({ error: 'mfa_required', message: expect.stringContaining('登録が必要') });
    expect((await call(member, 'POST', '/api/vault/open', {})).json).toEqual({ opened: false, needs: 'enroll' });
  });
});

describe('the marks', () => {
  it('a pass opens once, within two minutes, for its own person, until its end', () => {
    const openings = new VaultOpenings();
    const t = 1_000_000_000;
    expect(openings.open('a', null, t, t + 1000)).toBeNull();
    expect(openings.open('a', t - 2 * MINUTE - 1, t, t + 1000)).toBeNull();
    const mark = openings.open('a', t - 2 * MINUTE, t, t + 1000)!;
    expect(openings.open('a', t - 2 * MINUTE, t, t + 1000)).toBeNull();
    // Another person's pass of the same moment is their own.
    expect(openings.open('b', t - 2 * MINUTE, t, t + 1000)).not.toBeNull();
    expect(openings.isOpen('a', mark, t + 999)).toBe(true);
    expect(openings.isOpen('b', mark, t)).toBe(false);
    expect(openings.isOpen('a', mark, t + 1000)).toBe(false);
    openings.close('b', mark);
    expect(openings.isOpen('a', mark, t)).toBe(true);
    openings.close('a', mark);
    expect(openings.isOpen('a', mark, t)).toBe(false);
  });
});
