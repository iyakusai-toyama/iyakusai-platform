import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { jstDay } from '../../shared/watch.js';
import { SITE_EDITOR_ACCESS_FILE, SiteEditorAccessStore } from '../site-editor/access.js';
import { validateSiteEditorConfig } from '../site-editor/config.js';
import type { SiteEditorRuntime } from '../site-editor/routes.js';

// デモの追加層：Webサイトのタブ（2026-12-16）。本物は WebGenEngine の編集サーバー（上流）に署名つきで中継する
// （site-editor/routes.ts）。デモでは、その中継の fetch の差し替え口に、このプロセスの中だけで答える模擬の上流を渡す。
// 外へは通信しない（グローバルの fetch を呼ばない）。上流・公開サイトのアドレスは予約ドメイン（.invalid）だけ。
// - 状態はプロセスの中だけに持ち、起動のたびに起動時刻からの相対の日付で組み直す（「サンプルをリセット」では戻らない）。
// - 動く操作：一覧（記事・サイトのページ・英語版・削除した記事）、年のサイト（過去・公開中・準備中）の一覧、
//   記事の削除と元に戻す、公開と公開の取り消し（非公開に戻す、1 つ前の公開版に戻す）、版の一覧。
// - エディタ（WebGenEngine の画面）は出せないので、/editor/ の下の .html には説明だけの短いページを返す。
// - エディタの保存・画像・プラグイン・書体・年のサイトの管理は「デモでは使えません」と断る（409）。
// 書ける人・公開できる人は合成の設定（site-editor.json と同じ形）で分け、画面で変えた分はデータのフォルダの横の
// site-editor-access.json に残る。権限管理者（全権限デモ・デモ管理者）はいつも編集・公開・管理ができる。

/** 模擬の上流（編集サーバー）。中継はここへ送るが、fetch の差し替えで外へは出ない。 */
export const DEMO_SITE_EDITOR_UPSTREAM = 'http://site-editor.demo.invalid';
/** 模擬の公開サイトのアドレス（タブの「サイトを見る」）。開いても何も出ない。 */
export const DEMO_SITE_URL = 'https://site.demo.invalid/';

/** 書ける人（記事とページ）と公開できる人。公開できる人は書くこともできる（scopes.ts の ruleRights）。 */
export const DEMO_SITE_EDITORS = ['u-editor-a', 'u-editor-c'] as const;
export const DEMO_SITE_PUBLISHERS = ['u-editor-a'] as const;

const DAY = 86_400_000;
const HOUR = 3_600_000;

const DEMO_REFUSAL = 'デモでは Webサイトの編集画面（WebGenEngine）の操作は使えません。一覧の表示と、記事の削除・元に戻す・非公開に戻すは試せます。';

interface Version {
  id: number;
  kind: 'publish' | 'auto';
  at: number;
  revision: number;
}

interface Page {
  id: string;
  kind: 'post' | 'page';
  title: string | null;
  date: string | null;
  savedAt: number;
  revision: number;
  /** 新しい順。 */
  versions: Version[];
  /** 公開中の版の id。null は下書き。 */
  live: number | null;
  path?: string;
  lang?: string;
  of?: string | null;
  stale?: boolean;
}

interface Edition {
  id: string;
  label: string;
  state: 'live' | 'preparing' | 'past';
  url: string;
  createdAt: number;
  pages: Page[];
  deleted: { page: Page; deletedAt: number }[];
}

/** 足す記事（日数は起動時刻からの相対、null は日付なし）。 */
interface PostSeed {
  title: string | null;
  inDays: number | null;
  published: boolean;
  /** 公開した回数（1 つ前の公開版に戻す、を試せるように 2 回のものも入れる）。 */
  publishes?: number;
}

const LIVE_POSTS: readonly PostSeed[] = [
  { title: '今年のテーマが決まりました', inDays: -70, published: true },
  { title: '模擬店の出店団体の募集を始めました', inDays: -55, published: true, publishes: 2 },
  { title: 'ステージ企画の出演者を募集します', inDays: -42, published: true },
  { title: '協賛のお願いを公開しました', inDays: -30, published: true },
  { title: 'パンフレットの表紙ができました', inDays: -21, published: true, publishes: 2 },
  { title: '当日スタッフの説明会のお知らせ', inDays: -12, published: true },
  { title: '会場までの道順と混雑の予想', inDays: -6, published: true },
  { title: '雨の日の企画の変更について', inDays: -2, published: false },
  { title: '来場者アンケートのお願い', inDays: -1, published: false },
  { title: '片付けの日の集合場所', inDays: 3, published: false },
  { title: null, inDays: null, published: false },
];

/** 足すサイトのページ。`of` は翻訳の元、`stale` は元のページより古い翻訳。 */
interface PageSeed {
  id: string;
  title: string;
  path: string;
  lang: 'ja' | 'en';
  published: boolean;
  of?: string;
  stale?: boolean;
}

const LIVE_PAGES: readonly PageSeed[] = [
  { id: 'top', title: 'トップページ', path: 'index.html', lang: 'ja', published: true },
  { id: 'access', title: 'アクセス', path: 'access.html', lang: 'ja', published: true },
  { id: 'contact', title: 'お問い合わせ', path: 'contact.html', lang: 'ja', published: false },
  { id: 'en-access', title: 'Access', path: 'en/access.html', lang: 'en', published: true, of: 'access', stale: true },
  { id: 'en-top', title: 'Home', path: 'en/index.html', lang: 'en', published: true, of: 'top', stale: false },
  { id: 'events', title: '企画一覧', path: 'events.html', lang: 'ja', published: true },
  { id: 'faq', title: 'よくある質問', path: 'faq.html', lang: 'ja', published: true },
  { id: 'sponsors', title: '協賛のお願い', path: 'sponsors.html', lang: 'ja', published: true },
];

const NEXT_POSTS: readonly PostSeed[] = [{ title: '見本の記事（来年のサイトの見た目の確認用）', inDays: 0, published: false }];
const NEXT_PAGES: readonly PageSeed[] = [
  { id: 'top', title: 'トップページ（来年）', path: 'index.html', lang: 'ja', published: true },
  { id: 'access', title: 'アクセス（来年）', path: 'access.html', lang: 'ja', published: false },
  { id: 'events', title: '企画一覧（来年）', path: 'events.html', lang: 'ja', published: false },
];

const PAST_POSTS: readonly PostSeed[] = [
  { title: '昨年のテーマの発表', inDays: -400, published: true },
  { title: '昨年の来場者アンケートの結果', inDays: -330, published: true },
  { title: '昨年の片付けのお礼', inDays: -340, published: true },
];
const PAST_PAGES: readonly PageSeed[] = [
  { id: 'top', title: 'トップページ（昨年）', path: 'index.html', lang: 'ja', published: true },
  { id: 'access', title: 'アクセス（昨年）', path: 'access.html', lang: 'ja', published: true },
];

/** 合成の設定（site-editor.json と同じ形を、同じ検査に通す）。鍵は起動のたびの乱数（模擬の上流は署名を見ない）。 */
export function demoSiteEditorConfig() {
  return validateSiteEditorConfig(
    {
      version: 1,
      upstream: DEMO_SITE_EDITOR_UPSTREAM,
      siteUrl: DEMO_SITE_URL,
      editors: { everyone: false, departments: [], userIds: [...DEMO_SITE_EDITORS] },
      publishers: { departments: [], userIds: [...DEMO_SITE_PUBLISHERS] },
    },
    randomBytes(32),
  );
}

/**
 * デモの Webサイト：合成の設定、データのフォルダ（$dataDir）の横の書ける人・公開できる人の保存先、模擬の上流。
 * 画面には模擬であることを出す（mock）。
 */
export function demoSiteEditor(dataDir: string, now: string): SiteEditorRuntime {
  return {
    config: demoSiteEditorConfig(),
    access: new SiteEditorAccessStore(path.join(dataDir, SITE_EDITOR_ACCESS_FILE)),
    fetch: createDemoSiteUpstream(now),
    mock: true,
  };
}

/** 模擬の上流が受ける道（中継の後ろの部分。/e/<id> は年のサイト）。 */
const EDITION_PATH = /^(?:\/e\/([a-z0-9][a-z0-9-]{0,63}))?(\/.*)$/;
const PAGE_ACTION = /^\/api\/pages\/([a-z0-9][a-z0-9-]{0,63})\/([a-z-]+)(?:\/(\d{1,9}))?$/;

/**
 * 模擬の上流。中継（routes.ts）の fetch の代わりに呼ばれ、このプロセスの中の状態で答える。外へは通信しない。
 * 答えの状態コードは中継がそのまま通すもの（200・404・409）だけにする（403 などは「つながりません」に変わる）。
 */
export function createDemoSiteUpstream(now: string): typeof fetch {
  const start = Date.parse(now);
  const year = Number(jstDay(start).slice(0, 4));
  let nextVersion = 1;

  const day = (inDays: number) => jstDay(start + inDays * DAY);
  const compact = (d: string) => d.replaceAll('-', '');
  const versionOf = (kind: Version['kind'], at: number, revision: number): Version => ({ id: nextVersion++, kind, at, revision });

  const post = (seed: PostSeed, i: number, prefix: string): Page => {
    // 最後に保存した時刻は、いつも起動時刻より前（先の日付の記事と日付なしの記事は、数時間前に書いたことにする）。
    const at = seed.inDays === null || seed.inDays >= 0 ? start - (i + 1) * HOUR : start + seed.inDays * DAY + 9 * HOUR;
    const id = `${compact(seed.inDays === null ? day(0) : day(seed.inDays))}-${prefix}${(0xa0 + i).toString(16)}`;
    const versions: Version[] = [versionOf('auto', at - 2 * HOUR, 0)];
    let revision = 0;
    if (seed.published) {
      for (let n = 0; n < (seed.publishes ?? 1); n += 1) {
        revision += 1;
        versions.unshift(versionOf('publish', at + n * 2 * DAY, revision));
      }
    }
    return {
      id,
      kind: 'post',
      title: seed.title,
      date: seed.inDays === null ? null : day(seed.inDays),
      savedAt: seed.published ? versions[0]!.at : at,
      revision,
      versions,
      live: seed.published ? versions[0]!.id : null,
    };
  };

  const sitePage = (seed: PageSeed, i: number): Page => {
    const at = start - (10 + i) * DAY;
    const versions: Version[] = seed.published ? [versionOf('publish', at, 1)] : [versionOf('auto', at, 0)];
    return {
      id: seed.id,
      kind: 'page',
      title: seed.title,
      date: null,
      savedAt: at,
      revision: seed.published ? 1 : 0,
      versions,
      live: seed.published ? versions[0]!.id : null,
      path: seed.path,
      lang: seed.lang,
      ...(seed.of ? { of: seed.of, stale: seed.stale ?? false } : {}),
    };
  };

  const edition = (id: number, state: Edition['state'], url: string, posts: readonly PostSeed[], pages: readonly PageSeed[], prefix: string): Edition => ({
    id: String(id),
    label: `${id} 年のサイト`,
    state,
    url,
    createdAt: start - (state === 'past' ? 400 : state === 'live' ? 200 : 20) * DAY,
    pages: [...posts.map((s, i) => post(s, i, prefix)), ...pages.map(sitePage)],
    deleted: [],
  });

  const editions: Edition[] = [
    edition(year - 1, 'past', `https://site.demo.invalid/${year - 1}/`, PAST_POSTS, PAST_PAGES, 'c'),
    edition(year, 'live', DEMO_SITE_URL, LIVE_POSTS, LIVE_PAGES, 'a'),
    edition(year + 1, 'preparing', `https://preview.site.demo.invalid/${year + 1}/`, NEXT_POSTS, NEXT_PAGES, 'b'),
  ];
  const live = editions.find((e) => e.state === 'live')!;
  // 削除した記事の例（タブの「削除した記事」から元に戻せる）。
  const trashed = post({ title: '試しに書いた記事', inDays: -9, published: false }, 15, 'a');
  live.deleted.push({ page: trashed, deletedAt: start - 4 * DAY });

  const listed = (p: Page) => ({ id: p.id, title: p.title, date: p.date, published: p.live !== null, savedAt: p.savedAt });
  const sitePages = (e: Edition) =>
    e.pages
      .filter((p) => p.kind === 'page')
      .sort((a, b) => (a.id === 'top' ? -1 : b.id === 'top' ? 1 : a.path!.localeCompare(b.path!)))
      .map((p) => ({ ...listed(p), path: p.path!, livePath: p.live !== null ? p.path! : null, lang: p.lang, ...(p.of !== undefined ? { of: p.of, stale: p.stale ?? false } : {}) }));

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const refuse = (status: number, reason: string, message: string) => json(status, { wge: 1, ok: false, reason, message });
  const notFound = () => refuse(404, 'not-found', 'ページが見つかりません。');

  const bodyOf = (init?: RequestInit): Record<string, unknown> => {
    const raw = init?.body;
    if (!(raw instanceof Uint8Array) || raw.length === 0) return {};
    try {
      const value = JSON.parse(Buffer.from(raw).toString('utf8')) as unknown;
      return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  const pageAction = (e: Edition, id: string, action: string, version: string | undefined, method: string, body: Record<string, unknown>): Response => {
    const at = Date.now();
    const page = e.pages.find((p) => p.id === id);
    if (method === 'GET' && action === 'versions' && version === undefined) {
      if (!page) return notFound();
      return json(200, { wge: 1, ok: true, versions: page.versions.map((v) => ({ ...v, live: v.id === page.live })) });
    }
    if (method !== 'POST' || version !== undefined || !['delete', 'restore', 'publish', 'undo-publish'].includes(action)) return refuse(409, 'demo', DEMO_REFUSAL);
    if (e.state === 'past') return refuse(409, 'read-only', '過去のサイトは編集できません。');

    if (action === 'restore') {
      const gone = e.deleted.find((d) => d.page.id === id);
      if (!gone) return refuse(409, 'not-deleted', 'この記事は削除されていません。');
      e.deleted.splice(e.deleted.indexOf(gone), 1);
      gone.page.savedAt = at;
      e.pages.push(gone.page);
      return json(200, { wge: 1, ok: true, draft: { revision: gone.page.revision }, published: null });
    }
    if (!page) return e.deleted.some((d) => d.page.id === id) ? refuse(404, 'deleted', 'この記事はすでに削除されています。') : notFound();

    if (action === 'delete') {
      if (page.kind !== 'post') return refuse(409, 'demo', 'デモでは、サイトのページは削除できません。');
      if (page.live !== null) return refuse(409, 'published', '公開中の記事は削除できません。');
      e.pages.splice(e.pages.indexOf(page), 1);
      e.deleted.unshift({ page, deletedAt: at });
      return json(200, { wge: 1, ok: true, deletedAt: at });
    }
    if (action === 'publish') {
      page.revision += 1;
      const v = versionOf('publish', at, page.revision);
      page.versions.unshift(v);
      page.live = v.id;
      page.savedAt = at;
      if (page.kind === 'page') {
        // 元のページを公開し直すと、その翻訳は元より古くなる。翻訳を公開すると、古くなくなる。
        for (const t of e.pages) if (t.of === page.id && t.id !== page.id) t.stale = true;
        if (page.of) page.stale = false;
      }
      return json(200, { wge: 1, ok: true, published: { id: v.id } });
    }
    // undo-publish：公開中の版（versionId）を、非公開に戻す（unpublish）か、1 つ前の公開版に戻す。
    if (page.live === null) return refuse(409, 'not-published', 'このページは公開されていません。');
    if (body.versionId !== undefined && body.versionId !== page.live) return refuse(409, 'not-live', 'ほかの人が公開し直しました。');
    const liveAt = page.versions.find((v) => v.id === page.live)!.at;
    const before = body.unpublish === true ? undefined : page.versions.find((v) => v.kind === 'publish' && v.at < liveAt);
    page.live = before?.id ?? null;
    page.savedAt = at;
    return json(200, { wge: 1, ok: true, draft: { revision: page.revision }, published: before ? { id: before.id } : null });
  };

  const answer = (url: URL, method: string, init?: RequestInit): Response => {
    const match = EDITION_PATH.exec(url.pathname);
    if (!match || url.search) return notFound();
    const [, editionId, rest] = match as unknown as [string, string | undefined, string];
    const e = editionId === undefined ? live : editions.find((x) => x.id === editionId);
    if (!e) return refuse(404, 'no-edition', 'この年のサイトはありません。');

    // エディタの画面（WebGenEngine）の代わりに、説明だけの短いページ。
    if (method === 'GET' && (rest === '/editor/' || /^\/editor\/[A-Za-z0-9_/-]+\.html$/.test(rest))) {
      return new Response(editorPage(e), { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    if (method === 'GET' && editionId === undefined && rest === '/api/editions') {
      return json(200, {
        wge: 1,
        ok: true,
        switching: false,
        editions: editions.map((x) => ({ id: x.id, label: x.label, state: x.state, url: x.url, visibility: 'public', createdAt: x.createdAt })),
      });
    }
    if (method === 'GET' && rest === '/api/ping') return json(200, { wge: 1, ok: true, types: [] });
    if (method === 'GET' && rest === '/api/pages') {
      return json(200, { wge: 1, ok: true, pages: e.pages.filter((p) => p.kind === 'post').map(listed), sitePages: sitePages(e) });
    }
    if (method === 'GET' && rest === '/api/deleted-pages') {
      return json(200, { wge: 1, ok: true, pages: e.deleted.map((d) => ({ id: d.page.id, title: d.page.title ?? '', date: d.page.date, deletedAt: d.deletedAt })) });
    }
    const action = PAGE_ACTION.exec(rest);
    if (action) return pageAction(e, action[1]!, action[2]!, action[3], method, method === 'POST' ? bodyOf(init) : {});
    if (rest.startsWith('/api/')) return refuse(409, 'demo', DEMO_REFUSAL);
    return notFound();
  };

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // 合成の設定の上流のほかには答えない（外へ出す道はない）。
    if (url.origin !== DEMO_SITE_EDITOR_UPSTREAM) throw new TypeError('デモの Webサイトは、模擬の上流のほかには通信しません。');
    return answer(url, (init?.method ?? 'GET').toUpperCase(), init);
  }) as typeof fetch;
}

/** エディタの道に返す、説明だけのページ（スクリプトなし。中継の CSP のまま出る）。 */
function editorPage(e: Edition): string {
  return (
    '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow">' +
    '<title>Webサイトの編集（デモ）</title>' +
    '<style>body{font-family:system-ui,sans-serif;margin:24px 16px;max-width:40em;line-height:1.7}h1{font-size:1.25rem}a{display:inline-block;min-height:44px;line-height:44px}a:focus-visible{outline:3px solid #1a5fb4;outline-offset:2px}</style>' +
    `</head><body><h1>Webサイトの編集（デモ）</h1><p>デモでは Webサイトの編集画面（WebGenEngine）は開けません。「${e.label}」の一覧の表示と、記事の削除・元に戻す・非公開に戻すは、統合アプリの「Webサイト」タブで試せます。</p>` +
    '<p><a href="/#/site">統合アプリの「Webサイト」タブへ戻る</a></p></body></html>'
  );
}
