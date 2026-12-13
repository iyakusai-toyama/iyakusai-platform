import type { Page } from '@playwright/test';
import type { SiteEditorAccessResponse, SiteEditorDeletedPage, SiteEditorEditionsResponse, SiteEditorMetaResponse, SiteEditorPagesResponse } from '../../src/shared/site-editor.js';
import type { OidcLauncher, OidcLaunchersResponse } from '../../src/shared/oidc.js';
import { expect, openTab, test } from './fixtures.js';

// The Webサイト tab (2026-11-23; before, a part of the settings). The server is a stand-in (page.route): the Discord
// login's answers, the editor's meta, its list of posts and, for an access administrator, who may write and publish.
// Every name and ID is synthetic.

const POSTS: SiteEditorPagesResponse = {
  ok: true,
  pages: [
    { id: '20261101-a1b2', title: '合成の古い記事', date: '2026-11-01', published: true, savedAt: 1_793_500_000_000 },
    { id: '20261120-c3d4', title: '合成の新しい記事', date: '2026-11-20', published: false, savedAt: 1_795_000_000_000 },
    { id: '20261110-e5f6', title: 'とても長い題名の合成の記事'.repeat(6), date: '2026-11-10', published: true, savedAt: 1_794_000_000_000 },
  ],
};

// A site with a blog (2026-12-03): its own pages apart from the posts, two of them translated, one behind its original.
const SITE: SiteEditorPagesResponse = {
  ...POSTS,
  sitePages: [
    { id: 'top', title: '合成のトップ', date: null, published: true, savedAt: 1, path: 'index.html', livePath: 'index.html', lang: 'ja' },
    { id: 'access', title: '合成のアクセス', date: null, published: true, savedAt: 1, path: 'access.html', livePath: 'access.html', lang: 'ja' },
    { id: 'en-access', title: 'Synthetic access', date: null, published: true, savedAt: 1, path: 'en/access.html', livePath: 'en/access.html', lang: 'en', of: 'access', stale: true },
    { id: 'en-top', title: 'Synthetic top', date: null, published: true, savedAt: 1, path: 'en/index.html', livePath: 'en/index.html', lang: 'en', of: 'top', stale: false },
    { id: 'events', title: '合成の企画', date: null, published: false, savedAt: 1, path: 'events.html', livePath: null, lang: 'ja' },
  ],
};

// The site's editions (2026-12-04, WebGenEngine's editions.md): this year's live, next year's being prepared, and a
// past one; each edition's own lists under /site-editor/e/<id>/.
const EDITIONS: SiteEditorEditionsResponse = {
  ok: true,
  editions: [
    { id: '2025', label: '合成 2025 年のサイト', state: 'past', url: 'https://site.example.invalid/2025/' },
    { id: '2026', label: '合成 2026 年のサイト', state: 'live', url: 'https://site.example.invalid/' },
    { id: '2027', label: '合成 2027 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2027/' },
  ],
};
const NEXT_YEAR: SiteEditorPagesResponse = {
  ok: true,
  pages: [{ id: '20270101-a1b2', title: '合成の見本の記事', date: '2027-01-01', published: false, savedAt: 1 }],
  sitePages: [{ id: 'top', title: '合成の来年のトップ', date: null, published: true, savedAt: 1, path: 'index.html', livePath: 'index.html', lang: 'ja' }],
};
const PAST_YEAR: SiteEditorPagesResponse = {
  ok: true,
  pages: [{ id: '20251001-c3d4', title: '合成の過去の下書き', date: '2025-10-01', published: false, savedAt: 1 }],
  sitePages: [{ id: 'top', title: '合成の過去のトップ', date: null, published: true, savedAt: 1, path: 'index.html', livePath: 'index.html', lang: 'ja' }],
};

async function open(
  page: Page,
  o: { canEdit?: boolean; admin?: boolean; enabled?: boolean; pages?: SiteEditorPagesResponse | 'down'; hash?: string; editions?: SiteEditorEditionsResponse | 'down'; scoped?: { posts: boolean; pages: boolean }; launchers?: OidcLauncher[] | (() => OidcLauncher[] | 'down'); noEditor?: boolean; metaDown?: boolean | (() => boolean) } = {},
) {
  const calls: string[] = [];
  // Deleting and restoring change these, as the editor's server does: only a post that is not published is deleted.
  const posts = o.pages === 'down' ? null : structuredClone(o.pages ?? POSTS);
  const deleted: SiteEditorDeletedPage[] = [];
  await page.route(/\/(api|site-editor)\//, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
    calls.push(`${request.method()} ${path}`);
    const admin = o.admin ?? false;
    // An edition's own lists (2026-12-04): this year's are the live site's below; next year's and a past one's here.
    const edition = /^GET \/site-editor\/e\/([a-z0-9-]+)\/api\/(pages|deleted-pages)$/.exec(`${request.method()} ${path}`);
    if (edition && o.editions) {
      const [, id, list] = edition;
      if (list === 'deleted-pages') return respond({ wge: 1, ok: true, pages: id === '2026' ? deleted : [] });
      return respond(id === '2027' ? NEXT_YEAR : id === '2025' ? PAST_YEAR : posts);
    }
    if (`${request.method()} ${path}` === 'GET /site-editor/api/editions' && o.editions) {
      return o.editions === 'down' ? respond({ wge: 1, ok: false, reason: 'unavailable', message: 'Webサイトの編集サーバーにつながりません。' }, 502) : respond(o.editions);
    }
    const change = /^POST \/site-editor(?:\/e\/2026)?\/api\/pages\/([a-z0-9-]+)\/(delete|restore)$/.exec(`${request.method()} ${path}`);
    if (change && posts) {
      const [, id, action] = change;
      if (request.headers()['x-wge-request'] !== '1') return respond({ wge: 1, ok: false, reason: 'forbidden' }, 403);
      if (action === 'delete') {
        const post = posts.pages.find((p) => p.id === id);
        if (!post) return respond({ wge: 1, ok: false, reason: 'deleted' }, 404);
        if (post.published) return respond({ wge: 1, ok: false, reason: 'published' }, 409);
        posts.pages = posts.pages.filter((p) => p !== post);
        deleted.unshift({ id: post.id, title: post.title ?? '', date: post.date, deletedAt: Date.parse('2026-11-24T03:00:00Z') });
        return respond({ wge: 1, ok: true, deletedAt: Date.parse('2026-11-24T03:00:00Z') });
      }
      const back = deleted.find((p) => p.id === id);
      if (!back) return respond({ wge: 1, ok: false, reason: 'not-deleted' }, 409);
      deleted.splice(deleted.indexOf(back), 1);
      posts.pages.push({ id: back.id, title: back.title, date: back.date, published: false, savedAt: 1_795_000_000_000 });
      return respond({ wge: 1, ok: true, draft: { revision: 0 }, published: null });
    }
    switch (`${request.method()} ${path}`) {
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
      // The sites to open with the app's sign-in (2026-12-13).
      case 'GET /api/oidc/launchers': {
        // A list, or one read at each request (the tests change it meanwhile); 'down': the read fails.
        const now = typeof o.launchers === 'function' ? o.launchers() : o.launchers;
        if (now === 'down') return respond({ error: 'unavailable', message: '合成の失敗' }, 503);
        return now ? respond({ launchers: now } satisfies OidcLaunchersResponse) : respond({ error: 'not_found' }, 404);
      }
      case 'GET /api/site-editor/meta': {
        // A server without this year's editor (404).
        if (o.noEditor) return respond({ error: 'not_found' }, 404);
        // This year's editor cannot be asked now (another failure than 404).
        if (typeof o.metaDown === 'function' ? o.metaDown() : o.metaDown) return respond({ error: 'unavailable', message: '合成の失敗です。' }, 503);
        const canEdit = o.canEdit ?? true;
        return respond({
          enabled: o.enabled ?? true,
          canEdit: canEdit || admin,
          canPublish: admin,
          canAdminister: admin,
          editorUrl: canEdit || admin ? '/site-editor/editor/posts.html' : null,
          siteUrl: canEdit || admin ? 'https://blog.example.invalid/blog/' : null,
          // The editing split by kind of thing (2026-11-30): what this person writes.
          ...(o.scoped ? { canEditPosts: o.scoped.posts, canEditPages: o.scoped.pages } : {}),
        } satisfies SiteEditorMetaResponse);
      }
      case 'GET /site-editor/api/pages':
        return posts === null ? respond({ wge: 1, ok: false, reason: 'unavailable', message: 'Webサイトの編集サーバーにつながりません。' }, 502) : respond(posts);
      case 'GET /site-editor/api/deleted-pages':
        return respond({ wge: 1, ok: true, pages: deleted });
      case 'GET /api/site-editor/access':
        return respond({
          access: { editors: { everyone: true, departments: [], userIds: [] }, publishers: { departments: [], userIds: [] }, version: 0, updatedAt: null, updatedByName: null },
          choices: { departments: ['総務部', '役員会'], people: [{ id: 'iy-000002', name: '合成 太郎', departments: ['総務部'] }] },
        } satisfies SiteEditorAccessResponse);
      default:
        return respond({ error: 'not_found' }, 404);
    }
  });
  await page.goto(o.hash ?? '/#/site');
  return { calls };
}

test('a writer opens the tab, sees the posts newest first with their state, and each opens in the editor', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page);
  // A tab after 掲示板 (2026-12-05), marked while the site is shown.
  const tab = page.getByTestId('nav-site');
  await expect(tab).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('.global-nav li:has([data-testid="nav-board"]) + li a')).toHaveAttribute('data-testid', 'nav-site');
  await expect(tab).toBeVisible();
  const rows = page.getByTestId('site-post');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('合成の新しい記事');
  await expect(rows.nth(0)).toContainText('2026/11/20');
  await expect(rows.nth(0)).toContainText('下書き');
  await expect(rows.nth(2)).toContainText('合成の古い記事');
  await expect(rows.nth(2)).toContainText('公開中');
  await expect(page.getByRole('heading', { name: /記事/ })).toContainText('3 件・公開中 2 件');
  await expect(rows.nth(0).getByRole('link')).toHaveAttribute('href', '/site-editor/editor/index.html#p=20261120-c3d4');
  await expect(rows.nth(0).getByRole('link')).toHaveAttribute('target', '_blank');
  await expect(page.getByTestId('site-new')).toHaveAttribute('href', '/site-editor/editor/posts.html');
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://blog.example.invalid/blog/');
  await expect(page.getByText('書いた記事は、公開できる人か権限管理者が公開します。')).toBeVisible();
  // A writer chooses nobody: the access list is never asked for.
  await expect(page.getByTestId('site-access')).toHaveCount(0);
  expect(calls).not.toContain('GET /api/site-editor/access');

  // Coming back from the editor's browser tab reads the list again.
  const before = calls.filter((c) => c === 'GET /site-editor/api/pages').length;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => calls.filter((c) => c === 'GET /site-editor/api/pages').length).toBeGreaterThan(before);

  // The settings no longer list it.
  await page.getByTestId('nav-settings').click();
  await expect(page.getByRole('navigation', { name: '設定の項目' }).getByRole('link', { name: 'Webサイト' })).toHaveCount(0);
  await openTab(page, 'site');
  await expect(page).toHaveURL(/#\/site$/);
  await expect(rows).toHaveCount(3);
});

test('a writer deletes a draft without a question, undoes it, and restores another from the deleted posts', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page);
  const rows = page.getByTestId('site-post');
  await expect(rows).toHaveCount(3);
  // Only the draft can be deleted: a published post is taken back in the editor first.
  await expect(page.getByTestId('site-post-delete')).toHaveCount(1);
  await expect(page.getByTestId('site-trash')).toHaveCount(0);

  await page.getByRole('button', { name: '「合成の新しい記事」を削除' }).click();
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId('site-notice')).toContainText('「合成の新しい記事」を削除しました。');
  await expect(page.getByRole('heading', { name: /記事/ }).first()).toContainText('2 件・公開中 2 件');
  const trash = page.getByTestId('site-trash');
  await expect(trash).toContainText('削除した記事（1 件）');
  expect(calls).toContain('POST /site-editor/api/pages/20261120-c3d4/delete');

  // 元に戻す next to the message brings it back as a draft, and the deleted posts close up.
  await page.getByTestId('site-undo').click();
  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId('site-notice')).toContainText('元に戻しました');
  await expect(trash).toHaveCount(0);

  // Deleted again, it is restored from the deleted posts too.
  await page.getByRole('button', { name: '「合成の新しい記事」を削除' }).click();
  await expect(rows).toHaveCount(2);
  await trash.locator('summary').click();
  await expect(page.getByTestId('site-trash-post')).toContainText('2026/11/24 に削除');
  await page.getByRole('button', { name: '「合成の新しい記事」を元に戻す' }).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('下書き');
  expect(calls.filter((c) => c.endsWith('/restore'))).toHaveLength(2);
});

test('a post published meanwhile is not deleted, and the message says why', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: { ok: true, pages: [{ id: '20261120-c3d4', title: '合成の新しい記事', date: '2026-11-20', published: false, savedAt: 1 }] } });
  // Someone published it after the list was read: the editor's server refuses, and the site stays as it is.
  await page.route('**/site-editor/api/pages/20261120-c3d4/delete', (route) => route.fulfill({ status: 409, json: { wge: 1, ok: false, reason: 'published' } }));
  await page.getByTestId('site-post-delete').click();
  await expect(page.getByTestId('site-notice')).toContainText('公開中のため削除できません。公開できる人か権限管理者に、非公開に戻すよう依頼してください。');
  await expect(page.getByTestId('site-undo')).toHaveCount(0);
});

test('a person who may publish makes a published post a draft after a question in its row', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const sent: unknown[] = [];
  await open(page, { admin: true });
  await page.route('**/site-editor/api/pages/20261101-a1b2/versions', (route) =>
    route.fulfill({ json: { wge: 1, ok: true, versions: [{ id: 3, kind: 'publish', at: 2, revision: 1, live: true }, { id: 1, kind: 'publish', at: 1, revision: 0, live: false }] } }),
  );
  await page.route('**/site-editor/api/pages/20261101-a1b2/undo-publish', async (route) => {
    sent.push(route.request().postDataJSON());
    await route.fulfill({ json: { wge: 1, ok: true, draft: { revision: 1 }, published: null } });
  });
  const rows = page.getByTestId('site-post');
  await expect(rows).toHaveCount(3);
  // Only the published posts have it; the draft has 削除 instead.
  await expect(page.getByTestId('site-post-unpublish')).toHaveCount(2);
  const button = page.getByRole('button', { name: '「合成の古い記事」を非公開に戻す' });

  // The question comes in the row; やめる sends nothing.
  await button.click();
  const confirm = page.getByTestId('site-unpublish-confirm');
  await expect(confirm).toContainText('「合成の古い記事」を非公開に戻しますか？');
  await expect(rows.filter({ hasText: '合成の古い記事' }).getByTestId('site-unpublish-confirm')).toHaveCount(1);
  await page.getByTestId('site-unpublish-no').click();
  await expect(confirm).toHaveCount(0);
  expect(sent).toHaveLength(0);

  // Yes: the live version is taken off with "unpublish", not back to the version before.
  await button.click();
  await page.getByTestId('site-unpublish-yes').click();
  await expect(page.getByTestId('site-notice')).toContainText('「合成の古い記事」を非公開に戻しました。');
  await expect(confirm).toHaveCount(0);
  // The id 3 comes from the versions read just before: the live one, not the first publish.
  expect(sent).toEqual([{ versionId: 3, unpublish: true }]);
});

test('an editor server that ignores "unpublish" is reported, not taken for a draft', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { admin: true });
  await page.route('**/site-editor/api/pages/20261101-a1b2/versions', (route) => route.fulfill({ json: { wge: 1, ok: true, versions: [{ id: 3, kind: 'publish', at: 2, revision: 1, live: true }] } }));
  await page.route('**/site-editor/api/pages/20261101-a1b2/undo-publish', (route) => route.fulfill({ json: { wge: 1, ok: true, published: { id: 1 } } }));
  await page.getByRole('button', { name: '「合成の古い記事」を非公開に戻す' }).click();
  await page.getByTestId('site-unpublish-yes').click();
  await expect(page.getByTestId('site-notice')).toContainText('まだ公開中です');
});

test('a writer who may not publish sees no 非公開に戻す, and the hint says who can', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByTestId('site-post-unpublish')).toHaveCount(0);
  await expect(page.getByText('公開中の記事を非公開に戻せるのは、公開できる人と権限管理者です。')).toBeVisible();
});

test('an access administrator chooses who may write and publish under the posts', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { admin: true });
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByText('あなたは公開も、非公開に戻すこともできます。')).toBeVisible();
  const access = page.getByTestId('site-access');
  await expect(access).toBeVisible();
  await expect(access.getByRole('heading', { name: '編集できる人・公開できる人' })).toHaveText('編集できる人・公開できる人');
  // Without editions, nothing about the years (2026-12-04).
  await expect(page.getByTestId('site-access-common')).toHaveCount(0);
  await expect(access.getByLabel('役員会')).toBeVisible();
});

test('its first address under the settings opens the tab', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { hash: '/#/settings/site' });
  await expect(page).toHaveURL(/#\/site$/);
  await expect(page.getByTestId('nav-site')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('site-post')).toHaveCount(3);
});

test('no posts yet says how to begin', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: { ok: true, pages: [] } });
  await expect(page.getByText('まだ記事はありません。')).toBeVisible();
  await expect(page.getByTestId('site-new')).toBeVisible();
});

test('the editor server down says so next to the list, with a way to try again', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: 'down' });
  await expect(page.getByRole('alert')).toContainText('Webサイトの編集サーバーにつながりません。');
  await expect(page.getByRole('button', { name: '再読み込み' })).toBeVisible();
  // The way to write stays.
  await expect(page.getByTestId('site-new')).toBeVisible();
});

test('a member who may not write has no tab, and the address explains why it is empty', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page, { canEdit: false });
  await expect(page.getByTestId('nav-settings')).toBeVisible();
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
  await expect(page.getByTestId('site-absent')).toContainText('Webサイトを編集する権限がありません');
  expect(calls).not.toContain('GET /site-editor/api/pages');
  // Nor from another screen: seen from 公式LINE, there is no link to the site either.
  await page.getByTestId('nav-line').click();
  await expect(page).toHaveURL(/#\/line$/);
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the tab is brought into view, a long title wraps, and nothing scrolls sideways`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await open(page);
    await expect(page.getByTestId('site-post')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // The site is shown, and the row of tabs (which scrolls sideways on a phone, 2026-12-05) has brought its tab into
    // view.
    await expect(page.getByTestId('nav-site')).toHaveAttribute('aria-current', 'page');
    await expect(page.getByTestId('nav-site')).toBeInViewport({ ratio: 1 });
    expect((await page.getByTestId('site-new').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    // Deleting a draft and opening the deleted posts keep the buttons in reach and nothing sideways.
    expect((await page.getByTestId('site-post-delete').boundingBox())!.height).toBeGreaterThanOrEqual(36);
    await page.getByTestId('site-post-delete').click();
    await page.getByTestId('site-trash').locator('summary').click();
    const restore = await page.getByTestId('site-trash-restore').boundingBox();
    expect(restore!.x + restore!.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('the site\'s own pages come first, each and its translations open in the editor, and the rest is the editor\'s list', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page, { pages: SITE });
  await expect(page.getByRole('heading', { level: 2 })).toHaveText('Webサイト');
  const pages = page.getByTestId('site-page');
  await expect(pages).toHaveCount(3);
  await expect(page.getByRole('heading', { name: /サイトのページ/ })).toContainText('5 件・公開中 4 件');
  await expect(pages.nth(0)).toContainText('合成のトップ');
  await expect(pages.nth(0)).toContainText('index.html');
  await expect(pages.nth(0)).toContainText('公開中');
  await expect(pages.nth(0).getByRole('link', { name: '合成のトップ', exact: true })).toHaveAttribute('href', '/site-editor/editor/index.html#p=top');
  await expect(pages.nth(0).getByRole('link', { name: '合成のトップ', exact: true })).toHaveAttribute('target', '_blank');
  await expect(pages.nth(0).getByTestId('site-page-translation')).toHaveText('英語版');
  await expect(pages.nth(0).getByTestId('site-page-translation')).toHaveAttribute('href', '/site-editor/editor/index.html#p=en-top');
  await expect(pages.nth(1).getByRole('link', { name: '「合成のアクセス」の英語版を開く（元のページより古い）' })).toHaveAttribute('href', '/site-editor/editor/index.html#p=en-access');
  await expect(pages.nth(2)).toContainText('合成の企画');
  await expect(pages.nth(2)).toContainText('下書き');
  await expect(pages.nth(2).getByTestId('site-page-translation')).toHaveCount(0);
  // Nothing on a site's page row changes the site: no delete, no taking it off.
  await expect(pages.getByRole('button')).toHaveCount(0);
  // Above the posts, which are listed as before.
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  expect((await page.getByTestId('site-pages').boundingBox())!.y).toBeLessThan((await page.getByTestId('site-post').first().boundingBox())!.y);
  // The editor's own list for the header, the footer and the rest; 新しい記事を書く stays the main button.
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/editor/posts.html');
  await expect(page.getByTestId('site-open')).toHaveClass(/secondary/);
  await expect(page.getByTestId('site-new')).not.toHaveClass(/secondary/);
  await expect(page.getByTestId('site-pages')).toContainText('ヘッダー・フッターと一覧の項目（協賛など）、新しいページは「2026 年版のエディタを開く」から編集します。');
  // One request lists both.
  expect(calls.filter((c) => c === 'GET /site-editor/api/pages')).toHaveLength(1);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect.poll(() => calls.filter((c) => c === 'GET /site-editor/api/pages').length).toBe(2);
});

test('a blog alone lists no pages of its own', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByTestId('site-pages')).toHaveCount(0);
  await expect(page.getByTestId('site-open')).toBeVisible();
});

test('a site with no pages yet says where to make one', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: { ...POSTS, sitePages: [] } });
  await expect(page.getByTestId('site-pages')).toContainText('まだページはありません。');
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the site's pages and their translations fit`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await open(page, { pages: SITE });
    await expect(page.getByTestId('site-page')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const link of await page.getByTestId('site-page-translation').all()) {
      const box = (await link.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(width);
      expect(box.height).toBeGreaterThanOrEqual(36);
    }
    expect((await page.getByTestId('site-open').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });
}

test('without editions the tab is as before: the live site\'s paths, no choice of site (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page);
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  // Asked once; the 404 of a server that keeps none leaves the tab as it was.
  expect(calls.filter((c) => c === 'GET /site-editor/api/editions')).toHaveLength(1);
  await expect(page.getByTestId('site-editions')).toHaveCount(0);
  await expect(page.getByTestId('site-edition-note')).toHaveCount(0);
  await expect(page.getByTestId('site-new')).toHaveAttribute('href', '/site-editor/editor/posts.html');
  await expect(page.getByTestId('site-post').first().getByRole('link')).toHaveAttribute('href', /^\/site-editor\/editor\/index\.html#p=/);
  expect(calls.some((c) => c.includes('/site-editor/e/'))).toBe(false);
});

test('with editions a writer chooses next year\'s site, sees its own lists, and opens its editor and its place to try (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // A new browser context: nothing chosen before.
  const { calls } = await open(page, { pages: SITE, editions: EDITIONS });
  // The live one first and chosen; its paths are its own (/e/2026), its address the site's.
  const choice = page.getByTestId('site-editions');
  await expect(choice.getByRole('button')).toHaveText(['合成 2026 年のサイト（公開中）', '合成 2027 年のサイト（準備中）', '合成 2025 年のサイト（過去）']);
  await expect(page.getByTestId('site-edition-2026')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByTestId('site-new')).toHaveAttribute('href', '/site-editor/e/2026/editor/posts.html');
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://site.example.invalid/');
  await expect(page.getByTestId('site-page').first().getByRole('link', { name: '合成のトップ', exact: true })).toHaveAttribute('href', '/site-editor/e/2026/editor/index.html#p=top');
  await expect(page.getByTestId('site-page-translation').first()).toHaveAttribute('href', '/site-editor/e/2026/editor/index.html#p=en-top');
  expect(calls).toContain('GET /site-editor/e/2026/api/pages');
  expect(calls).not.toContain('GET /site-editor/api/pages');

  // Next year's: its own pages and posts, its place to try, the editor (no 新しい記事を書く: the blog runs on).
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-edition-note')).toContainText('準備中です');
  await expect(page.getByTestId('site-edition-note')).toContainText('URL を知っている人は閲覧できます');
  // One word about posts: they are written on the live site (nothing about writing them in the editor here).
  await expect(page.getByTestId('site-preparing-hint')).toHaveText('ページはエディタ（別のタブ）で編集します。「公開」を押すまで試しの場所には出ません。記事は「合成 2026 年のサイト」（公開中のサイト）で書きます。');
  await expect(page.getByTestId('site-panel')).not.toContainText('「公開」を押すまでサイトには出ません');
  await expect(page.getByTestId('site-panel')).not.toContainText('読む人に届ける記事');
  await expect(page.getByTestId('site-page')).toHaveCount(1);
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveText('合成の来年のトップ');
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveAttribute('href', '/site-editor/e/2027/editor/index.html#p=top');
  await expect(page.getByTestId('site-post')).toHaveCount(1);
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  await expect(page.getByTestId('site-open')).toHaveClass(/^button$/);
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://preview.example.invalid/2027/');
  // With a year's site chosen, the button names that site (2026-12-13), not 2026's.
  await expect(page.getByTestId('site-view')).toHaveText('合成 2027 年のサイトを見る');
  expect(calls).toContain('GET /site-editor/e/2027/api/pages');
  // Kept in this browser: opening the tab again comes back to next year's, its buttons named by it.
  await page.reload();
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-view')).toHaveText('合成 2027 年のサイトを見る');
  await expect(page.getByTestId('site-open')).toHaveText('合成 2027 年のサイトのエディタを開く');
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveText('合成の来年のトップ');
});

test('a past edition is read only: no editor to open, no delete, and says so (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2025'));
  await open(page, { pages: SITE, editions: EDITIONS, admin: true });
  await expect(page.getByTestId('site-edition-2025')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-edition-note')).toContainText('過去のサイトのため、編集できません');
  await expect(page.getByTestId('site-post')).toHaveCount(1);
  await expect(page.getByTestId('site-post-delete')).toHaveCount(0);
  await expect(page.getByTestId('site-open')).toHaveCount(0);
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  await expect(page.getByTestId('site-view')).toHaveAttribute('href', 'https://site.example.invalid/2025/');
  // Who may write and publish stays for the access administrators: one rule for every edition, said so.
  await expect(page.getByTestId('site-access').getByRole('heading', { level: 3 })).toHaveText('編集できる人・公開できる人（全部の年のサイトに共通）');
  await expect(page.getByTestId('site-access-common')).toContainText('すべての年のサイトに共通です');
});

test('an edition no longer kept falls back to the live one, and a list that cannot be read says so (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2024'));
  await open(page, { pages: SITE, editions: EDITIONS });
  await expect(page.getByTestId('site-edition-2026')).toHaveAttribute('aria-pressed', 'true');
  // Back on the live one, the buttons are named 2026 年版 again (2026-12-13).
  await expect(page.getByTestId('site-view')).toHaveText('2026 年版のサイトを見る');
  await expect(page.getByTestId('site-open')).toHaveText('2026 年版のエディタを開く');
  await expect(page.getByTestId('site-post')).toHaveCount(3);

  // The same address again (only the hash): read afresh.
  await open(page, { pages: SITE, editions: 'down' });
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('サイトの版の一覧を読み込めませんでした');
  await expect(page.getByTestId('site-post')).toHaveCount(0);
});

test('the choice of site fits a phone (2026-12-04)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await open(page, { pages: SITE, editions: EDITIONS });
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-page').getByRole('link')).toHaveText('合成の来年のトップ');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  for (const id of ['2026', '2027', '2025']) {
    const box = await page.getByTestId(`site-edition-${id}`).boundingBox();
    expect(box!.height, id).toBeGreaterThanOrEqual(44);
  }
});

test("a person who writes posts only is told once, on next year's site, that posts are written on the live site (2026-12-04)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2027'));
  await open(page, { pages: SITE, editions: EDITIONS, scoped: { posts: true, pages: false } });
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-preparing-hint')).toHaveText('記事は「合成 2026 年のサイト」（公開中のサイト）で書きます。');
  await expect(page.getByTestId('site-new')).toHaveCount(0);
  const panel = page.getByTestId('site-panel');
  await expect(panel).not.toContainText('「公開」を押すまでサイトには出ません');
  await expect(panel).not.toContainText('読む人に届ける記事');
  await expect(panel.getByText('記事は「合成 2026 年のサイト」')).toHaveCount(1);
  // The live site, the same person: writes posts there as before.
  await page.getByTestId('site-edition-2026').click();
  await expect(page.getByTestId('site-new')).toBeVisible();
  await expect(page.getByTestId('site-preparing-hint')).toHaveCount(0);
  await expect(panel).toContainText('「公開」を押すまでサイトには出ません。');
});

test("an access administrator on next year's site sees who may write and publish as common to every year (2026-12-04)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => window.localStorage.setItem('smm.site.edition', '2027'));
  await open(page, { pages: SITE, editions: EDITIONS, admin: true });
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  const access = page.getByTestId('site-access');
  await expect(access.getByRole('heading', { level: 3 })).toHaveText('編集できる人・公開できる人（全部の年のサイトに共通）');
  await expect(page.getByTestId('site-access-common')).toHaveText('ここでの設定は、すべての年のサイトに共通です。');
  await expect(access.getByLabel('役員会')).toBeVisible();
});

// The sites opened with the app's sign-in (2026-12-13): the next site's editor, for the members with its role.
const NEXT_SITE: OidcLauncher = { id: 'cms', name: '合成の次の版の編集', url: 'https://cms.example.invalid/editor/login.html#external=start' };

test('a member with a role on the next site only sees the tab with its 開く button, for a tab of its own (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const { calls } = await open(page, { canEdit: false, launchers: [NEXT_SITE] });
  await expect(page.getByTestId('nav-site')).toHaveAttribute('aria-current', 'page');
  const panel = page.getByTestId('site-launch-only');
  const button = panel.getByRole('link', { name: '合成の次の版の編集を開く' });
  await expect(button).toHaveAttribute('href', NEXT_SITE.url);
  await expect(button).toHaveAttribute('target', '_blank');
  await expect(button).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(button).toHaveClass(/^button$/);
  await expect(panel).toContainText('別のタブで開きます。');
  // Not "no permission", and this year's lists are never asked for.
  await expect(page.getByTestId('site-absent')).toHaveCount(0);
  expect(calls).not.toContain('GET /site-editor/api/pages');
  // The tab is there from another screen too.
  await page.getByTestId('nav-line').click();
  await expect(page.getByTestId('nav-site')).toBeVisible();
  // (Opening it is the browser's own: the tests make no request outside, so the address and target=_blank above stand for it.)
});

test('a server without this year\'s editor still shows the 開く button to a member with the role (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, { noEditor: true, launchers: [NEXT_SITE] });
  // A server without this year's editor (404) is not a failure to report.
  await expect(page.getByTestId('site-meta-failed')).toHaveCount(0);
  const button = page.getByTestId('site-launch');
  await expect(button).toBeVisible();
  expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375);
  await expect(page.getByTestId('nav-site')).toBeInViewport({ ratio: 1 });
});

test('a writer with a role on the next site sees its 開く button first and as the main one, this year\'s named 2026 年版 (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { launchers: [NEXT_SITE] });
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  const head = page.locator('.site-head-actions a');
  // In order: the next version's (main), then this year's site, editor and new post (all secondary).
  await expect(head).toHaveText(['合成の次の版の編集を開く', '2026 年版のサイトを見る', '2026 年版のエディタを開く', '新しい記事を作成']);
  await expect(page.getByTestId('site-launch')).toHaveClass(/^button$/);
  for (const id of ['site-view', 'site-open', 'site-new']) await expect(page.getByTestId(id)).toHaveClass(/secondary/);
  await expect(page.locator('.site-head-actions a.button:not(.secondary)')).toHaveCount(1);
  await expect(page.getByTestId('site-launch-only')).toHaveCount(0);
});

test('without a site to open, this year\'s buttons keep their order and main button, under their 2026 年版 names (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.locator('.site-head-actions a')).toHaveText(['2026 年版のサイトを見る', '2026 年版のエディタを開く', '新しい記事を作成']);
  await expect(page.getByTestId('site-new')).toHaveClass(/^button$/);
  await expect(page.getByTestId('site-open')).toHaveClass(/secondary/);
});

test('a site registered meanwhile shows on opening the tab, and on coming back to the app; a failed read keeps the button (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  let now: OidcLauncher[] | 'down' = [];
  const { calls } = await open(page, { hash: '/#/line', launchers: () => now });
  const reads = () => calls.filter((c) => c === 'GET /api/oidc/launchers').length;
  // The first read is answered before the list changes.
  await expect.poll(reads).toBe(1);
  await expect(page.getByTestId('nav-site')).toBeVisible();
  // Saved meanwhile (another tab): opening the Webサイト tab reads the list again.
  now = [NEXT_SITE];
  await page.getByTestId('nav-site').click();
  await expect(page.getByTestId('site-launch')).toHaveText('合成の次の版の編集を開く');
  expect(reads()).toBe(2);
  // Taken off meanwhile: coming back to the app reads it again, at most every 15 seconds.
  now = [];
  const before = reads();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(300);
  expect(reads()).toBe(before);
  await page.clock.fastForward(16_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('site-launch')).toHaveCount(0);
  // A read that fails keeps what was shown (no blinking tab).
  now = [NEXT_SITE];
  await page.getByTestId('nav-line').click();
  await page.getByTestId('nav-site').click();
  await expect(page.getByTestId('site-launch')).toBeVisible();
  now = 'down';
  await page.getByTestId('nav-line').click();
  const failed = page.waitForResponse((r) => r.url().endsWith('/api/oidc/launchers') && r.status() === 503);
  await page.getByTestId('nav-site').click();
  await failed;
  await page.waitForTimeout(200);
  await expect(page.getByTestId('site-launch')).toBeVisible();
});

test('for a member with only the next site\'s role, a failed read keeps the tab and the button (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let now: OidcLauncher[] | 'down' = [NEXT_SITE];
  await open(page, { canEdit: false, launchers: () => now });
  await expect(page.getByTestId('site-launch-only')).toBeVisible();
  now = 'down';
  await page.getByTestId('nav-line').click();
  const failed = page.waitForResponse((r) => r.url().endsWith('/api/oidc/launchers') && r.status() === 503);
  await page.getByTestId('nav-site').click();
  await failed;
  await page.waitForTimeout(200);
  await expect(page.getByTestId('nav-site')).toBeVisible();
  await expect(page.getByTestId('site-launch')).toBeVisible();
});

test('with two sites to open, only the first is the main button (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { launchers: [NEXT_SITE, { id: 'other', name: '合成のほかのサイト', url: 'https://other.example.invalid/' }] });
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.locator('.site-head-actions a.button:not(.secondary)')).toHaveText(['合成の次の版の編集を開く']);
  await expect(page.getByTestId('site-launch')).toHaveCount(2);
});

test('this year\'s editor that cannot be asked says so, beside the button to open, or instead of "no permission" (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { metaDown: true, launchers: [NEXT_SITE] });
  await expect(page.getByTestId('site-launch-only').getByTestId('site-meta-failed')).toContainText('2026 年版の編集サーバーの情報を読み込めませんでした。');
  await expect(page.getByTestId('site-launch')).toBeVisible();
});

test('this year\'s editor that cannot be asked says so instead of "no permission", with a way to read again (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { metaDown: true });
  await expect(page.getByTestId('site-absent').getByTestId('site-meta-failed')).toContainText('2026 年版の編集サーバーの情報を読み込めませんでした。');
  await expect(page.getByTestId('site-absent').getByRole('button', { name: '再読み込み' })).toBeVisible();
  await expect(page.getByTestId('site-absent')).not.toContainText('権限がありません');
});

test('reading this year\'s editor again after a failure keeps the button to open, then shows this year\'s part (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  let down = true;
  await open(page, { metaDown: () => down, launchers: [NEXT_SITE] });
  const failed = page.getByTestId('site-meta-failed');
  await expect(failed).toBeVisible();
  down = false;
  await failed.getByRole('button', { name: '再読み込み' }).click();
  await expect(page.getByTestId('site-post')).toHaveCount(3);
  await expect(page.getByTestId('site-meta-failed')).toHaveCount(0);
  await expect(page.locator('.site-head-actions a').first()).toHaveText('合成の次の版の編集を開く');
});

test('a member with only the next site\'s role gets the tab on coming back to the app, without a reload (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.clock.install();
  let now: OidcLauncher[] = [];
  const { calls } = await open(page, { canEdit: false, hash: '/#/line', launchers: () => now });
  await expect.poll(() => calls.filter((c) => c === 'GET /api/oidc/launchers').length).toBe(1);
  await expect(page.getByTestId('nav-line')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('nav-site')).toHaveCount(0);
  now = [NEXT_SITE];
  await page.clock.fastForward(16_000);
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('nav-site')).toBeVisible();
  await page.getByTestId('nav-site').click();
  await expect(page.getByTestId('site-launch-only').getByRole('link', { name: '合成の次の版の編集を開く' })).toBeVisible();
});

for (const width of [375, 320]) {
  test(`on a phone ${width}px wide the four buttons of the head wrap, the next version's first, and nothing scrolls sideways (2026-12-13)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 812 });
    await open(page, { launchers: [{ ...NEXT_SITE, name: '合成の長い表示名の次の版の Web サイトの編集画面' }] });
    await expect(page.getByTestId('site-post')).toHaveCount(3);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    for (const id of ['site-launch', 'site-view', 'site-open', 'site-new']) {
      const box = (await page.getByTestId(id).boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
    const first = (await page.getByTestId('site-launch').boundingBox())!;
    const second = (await page.getByTestId('site-view').boundingBox())!;
    expect(first.y).toBeLessThanOrEqual(second.y);
  });
}

test('choosing another year\'s site renames the site and editor buttons together, and the hint names the same button (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: SITE, editions: EDITIONS });
  const view = page.getByTestId('site-view');
  const editor = page.getByTestId('site-open');
  // This year's live site: the pair named 2026 年版 (the chair's names, 2026-12-13).
  await expect(page.getByTestId('site-edition-2026')).toHaveAttribute('aria-pressed', 'true');
  await expect(view).toHaveText('2026 年版のサイトを見る');
  await expect(editor).toHaveText('2026 年版のエディタを開く');
  const hint = page.getByTestId('site-pages-hint');
  await expect(hint).toHaveText('題名を押すと、そのページがエディタ（別のタブ）で開きます。翻訳は、その行の「英語版」などから開きます。ヘッダー・フッターと一覧の項目（協賛など）、新しいページは「2026 年版のエディタを開く」から編集します。');
  // Next year's: both by its name; the editor still opens that year's editor.
  await page.getByTestId('site-edition-2027').click();
  await expect(view).toHaveText('合成 2027 年のサイトを見る');
  await expect(editor).toHaveText('合成 2027 年のサイトのエディタを開く');
  await expect(editor).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  await expect(hint).toHaveText('題名を押すと、そのページがエディタ（別のタブ）で開きます。ヘッダー・フッターと一覧の項目（協賛など）、新しいページは「合成 2027 年のサイトのエディタを開く」から編集します。');
  // A past year's: its site by its name, no editor, and no sentence pointing to one.
  await page.getByTestId('site-edition-2025').click();
  await expect(view).toHaveText('合成 2025 年のサイトを見る');
  await expect(editor).toHaveCount(0);
  await expect(hint).toHaveText('題名を押すと、そのページがエディタ（別のタブ）で開きます。');
  // Back to this year's: the pair again.
  await page.getByTestId('site-edition-2026').click();
  await expect(view).toHaveText('2026 年版のサイトを見る');
  await expect(editor).toHaveText('2026 年版のエディタを開く');
});

test('a year\'s site without a name of its own is quoted in both buttons (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // The server gave no label: the ID stands for it.
  const unnamed: SiteEditorEditionsResponse = { ok: true, editions: [EDITIONS.editions[1]!, { id: '2028', label: '', state: 'preparing', url: 'https://preview.example.invalid/2028/' }] };
  await open(page, { pages: SITE, editions: unnamed });
  await page.getByTestId('site-edition-2028').click();
  await expect(page.getByTestId('site-view')).toHaveText('「2028」を見る');
  await expect(page.getByTestId('site-open')).toHaveText('「2028」のエディタを開く');
  // In the hint, the button's name is quoted with 「」, so the ID inside it takes 『』.
  await expect(page.getByTestId('site-pages-hint')).toContainText('新しいページは「『2028』のエディタを開く」から編集します。');
});

test('a live site of another year is named by its label, never 2026 年版 (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // This editor's server switched: 2027 live, 2026 past.
  const switched: SiteEditorEditionsResponse = {
    ok: true,
    editions: [
      { id: '2026', label: '合成 2026 年のサイト', state: 'past', url: 'https://site.example.invalid/2026/' },
      { id: '2027', label: '合成 2027 年のサイト', state: 'live', url: 'https://site.example.invalid/' },
    ],
  };
  await open(page, { pages: SITE, editions: switched });
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-view')).toHaveText('合成 2027 年のサイトを見る');
  await expect(page.getByTestId('site-open')).toHaveText('合成 2027 年のサイトのエディタを開く');
  await page.getByTestId('site-edition-2026').click();
  await expect(page.getByTestId('site-view')).toHaveText('合成 2026 年のサイトを見る');
});

test('a list of one live year of another year is named by it too (2026-12-13)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { pages: SITE, editions: { ok: true, editions: [{ id: '2027', label: '合成 2027 年のサイト', state: 'live', url: 'https://site.example.invalid/' }] } });
  // Its own lists (the stand-in answers 2027's with one post).
  await expect(page.getByTestId('site-post')).toHaveCount(1);
  await expect(page.getByTestId('site-editions')).toHaveCount(0);
  await expect(page.getByTestId('site-view')).toHaveText('合成 2027 年のサイトを見る');
  await expect(page.getByTestId('site-open')).toHaveText('合成 2027 年のサイトのエディタを開く');
});
