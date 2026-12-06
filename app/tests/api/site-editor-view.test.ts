import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SITE_EDITOR_CLIENT } from '../../src/shared/site-editor.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import type { SiteEditorConfig } from '../../src/server/site-editor/config.js';
import { ADMIN, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// The way in to a private edition of the site (2026-12-07, WebGenEngine's editions.md §5.1, server.md §6.5):
// GET /site-editor/view/<id> sends a committee member signed in on to the editor's server's own origin with a ticket.
// The ticket is checked here as WebGenEngine's PrivateView::take checks it, not by making it again. A stand-in for the
// editor's server; synthetic people only.

const WRITER = 'u-view-writer';
const OUTSIDER = 'u-view-outsider';
const TEMP = 'u-view-temp';
const DISABLED = 'u-view-disabled';
const KEY = Buffer.from('5e'.repeat(32), 'hex');
const NOW = Date.parse('2026-12-07T10:00:00.000Z');
const VIEW_ORIGIN = 'https://view.example.invalid';
const CREATED = 1796000000000;
const CONFIG: SiteEditorConfig = {
  upstream: 'http://wge.invalid:8080',
  key: KEY,
  siteUrl: 'https://site.example.invalid/',
  editors: { everyone: false, departments: ['合成広報課'], userIds: [] },
  publishers: { departments: [], userIds: [] },
  viewOrigin: VIEW_ORIGIN,
};
const EDITIONS = {
  wge: 1,
  ok: true,
  editions: [
    { id: '2026', label: '2026 年のサイト', state: 'live', url: 'https://site.example.invalid/', createdAt: 1790000000000, switchedAt: null, visibility: 'public' },
    { id: '2027', label: '2027 年のサイト', state: 'preparing', url: null, createdAt: CREATED, switchedAt: null, visibility: 'private', viewUrl: `${VIEW_ORIGIN}/_view/2027/` },
    { id: '2028', label: '2028 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2028/', createdAt: 1797000000000, switchedAt: null, visibility: 'noindex' },
    { id: '2025', label: '2025 年のサイト', state: 'past', url: 'https://site.example.invalid/2025/', createdAt: 1780000000000, switchedAt: 1790000000000, archivePath: '2025', visibility: 'public' },
  ],
  switching: false,
  lastSwitch: null,
};

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
}
let seen: Seen[];
let answer: () => Response;
let app: FastifyInstance | null = null;

const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  seen.push({ url: String(input).replace(CONFIG.upstream, ''), method: init?.method ?? 'GET', headers });
  return answer();
}) as typeof fetch;

async function start(config: SiteEditorConfig = CONFIG, fetcher: typeof fetch = fakeFetch) {
  seen = [];
  answer = json(EDITIONS);
  const seed = await seedState();
  seed.users.push(
    { id: WRITER, displayName: '合成 編集', roleLabel: '合成広報課', email: 'writer@example.invalid', canManageAccess: false },
    { id: OUTSIDER, displayName: '合成 外', roleLabel: '合成内務部', email: 'outsider@example.invalid', canManageAccess: false },
    { id: TEMP, displayName: '合成 臨時', roleLabel: '臨時スタッフ', email: 'temp@example.invalid', canManageAccess: false },
    { id: DISABLED, displayName: '合成 無効', roleLabel: '合成広報課', email: 'disabled@example.invalid', canManageAccess: false, disabled: true },
  );
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(NOW).toISOString(), siteEditor: { config, fetch: fetcher } });
}
afterEach(async () => {
  await app?.close();
  app = null;
  vi.restoreAllMocks();
});

async function open(userId: string | null, url = '/site-editor/view/2027', extra: Record<string, string> = {}, method: 'GET' | 'HEAD' | 'POST' = 'GET') {
  const res = await app!.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method === 'POST' ? { origin: `http://${TEST_HOST}`, 'content-type': 'application/json', 'x-wge-request': '1' } : {}),
      ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}),
      ...extra,
    },
    ...(method === 'POST' ? { payload: '{}' } : {}),
  });
  return { status: res.statusCode, headers: res.headers, text: res.body };
}

/** The ticket of a Location, checked as WebGenEngine's PrivateView::take checks it; its payload. */
function takeTicket(location: string, id: string): Record<string, unknown> {
  const prefix = `${VIEW_ORIGIN}/_view/${id}/_ticket/`;
  expect(location.startsWith(prefix), location).toBe(true);
  const ticket = location.slice(prefix.length);
  expect(ticket).toMatch(/^[A-Za-z0-9_.-]{1,2048}$/);
  const parts = ticket.split('.');
  expect(parts).toHaveLength(2);
  expect(parts[0]).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(parts[1]).toMatch(/^[0-9a-f]{64}$/);
  expect(createHmac('sha256', KEY).update(`wge-view/v1\n${SITE_EDITOR_CLIENT}\n${parts[0]}`, 'utf8').digest('hex')).toBe(parts[1]);
  const payload = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as Record<string, unknown>;
  // Only these seven, nothing else.
  expect(Object.keys(payload)).toEqual(['v', 'e', 'c', 'o', 'exp', 'actor', 'nonce']);
  expect(payload.v).toBe(1);
  expect(payload.e).toBe(id);
  expect(Number.isSafeInteger(payload.c)).toBe(true);
  expect(payload.o).toBe(VIEW_ORIGIN);
  expect(Number.isSafeInteger(payload.exp)).toBe(true);
  // Not ended, and not further ahead than WebGenEngine takes (5 minutes and 30 seconds): a minute.
  expect(payload.exp).toBe(NOW + 60_000);
  expect(payload.actor).toMatch(/^[\x21-\x7e]{1,128}$/);
  expect(payload.nonce).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  return payload;
}

describe('the way in to a private edition (GET /site-editor/view/<id>)', () => {
  it('sends any committee member signed in on to the editor\'s server\'s own origin with a ticket, without a writing right', async () => {
    await start();
    for (const who of [OUTSIDER, WRITER, ADMIN]) {
      seen = [];
      const res = await open(who);
      expect(res.status, who).toBe(303);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.text).toBe('');
      const payload = takeTicket(String(res.headers.location), '2027');
      expect(payload.c).toBe(CREATED);
      expect(payload.actor).toBe(who);
      // The list of the editions, asked as the person, signed, never with a cookie.
      expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /api/editions']);
      expect(seen[0]!.headers['x-svc-actor']).toBe(who);
      expect(seen[0]!.headers['x-svc-client']).toBe(SITE_EDITOR_CLIENT);
      expect(seen[0]!.headers['x-svc-signature']).toMatch(/^[0-9a-f]{64}$/);
      expect('cookie' in seen[0]!.headers).toBe(false);
    }
  });

  it('makes a new ticket each time (another nonce), and keeps the origin as written', async () => {
    await start({ ...CONFIG, viewOrigin: VIEW_ORIGIN });
    const a = takeTicket(String((await open(OUTSIDER)).headers.location), '2027');
    const b = takeTicket(String((await open(OUTSIDER)).headers.location), '2027');
    expect(a.nonce).not.toBe(b.nonce);
  });

  it('asks someone not signed in to sign in, and to open it again, without asking the editor\'s server', async () => {
    await start();
    const res = await open(null);
    expect(res.status).toBe(401);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('統合アプリにログインしてください');
    expect(res.text).toContain('<a class="primary" href="/login" target="_blank" rel="noopener">ログインする</a>');
    expect(res.text).toContain('<a href="/site-editor/view/2027">もう一度開く</a>');
    expect(res.headers.location).toBeUndefined();
    expect(seen).toHaveLength(0);
  });

  it('offers to open it from here when it was followed from another site (the session cookie is SameSite=Strict)', async () => {
    await start();
    const res = await open(null, '/site-editor/view/2027', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' });
    expect(res.status).toBe(401);
    expect(res.text).toContain('非公開のサイトを開く');
    expect(res.text).toContain('<a class="primary" href="/site-editor/view/2027">サイトを開く</a>');
    expect(res.text).not.toContain('/login');
    expect(seen).toHaveLength(0);
    // From this origin (or typed in), no cookie means not signed in.
    for (const site of ['same-origin', 'same-site', 'none']) expect((await open(null, '/site-editor/view/2027', { 'sec-fetch-site': site })).text, site).toContain('統合アプリにログインしてください');
  });

  it('refuses temporary staff and a disabled account with a page, and asks the editor\'s server nothing', async () => {
    await start();
    for (const who of [TEMP, DISABLED]) {
      const res = await open(who);
      expect(res.status, who).toBe(403);
      expect(res.text, who).toContain('このアカウントでは見られません');
      expect(res.text, who).toContain('臨時スタッフのアカウントでは見られません');
      expect(res.headers.location).toBeUndefined();
    }
    expect(seen).toHaveLength(0);
  });

  it('says the same for an edition that is public, noindex, not there, or where the editor\'s server keeps no editions', async () => {
    await start();
    const pages = new Set<string>();
    for (const id of ['2026', '2028', '2025', '2029', 'nothing-here']) {
      const res = await open(OUTSIDER, `/site-editor/view/${id}`);
      expect(res.status, id).toBe(404);
      expect(res.headers.location, id).toBeUndefined();
      pages.add(res.text.replaceAll(`/site-editor/view/${id}`, ''));
    }
    answer = json({ wge: 1, ok: false, reason: 'not-found' }, 404);
    const none = await open(OUTSIDER);
    expect(none.status).toBe(404);
    pages.add(none.text.replaceAll('/site-editor/view/2027', ''));
    expect(pages.size).toBe(1);
    expect([...pages][0]).toContain('このリンクで開ける非公開のサイトはありません');
    expect(seen).toHaveLength(6);
  });

  it('says that it is not set up when site-editor.json has no viewOrigin, and asks nothing', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const rest: SiteEditorConfig = { ...CONFIG };
    delete rest.viewOrigin;
    await start(rest);
    for (let i = 0; i < 2; i++) {
      const res = await open(OUTSIDER);
      expect(res.status).toBe(404);
      expect(res.text).toContain('非公開のサイトを見る道が設定されていません');
    }
    expect(seen).toHaveLength(0);
    // Said once in the log.
    expect(errors.mock.calls.filter((c) => String(c[0]).includes('viewOrigin'))).toHaveLength(1);
  });

  it("says that it is not set up when the editor's server shows the edition elsewhere or not at all, and never sends the browser there", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start();
    for (const viewUrl of [null, undefined, 'https://other.example.invalid/_view/2027/', `${VIEW_ORIGIN}:443/_view/2027/`, `${VIEW_ORIGIN}/_view/2027`, 'https://VIEW.example.invalid/_view/2027/']) {
      answer = json({ ...EDITIONS, editions: EDITIONS.editions.map((e) => (e.id === '2027' ? { ...e, viewUrl } : e)) });
      const res = await open(OUTSIDER);
      expect(res.status, String(viewUrl)).toBe(404);
      expect(res.text, String(viewUrl)).toContain('非公開のサイトを見る道が設定されていません');
      expect(res.headers.location).toBeUndefined();
    }
    const logged = errors.mock.calls.map((c) => String(c[0]));
    expect(logged.filter((l) => l.includes('WGE_VIEW_ORIGIN が無いか'))).toHaveLength(1);
    expect(logged.filter((l) => l.includes('一字一句同じに'))).toHaveLength(1);
    // Never the key nor a ticket in the log.
    expect(logged.join('\n')).not.toContain('5e5e5e5e');
    expect(logged.join('\n')).not.toContain('_ticket');
  });

  it("refuses an origin that is this app's own host", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start({ ...CONFIG, viewOrigin: `https://${TEST_HOST}` });
    const res = await open(OUTSIDER);
    expect(res.status).toBe(404);
    expect(res.text).toContain('非公開のサイトを見る道が設定されていません');
    expect(seen).toHaveLength(0);
  });

  it("says that the editor's server cannot be reached, with a way to try again", async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await start();
    for (const fail of [json({ error: 'signature' }, 403), json({ wge: 1, ok: false }, 500), () => new Response('not json', { status: 200 }), json({ wge: 1, ok: true }), () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example.invalid/' } })]) {
      answer = fail;
      const res = await open(OUTSIDER);
      expect(res.status).toBe(502);
      expect(res.text).toContain('Webサイトの編集サーバーにつながりません');
      expect(res.text).toContain('<a href="/site-editor/view/2027">もう一度開く</a>');
    }
    expect(errors.mock.calls.filter((c) => String(c[0]).includes('署名を受け付けませんでした'))).toHaveLength(1);
    // A createdAt that is not a whole number.
    answer = json({ ...EDITIONS, editions: EDITIONS.editions.map((e) => (e.id === '2027' ? { ...e, createdAt: '1796000000000' } : e)) });
    expect((await open(OUTSIDER)).status).toBe(502);
    await app!.close();
    await start(CONFIG, (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch);
    expect((await open(OUTSIDER)).status).toBe(502);
  });

  it('opens only the exact address: no query, no trailing slash, no other shape or method', async () => {
    await start();
    for (const url of ['/site-editor/view/2027?x=1', '/site-editor/view/ABC', '/site-editor/view/-x', '/site-editor/view/2027%2F..']) {
      const res = await open(OUTSIDER, url);
      expect(res.status, url).toBe(404);
      expect(res.headers.location, url).toBeUndefined();
    }
    for (const url of ['/site-editor/view/2027/', '/site-editor/view/2027/x', '/site-editor/view', '/site-editor/e/2027/view/2027']) {
      const res = await open(OUTSIDER, url);
      expect(res.status, url).toBe(404);
      expect(res.headers.location, url).toBeUndefined();
    }
    expect((await open(OUTSIDER, '/site-editor/view/2027', {}, 'HEAD')).status).toBe(404);
    expect((await open(OUTSIDER, '/site-editor/view/2027', {}, 'POST')).status).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it('never relays the way of viewing (/_view/): it is not served on this origin', async () => {
    await start();
    for (const url of [
      '/site-editor/_view/2027/',
      '/site-editor/_view/2027/_ticket/abc.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      '/site-editor/_view/2027/index.html',
      '/site-editor/e/2027/_view/2027/',
      '/site-editor/e/2027/_view/2027/_ticket/abc.def',
      '/_view/2027/',
      '/_view/2027/_ticket/abc.def',
      '/_view/2027/index.html',
    ]) {
      for (const who of [ADMIN, OUTSIDER]) {
        const res = await open(who, url);
        expect(res.status, `${who} ${url}`).toBe(404);
        expect(res.headers.location, url).toBeUndefined();
        expect(res.headers['set-cookie'], url).toBeUndefined();
      }
    }
    expect(seen).toHaveLength(0);
  });
});
