import type { Page } from '@playwright/test';
import { expect, test } from './fixtures.js';

// 年のサイトの管理 on the Webサイト tab, for access administrators (2026-12-05; since 2026-12-07 the way in to the editor's
// own screen 「年のサイト」, where the years' sites are made, set up, switched and taken off). What stays on the tab is
// each site's theme and data types. The app's answers and the editor's server behind it are a stand-in (page.route) that
// keeps its own state in the shapes of the agreement (来年のWebサイト「システム内で完結」v1 §3). Every name, address and
// ID is synthetic.

interface Edition {
  id: string;
  label: string;
  state: 'live' | 'preparing' | 'past';
  url: string | null;
}
interface Sent {
  method: string;
  path: string;
  body: unknown;
}

const DEFAULT_THEME = {
  space: { none: '0', xs: '0.25rem', sm: '0.5rem', md: '1rem', lg: '2rem', xl: '3rem', '2xl': '4rem' },
  fontSize: { sm: '0.875rem', md: '1rem', lg: '1.25rem' },
  width: { narrow: '40rem', normal: '64rem', wide: '80rem' },
  radius: '0.5rem',
  breakpoint: '40rem',
  color: { text: '#1f2328', background: '#ffffff', subtle: '#f3f4f6', primary: '#0b57d0', 'on-primary': '#ffffff', inverse: '#1f2328', 'on-inverse': '#ffffff' },
  font: { body: 'system-ui, sans-serif' },
};
const THEME_2026 = { ...DEFAULT_THEME, color: { ...DEFAULT_THEME.color, primary: '#2d7a32', border: '#d0d7de80' }, font: { body: 'system-ui, sans-serif', stylesheet: 'https://fonts.example.invalid/css2?family=Synthetic' }, decor: { header: 'sticky' } };
const TYPES_2027 = {
  version: 1,
  types: [
    {
      id: 'exhibitor',
      label: '合成の出展',
      title: 'name',
      fields: [
        { name: 'name', label: '企画名', type: 'text', required: true },
        { name: 'category', label: '区分', type: 'choice', values: ['ステージ', '屋内'], notes: { ステージ: '合成の補足' } },
      ],
      sort: ['category'],
      card: { badge: 'category' },
      table: ['name', 'category'],
    },
  ],
};

function world(o: { none?: boolean } = {}) {
  return {
    none: o.none ?? false,
    editions: (o.none ? [] : [
      { id: '2025', label: '合成 2025 年のサイト', state: 'past', url: 'https://site.example.invalid/2025/' },
      { id: '2026', label: '合成 2026 年のサイト', state: 'live', url: 'https://site.example.invalid/' },
      { id: '2027', label: '合成 2027 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2027/' },
    ]) as Edition[],
    themes: { '2026': { theme: THEME_2026 as object | null, hash: 'theme-1' }, '2027': { theme: null as object | null, hash: null as string | null } } as Record<string, { theme: object | null; hash: string | null }>,
    types: { '2027': { types: TYPES_2027 as object | null, hash: 'types-1' } } as Record<string, { types: object | null; hash: string | null }>,
    // An editor's server before the ways of managing (WebGenEngine 8043c0d): its list says no `switching`.
    old: false,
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
    const body: Record<string, unknown> = method === 'POST' ? (JSON.parse(request.postData() || '{}') as Record<string, unknown>) : {};
    if (path.startsWith('/site-editor/api/editions')) {
      w.sent.push({ method, path, body });
      // The editor's server refuses a change without the editor's header (and the app makes that a 502).
      if (method === 'POST' && request.headers()['x-wge-request'] !== '1') return respond({ wge: 1, ok: false, reason: 'unavailable' }, 502);
    }
    const key = `${method} ${path}`;
    const own = /^(GET|POST) \/site-editor\/api\/editions\/([a-z0-9-]+)\/(theme|types)$/.exec(key);
    if (own) {
      const [, , id, way] = own as unknown as [string, string, string, string];
      if (!w.editions.some((x) => x.id === id)) return respond({ wge: 1, ok: false, reason: 'edition-unknown' }, 404);
      if (way === 'theme') {
        const t = w.themes[id] ?? { theme: null, hash: null };
        if (method === 'GET') return respond({ wge: 1, ok: true, theme: t.theme, hash: t.hash, default: DEFAULT_THEME });
        if (body.expectedHash !== t.hash) return respond({ wge: 1, ok: false, reason: 'theme-changed' }, 409);
        w.themes[id] = { theme: body.theme as object | null, hash: body.theme ? `theme-${w.sent.length}` : null };
        return respond({ wge: 1, ok: true, theme: w.themes[id]!.theme, hash: w.themes[id]!.hash, rewrote: 16 });
      }
      const t = w.types[id] ?? { types: null, hash: null };
      if (method === 'GET') return respond({ wge: 1, ok: true, types: t.types, hash: t.hash, pluginTypes: [{ id: 'filterx', label: '合成の絞り込み', plugin: 'collection-filter' }] });
      if (body.expectedHash !== t.hash) return respond({ wge: 1, ok: false, reason: 'types-changed' }, 409);
      const affected = [{ type: 'exhibitor', label: '合成の出展', reason: 'invalid', items: 2, ids: ['data-exhibitor-a', 'data-exhibitor-b'] }];
      if (body.dryRun === true) return respond({ wge: 1, ok: true, affected });
      w.types[id] = { types: body.types as object | null, hash: `types-${w.sent.length}` };
      return respond({ wge: 1, ok: true, types: w.types[id]!.types, hash: w.types[id]!.hash, rewrote: 3, affected });
    }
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
const row = (page: Page, id: string) => page.locator(`[data-testid="site-manage-edition"][data-edition="${id}"]`);
/** Coming back to the app's browser tab from another one (the editor's). */
const comeBack = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));

test('an access administrator gets the way in to the editor\'s screen of the years\' sites, and each site\'s theme and data types', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const w = world();
  await open(page, w);
  const manage = page.getByTestId('site-manage');
  await expect(manage.getByRole('heading', { name: '年のサイトの管理' })).toBeVisible();
  await expect(manage).toContainText('年のサイトを作る・設定を直す・入れ替える・入れ替えを取り消す・外すは、Webサイトの編集サーバーの画面「年のサイト」で行います。');
  // The way in: the editor's screen of the edition chosen on the tab (the live one first), in a tab of its own.
  const way = page.getByTestId('site-manage-open');
  await expect(way).toHaveText('年のサイトの画面を開く');
  await expect(way).toHaveAttribute('href', '/site-editor/e/2026/editor/editions.html');
  await expect(way).toHaveAttribute('target', '_blank');
  await expect(way).toHaveAttribute('rel', 'noopener');
  // A row a site, its name tag and state, and only what stays here: the theme, the data types and the fonts.
  expect(await page.getByTestId('site-manage-edition').evaluateAll((els) => els.map((e) => e.getAttribute('data-edition')))).toEqual(['2026', '2027', '2025']);
  await expect(row(page, '2027')).toContainText('合成 2027 年のサイト');
  await expect(row(page, '2027')).toContainText('準備中');
  await expect(row(page, '2027').getByRole('button')).toHaveText(['テーマ', 'データの型']);
  await expect(row(page, '2027').getByTestId('site-manage-design')).toHaveAttribute('href', '/site-editor/e/2027/editor/design.html');
  await expect(row(page, '2025').getByTestId('site-manage-design')).toHaveCount(0);
  // What moved to the editor's screen is not here, nor asked for.
  for (const id of ['site-manage-create', 'site-manage-settings', 'site-manage-switch', 'site-manage-remove', 'site-manage-undo', 'site-last-switch']) await expect(page.getByTestId(id)).toHaveCount(0);
  await manage.screenshot({ path: '.tmp/site-editions-entry.png' });
  // Another site chosen on the tab: the screen opens on it.
  await page.getByTestId('site-edition-2027').click();
  await expect(way).toHaveAttribute('href', '/site-editor/e/2027/editor/editions.html');
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  expect(w.sent.filter((s) => s.path !== '/site-editor/api/editions')).toEqual([]);
});

test('coming back from the editor\'s screen reads the years\' sites again: one made there can be chosen, and one taken off takes its open panel away', async ({ page }) => {
  const w = world();
  await open(page, w);
  await row(page, '2027').getByTestId('site-manage-types').click();
  await expect(page.getByTestId('site-manage-panel-types')).toBeVisible();
  // A change not saved yet in the panel of the site about to be taken off.
  await page.getByTestId('site-type-label').fill('合成の出展 改');
  // Made and taken off on the editor's screen, in its own tab.
  w.editions = [...w.editions.filter((e) => e.id !== '2027'), { id: '2028', label: '合成 2028 年のサイト', state: 'preparing', url: 'https://preview.example.invalid/2028/' }];
  const reads = sentTo(w, 'GET', '/site-editor/api/editions').length;
  await comeBack(page);
  await expect(page.getByTestId('site-edition-2028')).toBeVisible();
  expect(sentTo(w, 'GET', '/site-editor/api/editions').length).toBe(reads + 1);
  await expect(row(page, '2027')).toHaveCount(0);
  await expect(page.getByTestId('site-manage-panel-types')).toHaveCount(0);
  // Nothing is asked of a panel that is gone (no unsaved changes kept for it): the fixture fails on any dialog, and one
  // dismissed would leave the panel closed.
  await row(page, '2028').getByTestId('site-manage-theme').click();
  await expect(page.getByTestId('site-manage-panel-theme')).toBeVisible();
  await page.getByTestId('site-edition-2028').click();
  await expect(page.getByTestId('site-manage-open')).toHaveAttribute('href', '/site-editor/e/2028/editor/editions.html');
});

// A change not saved, then to another tab (the fonts', the editor's) and back: the list is read again, the change stays.
test('coming back from another tab keeps a colour being changed in the theme', async ({ page }) => {
  const w = world();
  await open(page, w);
  const reads = () => sentTo(w, 'GET', '/site-editor/api/editions').length;
  await row(page, '2026').getByTestId('site-manage-theme').click();
  const primary = page.locator('[data-testid="site-theme-field"][data-key="color.primary"] input:not([type="color"])');
  await primary.fill('#a1b2c3');
  const before = reads();
  await comeBack(page);
  await expect.poll(reads).toBe(before + 1);
  await expect(primary).toHaveValue('#a1b2c3');
  await expect(page.getByTestId('site-theme-save')).toBeEnabled();
  expect(sentTo(w, 'GET', '/site-editor/api/editions/2026/theme')).toHaveLength(1);
});

test('coming back from another tab keeps a name being changed in the data types', async ({ page }) => {
  const w = world();
  await open(page, w);
  const reads = () => sentTo(w, 'GET', '/site-editor/api/editions').length;
  await row(page, '2027').getByTestId('site-manage-types').click();
  await page.getByTestId('site-type-label').fill('合成の出展 改');
  const before = reads();
  await comeBack(page);
  await expect.poll(reads).toBe(before + 1);
  await expect(page.getByTestId('site-type-label')).toHaveValue('合成の出展 改');
  await expect(page.getByTestId('site-types-save')).toBeEnabled();
  expect(sentTo(w, 'GET', '/site-editor/api/editions/2027/types')).toHaveLength(1);
});

test('an editor’s server before the ways of managing: no way in, no theme or data types, only why; the years’ sites are chosen and written as before', async ({ page }) => {
  const w = world();
  w.old = true;
  await open(page, w);
  await expect(page.getByTestId('site-manage-old')).toContainText('編集サーバーの版が古いため、年のサイトの管理（年のサイトの画面・テーマ・データの型）を使えません');
  for (const id of ['site-manage-open', 'site-manage-edition', 'site-manage-theme', 'site-manage-types']) await expect(page.getByTestId(id)).toHaveCount(0);
  await expect(page.getByTestId('site-editions')).toBeVisible();
  await page.getByTestId('site-edition-2027').click();
  await expect(page.getByTestId('site-edition-2027')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('site-open')).toHaveAttribute('href', '/site-editor/e/2027/editor/posts.html');
  expect(w.sent.filter((x) => x.path !== '/site-editor/api/editions')).toEqual([]);
});

test('an editor’s server that keeps no years’ sites yet: who makes the first one is said, and nothing to open', async ({ page }) => {
  const w = world({ none: true });
  await open(page, w);
  await expect(page.getByTestId('site-manage-none')).toHaveText('まだ年ごとのサイトはありません。最初の年のサイトは、システム課がサーバーで作ります（画面からは作れません）。');
  await expect(page.getByTestId('site-manage-open')).toHaveCount(0);
  await expect(page.getByTestId('site-manage-edition')).toHaveCount(0);
  await expect(page.getByTestId('site-editions')).toHaveCount(0);
});

test('a writer who is not an access administrator does not see the years’ sites, nor is anything about them asked', async ({ page }) => {
  const w = world();
  await open(page, w, { admin: false });
  await expect(page.getByTestId('site-editions')).toBeVisible();
  await expect(page.getByTestId('site-manage')).toHaveCount(0);
  expect(w.sent.filter((s) => s.path !== '/site-editor/api/editions')).toEqual([]);
});

test('the theme of the live site: a colour changed, asked first, saved with the fonts as they were', async ({ page }) => {
  const w = world();
  await open(page, w);
  await row(page, '2026').getByTestId('site-manage-theme').click();
  const primary = page.locator('[data-testid="site-theme-field"][data-key="color.primary"]');
  await expect(primary.locator('input:not([type="color"])')).toHaveValue('#2d7a32');
  await primary.locator('input:not([type="color"])').fill('blue');
  await expect(primary).toContainText('#rrggbb の形');
  await expect(page.getByTestId('site-theme-save')).toBeDisabled();
  await primary.locator('input:not([type="color"])').fill('#a1b2c3');
  // An optional one left empty: taken out.
  await page.locator('[data-testid="site-theme-field"][data-key="decor.header"] select').selectOption('');
  await page.getByTestId('site-theme-save').click();
  await expect(page.getByTestId('site-theme-confirm')).toContainText('公開中のすべてのページが書き直されます');
  expect(sentTo(w, 'POST', '/site-editor/api/editions/2026/theme')).toHaveLength(0);
  await page.getByTestId('site-manage-panel-theme').screenshot({ path: '.tmp/site-editions-theme.png' });
  await page.getByTestId('site-theme-confirm-yes').click();
  await expect(page.getByTestId('site-theme-result')).toContainText('テーマを保存しました。公開したページ 16 件を書き直しました。');
  const sent = sentTo(w, 'POST', '/site-editor/api/editions/2026/theme')[0]!.body as { theme: typeof THEME_2026; expectedHash: string };
  expect(sent.expectedHash).toBe('theme-1');
  const withoutDecor: Record<string, unknown> = { ...THEME_2026, color: { ...THEME_2026.color, primary: '#a1b2c3' } };
  delete withoutDecor.decor;
  expect(sent.theme).toEqual(withoutDecor);
});

test('the data types: a field added, what would leave the pages shown first, then saved whole', async ({ page }) => {
  const w = world();
  await open(page, w);
  await row(page, '2027').getByTestId('site-manage-types').click();
  await expect(page.getByTestId('site-types-plugins')).toContainText('合成の絞り込み（filterx）');
  await expect(page.getByTestId('site-type-label')).toHaveValue('合成の出展');
  await page.getByTestId('site-field-add').click();
  const added = page.getByTestId('site-type-field').last();
  // Its id typed letter by letter, through the id of a field there already ("name"): the row stays, with the focus,
  // and the other field keeps its id.
  await added.getByTestId('site-field-name').fill('');
  await added.getByTestId('site-field-name').pressSequentially('name_x');
  await expect(added.getByTestId('site-field-name')).toBeFocused();
  await expect(added.getByTestId('site-field-name')).toHaveValue('name_x');
  await expect(page.getByTestId('site-type-field').first()).toContainText('name');
  await expect(page.getByTestId('site-type-field').first().getByTestId('site-field-name')).toHaveCount(0);
  await added.getByTestId('site-field-name').fill('stage');
  await added.getByTestId('site-field-label').fill('ステージ名');
  await added.getByTestId('site-field-kind').selectOption('choice');
  await expect(page.getByTestId('site-manage-panel-types')).toContainText('選択肢を 1〜50 個入れてください');
  await expect(page.getByTestId('site-types-save')).toBeDisabled();
  await added.getByTestId('site-field-values').fill('野外\n体育館\n');
  await page.getByTestId('site-types-save').click();
  await expect(page.getByTestId('site-types-confirm')).toContainText('「合成の出展」の 2 件が新しい項目に合わなくなります。公開中のものはページに出たままですが、直すまで保存も公開もし直せません。');
  const dry = sentTo(w, 'POST', '/site-editor/api/editions/2027/types');
  expect(dry).toHaveLength(1);
  expect((dry[0]!.body as { dryRun: boolean }).dryRun).toBe(true);
  await page.getByTestId('site-manage-panel-types').screenshot({ path: '.tmp/site-editions-types.png' });
  await page.getByTestId('site-types-confirm-yes').click();
  await expect(page.getByTestId('site-types-result')).toContainText('データの型を保存しました。公開したページ 3 件を書き直しました。');
  const saved = sentTo(w, 'POST', '/site-editor/api/editions/2027/types')[1]!.body as { types: typeof TYPES_2027; expectedHash: string; dryRun?: boolean };
  expect(saved.dryRun).toBeUndefined();
  expect(saved.expectedHash).toBe('types-1');
  // What the form does not show (the table, the notes) stays; the new field carries no mark of the form.
  expect(saved.types).toEqual({ ...TYPES_2027, types: [{ ...TYPES_2027.types[0]!, fields: [...TYPES_2027.types[0]!.fields, { name: 'stage', label: 'ステージ名', type: 'choice', values: ['野外', '体育館'] }] }] });
});

test('on a phone, the way in and the data types fit the width', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  const w = world();
  await open(page, w);
  await expect(page.getByTestId('site-manage-open')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.getByTestId('site-manage').screenshot({ path: '.tmp/site-editions-entry-375.png' });
  await row(page, '2027').getByTestId('site-manage-types').click();
  await expect(page.getByTestId('site-type-editor')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  await page.getByTestId('site-manage-panel-types').screenshot({ path: '.tmp/site-editions-types-375.png' });
});
