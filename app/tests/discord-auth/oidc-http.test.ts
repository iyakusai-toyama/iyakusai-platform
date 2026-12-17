import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { createOidcRuntime } from '../../src/server/oidc/runtime.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { makeSetters } from './helpers.js';
import { asInput, basic, CHAIR, freshMember, LAUNCH, MEMBER, ownSite, PASSWORD, pkce, readJwt, REDIRECT, secretOf, world } from './oidc-helpers.js';

// The provider over HTTP on loopback (2026-12-12): the public parts, the consent page's calls, the token endpoint through
// the gate without a browser Origin, and who may register clients and give the website's roles. Synthetic data only.

const ORIGIN = `http://${TEST_HOST}`;
const dirs: string[] = [];
let app: FastifyInstance;

afterEach(async () => {
  await app?.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function build(options: { provider?: boolean; prepare?: (w: Awaited<ReturnType<typeof world>>) => void } = {}) {
  const w = await world();
  // Before the runtime reads the registry and the roles (once, at its start).
  options.prepare?.(w);
  const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-oidc-http-'));
  dirs.push(w.dir, w.stateDir, dir);
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [MEMBER]: '合成 太郎', [CHAIR]: '合成 委員長' } }));
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>common</title>');
  const names = new NameRoster(path.join(dir, 'names.json'));
  const stateFile = path.join(w.stateDir, 'accounts.json');
  const oidc = createOidcRuntime({ stateFile, oidcDir: options.provider === false ? null : w.dir, issuer: ORIGIN, names, now: () => w.ctx.clock.now });
  // The world's registry and roles were made in the same folder: the runtime reads them.
  const mail = await seedState();
  app = await buildApp({
    store: new StateStore({ ...mail, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: w.ctx.service, store: w.ctx.store, config: w.ctx.config, names, audit: w.ctx.audit, publicOrigin: null, publicHost: null, trustedProxies: new Set(), oidc },
  });
  return { w, oidc };
}

async function call(method: 'GET' | 'POST' | 'PUT', url: string, options: { body?: unknown; form?: string; cookie?: string; browser?: boolean; authorization?: string; headers?: Record<string, string> } = {}) {
  const browser = options.browser !== false;
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(browser && method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}),
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.form !== undefined ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.authorization ? { authorization: options.authorization } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : options.form !== undefined ? { payload: options.form } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: res.statusCode, headers: res.headers, json: json as any, body: res.body };
}

const cookieOf = (setCookie: string | string[] | undefined, name: string) =>
  (Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []).map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`))!;

describe('the sign-in provider over HTTP', () => {
  it('runs a whole sign-in: authorize, the consent page, approve, then the token from the client\'s server', async () => {
    const { w } = await build();
    // The role is given on the settings screen (the runtime reads the roles file once, at its start).
    const fresh = await freshMember(w);
    const session = `__Host-iy_session=${fresh.sessionToken}`;
    const chairSession = `__Host-iy_session=${(await w.ctx.service.login({ loginId: '21110001', password: PASSWORD })).sessionToken}`;
    const roles = await call('GET', '/api/oidc/site-roles', { cookie: chairSession });
    expect(roles.status).toBe(200);
    expect((await call('PUT', '/api/oidc/site-roles', { cookie: chairSession, body: { account: 'iy-00000002', role: 'editor', expectedVersion: roles.json.version } })).status).toBe(200);

    expect((await call('GET', '/.well-known/openid-configuration')).json).toMatchObject({ issuer: ORIGIN, token_endpoint: `${ORIGIN}/oidc/token` });
    expect((await call('GET', '/oidc/jwks')).json.keys).toHaveLength(1);
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: 'cms', redirect_uri: REDIRECT, scope: 'openid', state: 's1', nonce: 'n1', code_challenge: challenge, code_challenge_method: 'S256', max_age: '3600' });
    const authorize = await call('GET', `/oidc/authorize?${q}`);
    expect(authorize.status).toBe(302);
    expect(authorize.headers.location).toMatch(/^\/oidc\/consent#oa_[a-f0-9]{32}$/);
    expect(String(authorize.headers['set-cookie'])).toMatch(/__Host-iy_oidc=[^;]+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Strict/);
    const requestId = String(authorize.headers.location).split('#')[1];
    const binding = cookieOf(authorize.headers['set-cookie'], '__Host-iy_oidc');
    // The consent page itself is the app's screen.
    expect((await call('GET', '/oidc/consent')).headers['cache-control']).toBe('no-store');
    // Without the request's cookie (another browser), and signed out: refused.
    expect((await call('POST', '/api/oidc/request/view', { cookie: session, body: { requestId } })).status).toBe(404);
    expect((await call('POST', '/api/oidc/request/view', { cookie: binding, body: { requestId } })).status).toBe(401);
    const view = await call('POST', '/api/oidc/request/view', { cookie: `${session}; ${binding}`, body: { requestId } });
    expect(view.json).toMatchObject({ clientName: 'サイトの編集', returnHost: 'cms.example.invalid', role: 'editor', refused: null, needsPassword: false, needsMfa: false });
    // Approve needs the app's own Origin and X-SMM-CSRF like every change.
    expect((await call('POST', '/api/oidc/request/approve', { cookie: `${session}; ${binding}`, body: { requestId }, browser: false })).status).toBe(403);
    const approved = await call('POST', '/api/oidc/request/approve', { cookie: `${session}; ${binding}`, body: { requestId } });
    expect(w.ctx.audit.recent(0, 500).find((e) => e.kind === 'oidc_ok')).toMatchObject({ account: 'iy-00000002', site: 'cms' });
    expect(approved.status).toBe(200);
    const back = new URL(approved.json.redirect);
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    // The token: a POST from the client's server, no Origin, a form body, Basic credentials.
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier }).toString();
    expect((await call('POST', '/oidc/token', { form, browser: false })).status).toBe(401);
    const token = await call('POST', '/oidc/token', { form, browser: false, authorization: basic('cms', secretOf(w.dir, 'cms')) });
    expect(token.status).toBe(200);
    expect(token.headers['cache-control']).toBe('no-store');
    const jwt = readJwt(token.json.id_token, (await call('GET', '/oidc/jwks')).json);
    expect(jwt.ok).toBe(true);
    expect(jwt.payload).toMatchObject({ iss: ORIGIN, aud: 'cms', nonce: 'n1', roles: ['editor'], name: '合成 太郎' });
    const info = await call('GET', '/oidc/userinfo', { browser: false, authorization: `Bearer ${token.json.access_token}` });
    expect(info.json).toMatchObject({ sub: jwt.payload.sub, roles: ['editor'] });
    // JSON to the token endpoint is not accepted.
    expect((await call('POST', '/oidc/token', { body: { grant_type: 'authorization_code' }, browser: false, authorization: basic('cms', secretOf(w.dir, 'cms')) })).status).toBe(400);
  });

  it('shows an unknown client or redirect URI on the app\'s own page, never redirecting', async () => {
    await build();
    const { challenge } = pkce();
    const q = (o: Record<string, string>) => new URLSearchParams({ response_type: 'code', client_id: 'cms', redirect_uri: REDIRECT, scope: 'openid', state: 's', nonce: 'n', code_challenge: challenge, code_challenge_method: 'S256', ...o });
    expect((await call('GET', `/oidc/authorize?${q({ redirect_uri: 'https://evil.example.invalid/' })}`)).headers.location).toBe('/oidc/consent#error=bad_redirect_uri');
    expect((await call('GET', `/oidc/authorize?${q({ client_id: 'x' })}`)).headers.location).toBe('/oidc/consent#error=unknown_client');
    expect((await call('GET', `/oidc/authorize?${q({ nonce: '' })}`)).headers.location).toMatch(/^https:\/\/cms\.example\.invalid\/login\/callback\?error=invalid_request/);
  });

  it('answers 404 for the public parts while the provider is off, and keeps clients to masters', async () => {
    const { w } = await build({ provider: false });
    expect((await call('GET', '/.well-known/openid-configuration')).status).toBe(404);
    expect((await call('GET', '/oidc/authorize?client_id=cms')).status).toBe(404);
    expect((await call('POST', '/oidc/token', { form: 'grant_type=authorization_code', browser: false })).status).toBe(404);
    const member = `__Host-iy_session=${w.member.sessionToken}`;
    expect((await call('GET', '/api/oidc/clients', { cookie: member })).status).toBe(404);
    expect((await call('GET', '/api/oidc/site-roles', { cookie: member })).status).toBe(403);
    makeSetters(w.ctx, MEMBER);
    // A setter gives roles, but does not register clients.
    expect((await call('GET', '/api/oidc/site-roles', { cookie: member })).status).toBe(200);
    expect((await call('GET', '/api/oidc/clients', { cookie: member })).status).toBe(404);
    const chair = `__Host-iy_session=${(await w.ctx.service.login({ loginId: '21110001', password: PASSWORD })).sessionToken}`;
    const list = await call('GET', '/api/oidc/clients', { cookie: chair });
    expect(list.json).toMatchObject({ issuer: null, clients: [expect.objectContaining({ id: 'cms', secretReady: false }), expect.objectContaining({ id: 'other' })] });
    const body = { name: '試験', redirectUris: ['http://evil.example.invalid/cb'], roles: 'site', roleClaim: 'roles', roleValues: { admin: 'a', editor: 'e', writer: 'w' }, enabled: true, skipConsent: false, launchUrl: null, expectedVersion: list.json.version };
    expect((await call('PUT', '/api/oidc/clients/new-one', { cookie: chair, body })).status).toBe(422);
    expect((await call('PUT', '/api/oidc/clients/new-one', { cookie: chair, body: { ...body, roleClaim: 'sub', redirectUris: ['https://x.example.invalid/cb'] } })).status).toBe(422);
    const saved = await call('PUT', '/api/oidc/clients/new-one', { cookie: chair, body: { ...body, redirectUris: ['https://x.example.invalid/cb'] } });
    expect(saved.status).toBe(200);
    expect((await call('PUT', '/api/oidc/clients/new-one', { cookie: chair, body: { ...body, redirectUris: ['https://x.example.invalid/cb'] } })).status).toBe(409);
    expect((await call('POST', '/api/oidc/clients/new-one/delete', { cookie: chair, body: { expectedVersion: saved.json.version } })).status).toBe(200);
  });
});

describe("the committee's own site over HTTP (2026-12-13)", () => {
  const consentPage = /^\/oidc\/consent#oa_[a-f0-9]{32}$/;

  it('sends a member signed in here straight back with a code, records it, and keeps the page otherwise', async () => {
    const { w } = await build({
      prepare: (w) => {
        ownSite(w);
        w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0);
      },
    });
    const fresh = await freshMember(w);
    const session = `__Host-iy_session=${fresh.sessionToken}`;
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: 'cms', redirect_uri: REDIRECT, scope: 'openid', state: 's1', nonce: 'n1', code_challenge: challenge, code_challenge_method: 'S256', max_age: '3600' });
    // The browser's own navigation to the page (what a top-level redirect sends).
    const navigation = { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-site' };
    const straight = await call('GET', `/oidc/authorize?${q}`, { cookie: session, headers: navigation });
    expect(straight.status).toBe(302);
    expect(straight.headers['cache-control']).toBe('no-store');
    // No request kept for a page: no cookie of a request.
    expect(straight.headers['set-cookie']).toBeUndefined();
    const back = new URL(String(straight.headers.location));
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    expect(back.searchParams.get('state')).toBe('s1');
    expect(back.searchParams.get('iss')).toBe(ORIGIN);
    expect(w.ctx.audit.recent(0, 500).find((e) => e.kind === 'oidc_ok')).toMatchObject({ account: 'iy-00000002', site: 'cms', reason: 'consent_skipped' });
    const form = new URLSearchParams({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: REDIRECT, code_verifier: verifier }).toString();
    const token = await call('POST', '/oidc/token', { form, browser: false, authorization: basic('cms', secretOf(w.dir, 'cms')) });
    expect(token.status).toBe(200);
    expect(readJwt(token.json.id_token, (await call('GET', '/oidc/jwks')).json).payload).toMatchObject({ aud: 'cms', nonce: 'n1', roles: ['editor'] });

    // Signed out, a session that ended, or a prompt from the site: the consent page as before.
    expect((await call('GET', `/oidc/authorize?${q}`, { headers: navigation })).headers.location).toMatch(consentPage);
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: `__Host-iy_session=${'x'.repeat(43)}`, headers: navigation })).headers.location).toMatch(consentPage);
    for (const prompt of ['login', '']) {
      const asked = new URLSearchParams(q);
      asked.set('prompt', prompt);
      expect((await call('GET', `/oidc/authorize?${asked}`, { cookie: session, headers: navigation })).headers.location).toMatch(consentPage);
    }
    // Not the browser's own navigation (a frame, a fetch), or a browser that does not say: the page.
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: session, headers: { ...navigation, 'sec-fetch-dest': 'iframe' } })).headers.location).toMatch(consentPage);
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: session, headers: { ...navigation, 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } })).headers.location).toMatch(consentPage);
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: session })).headers.location).toMatch(consentPage);
    // A prefetch or prerender the member never asked for: the page.
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: session, headers: { ...navigation, 'sec-purpose': 'prefetch;prerender' } })).headers.location).toMatch(consentPage);
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: session, headers: { ...navigation, purpose: 'prefetch' } })).headers.location).toMatch(consentPage);
    // Past 60 minutes: the page for this site's max_age=3600; without a max_age, straight back (the window is the
    // sign-in, 委員長 2026-12-17).
    w.ctx.clock.now += 61 * 60_000;
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: session, headers: navigation })).headers.location).toMatch(consentPage);
    const noMaxAge = new URLSearchParams(q);
    noMaxAge.delete('max_age');
    const later = await call('GET', `/oidc/authorize?${noMaxAge}`, { cookie: session, headers: navigation });
    expect(later.status).toBe(302);
    expect(String(later.headers.location).startsWith(`${REDIRECT}?`)).toBe(true);
    expect(w.ctx.audit.recent(0, 500).filter((e) => e.kind === 'oidc_ok')).toHaveLength(2);
  });

  it('never reads the sign-in for a client that shows the page', async () => {
    const { w } = await build({ prepare: (w) => w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0) });
    const fresh = await freshMember(w);
    const { challenge } = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: 'cms', redirect_uri: REDIRECT, scope: 'openid', state: 's', nonce: 'n', code_challenge: challenge, code_challenge_method: 'S256' });
    expect((await call('GET', `/oidc/authorize?${q}`, { cookie: `__Host-iy_session=${fresh.sessionToken}`, headers: { 'sec-fetch-dest': 'document', 'sec-fetch-mode': 'navigate' } })).headers.location).toMatch(consentPage);
  });

  it('lists the sites to open for a member with the role, and none for the others or while the provider is off; says the role, the second factor and the ways on', async () => {
    const { w } = await build({
      prepare: (w) => {
        ownSite(w, { skipConsent: false });
        // A site whose secret is not in place yet: no button (it could not finish the sign-in).
        w.clients.save({ id: 'no-secret', name: '秘密の無いサイト', redirectUris: ['https://n.example.invalid/cb'], roles: 'site', roleClaim: 'roles', roleValues: { admin: 'a', editor: 'e', writer: 'w' }, enabled: true, skipConsent: false, launchUrl: 'https://n.example.invalid/' }, CHAIR, 'now', w.clients.current().version);
        w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
      },
    });
    const member = `__Host-iy_session=${w.member.sessionToken}`;
    expect((await call('GET', '/api/oidc/launchers')).status).toBe(401);
    const listed = await call('GET', '/api/oidc/launchers', { cookie: member });
    expect(listed.headers['cache-control']).toBe('no-store');
    // The tab (2026-12-16): a writer without a second factor, neither giving roles nor registering sites.
    expect(listed.json).toEqual({ launchers: [{ id: 'cms', name: 'サイトの編集', url: LAUNCH, siteUrl: null }], role: 'writer', mfaEnrolled: false, manageRoles: false, registerSites: false });
    // With a second factor, the same member is told so.
    const fresh = await freshMember(w);
    expect((await call('GET', '/api/oidc/launchers', { cookie: `__Host-iy_session=${fresh.sessionToken}` })).json).toMatchObject({ role: 'writer', mfaEnrolled: true });
    // The chair: no role and no site, but the master gives roles and registers sites (the tab is there for them).
    const chair = `__Host-iy_session=${(await w.ctx.service.login({ loginId: '21110001', password: PASSWORD })).sessionToken}`;
    expect((await call('GET', '/api/oidc/launchers', { cookie: chair })).json).toEqual({ launchers: [], role: null, mfaEnrolled: false, manageRoles: true, registerSites: true });
    await app.close();
    const off = await build({
      provider: false,
      prepare: (w) => {
        ownSite(w);
        w.siteRoles.set(MEMBER, 'writer', CHAIR, 'now', 0);
      },
    });
    // The role is still said while the provider is off: the tab says there is no site to open yet.
    expect((await call('GET', '/api/oidc/launchers', { cookie: `__Host-iy_session=${off.w.member.sessionToken}` })).json).toMatchObject({ launchers: [], role: 'writer' });
  });

  it('gives the site\'s public address with its button (2026-12-16)', async () => {
    const { w } = await build({
      prepare: (w) => {
        const cms = w.clients.current().clients.find((c) => c.id === 'cms')!;
        w.clients.save({ ...asInput(cms), skipConsent: true, launchUrl: LAUNCH, siteUrl: 'https://site.example.invalid/' }, CHAIR, 'now', w.clients.current().version);
        w.siteRoles.set(MEMBER, 'editor', CHAIR, 'now', 0);
      },
    });
    const listed = await call('GET', '/api/oidc/launchers', { cookie: `__Host-iy_session=${w.member.sessionToken}` });
    expect(listed.json.launchers).toEqual([{ id: 'cms', name: 'サイトの編集', url: LAUNCH, siteUrl: 'https://site.example.invalid/' }]);
  });

  it('saves and lists both parts for a master, and refuses them on a client without roles', async () => {
    const { w } = await build();
    const chair = `__Host-iy_session=${(await w.ctx.service.login({ loginId: '21110001', password: PASSWORD })).sessionToken}`;
    const list = await call('GET', '/api/oidc/clients', { cookie: chair });
    expect(list.json.clients.find((c: { id: string }) => c.id === 'cms')).toMatchObject({ skipConsent: false, launchUrl: null });
    const body = { name: '合成のサイト', redirectUris: ['https://x.example.invalid/cb'], roles: 'site', roleClaim: 'roles', roleValues: { admin: 'a', editor: 'e', writer: 'w' }, enabled: true, skipConsent: true, launchUrl: LAUNCH, expectedVersion: list.json.version };
    const older: Record<string, unknown> = { ...body };
    delete older.skipConsent;
    delete older.launchUrl;
    // An older screen that sends neither: refused, never saved as "the page every time" by mistake.
    expect((await call('PUT', '/api/oidc/clients/own', { cookie: chair, body: older })).status).toBe(400);
    expect((await call('PUT', '/api/oidc/clients/own', { cookie: chair, body: { ...body, roles: 'none' } })).status).toBe(422);
    expect((await call('PUT', '/api/oidc/clients/own', { cookie: chair, body: { ...body, launchUrl: 'http://cms.example.invalid/' } })).status).toBe(422);
    const saved = await call('PUT', '/api/oidc/clients/own', { cookie: chair, body });
    expect(saved.status).toBe(200);
    expect(saved.json.clients.find((c: { id: string }) => c.id === 'own')).toMatchObject({ skipConsent: true, launchUrl: LAUNCH, siteUrl: null });
    // The public address (2026-12-16): optional, https only, and only with roles.
    const version = saved.json.version as number;
    expect((await call('PUT', '/api/oidc/clients/own', { cookie: chair, body: { ...body, siteUrl: 'http://site.example.invalid/', expectedVersion: version } })).status).toBe(422);
    expect((await call('PUT', '/api/oidc/clients/own', { cookie: chair, body: { ...body, roles: 'none', skipConsent: false, launchUrl: null, siteUrl: 'https://site.example.invalid/', expectedVersion: version } })).status).toBe(422);
    const withSite = await call('PUT', '/api/oidc/clients/own', { cookie: chair, body: { ...body, siteUrl: 'https://site.example.invalid/', expectedVersion: version } });
    expect(withSite.status).toBe(200);
    expect(withSite.json.clients.find((c: { id: string }) => c.id === 'own')).toMatchObject({ siteUrl: 'https://site.example.invalid/' });
  });
});
