import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { FULL_USER_ID } from '../../src/server/demo-extras/context.js';
import { DEMO_SITE_URL } from '../../src/server/demo-extras/site-editor.js';
import { SESSION_COOKIE } from '../../src/server/http/app.js';
import { composeServer, type ServerRuntime } from '../../src/server/runtime.js';
import { SITE_EDITOR_ACCESS_FILE } from '../../src/server/site-editor/access.js';
import { siteEditionsOf, sitePageRows, type SiteEditorMetaResponse, type SiteEditorPage, type SiteEditorSitePage } from '../../src/shared/site-editor.js';
import { ADMIN, EDITOR_A, EDITOR_C, NOACCESS_D, TEST_HOST, VIEWER_B } from '../helpers.js';

// デモの追加層：Webサイトのタブ（2026-12-16、demo-extras/site-editor.ts）。SMM_DEMO_DATA=full の demo では、
// 中継（site-editor/routes.ts）の fetch の差し替え口に、このプロセスの中だけで答える模擬の上流を渡す。
// 本当の組み立て（composeServer）で、外へは通信しないこと（グローバルの fetch を潰して見張る）を確かめる。

let dir: string;
let outbound: MockInstance<typeof fetch>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iyakusai-demo-site-'));
  // 外へ出たら、その場で失敗する（配線を間違えても通信はしない）。
  outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('外へは通信しない'));
});
afterEach(() => {
  outbound.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const start = (data: 'full' | 'basic') => composeServer(loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DATA_FILE: join(dir, 'state.json') }, { demoData: data }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(runtime: ServerRuntime, userId: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<{ status: number; type: string; text: string; json: any }> {
  const res = await runtime.app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      cookie: `${SESSION_COOKIE}=${userId}`,
      ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'content-type': 'application/json', 'x-wge-request': '1', 'x-smm-csrf': '1' } : {}),
    },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // HTML
  }
  return { status: res.statusCode, type: String(res.headers['content-type'] ?? ''), text: res.body, json };
}

const meta = async (runtime: ServerRuntime, userId: string) => (await call(runtime, userId, 'GET', '/api/site-editor/meta')).json as SiteEditorMetaResponse;
const lists = async (runtime: ServerRuntime, userId: string, base = '/site-editor') => {
  const res = await call(runtime, userId, 'GET', `${base}/api/pages`);
  expect(res.status, res.text).toBe(200);
  return res.json as { ok: boolean; pages: SiteEditorPage[]; sitePages: SiteEditorSitePage[] };
};

describe('the demo with its full data: the Webサイト tab on a stand-in', () => {
  let runtime: ServerRuntime;
  beforeEach(async () => {
    runtime = await start('full');
  }, 30_000);
  afterEach(async () => {
    await runtime.app.close();
    expect(outbound).not.toHaveBeenCalled();
  });

  it('lets u-full edit, publish and manage, says it is a stand-in, and lists the years\' sites', async () => {
    expect(await meta(runtime, FULL_USER_ID)).toEqual({
      enabled: true,
      canEdit: true,
      canPublish: true,
      canAdminister: true,
      editorUrl: '/site-editor/editor/posts.html',
      siteUrl: DEMO_SITE_URL,
      mock: true,
    });
    expect(new URL(DEMO_SITE_URL).hostname.endsWith('.invalid')).toBe(true);

    const res = await call(runtime, FULL_USER_ID, 'GET', '/site-editor/api/editions');
    expect(res.status).toBe(200);
    // The managing part opens the editor's screen only with `switching` there (siteEditionsManageable).
    expect(typeof res.json.switching).toBe('boolean');
    const editions = siteEditionsOf(res.json);
    expect(editions.map((e) => e.state)).toEqual(['live', 'preparing', 'past']);
    for (const e of editions) expect(new URL(e.url!).hostname.endsWith('.invalid')).toBe(true);

    // Who may write and publish: the access administrators' screen reads it.
    expect((await call(runtime, FULL_USER_ID, 'GET', '/api/site-editor/access')).status).toBe(200);
  });

  it('lists posts, the site\'s pages and their English versions, the same with and without the live year\'s /e/<id>', async () => {
    const live = siteEditionsOf((await call(runtime, FULL_USER_ID, 'GET', '/site-editor/api/editions')).json).find((e) => e.state === 'live')!;
    const root = await lists(runtime, FULL_USER_ID);
    expect(root.pages.length).toBeGreaterThanOrEqual(8);
    expect(root.pages.length).toBeLessThanOrEqual(12);
    expect(root.pages.some((p) => p.published) && root.pages.some((p) => !p.published)).toBe(true);
    const japanese = root.sitePages.filter((p) => p.lang === 'ja');
    expect(japanese.length).toBeGreaterThanOrEqual(5);
    expect(root.sitePages.length).toBeLessThanOrEqual(8);
    expect(root.sitePages[0]!.path).toBe('index.html');
    const rows = sitePageRows(root.sitePages);
    expect(rows.flatMap((r) => r.translations).map((t) => t.lang)).toContain('en');
    expect(root.sitePages.some((p) => p.stale === true)).toBe(true);
    // The dates are relative to the start: the newest post is within days of today.
    const newest = root.pages.map((p) => p.date).filter((d): d is string => !!d).sort().at(-1)!;
    expect(Math.abs(Date.parse(newest) - Date.now())).toBeLessThan(10 * 86_400_000);

    expect(await lists(runtime, FULL_USER_ID, `/site-editor/e/${live.id}`)).toEqual(root);
    const deleted = await call(runtime, FULL_USER_ID, 'GET', `/site-editor/e/${live.id}/api/deleted-pages`);
    expect(deleted.json.pages).toHaveLength(1);

    // Next year's site and a past one have lists of their own.
    for (const e of siteEditionsOf((await call(runtime, FULL_USER_ID, 'GET', '/site-editor/api/editions')).json).filter((x) => x.state !== 'live')) {
      const other = await lists(runtime, FULL_USER_ID, `/site-editor/e/${e.id}`);
      expect(other.sitePages.length).toBeGreaterThan(0);
      expect(other).not.toEqual(root);
    }
  });

  it('deletes a draft and restores it (through either path of the live year), and refuses a published post', async () => {
    const live = siteEditionsOf((await call(runtime, FULL_USER_ID, 'GET', '/site-editor/api/editions')).json).find((e) => e.state === 'live')!;
    const before = await lists(runtime, FULL_USER_ID);
    const draft = before.pages.find((p) => !p.published && p.title)!;
    const published = before.pages.find((p) => p.published)!;

    const del = await call(runtime, FULL_USER_ID, 'POST', `/site-editor/e/${live.id}/api/pages/${draft.id}/delete`, {});
    expect(del.status, del.text).toBe(200);
    expect(del.json.ok).toBe(true);
    expect((await lists(runtime, FULL_USER_ID)).pages.map((p) => p.id)).not.toContain(draft.id);
    const trash = (await call(runtime, FULL_USER_ID, 'GET', '/site-editor/api/deleted-pages')).json.pages as Array<{ id: string }>;
    expect(trash.map((p) => p.id)).toContain(draft.id);
    expect((await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${draft.id}/delete`, {})).json.reason).toBe('deleted');

    const back = await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${draft.id}/restore`, {});
    expect(back.json).toMatchObject({ ok: true, published: null });
    expect((await lists(runtime, FULL_USER_ID)).pages.find((p) => p.id === draft.id)).toMatchObject({ published: false });
    expect((await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${draft.id}/restore`, {})).json.reason).toBe('not-deleted');

    const refused = await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${published.id}/delete`, {});
    expect(refused.status).toBe(409);
    expect(refused.json.reason).toBe('published');
  });

  it('publishes a draft, then takes it back from the live version as the tab does, and keeps a past year read-only', async () => {
    const before = await lists(runtime, FULL_USER_ID);
    const draft = before.pages.find((p) => !p.published)!;
    const pub = await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${draft.id}/publish`, {});
    expect(pub.status, pub.text).toBe(200);
    expect((await lists(runtime, FULL_USER_ID)).pages.find((p) => p.id === draft.id)!.published).toBe(true);

    const versions = (await call(runtime, FULL_USER_ID, 'GET', `/site-editor/api/pages/${draft.id}/versions`)).json.versions as Array<{ id: number; live: boolean }>;
    const liveVersion = versions.find((v) => v.live)!;
    expect(versions.filter((v) => v.live)).toHaveLength(1);
    expect((await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${draft.id}/undo-publish`, { versionId: liveVersion.id + 1000, unpublish: true })).json.reason).toBe('not-live');
    const undo = await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${draft.id}/undo-publish`, { versionId: liveVersion.id, unpublish: true });
    expect(undo.json).toMatchObject({ ok: true, published: null });
    expect((await lists(runtime, FULL_USER_ID)).pages.find((p) => p.id === draft.id)!.published).toBe(false);
    expect((await call(runtime, FULL_USER_ID, 'POST', `/site-editor/api/pages/${draft.id}/undo-publish`, { unpublish: true })).json.reason).toBe('not-published');

    // Publishing a page again makes its translation older than it.
    const access = (await lists(runtime, FULL_USER_ID)).sitePages.find((p) => p.id === 'en-top')!;
    expect(access.stale).toBe(false);
    expect((await call(runtime, FULL_USER_ID, 'POST', '/site-editor/api/pages/top/publish', {})).status).toBe(200);
    expect((await lists(runtime, FULL_USER_ID)).sitePages.find((p) => p.id === 'en-top')!.stale).toBe(true);

    const past = siteEditionsOf((await call(runtime, FULL_USER_ID, 'GET', '/site-editor/api/editions')).json).find((e) => e.state === 'past')!;
    const old = (await lists(runtime, FULL_USER_ID, `/site-editor/e/${past.id}`)).pages[0]!;
    const refused = await call(runtime, FULL_USER_ID, 'POST', `/site-editor/e/${past.id}/api/pages/${old.id}/undo-publish`, { unpublish: true });
    expect(refused.status).toBe(409);
    expect(refused.json.reason).toBe('read-only');
  });

  it('answers the editor\'s paths with a short page, and refuses the editor\'s own work as a demo', async () => {
    const next = siteEditionsOf((await call(runtime, FULL_USER_ID, 'GET', '/site-editor/api/editions')).json).find((e) => e.state === 'preparing')!;
    for (const url of ['/site-editor/editor/posts.html', '/site-editor/editor/index.html', `/site-editor/e/${next.id}/editor/editions.html`]) {
      const res = await call(runtime, FULL_USER_ID, 'GET', url);
      expect(res.status, url).toBe(200);
      expect(res.type).toContain('text/html');
      expect(res.text).toContain('デモでは Webサイトの編集画面（WebGenEngine）は開けません');
      expect(res.text).not.toContain('<script');
    }
    const save = await call(runtime, FULL_USER_ID, 'POST', '/site-editor/api/pages/top/draft', { doc: {} });
    expect(save.status).toBe(409);
    expect(save.json).toMatchObject({ wge: 1, ok: false, reason: 'demo' });
    const manage = await call(runtime, FULL_USER_ID, 'POST', '/site-editor/api/editions', { id: '2099' });
    expect(manage.json.reason).toBe('demo');
  });

  it('splits the other personas by the synthetic setting, and an access administrator\'s choice is kept beside the data', async () => {
    expect(await meta(runtime, EDITOR_A)).toMatchObject({ enabled: true, canEdit: true, canPublish: true, canAdminister: false, mock: true });
    expect(await meta(runtime, EDITOR_C)).toMatchObject({ enabled: true, canEdit: true, canPublish: false, canAdminister: false });
    expect(await meta(runtime, VIEWER_B)).toMatchObject({ enabled: true, canEdit: false, canPublish: false, editorUrl: null });
    expect(await meta(runtime, NOACCESS_D)).toMatchObject({ canEdit: false });
    // The demo administrator manages access, as any access administrator may also write and publish.
    expect(await meta(runtime, ADMIN)).toMatchObject({ canEdit: true, canPublish: true, canAdminister: true });

    const draft = (await lists(runtime, EDITOR_C)).pages.find((p) => !p.published)!;
    expect((await call(runtime, EDITOR_C, 'POST', `/site-editor/api/pages/${draft.id}/publish`, {})).status).toBe(403);
    expect((await call(runtime, EDITOR_C, 'GET', '/api/site-editor/access')).status).toBe(403);
    expect((await call(runtime, EDITOR_C, 'GET', '/site-editor/api/editions')).status).toBe(200);
    expect((await call(runtime, EDITOR_A, 'POST', `/site-editor/api/pages/${draft.id}/publish`, {})).status).toBe(200);
    expect((await call(runtime, EDITOR_A, 'POST', '/site-editor/api/editions', { id: '2099' })).status).toBe(403);
    expect((await call(runtime, VIEWER_B, 'GET', '/site-editor/api/pages')).status).toBe(403);

    const access = (await call(runtime, FULL_USER_ID, 'GET', '/api/site-editor/access')).json;
    const saved = await call(runtime, FULL_USER_ID, 'PUT', '/api/site-editor/access', {
      editors: { ...access.access.editors, userIds: [...access.access.editors.userIds, VIEWER_B] },
      publishers: access.access.publishers,
      expectedVersion: access.access.version,
    });
    expect(saved.status, saved.text).toBe(200);
    expect(existsSync(join(dir, SITE_EDITOR_ACCESS_FILE))).toBe(true);
    expect(await meta(runtime, VIEWER_B)).toMatchObject({ canEdit: true, canPublish: false });
  });
});

describe('the demo with SMM_DEMO_DATA=basic', () => {
  it('keeps the Webサイト off, as before', async () => {
    const runtime = await start('basic');
    try {
      const m = await meta(runtime, ADMIN);
      expect(m).toEqual({ enabled: false, canEdit: false, canPublish: false, canAdminister: false, editorUrl: null, siteUrl: null });
      const res = await call(runtime, ADMIN, 'GET', '/site-editor/api/editions');
      expect(res.json?.editions).toBeUndefined();
      expect(existsSync(join(dir, SITE_EDITOR_ACCESS_FILE))).toBe(false);
    } finally {
      await runtime.app.close();
    }
    expect(outbound).not.toHaveBeenCalled();
  }, 30_000);
});
