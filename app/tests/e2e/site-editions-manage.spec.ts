import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 年のサイトの管理 on the Webサイト tab, for access administrators (2026-12-05; since 2026-12-07 the way in to the editor's
// own screen 「年のサイト」, where the years' sites are made, set up, switched and taken off, and — since WebGenEngine
// de0d431 — each one's theme, data types and fonts are opened from its row). The tab has no screen of its own for them.
// The app's answers and the editor's server behind it are a stand-in (page.route) that keeps its own state in the
// shapes of the agreement (来年のWebサイト「システム内で完結」v1 §3). Every name, address and ID is synthetic.

interface Edition {
  id: string;
  label: string;
  state: 'live' | 'preparing' | 'past';
  url: string | null;
}
interface Sent {
  method: string;
  path: string;
}

function world(o: { none?: boolean } = {}) {
  return {
    none: o.none ?? false,
    editions: (o.none ? [] : [
      { id: '2025', label: '合成 2025 年のサイト', state: 'past', url: 'https://site.example.invalid/2025/' },
      { id: '2026', label: '合成 2026 年のサイト', state: 'live', url: 'https://site.example.invalid/' },
      { id: '2027', label: '合成 2027 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2027/' },
    ]) as Edition[],
    // An editor's server before the ways of managing (WebGenEngine 8043c0d): its list says no `switching`.
    old: false,
    // Every request about the years' sites (the list, and the ways of managing them, which the tab no longer asks).
    sent: [] as Sent[],
  };
}
type World = ReturnType<typeof world>;

async function open(page: Page, w: World, o: { admin?: boolean } = {}) {
  const admin = o.admin ?? true;
  await page.route(/\/(api|site-editor)\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path.startsWith('/site-editor/api/editions')) w.sent.push({ method, path });
    const key = `${method} ${path}`;
    switch (key) {
      case 'GET /api/session':
        return respond({
          demoAuthentication: false,
          authMode: 'discord',
          user: { id: 'iy-000002', displayName: '合成 太郎', roleLabel: '総務部', canManageAccess: admin },
          account: { initialLoginId: 'iy-000002', studentId: '21000002', departments: ['総務部'], signIn: { previousLoginAt: null, failedSince: 0 } },
          degraded: false,
          passwordPolicy: { minLength: 12, maxLength: 128 },
          sessionDays: 14,
        });
      case 'GET /api/site-editor/meta':
        return respond({ enabled: true, canEdit: true, canPublish: admin, canAdminister: admin, editorUrl: '/site-editor/editor/posts.html', siteUrl: 'https://site.example.invalid/' });
      case 'GET /api/site-editor/access':
        return respond({
          access: { editors: { everyone: true, departments: [], userIds: [] }, publishers: { departments: [], userIds: [] }, version: 0, updatedAt: null, updatedByName: null },
          choices: { departments: ['総務部'], people: [{ id: 'iy-000002', name: '合成 太郎', departments: ['総務部'] }] },
        });
      case 'GET /site-editor/api/editions':
        if (w.none) return respond({ wge: 1, ok: false, reason: 'not-found' }, 404);
        return respond(w.old ? { ok: true, editions: w.editions } : { ok: true, editions: w.editions, switching: false, lastSwitch: null });
      default: {
        // The lists of the tab (each edition's pages and deleted posts).
        if (/^GET \/site-editor(\/e\/[a-z0-9-]+)?\/api\/pages$/.test(key)) return respond({ wge: 1, ok: true, pages: [], sitePages: [] });
        if (/^GET \/site-editor(\/e\/[a-z0-9-]+)?\/api\/deleted-pages$/.test(key)) return respond({ wge: 1, ok: true, pages: [] });
        return respond({ error: 'not_found' }, 404);
      }
    }
  });
  await page.goto('/#/site');
  await expect(page.getByTestId('site-panel')).toBeVisible();
}

const sentTo = (w: World, method: string, path: string) => w.sent.filter((s) => s.method === method && s.path === path);
/** What was asked about the years' sites besides their list: nothing, from the tab. */
const besidesTheList = (w: World) => w.sent.filter((s) => !(s.method === 'GET' && s.path === '/site-editor/api/editions'));
/** Coming back to the app's browser tab from another one (the editor's). */
const comeBack = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('an access administrator gets one way in to the editor\'s screen of the years\' sites, where their theme, data types and fonts are opened too', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const w = world();
  await open(page, w);
  const manage = page.getByTestId('site-manage');
  await expect(manage.getByRole('heading', { name: '年のサイトの管理' })).toBeVisible();
  await expect(page.getByTestId('site-manage-hint')).toHaveText(
    '年のサイトを作る・設定を直す・入れ替える・入れ替えを取り消す・外すは、Webサイトの編集サーバーの画面「年のサイト」で行います。テーマ・データの型・書体も、その画面で年のサイトごとの行から開きます。ここは権限管理者だけに出ています。',
  );
  // The way in: the editor's screen of the edition chosen on the tab (the live one first), in a tab of its own.
  const way = page.getByTestId('site-manage-open');
  await expect(way).toHaveText('年のサイトの画面を開く');
  await expect(way).toHaveAccessibleName('年のサイトの画面を開く（別のタブで開く）');
  await expect(way).toHaveAttribute('href', '/site-editor/e/2026/editor/editions.html');
  await expect(way).toHaveAttribute('target', '_blank');
  await expect(way).toHaveAttribute('rel', 'noopener');
  // It is the only thing to press here: no row a site, no theme, data types or fonts of the tab's own.
  await expect(manage.getByRole('link')).toHaveCount(1);
  await expect(manage.getByRole('button')).toHaveCount(0);
  await expect(manage.getByRole('textbox')).toHaveCount(0);
  for (const id of ['site-manage-list', 'site-manage-edition', 'site-manage-theme', 'site-manage-types', 'site-manage-design', 'site-manage-panel-theme', 'site-manage-panel-types']) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }
  await manage.screenshot({ path: '.tmp/site-editions-entry.png' });
  // Another site chosen on the tab: the screen opens on it (a past one too: its editor is served, read only).
  await page.getByTestId('site-edition-2027').click();
  await expect(way).toHaveAttribute('href', '/site-editor/e/2027/editor/editions.html');
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  await page.getByTestId('site-edition-2025').click();
  await expect(way).toHaveAttribute('href', '/site-editor/e/2025/editor/editions.html');
  // Nothing about a site's theme or data types (nor anything else of managing them) is asked by the tab.
  expect(besidesTheList(w)).toEqual([]);
});

test('coming back from the editor\'s screen reads the years\' sites again: one made there can be chosen, one taken off is gone', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-manage-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/editions.html');
  // Made and taken off on the editor's screen, in its own tab.
  w.editions = [...w.editions.filter((e) => e.id !== '2027'), { id: '2028', label: '合成 2028 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2028/' }];
  const reads = sentTo(w, 'GET', '/site-editor/api/editions').length;
  await comeBack(page);
  await expect(page.getByTestId('site-edition-2028')).toBeVisible();
  expect(sentTo(w, 'GET', '/site-editor/api/editions').length).toBe(reads + 1);
  await expect(page.getByTestId('site-edition-2027')).toHaveCount(0);
  // The one chosen is gone: the tab and the way in are on the live one again.
  await expect(page.getByTestId('site-edition-2026')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-manage-open')).toHaveAttribute('href', '/site-editor/e/2026/editor/editions.html');
  await page.getByTestId('site-edition-2028').click();
  await expect(page.getByTestId('site-manage-open')).toHaveAttribute('href', '/site-editor/e/2028/editor/editions.html');
  expect(besidesTheList(w)).toEqual([]);
});

test('an editor’s server before the ways of managing: no way in, only why; the years’ sites are chosen and written as before', async ({ page }) => {
  const w = world();
  w.old = true;
  await open(page, w);
  await expect(page.getByTestId('site-manage-old')).toHaveText(
    'Webサイトの編集サーバーの版が古いため、年のサイトの画面（作る・入れ替え・テーマ・データの型など）を使えません。システム課に知らせてください。年のサイトを選んで書くことは、今までどおりできます。',
  );
  await expect(page.getByTestId('site-manage-open')).toHaveCount(0);
  await expect(page.getByTestId('site-manage-hint')).toHaveCount(0);
  await expect(page.getByTestId('site-editions')).toBeVisible();
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  expect(besidesTheList(w)).toEqual([]);
});

test('an editor’s server that keeps no years’ sites yet: who makes the first one is said, and nothing to open', async ({ page }) => {
  const w = world({ none: true });
  await open(page, w);
  await expect(page.getByTestId('site-manage-none')).toHaveText('まだ年ごとのサイトはありません。最初の年のサイトは、システム課がサーバーで作成します（画面からは作成できません）。');
  await expect(page.getByTestId('site-manage-open')).toHaveCount(0);
  await expect(page.getByTestId('site-manage-hint')).toHaveCount(0);
  await expect(page.getByTestId('site-editions')).toHaveCount(0);
});

test('a writer who is not an access administrator does not see the years’ sites, nor is anything about them asked', async ({ page }) => {
  const w = world();
  await open(page, w, { admin: false });
  await expect(page.getByTestId('site-editions')).toBeVisible();
  await expect(page.getByTestId('site-manage')).toHaveCount(0);
  expect(besidesTheList(w)).toEqual([]);
});

test('on a phone, the way in fits the width and is large enough to press', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const w = world();
  await open(page, w);
  const way = page.getByTestId('site-manage-open');
  await expect(way).toBeVisible();
  expect(await noSideScroll(page)).toBeLessThanOrEqual(0);
  const box = await way.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(44);
  expect(box!.x + box!.width).toBeLessThanOrEqual(375);
  await page.getByTestId('site-manage').screenshot({ path: '.tmp/site-editions-entry-375.png' });
});
