import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { AccountError, OwnEmailError } from '../../src/server/discord-auth/service.js';
import { sharedLoginEmailCheck } from '../../src/server/discord-auth/shared-email.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import type { MailboxDefinition } from '../../src/server/mailbox/config.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from './helpers.js';

// A committee mailbox's or a group's address is refused as a new login e-mail (2026-12-11): its codes would land where
// others read them. One registered before stays, marked as shared. Synthetic domains only (example.invalid).

const box = (id: string, address: string, extra: Partial<MailboxDefinition> = {}): MailboxDefinition => ({ id, name: id, address, catchAll: false, forwardsTo: [], subjectTag: null, ...extra });
const MAILBOX = {
  mailboxes: [box('system', 'system@committee.example.invalid', { catchAll: true }), box('contact', 'contact@committee.example.invalid'), box('sponsor', 'sponsor@committee.example.invalid')],
  domainAliases: { 'committee-alias.example.invalid': 'committee.example.invalid' },
  draftBccAddress: 'archive@committee.example.invalid',
  send: { smtp: { host: 'smtp.example.invalid', port: 465, security: 'tls' as const, user: 'sender@mail-host.example.invalid', password: 'synthetic' }, fromName: '合成の委員会', mailboxIds: ['contact'], maxAttachmentBytes: 1, maxRecipients: 1 },
};
const SHARED = 'contact@committee.example.invalid';
const PERSONAL = 'member@example.invalid';

const outcome = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof AccountError || err instanceof OwnEmailError) return err.code;
    throw err;
  }
  return 'OK';
};

describe('which addresses are shared', () => {
  it('the mailboxes, on every committee domain and with a +tag, the sending account, the kept copy, and Google Groups', () => {
    const shared = sharedLoginEmailCheck(MAILBOX);
    for (const address of [
      'system@committee.example.invalid',
      SHARED,
      'sponsor@committee.example.invalid',
      'contact@committee-alias.example.invalid',
      'contact+managers@committee.example.invalid',
      'Contact@Committee.Example.Invalid',
      'archive@committee.example.invalid',
      'sender@mail-host.example.invalid',
      'any-group@googlegroups.com',
    ]) {
      expect(shared(address), address).toBe(true);
    }
  });

  it("a member's own address is not, on a committee domain or elsewhere", () => {
    const shared = sharedLoginEmailCheck(MAILBOX);
    for (const address of ['member@committee.example.invalid', 'contact.member@committee.example.invalid', PERSONAL, 'contact@other.example.invalid', 'sender+x@mail-host.example.invalid']) {
      expect(shared(address), address).toBe(false);
    }
  });

  it('without the mailbox configuration only Google Groups are known', () => {
    const shared = sharedLoginEmailCheck(null);
    expect(shared(SHARED)).toBe(false);
    expect(shared('any-group@googlegroups.com')).toBe(true);
    expect(sharedLoginEmailCheck({ ...MAILBOX, send: null, draftBccAddress: null })('sender@mail-host.example.invalid')).toBe(false);
  });
});

async function ready() {
  const ctx = setup({ emailLogin: true, sharedLoginEmail: sharedLoginEmailCheck(MAILBOX) });
  const chair = await register(ctx, CHAIR, '21110001');
  const member = await register(ctx, MEMBER, '21110002');
  return { ctx, chair, member };
}

/** An address registered before shared ones were refused, written straight into the account file. */
function registeredBefore(ctx: ReturnType<typeof setup>, uid: string, email: string) {
  ctx.store.transact((s) => {
    s.accounts[uid]!.loginEmail = email;
  });
}

describe('the account service', () => {
  it("refuses a shared address as a member's own, after the password and before any mail", async () => {
    const { ctx, member } = await ready();
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: PASSWORD, email: 'Contact@Committee-Alias.example.invalid' }))).toBe('shared');
    expect(ctx.mail.sent).toHaveLength(0);
    // The password is still checked first: a wrong one is a wrong password, whatever the address.
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: 'wrong-password-0000', email: SHARED }))).toBe('REJECTED');
    // The refusal used none of the member's mails: a personal address goes out at once.
    expect(await outcome(ctx.service.requestOwnEmailCode({ sessionToken: member.sessionToken, password: PASSWORD, email: PERSONAL }))).toBe('OK');
    expect(ctx.mail.sent.map((m) => m.to)).toEqual([PERSONAL]);
  });

  it('refuses a shared address from the roster, in the check and when applied; the other lines go on', async () => {
    const { ctx } = await ready();
    const entries = [
      { loginId: '21110002', email: 'contact+x@committee.example.invalid' },
      { loginId: '21110001', email: 'chair@example.invalid' },
    ];
    for (const apply of [false, true]) {
      expect(ctx.service.setLoginEmails(CHAIR, entries, apply).map((c) => c.outcome)).toEqual(['shared_address', 'set']);
    }
    const list = ctx.service.loginEmails();
    expect(list.find((p) => p.discordUserId === MEMBER)).toMatchObject({ email: null, shared: false });
    expect(list.find((p) => p.discordUserId === CHAIR)).toMatchObject({ email: 'chair@example.invalid', shared: false });
  });

  it('keeps an address registered before: marked as shared, unchanged when sent again, it still signs in, and it can be removed', async () => {
    const { ctx } = await ready();
    registeredBefore(ctx, MEMBER, SHARED);
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)).toMatchObject({ email: SHARED, shared: true });
    expect(ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: SHARED }], true).map((c) => c.outcome)).toEqual(['unchanged']);
    expect(await outcome(ctx.service.login({ loginId: SHARED, password: PASSWORD }))).toBe('OK');
    expect(ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110002', email: '' }], true).map((c) => c.outcome)).toEqual(['cleared']);
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === MEMBER)).toMatchObject({ email: null, shared: false });
  });

  it('without the check (no mailbox configuration) nothing changes', async () => {
    const ctx = setup({ emailLogin: true });
    await register(ctx, CHAIR, '21110001');
    expect(ctx.service.setLoginEmails(CHAIR, [{ loginId: '21110001', email: SHARED }], true).map((c) => c.outcome)).toEqual(['set']);
    expect(ctx.service.loginEmails().find((p) => p.discordUserId === CHAIR)).toMatchObject({ email: SHARED, shared: false });
  });
});

describe('over HTTP', () => {
  let dir: string;
  let app: FastifyInstance;
  afterEach(async () => {
    await app?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('says why a member cannot use a shared address, and marks one registered before in the administrators’ list', async () => {
    const { ctx, chair, member } = await ready();
    dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-shared-login-email-'));
    writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎', [CHAIR]: '合成 委員長' } }));
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>common</title>');
    const mail = await seedState();
    app = await buildApp({
      store: new StateStore({ ...mail, users: [], grants: [] }, null),
      listenPort: TEST_PORT,
      staticDir: dir,
      auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
      discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), audit: ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    });
    const own = await app.inject({
      method: 'POST',
      url: '/api/auth/login-email/code',
      headers: { host: TEST_HOST, origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1', 'content-type': 'application/json', cookie: `__Host-iy_session=${member.sessionToken}` },
      payload: JSON.stringify({ email: SHARED, password: PASSWORD }),
    });
    expect(own.statusCode).toBe(400);
    expect(own.json()).toMatchObject({ error: 'validation' });
    expect(String(own.json().message)).toContain('委員会の受信箱かグループのアドレス');
    expect(ctx.mail.sent).toHaveLength(0);

    registeredBefore(ctx, MEMBER, SHARED);
    const list = await app.inject({ method: 'GET', url: '/api/auth/admin/login-emails', headers: { host: TEST_HOST, cookie: `__Host-iy_session=${chair.sessionToken}` } });
    expect(list.statusCode).toBe(200);
    const people = (list.json() as { people: { account: string; email: string | null; shared: boolean }[] }).people;
    expect(people.find((p) => p.email === SHARED)).toMatchObject({ shared: true });
    expect(people.filter((p) => p.shared)).toHaveLength(1);
  });
});
