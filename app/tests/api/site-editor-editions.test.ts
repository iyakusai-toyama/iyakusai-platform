import { createHash, createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import type { SiteEditorConfig } from '../../src/server/site-editor/config.js';
import { canonicalStringForBodyHash } from '../../src/server/tasks/signing.js';
import { ADMIN, seedState, TEST_HOST, TEST_PORT } from '../helpers.js';

// The site's editions over HTTP (2026-12-04, WebGenEngine's editions.md §6): the editor's paths of one edition under
// /e/<id>, signed with it, by the same rights as the live site's; and the list of editions for the tab. A stand-in for
// WebGenEngine's server; synthetic people and pages only.

const EDITOR = 'u-edition-editor';
const PUBLISHER = 'u-edition-publisher';
const OUTSIDER = 'u-edition-outsider';
const KEY = Buffer.from('c7'.repeat(32), 'hex');
const NOW = Date.parse('2026-12-04T10:00:00.000Z');
const CONFIG: SiteEditorConfig = {
  upstream: 'http://wge.invalid:8080',
  key: KEY,
  siteUrl: 'https://site.example.invalid/',
  editors: { everyone: false, departments: ['合成広報課'], userIds: [] },
  publishers: { departments: [], userIds: [PUBLISHER] },
};

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer;
}
let seen: Seen[];
let answer: [number, string];
let app: FastifyInstance;

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
  seen.push({ url: String(input).replace(CONFIG.upstream, ''), method: init?.method ?? 'GET', headers, body: init?.body ? Buffer.from(init.body as Uint8Array) : Buffer.alloc(0) });
  return new Response(answer[1], { status: answer[0], headers: { 'content-type': 'application/json; charset=utf-8' } });
}) as typeof fetch;

beforeEach(async () => {
  seen = [];
  answer = [200, '{"wge":1,"ok":true}'];
  const seed = await seedState();
  seed.users.push(
    { id: EDITOR, displayName: '合成 編集', roleLabel: '合成広報課', email: 'editor@example.invalid', canManageAccess: false },
    { id: PUBLISHER, displayName: '合成 公開', roleLabel: '合成企画部', email: 'publisher@example.invalid', canManageAccess: false },
    { id: OUTSIDER, displayName: '合成 外', roleLabel: '合成内務部', email: 'outsider@example.invalid', canManageAccess: false },
  );
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(NOW).toISOString(), siteEditor: { config: CONFIG, fetch: fakeFetch } });
});
afterEach(async () => {
  await app?.close();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(userId: string | null, method: 'GET' | 'POST', url: string, body?: string): Promise<{ status: number; json: any; location?: string }> {
  const res = await app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'content-type': 'application/json', 'x-wge-request': '1' } : {}),
      ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}),
    },
    ...(body !== undefined ? { payload: body } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json, location: res.headers.location as string | undefined };
}

/** The svc-auth/v1 signature WebGenEngine checks, over the path it received. */
function signedRight(s: Seen): boolean {
  const bodyHash = createHash('sha256').update(s.body).digest('hex');
  const canonical = canonicalStringForBodyHash({ client: s.headers['x-svc-client']!, method: s.method, path: s.url, timestamp: s.headers['x-svc-timestamp']!, nonce: s.headers['x-svc-nonce']!, actor: s.headers['x-svc-actor'] ?? '' }, bodyHash);
  return createHmac('sha256', KEY).update(canonical, 'utf8').digest('hex') === s.headers['x-svc-signature'];
}

describe("an edition's paths (/site-editor/e/<id>/…)", () => {
  it('pass on as the same paths under /e/<id>, signed with it, the person as the actor', async () => {
    for (const [who, method, url] of [
      [EDITOR, 'GET', '/site-editor/e/2027/editor/posts.html'],
      [EDITOR, 'GET', '/site-editor/e/2027/editor/index.html'],
      [EDITOR, 'GET', '/site-editor/e/2027/editor/editor.mjs'],
      [EDITOR, 'GET', '/site-editor/e/2027/source/theme.json'],
      [EDITOR, 'GET', '/site-editor/e/2027/media/0123456789abcdef.webp'],
      [EDITOR, 'GET', '/site-editor/e/2027/api/ping'],
      [EDITOR, 'GET', '/site-editor/e/2027/api/pages'],
      [EDITOR, 'GET', '/site-editor/e/2027/api/deleted-pages'],
      [EDITOR, 'POST', '/site-editor/e/2027/api/pages/top/draft'],
      [EDITOR, 'POST', '/site-editor/e/2027/api/media'],
      [EDITOR, 'GET', '/site-editor/e/2027/api/pages/top/versions/3'],
      [PUBLISHER, 'POST', '/site-editor/e/2027/api/pages/top/publish'],
      [ADMIN, 'GET', '/site-editor/e/next-site/api/plugins'],
    ] as const) {
      expect((await call(who, method, url, method === 'POST' ? '{"revision":1}' : undefined)).status, url).toBe(200);
    }
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /e/2027/editor/posts.html',
      'GET /e/2027/editor/index.html',
      'GET /e/2027/editor/editor.mjs',
      'GET /e/2027/source/theme.json',
      'GET /e/2027/media/0123456789abcdef.webp',
      'GET /e/2027/api/ping',
      'GET /e/2027/api/pages',
      'GET /e/2027/api/deleted-pages',
      'POST /e/2027/api/pages/top/draft',
      'POST /e/2027/api/media',
      'GET /e/2027/api/pages/top/versions/3',
      'POST /e/2027/api/pages/top/publish',
      'GET /e/next-site/api/plugins',
    ]);
    expect(seen.every(signedRight)).toBe(true);
    expect(seen.map((s) => s.headers['x-svc-actor'])).toEqual([...Array(11).fill(EDITOR), PUBLISHER, ADMIN]);
    // A signature for the live site's path does not fit an edition's (the editor's server would refuse it).
    const moved = { ...seen[6]!, url: '/api/pages' };
    expect(signedRight(moved)).toBe(false);
  });

  it('need the same rights as the live site: publishing, the plugins, being a member, being signed in', async () => {
    const publish = await call(EDITOR, 'POST', '/site-editor/e/2027/api/pages/top/publish', '{"revision":1}');
    expect(publish.status).toBe(403);
    expect(publish.json.message).toContain('公開する権限がありません');
    expect((await call(EDITOR, 'POST', '/site-editor/e/2027/api/pages/top/undo-publish', '{}')).status).toBe(403);
    expect((await call(PUBLISHER, 'GET', '/site-editor/e/2027/api/plugins')).json.message).toContain('権限管理者だけ');
    expect((await call(OUTSIDER, 'GET', '/site-editor/e/2027/api/pages')).json).toMatchObject({ wge: 1, ok: false, reason: 'forbidden' });
    expect((await call(null, 'GET', '/site-editor/e/2027/api/pages')).json).toMatchObject({ wge: 1, ok: false, reason: 'unauthenticated' });
    expect(seen).toHaveLength(0);
  });

  it("let through only an edition's own shapes", async () => {
    for (const [method, url] of [
      ['GET', '/site-editor/e/Bad/api/ping'],
      ['GET', '/site-editor/e/-x/api/ping'],
      ['GET', '/site-editor/e//api/ping'],
      ['GET', '/site-editor/e/2027_x/api/ping'],
      ['GET', `/site-editor/e/a${'b'.repeat(64)}/api/ping`],
      ['GET', '/site-editor/e/%32027/api/ping'],
      ['GET', '/site-editor/e/2027/e/2028/api/ping'],
      ['GET', '/site-editor/e/2027/../api/ping'],
      ['GET', '/site-editor/e/2027/api/ping?x=1'],
      ['GET', '/site-editor/e/2027/api/editions'],
      ['GET', '/site-editor/e/2027/server/Api.php'],
      ['GET', '/site-editor/e/api/ping'],
      ['POST', '/site-editor/e/2027/api/pages'],
      ['GET', '/site-editor/2027/api/ping'],
    ] as const) {
      expect((await call(ADMIN, method, url, method === 'POST' ? '{}' : undefined)).status, `${method} ${url}`).toBe(404);
    }
    expect(seen).toHaveLength(0);
    // The longest id there may be (64 characters) goes on.
    expect((await call(ADMIN, 'GET', `/site-editor/e/a${'b'.repeat(63)}/api/ping`)).status).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("send an edition's own first address to its editor's list", async () => {
    for (const url of ['/site-editor/e/2027', '/site-editor/e/2027/']) {
      const res = await call(EDITOR, 'GET', url);
      expect(res.status, url).toBe(302);
      expect(res.location).toBe('/site-editor/e/2027/editor/posts.html');
    }
    expect(seen).toHaveLength(0);
  });

  it("pass on the editor's own screen of the years' sites (年のサイト, 2026-12-07) as its other files, and its ways to access administrators only", async () => {
    // The tab's way in opens it under the chosen edition; the screen asks the server's root for the editions.
    for (const url of [
      '/site-editor/e/2026/editor/editions.html',
      '/site-editor/e/2026/editor/editions.mjs',
      '/site-editor/e/2026/editor/editions-core.mjs',
      '/site-editor/editor/editions.html',
      '/site-editor/api/editions',
      '/site-editor/api/editions/2026/settings',
    ]) {
      expect((await call(ADMIN, 'GET', url)).status, url).toBe(200);
    }
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      'GET /e/2026/editor/editions.html',
      'GET /e/2026/editor/editions.mjs',
      'GET /e/2026/editor/editions-core.mjs',
      'GET /editor/editions.html',
      'GET /api/editions',
      'GET /api/editions/2026/settings',
    ]);
    expect(seen.every(signedRight)).toBe(true);
    // A writer who is not one gets the files (as the editor's design.html), but not the ways of managing.
    seen = [];
    expect((await call(EDITOR, 'GET', '/site-editor/e/2026/editor/editions.html')).status).toBe(200);
    const settings = await call(EDITOR, 'GET', '/site-editor/api/editions/2026/settings');
    expect(settings.status).toBe(403);
    expect(settings.json.message).toContain('権限管理者だけ');
    expect(seen.map((s) => s.url)).toEqual(['/e/2026/editor/editions.html']);
  });

  it("pass on the editor's own pages of an edition's theme and data types (WebGenEngine de0d431, editions.md §8.5) as its other files, and their ways to access administrators only", async () => {
    // Opened from a row of 年のサイト, beside it (the folder of the edition chosen on the tab) with #e=<id>, which the
    // browser keeps to itself: every file they load, and the renderer and the names of the theme from ../source/.
    const PAGES = ['theme.html', 'theme.mjs', 'theme-core.mjs', 'types.html', 'types.mjs', 'types-core.mjs', 'edition-page.mjs', 'admin-dom.mjs', 'edition-core.mjs', 'editions-core.mjs', 'media-core.mjs', 'posts-core.mjs', 'editor.css'];
    const SOURCE = ['js/render.mjs', 'js/sanitize-html.mjs', 'schema.json'];
    const files = [...PAGES.map((f) => `/e/2026/editor/${f}`), ...SOURCE.map((f) => `/e/2026/source/${f}`), '/editor/theme.html', '/editor/types.html', '/source/js/render.mjs'];
    for (const f of files) expect((await call(ADMIN, 'GET', `/site-editor${f}`)).status, f).toBe(200);
    // What the pages ask: the list (which edition, and whether a write is still running), the edition's theme or types
    // at the server's root (a dry run of the types as they are typed), and the edition's own languages and pages.
    const ways = [
      ['GET', '/api/editions'],
      ['GET', '/api/editions/2027/theme'],
      ['POST', '/api/editions/2027/theme'],
      ['GET', '/api/editions/2027/types'],
      ['POST', '/api/editions/2027/types'],
      ['GET', '/e/2027/api/ping'],
      ['GET', '/e/2027/api/pages'],
    ] as const;
    for (const [method, url] of ways) expect((await call(ADMIN, method, `/site-editor${url}`, method === 'POST' ? '{"dryRun":true}' : undefined)).status, `${method} ${url}`).toBe(200);
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([...files.map((f) => `GET ${f}`), ...ways.map(([m, u]) => `${m} ${u}`)]);
    expect(seen.every(signedRight)).toBe(true);
    expect(seen.filter((s) => s.method === 'POST').map((s) => s.body.toString('utf8'))).toEqual(['{"dryRun":true}', '{"dryRun":true}']);
    // A writer who is not one gets the files and the edition's own lists (as the editor's design.html and
    // editions.html), but neither the theme nor the data types: nothing of those reaches the editor's server.
    seen = [];
    expect((await call(EDITOR, 'GET', '/site-editor/e/2026/editor/types.html')).status).toBe(200);
    expect((await call(EDITOR, 'GET', '/site-editor/e/2027/api/ping')).status).toBe(200);
    for (const [method, url] of [
      ['GET', '/site-editor/api/editions/2027/theme'],
      ['POST', '/site-editor/api/editions/2027/theme'],
      ['GET', '/site-editor/api/editions/2027/types'],
      ['POST', '/site-editor/api/editions/2027/types'],
    ] as const) {
      const res = await call(EDITOR, method, url, method === 'POST' ? '{}' : undefined);
      expect(res.status, `${method} ${url}`).toBe(403);
      expect(res.json.message).toContain('権限管理者だけ');
    }
    expect(seen.map((s) => s.url)).toEqual(['/e/2026/editor/types.html', '/e/2027/api/ping']);
    // The theme and the data types are the server's, never an edition's (as the pages ask them).
    seen = [];
    for (const url of ['/site-editor/e/2027/api/editions/2027/theme', '/site-editor/e/2027/api/editions/2027/types']) expect((await call(ADMIN, 'GET', url)).status, url).toBe(404);
    expect(seen).toHaveLength(0);
  });

  it("pass the editor's server's refusal of a past edition's change as it is", async () => {
    answer = [409, '{"wge":1,"ok":false,"reason":"edition-past","message":"過去のサイトは直せません。"}'];
    expect((await call(EDITOR, 'POST', '/site-editor/e/2026/api/pages/top/draft', '{}')).json).toEqual({ wge: 1, ok: false, reason: 'edition-past', message: '過去のサイトは直せません。' });
  });
});

describe('the list of editions (GET /site-editor/api/editions)', () => {
  it("passes on for a person who may write, to the editor's server's own path, signed", async () => {
    answer = [200, '{"ok":true,"editions":[{"id":"2026","label":"合成 2026","state":"live","url":"https://site.example.invalid/"}]}'];
    const res = await call(EDITOR, 'GET', '/site-editor/api/editions');
    expect(res.status).toBe(200);
    expect(res.json.editions[0]).toMatchObject({ id: '2026', state: 'live' });
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual(['GET /api/editions']);
    expect(signedRight(seen[0]!)).toBe(true);
  });

  it('passes on the 404 of a server that keeps none, and refuses everyone else before anything goes on', async () => {
    answer = [404, '{"ok":false,"reason":"not-found"}'];
    expect((await call(EDITOR, 'GET', '/site-editor/api/editions')).status).toBe(404);
    seen = [];
    expect((await call(OUTSIDER, 'GET', '/site-editor/api/editions')).status).toBe(403);
    expect((await call(null, 'GET', '/site-editor/api/editions')).status).toBe(401);
    // Making one is POST /site-editor/api/editions (for access administrators, site-editor-manage.test.ts); an
    // edition's own address under it without a way is not a path.
    expect((await call(ADMIN, 'POST', '/site-editor/api/editions/2027', '{}')).status).toBe(404);
    expect(seen).toHaveLength(0);
  });
});
