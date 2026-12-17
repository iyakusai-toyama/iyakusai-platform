import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { base32Decode, hotp, totpStep } from '../../src/server/discord-auth/mfa/totp.js';
import { OidcProvider, OidcRequestError, pendingBucket } from '../../src/server/oidc/provider.js';
import { clientProblem, ClientRegistry } from '../../src/server/oidc/state.js';
import { asInput, basic, CHAIR, freshMember, ISSUER, RP, LAUNCH, MEMBER, ownSite, PASSWORD, pkce, readJwt, REDIRECT, secretOf, world } from './oidc-helpers.js';

// The provider (2026-12-12, the design of the common login §2.1 and §2.1.1): what a client may ask, what the member
// must have typed, and what the tokens carry. Synthetic people and keys only.

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function made() {
  const w = await world();
  dirs.push(w.dir, w.stateDir);
  return w;
}

const query = (o: Record<string, string> = {}) => {
  const { challenge } = pkce();
  return { response_type: 'code', client_id: 'cms', redirect_uri: REDIRECT, scope: 'openid profile', state: 'st-1', nonce: 'nonce-1', code_challenge: challenge, code_challenge_method: 'S256', ...o };
};
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    if (err instanceof OidcRequestError) return err.code;
    throw err;
  }
  return 'OK';
};

/** One whole sign-in: authorize, approve as the member, token; returns the token answer. */
async function signIn(w: Awaited<ReturnType<typeof world>>, sessionToken: string, o: Record<string, string> = {}) {
  const { verifier, challenge } = pkce();
  const opened = w.provider.authorize(query({ code_challenge: challenge, ...o }));
  if (opened.kind !== 'consent') throw new Error(JSON.stringify(opened));
  const identity = await w.ctx.service.authenticate(sessionToken);
  const { redirect } = w.provider.approve(opened.requestId, opened.binding, identity);
  const url = new URL(redirect);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code')!, redirect_uri: o.redirect_uri ?? REDIRECT, code_verifier: verifier });
  return { url, form, answer: w.provider.token(form, basic(o.client_id ?? 'cms', secretOf(w.dir, o.client_id ?? 'cms'))) };
}

describe('the sign-in provider', () => {
  it('publishes its discovery document and keys', async () => {
    const w = await made();
    expect(w.provider.discovery()).toMatchObject({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/oidc/authorize`, token_endpoint: `${ISSUER}/oidc/token`, jwks_uri: `${ISSUER}/oidc/jwks`, code_challenge_methods_supported: ['S256'], id_token_signing_alg_values_supported: ['ES256'], token_endpoint_auth_methods_supported: ['client_secret_basic'] });
    const { keys } = w.provider.jwks();
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ kty: 'EC', crv: 'P-256', use: 'sig', alg: 'ES256' });
    expect(keys[0]).not.toHaveProperty('d');
  });

  it('gives an ID token with the agreed claims to a member fresh with the password and the second factor', async () => {
    const w = await made();
    w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    const { url, answer } = await signIn(w, fresh.sessionToken);
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(url.searchParams.get('iss')).toBe(ISSUER);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ token_type: 'Bearer', expires_in: 300, scope: 'openid profile' });
    const jwt = readJwt(String(answer.body.id_token), w.provider.jwks());
    expect(jwt.ok).toBe(true);
    expect(jwt.signatureBytes).toBe(64);
    expect(jwt.header).toMatchObject({ alg: 'ES256', typ: 'JWT', kid: w.secrets.active.kid });
    const p = jwt.payload;
    expect(p).toMatchObject({ iss: ISSUER, aud: 'cms', nonce: 'nonce-1', amr: ['pwd', 'otp', 'mfa'], name: '合成 太郎', roles: ['editor'] });
    expect(p.exp).toBe((p.iat as number) + 300);
    expect(p.sub).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.sub).not.toContain(MEMBER);
    expect(p.auth_time).toBeLessThanOrEqual(p.iat as number);
    // userinfo with the access token: the subject, the name and the role, no more.
    const info = w.provider.userinfo(`Bearer ${String(answer.body.access_token)}`);
    expect(info).toMatchObject({ status: 200, body: { sub: p.sub, name: '合成 太郎', roles: ['editor'] } });
    expect(info.body).not.toHaveProperty('nonce');
  });

  it('makes the subject per client, the same at each sign-in', async () => {
    const w = await made();
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    const a = readJwt(String((await signIn(w, fresh.sessionToken)).answer.body.id_token), w.provider.jwks()).payload;
    const b = readJwt(String((await signIn(w, fresh.sessionToken)).answer.body.id_token), w.provider.jwks()).payload;
    const c = readJwt(String((await signIn(w, fresh.sessionToken, { client_id: 'other', redirect_uri: 'https://other.example.invalid/cb' })).answer.body.id_token), w.provider.jwks()).payload;
    expect(a.sub).toBe(b.sub);
    expect(c.sub).not.toBe(a.sub);
    // A client without roles gets none.
    expect(c).not.toHaveProperty('roles');
  });

  it('never sends anything to an unregistered client or redirect URI', async () => {
    const w = await made();
    expect(w.provider.authorize(query({ client_id: 'nobody' }))).toEqual({ kind: 'error_page', reason: 'unknown_client' });
    expect(w.provider.authorize(query({ redirect_uri: 'https://evil.example.invalid/cb' }))).toEqual({ kind: 'error_page', reason: 'bad_redirect_uri' });
    expect(w.provider.authorize(query({ redirect_uri: `${REDIRECT}/` }))).toEqual({ kind: 'error_page', reason: 'bad_redirect_uri' });
    expect(w.provider.authorize({ ...query(), redirect_uri: [REDIRECT, 'https://evil.example.invalid/cb'] })).toEqual({ kind: 'error_page', reason: 'invalid_request' });
    // A client turned off is unknown.
    w.clients.save({ ...w.clients.current().clients.find((c) => c.id === 'cms')!, enabled: false }, CHAIR, 'now', w.clients.current().version);
    expect(w.provider.authorize(query())).toEqual({ kind: 'error_page', reason: 'unknown_client' });
  });

  it('sends the client back its errors once its redirect URI is known', async () => {
    const w = await made();
    const error = (o: Record<string, string>) => {
      const out = w.provider.authorize(query(o));
      if (out.kind !== 'redirect') return out.kind;
      const url = new URL(out.url);
      return `${url.searchParams.get('error')} ${url.searchParams.get('state')}`;
    };
    expect(error({ nonce: '' })).toBe('invalid_request st-1');
    expect(error({ code_challenge_method: 'plain' })).toBe('invalid_request st-1');
    expect(error({ code_challenge: 'short' })).toBe('invalid_request st-1');
    expect(error({ scope: 'profile' })).toBe('invalid_scope st-1');
    expect(error({ response_type: 'token' })).toBe('unsupported_response_type st-1');
    expect(error({ prompt: 'none' })).toBe('login_required st-1');
    expect(error({ max_age: 'soon' })).toBe('invalid_request st-1');
    expect(error({ state: '' })).toBe('invalid_request null');
    // The provider names itself on errors too (RFC 9207).
    const out = w.provider.authorize(query({ nonce: '' }));
    expect(out.kind === 'redirect' && new URL(out.url).searchParams.get('iss')).toBe(ISSUER);
    expect(w.provider.discovery().authorization_response_iss_parameter_supported).toBe(true);
  });

  it('lets through only a member with the role and a second factor, both typed within this sign-in (委員長 2026-12-17)', async () => {
    const w = await made();
    const fresh = await freshMember(w);
    const open = () => {
      const o = w.provider.authorize(query());
      if (o.kind !== 'consent') throw new Error('not opened');
      return o;
    };
    let o = open();
    let identity = await w.ctx.service.authenticate(fresh.sessionToken);
    // No role yet: refused, and the page says why.
    expect(w.provider.view(o.requestId, o.binding, identity)).toMatchObject({ refused: 'no_role', needsPassword: false, needsMfa: false, windowMinutes: 14 * 24 * 60, sessionWindow: true });
    expect(refusal(() => w.provider.approve(o.requestId, o.binding, identity))).toBe('refused');
    w.siteRoles.set(MEMBER, 'admin', CHAIR, 'now', 0);
    // Another browser (no cookie of this request): nothing.
    expect(refusal(() => w.provider.approve(o.requestId, 'x'.repeat(43), identity))).toBe('no_request');
    // 61 minutes later (the window was 60 minutes until 2026-12-17): still let through, the same sign-in.
    w.ctx.clock.now += 61 * 60_000;
    o = open();
    identity = await w.ctx.service.authenticate(fresh.sessionToken);
    expect(w.provider.view(o.requestId, o.binding, identity)).toMatchObject({ refused: null, needsPassword: false, needsMfa: false });
    expect(w.provider.approve(o.requestId, o.binding, identity).redirect).toMatch(/[?&]code=/);
    // Ten days on, the session still alive: the same.
    w.ctx.clock.now += 10 * 86_400_000;
    o = open();
    identity = await w.ctx.service.authenticate(fresh.sessionToken);
    expect(w.provider.view(o.requestId, o.binding, identity)).toMatchObject({ needsPassword: false, needsMfa: false });
  });

  it('takes the window from the session lifetime it is given', async () => {
    const w = await made();
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    const hourly = new OidcProvider({ issuer: ISSUER, secrets: w.secrets, clients: w.clients, siteRoles: w.siteRoles, nameOf: () => null, sessionSeconds: 3600, now: () => w.ctx.clock.now });
    w.ctx.clock.now += 61 * 60_000;
    const identity = await w.ctx.service.authenticate(fresh.sessionToken);
    const o = hourly.authorize(query());
    if (o.kind !== 'consent') throw new Error('not opened');
    expect(hourly.view(o.requestId, o.binding, identity)).toMatchObject({ needsPassword: true, needsMfa: true, windowMinutes: 60, sessionWindow: true });
    expect(refusal(() => hourly.approve(o.requestId, o.binding, identity))).toBe('stale');
    // A longer max_age than the session does not widen it.
    const longer = hourly.authorize(query({ max_age: '86400' }));
    if (longer.kind !== 'consent') throw new Error('not opened');
    expect(hourly.view(longer.requestId, longer.binding, identity)).toMatchObject({ needsPassword: true, windowMinutes: 60 });
  });

  it('takes a shorter max_age from the client, and prompt=login asks for both after the request', async () => {
    const w = await made();
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    w.ctx.clock.now += 10 * 60_000;
    const identity = await w.ctx.service.authenticate(fresh.sessionToken);
    const short = w.provider.authorize(query({ max_age: '300' }));
    if (short.kind !== 'consent') throw new Error('not opened');
    expect(w.provider.view(short.requestId, short.binding, identity)).toMatchObject({ needsPassword: true, needsMfa: true, windowMinutes: 5, sessionWindow: false });
    expect(refusal(() => w.provider.approve(short.requestId, short.binding, identity))).toBe('stale');
    const forced = w.provider.authorize(query({ prompt: 'login' }));
    if (forced.kind !== 'consent') throw new Error('not opened');
    expect(w.provider.view(forced.requestId, forced.binding, identity)).toMatchObject({ needsPassword: true, needsMfa: true, windowMinutes: 0, sessionWindow: false });
  });

  it('refuses a member without a second factor and one signed in by the e-mail code only', async () => {
    const w = await made();
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const o = w.provider.authorize(query());
    if (o.kind !== 'consent') throw new Error('not opened');
    const identity = await w.ctx.service.authenticate(w.member.sessionToken);
    expect(w.provider.view(o.requestId, o.binding, identity).refused).toBe('mfa_not_enrolled');
    await freshMember(w);
    w.ctx.clock.now += 60_000;
    const { challengeId, binding } = w.ctx.service.requestEmailCode({ email: 'member@example.invalid' });
    await w.ctx.service.settleEmailCodes();
    const byCode = await w.ctx.service.verifyEmailCode({ challengeId, binding, code: w.ctx.mail.lastCode() });
    const codeIdentity = await w.ctx.service.authenticate(byCode.sessionToken);
    const o2 = w.provider.authorize(query());
    if (o2.kind !== 'consent') throw new Error('not opened');
    expect(w.provider.view(o2.requestId, o2.binding, codeIdentity)).toMatchObject({ refused: null, needsPassword: true, needsMfa: true });
    expect(refusal(() => w.provider.approve(o2.requestId, o2.binding, codeIdentity))).toBe('stale');
  });

  it('gives a code once, to its client, with its redirect URI and verifier, within 60 seconds', async () => {
    const w = await made();
    w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    const cmsSecret = secretOf(w.dir, 'cms');
    // A wrong secret, another client's secret: invalid_client.
    const run = await signIn(w, fresh.sessionToken);
    expect(w.provider.token(run.form, basic('cms', 'x'.repeat(43)))).toMatchObject({ status: 401, body: { error: 'invalid_client' }, challenge: 'Basic realm="oidc"' });
    expect(w.provider.token(run.form, basic('cms', secretOf(w.dir, 'other'))).status).toBe(401);
    expect(w.provider.token(run.form, undefined).status).toBe(401);
    // The code was already used by the run itself: a second use is refused and ends its access token.
    expect(w.provider.token(run.form, basic('cms', cmsSecret))).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(w.provider.userinfo(`Bearer ${String(run.answer.body.access_token)}`).status).toBe(401);
    // A wrong verifier kills the code: the right one afterwards is refused.
    const fresh2 = await (async () => {
      const { verifier, challenge } = pkce();
      const opened = w.provider.authorize(query({ code_challenge: challenge }));
      if (opened.kind !== 'consent') throw new Error('not opened');
      const { redirect } = w.provider.approve(opened.requestId, opened.binding, await w.ctx.service.authenticate(fresh.sessionToken));
      return { code: new URL(redirect).searchParams.get('code')!, verifier };
    })();
    const form = (o: Record<string, string>) => new URLSearchParams({ grant_type: 'authorization_code', code: fresh2.code, redirect_uri: REDIRECT, code_verifier: fresh2.verifier, ...o });
    expect(w.provider.token(form({ code_verifier: 'y'.repeat(43) }), basic('cms', cmsSecret))).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    expect(w.provider.token(form({}), basic('cms', cmsSecret))).toMatchObject({ status: 400, body: { error: 'invalid_grant' } });
    // Its redirect URI, its client, its time.
    const next = async () => {
      const { verifier, challenge } = pkce();
      const opened = w.provider.authorize(query({ code_challenge: challenge }));
      if (opened.kind !== 'consent') throw new Error('not opened');
      const { redirect } = w.provider.approve(opened.requestId, opened.binding, await w.ctx.service.authenticate(fresh.sessionToken));
      return new URLSearchParams({ grant_type: 'authorization_code', code: new URL(redirect).searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier });
    };
    let f = await next();
    f.set('redirect_uri', 'https://cms.example.invalid/other');
    expect(w.provider.token(f, basic('cms', cmsSecret)).body.error).toBe('invalid_grant');
    f = await next();
    expect(w.provider.token(f, basic('other', secretOf(w.dir, 'other'))).body.error).toBe('invalid_grant');
    f = await next();
    w.ctx.clock.now += 61_000;
    expect(w.provider.token(f, basic('cms', cmsSecret)).body.error).toBe('invalid_grant');
    // Parameters twice, a secret in the body, another grant type.
    f = await next();
    f.append('code', 'again');
    expect(w.provider.token(f, basic('cms', cmsSecret)).body.error).toBe('invalid_request');
    f = await next();
    f.set('grant_type', 'refresh_token');
    expect(w.provider.token(f, basic('cms', cmsSecret)).body.error).toBe('unsupported_grant_type');
  });

  it('sends the member back with access_denied when they go back, and forgets a request after 10 minutes', async () => {
    const w = await made();
    const o = w.provider.authorize(query());
    if (o.kind !== 'consent') throw new Error('not opened');
    const back = new URL(w.provider.deny(o.requestId, o.binding).redirect);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('state')).toBe('st-1');
    expect(refusal(() => w.provider.deny(o.requestId, o.binding))).toBe('no_request');
    const late = w.provider.authorize(query());
    if (late.kind !== 'consent') throw new Error('not opened');
    w.ctx.clock.now += 10 * 60_000 + 1;
    const identity = await w.ctx.service.authenticate(w.member.sessionToken);
    expect(refusal(() => w.provider.view(late.requestId, late.binding, identity))).toBe('no_request');
  });
});

describe('the provider after the review', () => {
  it('leaves the name out when the roster has none (never the student ID)', async () => {
    const w = await made();
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    const { OidcProvider } = await import('../../src/server/oidc/provider.js');
    const nameless = new OidcProvider({ issuer: ISSUER, secrets: w.secrets, clients: w.clients, siteRoles: w.siteRoles, nameOf: () => null, now: () => w.ctx.clock.now });
    const { verifier, challenge } = pkce();
    const opened = nameless.authorize(query({ code_challenge: challenge }));
    if (opened.kind !== 'consent') throw new Error('not opened');
    const { redirect } = nameless.approve(opened.requestId, opened.binding, await w.ctx.service.authenticate(fresh.sessionToken));
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: new URL(redirect).searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier });
    const payload = readJwt(String(nameless.token(form, basic('cms', secretOf(w.dir, 'cms'))).body.id_token), nameless.jwks()).payload;
    expect(payload).not.toHaveProperty('name');
    expect(JSON.stringify(payload)).not.toContain('21110002');
  });

  it('never refuses a request for being many: one address keeps its newest 200', async () => {
    const w = await made();
    const opened = Array.from({ length: 205 }, () => w.provider.authorize(query(), 'flooder'));
    expect(opened.every((o) => o.kind === 'consent')).toBe(true);
    const mine = w.provider.authorize(query(), 'member-address');
    if (mine.kind !== 'consent') throw new Error('not opened');
    const identity = await w.ctx.service.authenticate(w.member.sessionToken);
    // The flooder's oldest are gone, its newest kept; another address is untouched.
    const first = opened[0]!;
    const last = opened[204]!;
    if (first.kind !== 'consent' || last.kind !== 'consent') throw new Error('not opened');
    expect(refusal(() => w.provider.view(first.requestId, first.binding, identity))).toBe('no_request');
    expect(refusal(() => w.provider.view(last.requestId, last.binding, identity))).toBe('OK');
    expect(refusal(() => w.provider.view(mine.requestId, mine.binding, identity))).toBe('OK');
  });
});

describe('the provider\'s pending requests (second review)', () => {
  it('counts an IPv6 address by its /48 for the cap, and an IPv4 address as it is', () => {
    expect(pendingBucket('2001:0db8:0001:0002::/64')).toBe('2001:0db8:0001::/48');
    expect(pendingBucket('2001:0db8:0001:ffff::/64')).toBe('2001:0db8:0001::/48');
    expect(pendingBucket('192.0.2.1')).toBe('192.0.2.1');
    expect(pendingBucket(null)).toBe('unknown');
  });

  it('keeps the newest 200 of one /48, whatever /64 they came from, and forgets expired ones in order', async () => {
    const w = await made();
    const opened = Array.from({ length: 205 }, (_, i) => w.provider.authorize(query(), `2001:0db8:0001:${(i % 50).toString(16).padStart(4, '0')}::/64`));
    const identity = await w.ctx.service.authenticate(w.member.sessionToken);
    const first = opened[0]!;
    const last = opened[204]!;
    if (first.kind !== 'consent' || last.kind !== 'consent') throw new Error('not opened');
    expect(refusal(() => w.provider.view(first.requestId, first.binding, identity))).toBe('no_request');
    expect(refusal(() => w.provider.view(last.requestId, last.binding, identity))).toBe('OK');
    // After 10 minutes every one of them is gone, and a new one opens.
    w.ctx.clock.now += 10 * 60_000 + 1;
    const next = w.provider.authorize(query(), '2001:0db8:0001:0000::/64');
    if (next.kind !== 'consent') throw new Error('not opened');
    expect(refusal(() => w.provider.view(last.requestId, last.binding, identity))).toBe('no_request');
    expect(refusal(() => w.provider.view(next.requestId, next.binding, identity))).toBe('OK');
  });
});

describe("the committee's own site: the consent page left out (2026-12-13)", () => {
  it('goes straight back with a code when everything holds, and the code gives the same token as the page would', async () => {
    const w = await made();
    ownSite(w);
    w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    const identity = await w.ctx.service.authenticate(fresh.sessionToken);
    const { verifier, challenge } = pkce();
    const out = w.provider.authorize(query({ code_challenge: challenge, max_age: '3600' }), '203.0.113.9', identity);
    if (out.kind !== 'signed_in') throw new Error(JSON.stringify(out));
    expect(out.clientId).toBe('cms');
    const url = new URL(out.url);
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
    expect(url.searchParams.get('state')).toBe('st-1');
    expect(url.searchParams.get('iss')).toBe(ISSUER);
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: url.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier });
    const answer = w.provider.token(form, basic('cms', secretOf(w.dir, 'cms')));
    expect(answer.status).toBe(200);
    const jwt = readJwt(String(answer.body.id_token), w.provider.jwks());
    expect(jwt.ok).toBe(true);
    expect(jwt.payload).toMatchObject({ iss: ISSUER, aud: 'cms', nonce: 'nonce-1', amr: ['pwd', 'otp', 'mfa'], name: '合成 太郎', roles: ['editor'] });
    // The code works once, as any other.
    expect(w.provider.token(form, basic('cms', secretOf(w.dir, 'cms'))).status).toBe(400);
    // The discovery document names prompt=consent, which asks for the page.
    expect(w.provider.discovery().prompt_values_supported).toEqual(['none', 'login', 'consent']);
  });

  it('shows the page whenever one condition is missing', async () => {
    const w = await made();
    const fresh = await freshMember(w);
    const identity = await w.ctx.service.authenticate(fresh.sessionToken);
    const kind = (o: Record<string, string> = {}, who: Awaited<ReturnType<typeof w.ctx.service.authenticate>> | null = identity) => w.provider.authorize(query(o), null, who).kind;
    w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0);
    // A client not marked as the committee's own site: the page.
    expect(kind()).toBe('consent');
    ownSite(w);
    expect(kind()).toBe('signed_in');
    // No sign-in read here, or a prompt from the client (any of them): the page.
    expect(kind({}, null)).toBe('consent');
    for (const prompt of ['login', 'consent', 'select_account', 'consent login', '']) expect(kind({ prompt })).toBe('consent');
    expect(kind({ max_age: '0' })).toBe('consent');
    // prompt=none stays an error back to the site; another redirect URI never gets past the registration's checks.
    expect(kind({ prompt: 'none' })).toBe('redirect');
    expect(kind({ redirect_uri: `${REDIRECT}2` })).toBe('error_page');
    // No role: the page (which says why).
    w.siteRoles.set(MEMBER, null, CHAIR, 'now', 1);
    expect(kind()).toBe('consent');
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 2);
    expect(kind()).toBe('signed_in');
    // A shorter max_age from the client: straight back within it, the page past it.
    w.ctx.clock.now += 4 * 60_000;
    expect(kind({ max_age: '300' })).toBe('signed_in');
    w.ctx.clock.now += 2 * 60_000;
    expect(kind({ max_age: '300' })).toBe('consent');
    expect(kind()).toBe('signed_in');
    // Past 60 minutes: straight back still (the window is the sign-in, 委員長 2026-12-17), but the page for a client
    // asking max_age=3600; the password typed again keeps the old second factor, still the page for it.
    w.ctx.clock.now += 55 * 60_000;
    expect(kind()).toBe('signed_in');
    expect(kind({ max_age: '3600' })).toBe('consent');
    const { sessionToken } = await w.ctx.service.reauthenticate({ sessionToken: fresh.sessionToken, password: PASSWORD });
    expect(kind({ max_age: '3600' }, await w.ctx.service.authenticate(sessionToken))).toBe('consent');
    // The client turned off: nothing at all.
    const cms = w.clients.current().clients.find((c) => c.id === 'cms')!;
    w.clients.save({ ...asInput(cms), enabled: false }, CHAIR, 'now', w.clients.current().version);
    expect(kind()).toBe('error_page');
  });

  it('never leaves the page out for a member without a second factor, or signed in by the e-mail code only', async () => {
    const w = await made();
    ownSite(w);
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const plain = await w.ctx.service.authenticate(w.member.sessionToken);
    expect(w.provider.authorize(query(), null, plain).kind).toBe('consent');
    await freshMember(w);
    w.ctx.clock.now += 60_000;
    const { challengeId, binding } = w.ctx.service.requestEmailCode({ email: 'member@example.invalid' });
    await w.ctx.service.settleEmailCodes();
    const byCode = await w.ctx.service.verifyEmailCode({ challengeId, binding, code: w.ctx.mail.lastCode() });
    expect(w.provider.authorize(query(), null, await w.ctx.service.authenticate(byCode.sessionToken)).kind).toBe('consent');
  });
});

// 委員長 2026-12-17「（覚えた端末でのログインを 2 段目を）通したものとみなしましょう」.
describe('a password sign-in on a remembered browser (2026-12-17)', () => {
  async function rememberedSignIn() {
    const w = await made();
    ownSite(w);
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    w.ctx.clock.now += 3 * 86_400_000;
    const signedInAt = w.ctx.clock.now;
    const remembered = await w.ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: fresh.deviceToken, rp: RP });
    return { w, fresh, signedInAt, remembered };
  }

  it('counts as the second factor passed: straight back, with the method the browser was remembered with', async () => {
    const { w, signedInAt, remembered } = await rememberedSignIn();
    const identity = await w.ctx.service.authenticate(remembered.sessionToken);
    // Not typed on this session: a screen that asks for the factor again still asks (mfa.test.ts, the login e-mail).
    expect(identity).toMatchObject({ mfaAt: null, mfaMethod: null, mfaDeviceAt: signedInAt, mfaDeviceMethod: 'otp' });
    w.ctx.clock.now += 5 * 86_400_000;
    const { verifier, challenge } = pkce();
    const out = w.provider.authorize(query({ code_challenge: challenge }), null, await w.ctx.service.authenticate(remembered.sessionToken));
    if (out.kind !== 'signed_in') throw new Error(JSON.stringify(out));
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: new URL(out.url).searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier });
    const jwt = readJwt(String(w.provider.token(form, basic('cms', secretOf(w.dir, 'cms'))).body.id_token), w.provider.jwks());
    expect(jwt.payload).toMatchObject({ amr: ['pwd', 'otp', 'mfa'], auth_time: Math.floor(signedInAt / 1000) });
    // The consent page (another client) needs neither.
    const o = w.provider.authorize(query({ client_id: 'other', redirect_uri: 'https://other.example.invalid/cb' }));
    if (o.kind !== 'consent') throw new Error('not opened');
    expect(w.provider.view(o.requestId, o.binding, await w.ctx.service.authenticate(remembered.sessionToken))).toMatchObject({ needsPassword: false, needsMfa: false });
  });

  it('not for prompt=login or a max_age shorter than the time since, and no more once the browsers are forgotten', async () => {
    const { w, remembered } = await rememberedSignIn();
    const identity = await w.ctx.service.authenticate(remembered.sessionToken);
    const forced = w.provider.authorize(query({ prompt: 'login' }));
    if (forced.kind !== 'consent') throw new Error('not opened');
    expect(w.provider.view(forced.requestId, forced.binding, identity)).toMatchObject({ needsMfa: true });
    w.ctx.clock.now += 10 * 60_000;
    expect(w.provider.authorize(query({ max_age: '300' }), null, await w.ctx.service.authenticate(remembered.sessionToken)).kind).toBe('consent');
    expect(w.provider.authorize(query(), null, await w.ctx.service.authenticate(remembered.sessionToken)).kind).toBe('signed_in');
    await w.ctx.service.forgetMfaDevices(remembered.sessionToken);
    const forgotten = await w.ctx.service.authenticate(remembered.sessionToken);
    expect(forgotten).toMatchObject({ mfaDeviceAt: null, mfaDeviceMethod: null });
    const o = w.provider.authorize(query(), null, forgotten);
    expect(o.kind).toBe('consent');
    if (o.kind !== 'consent') throw new Error('not opened');
    expect(refusal(() => w.provider.approve(o.requestId, o.binding, forgotten))).toBe('stale');
  });

  it('a browser remembered before the method was kept still counts, naming no method', async () => {
    const w = await made();
    ownSite(w);
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    w.ctx.store.transact((s) => {
      for (const d of s.accounts[MEMBER]!.mfa!.devices) delete d.method;
    });
    w.ctx.clock.now += 60_000;
    const remembered = await w.ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: fresh.deviceToken, rp: RP });
    const identity = await w.ctx.service.authenticate(remembered.sessionToken);
    expect(identity).toMatchObject({ mfaDeviceAt: w.ctx.clock.now, mfaDeviceMethod: null });
    const { verifier, challenge } = pkce();
    const out = w.provider.authorize(query({ code_challenge: challenge }), null, identity);
    if (out.kind !== 'signed_in') throw new Error(JSON.stringify(out));
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: new URL(out.url).searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier });
    expect(readJwt(String(w.provider.token(form, basic('cms', secretOf(w.dir, 'cms'))).body.id_token), w.provider.jwks()).payload.amr).toEqual(['pwd', 'mfa']);
  });

  it('only while the browser record is still there: not past its 30 days, nor once it is gone without the session being told', async () => {
    const w = await made();
    ownSite(w);
    w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
    const fresh = await freshMember(w);
    // Signed in on the 29th day; two days later the record has expired though the session has not.
    w.ctx.clock.now += 29 * 86_400_000;
    const late = await w.ctx.service.login({ loginId: '21110002', password: PASSWORD, mfaDevice: fresh.deviceToken, rp: RP });
    expect((await w.ctx.service.authenticate(late.sessionToken)).mfaDeviceAt).toBe(w.ctx.clock.now);
    w.ctx.clock.now += 2 * 86_400_000;
    const expired = await w.ctx.service.authenticate(late.sessionToken);
    expect(expired).toMatchObject({ mfaDeviceAt: null, mfaDeviceMethod: null });
    expect(w.provider.authorize(query(), null, expired).kind).toBe('consent');
  });

  it('not once the record is gone without the session being told (forgotten by an older version, after a rollback)', async () => {
    const { w, remembered } = await rememberedSignIn();
    expect((await w.ctx.service.authenticate(remembered.sessionToken)).mfaDeviceAt).not.toBeNull();
    w.ctx.store.transact((s) => {
      s.accounts[MEMBER]!.mfa!.devices = [];
    });
    expect((await w.ctx.service.authenticate(remembered.sessionToken)).mfaDeviceAt).toBeNull();
  });

  it('no more once a factor is removed (the browsers and the passes go with it)', async () => {
    const { w, fresh, remembered } = await rememberedSignIn();
    const begun = await w.ctx.service.beginMfaSetup({ sessionToken: fresh.sessionToken, password: PASSWORD, rp: RP });
    await w.ctx.service.proveMfaSetup({ sessionToken: fresh.sessionToken, setupId: begun.setupId, factor: { method: 'totp', code: hotp(base32Decode(fresh.secret)!, totpStep(w.ctx.clock.now)) } });
    await w.ctx.service.removeMfaFactor({ sessionToken: fresh.sessionToken, setupId: begun.setupId, kind: 'all' });
    expect(await w.ctx.service.authenticate(remembered.sessionToken)).toMatchObject({ mfaEnrolled: false, mfaDeviceAt: null });
  });
});

describe("the registration of the committee's own site (2026-12-13)", () => {
  const base = { id: 'x', name: '合成', redirectUris: ['https://x.example.invalid/cb'], roles: 'site' as const, roleClaim: 'roles', roleValues: { admin: 'a', editor: 'e', writer: 'w' }, enabled: true, skipConsent: false, launchUrl: null as string | null };

  it('keeps both parts to clients with the website\'s role, and the 開く URL to a canonical https address', () => {
    expect(clientProblem(base)).toBeNull();
    expect(clientProblem({ ...base, skipConsent: true, launchUrl: LAUNCH })).toBeNull();
    expect(clientProblem({ ...base, roles: 'none', skipConsent: true })).toMatch(/役割を使うクライアント/);
    expect(clientProblem({ ...base, roles: 'none', launchUrl: LAUNCH })).toMatch(/役割を使うクライアント/);
    expect(clientProblem({ ...base, launchUrl: 'http://cms.example.invalid/' })).toMatch(/https/);
    expect(clientProblem({ ...base, launchUrl: 'javascript:alert(1)' })).toMatch(/https/);
    expect(clientProblem({ ...base, launchUrl: 'https://u:p@cms.example.invalid/' })).toMatch(/利用者名/);
    expect(clientProblem({ ...base, launchUrl: 'https://cms.example.invalid' })).toMatch(/正しい形/);
    expect(clientProblem({ ...base, launchUrl: `https://cms.example.invalid/${'a'.repeat(600)}` })).toMatch(/512 文字/);
  });

  it('reads a file saved before them as the page every time and no button', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-oidc-old-'));
    dirs.push(dir);
    const file = path.join(dir, 'oidc-clients.json');
    const old: Record<string, unknown> = { ...base };
    delete old.skipConsent;
    delete old.launchUrl;
    writeFileSync(file, JSON.stringify({ version: 3, clients: [{ ...old, updatedAt: 'then', updatedBy: CHAIR }], history: [] }));
    const registry = new ClientRegistry(file);
    expect(registry.unreadable).toBeNull();
    expect(registry.enabled('x')).toMatchObject({ skipConsent: false, launchUrl: null, siteUrl: null });
  });

  it('keeps the public address (2026-12-16) to clients with the website\'s role, as a canonical https address without a fragment', () => {
    expect(clientProblem({ ...base, siteUrl: 'https://site.example.invalid/' })).toBeNull();
    expect(clientProblem({ ...base, siteUrl: null })).toBeNull();
    expect(clientProblem({ ...base, roles: 'none', siteUrl: 'https://site.example.invalid/' })).toMatch(/役割を使うクライアント/);
    expect(clientProblem({ ...base, siteUrl: 'http://site.example.invalid/' })).toMatch(/https/);
    expect(clientProblem({ ...base, siteUrl: 'javascript:alert(1)' })).toMatch(/https/);
    expect(clientProblem({ ...base, siteUrl: 'https://u:p@site.example.invalid/' })).toMatch(/利用者名/);
    expect(clientProblem({ ...base, siteUrl: 'https://site.example.invalid/#top' })).toMatch(/#/);
    expect(clientProblem({ ...base, siteUrl: 'https://site.example.invalid' })).toMatch(/正しい形/);
  });
});
