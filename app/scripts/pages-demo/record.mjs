// 公開デモ（GitHub Pages）用に、合成データのサーバーが返す API の応答を録る。
//
//   npm run build
//   node scripts/pages-demo/record.mjs [--out .tmp/pages-demo/data] [--port 5191]
//
// 一時フォルダに合成データを作って demo モードのサーバーを起動し、ペルソナごとに画面を巡回して、
// 画面が読んだ /api/ の応答を JSON に書き出す。巡回で押すのは、表示を切り替えるボタン（タブなど、VIEW_BUTTONS）と
// 絞り込みだけで、保存・送信のボタンは押さない。ペルソナごとに別のサーバーを立て、いくつかを同時に録る。
// 開いただけで画面が送る書き込み（既読にする等）も録り、公開デモではそれだけ同じ応答を返す。
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
// 画面の区分は、アプリの一覧をそのまま読む（Node が .ts の型を外して読む）。手で写すと、画面を足したときにデモだけ古くなる。
import { BOOKS_SECTION_KEYS } from '../../src/client/components/books/booksSections.ts';
import { BOT_SECTIONS } from '../../src/client/components/bot/botSections.ts';
import { SETTINGS_SECTIONS } from '../../src/client/components/settingsSections.ts';

// page.evaluate などに渡す関数はブラウザの中で動く
/* global window, document */

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// The demo's minutes (2026-12-16): the meetings it starts with (DEMO_MINUTES_IDS in src/server/demo-extras/minutes.ts).
const DEMO_MINUTES_IDS = ['mt_d0d0000000000001', 'mt_d0d0000000000002', 'mt_d0d0000000000003', 'mt_d0d0000000000004', 'mt_d0d0000000000005', 'mt_d0d0000000000006'];
// 巡回の起点。画面の中のリンク（#/ で始まるもの）と応答の中の ID からも行き先を足す。
/** 日本の先月（YYYY-MM）。 */
function monthBefore() {
  const now = new Date(Date.now() + 9 * 3_600_000);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
}

const SEED_ROUTES = [
  '#/home',
  '#/board',
  '#/board?new=1',
  '#/board/news',
  '#/board/candidates',
  '#/tasks',
  '#/tasks?new=1',
  '#/tasks/candidates',
  '#/calendar',
  '#/all',
  '#/all?filter=unhandled',
  '#/all?filter=mine',
  '#/all?compose=1',
  '#/all?approval=list',
  '#/all?sent=1',
  '#/all?drafts=1',
  '#/line',
  '#/line?broadcast=1',
  '#/contacts',
  '#/contacts?new=1',
  '#/contacts?import=1',
  '#/decisions',
  '#/decisions?new=1',
  '#/vault',
  // Webサイト (2026-12-16): the demo's full data answers the tab with synthetic roles.
  '#/site',
  '#/print',
  // 白パス（2026-12-28）: 前の月へはボタンで移るので、その月も起点に置く。
  '#/pass',
  `#/pass/${monthBefore()}`,
  '#/books',
  ...BOOKS_SECTION_KEYS.map((s) => `#/books/${s}`),
  ...BOT_SECTIONS.map((s) => `#/bot/${s}`),
  // 議事録（2026-12-16、全データのデモの模擬）: 最初から入っている会議の画面。応答の中の ID からも行き先になるが、
  // 巡回の上限より先に回るよう起点にも置く。
  ...DEMO_MINUTES_IDS.map((id) => `#/bot/minutes?job=${id}`),
  // ログ (2026-12-08): the Bot's requests and the demo's synthetic chat logs (the attached files are read by readDetails).
  '#/logs',
  '#/logs/gchat',
  '#/logs/gchat?space=demo-space-board',
  `#/logs/gchat?q=${encodeURIComponent('定例')}`,
  // ログ › システムの更新 (2026-12-12): the demo's synthetic record (one fetch; the search and the targets are on the page).
  '#/logs/updates',
  '#/logs/ai',
  '#/logs/site',
  '#/settings',
  ...SETTINGS_SECTIONS.map((s) => `#/settings/${s}`),
  '#/admin',
];

/** 応答の中の ID から開く画面（形は App.tsx の parseHash と同じ）。 */
const ID_ROUTES = [
  [/^th_[0-9a-f]{16}$/, (id) => `#/all?thread=${id}`],
  [/^ct_[0-9a-f]{16}$/, (id) => `#/contacts?c=${id}`],
  [/^dc_[0-9a-f]{16}$/, (id) => `#/decisions?d=${id}`],
  [/^ar_[0-9a-f]{16}$/, (id) => `#/all?approval=${id}`],
  [/^bb_[0-9a-f]{16}$/, (id) => `#/board?p=${id}`],
  [/^mt_[0-9a-f]{16}$/, (id) => `#/bot/minutes?job=${id}`],
];

const TEXT_TYPES = /^(application\/(json|.*\+json)|text\/)/;

// 一覧の画面では、絞り込み・並べ順・表示件数の選択肢を 1 つずつ選んで録る（組み合わせと検索語は録らない）。
const FILTER_ROUTE = /^#\/(all|mailbox\/[^?]+|contacts|decisions|books\/[a-z-]+|tasks\?ws=[^&]+)$/;
const FILTER_SELECTS = '.filter-row select, .filter-chips select, .page-size select, .sort-field select, .pay-year select, .field select';
// 会計の帳簿・銀行明細・月次締めの絞り込み。ほかの会計の画面では、同じ形の欄が記帳の入力にも使われるので選ばない。
const LEDGER_FILTER_ROUTE = /^#\/books\/(ledger-view|statements|month-close|month-report)$/;
const LEDGER_SELECTS = '.books-inline-field select';

// 表示を切り替えるだけのボタン（押しても何も保存しない）。1 つずつ押して録り、最後に元の表示へ戻す。
const VIEW_ROUTE = /^#\/(board|calendar|contacts|tasks\?ws=[^&]+|books\/[a-z-]+)$/;
const VIEW_BUTTONS = [
  'main [role="tab"]',
  '.view-switch button',
  '.cal-modes button',
  '.contacts-switch button',
  '.filter-chips .filter-chip[data-testid^="contact-category-"]',
  '.filebox-tabs button',
  '.books-v2-settings-menu button',
].join(', ');
// 会計 › 分析・レポートの書類: 一覧のカードから開き、［戻る］で一覧へ戻る。
const REPORT_CARD = '.books-v2-report-card';
const REPORT_BACK = '[data-testid="ledger-rep-doc-back"]';

/** 一覧の行を押したときに画面が読む詳細。行は 1 つずつ押さず、応答の中の ID から同じアドレスを読んで録る。 */
const DETAIL_APIS = [
  [/^tx_[0-9a-f]{16}$/, (id) => [`/api/books/ledger/tx/${id}`]],
  [/^cl_[0-9a-f]{16}$/, (id) => [`/api/books/claims/${id}`]],
  [/^iv_[0-9a-f]{16}$/, (id) => [
    `/api/payments/invoices/${id}`,
    `/api/books/ledger/invoices/${id}/booked`,
    `/api/books/ledger/invoices/${id}/book-plan`,
    `/api/books/ledger/statements/open-deposits?invoiceId=${id}`,
  ]],
  [/^sl_[0-9a-f]{16}$/, (id) => [`/api/books/ledger/statements/open-invoices?lineId=${id}`, '/api/books/ledger/tx/suggestions']],
  // 証憑・領収書の写真と PDF（<img> は見える所まで来ないと読まれない）
  [/^rc_[0-9a-f]{16}$/, (id) => [`/api/books/receipts/${id}`]],
  [/^j_[0-9a-f]{20}$/, (id) => [`/api/assistant/jobs/${id}`]],
  [/^fb_[0-9a-f]{16}$/, (id) => ['open', 'attached', 'ignored', 'all'].map((state) => `/api/books/filebox/${id}?state=${state}`)],
];

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const m = /^--([a-z-]+)$/.exec(argv[i]);
    if (m) {
      out[m[1]] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

async function waitForHealth(origin, child, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`サーバーが起動前に終了しました（終了コード ${child.exitCode}）。`);
    try {
      const res = await fetch(`${origin}/api/health`);
      if (res.ok) return;
    } catch {
      // まだ待ち受けていない
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('サーバーの起動を待ちきれませんでした。');
}

/** 応答の中の、画像のアドレス（PDF の 1 ページ目の縮小画像・公式LINE で届いた画像・Bot が作った画像）。録画のときに画面が読むとは限らない。 */
const IMAGE_URL = /"(\/api\/[^"\\]+(?:\/thumb|\/image|\.(?:png|jpe?g|webp)))"/g;

/** 合成データのサーバーを一時フォルダで起動する（demo モード・ループバック）。会計は、運用中のアプリと同じ単式の帳簿（版 '2'）で開く。 */
async function startServer(port) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'pages-demo-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SMM_')));
  Object.assign(env, {
    TZ: 'Asia/Tokyo',
    SMM_AUTH_MODE: 'demo',
    SMM_HOST: '127.0.0.1',
    SMM_PORT: String(port),
    SMM_DATA_FILE: path.join(dataDir, 'demo-state.json'),
    SMM_TASK_DATA_FILE: path.join(dataDir, 'tasks.json'),
    SMM_RENTAL_DATA_DIR: path.join(dataDir, 'rental'),
    SMM_DEMO_BOOKS_VERSION: '2',
  });
  const child = spawn(process.execPath, [path.join(APP_DIR, 'dist/server/main.js')], { cwd: APP_DIR, env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk).slice(-4000);
  });
  const origin = `http://127.0.0.1:${port}`;
  try {
    await waitForHealth(origin, child);
  } catch (err) {
    child.kill();
    throw new Error(`${err.message}\n${stderr}`, { cause: err });
  }
  return {
    origin,
    async stop() {
      child.kill();
      await new Promise((r) => (child.exitCode !== null ? r() : child.once('exit', r)));
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

// 有効にしない会計の機能。控えの取り込みは Google のスプレッドシートにつながないと「鍵の設定がありません」しか出ない。
const BOOKS_FEATURES_OFF = new Set(['books-backup-import']);

/**
 * 会計の「機能の切り替え」を有効にする（既定は無効で、無効の画面はデモに出ない）。切り替えの一覧はサーバーが返すものを
 * 使うので、機能が増えても書き足さなくてよい。
 */
async function enableBooksFeatures(origin) {
  const headers = { 'content-type': 'application/json', origin };
  const login = await fetch(`${origin}/api/session`, { method: 'POST', headers, body: JSON.stringify({ userId: 'u-full' }) });
  if (!login.ok) throw new Error(`会計の機能を有効にするためのログインに失敗しました（${login.status}）。`);
  headers.cookie = login.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  let state = await fetch(`${origin}/api/books/features`, { headers }).then((r) => r.json());
  for (const { key } of state.features.filter((f) => !BOOKS_FEATURES_OFF.has(f.key))) {
    const res = await fetch(`${origin}/api/books/features`, { method: 'PUT', headers, body: JSON.stringify({ key, enabled: true, expectedVersion: state.version }) });
    if (!res.ok) throw new Error(`会計の機能「${key}」を有効にできませんでした（${res.status}）。`);
    state = await res.json();
  }
}

/** 応答の本文を、文字なら text、それ以外は base64 で持つ。 */
async function captureResponse(res) {
  const type = res.headers()['content-type'] ?? '';
  let buf;
  try {
    buf = await res.body();
  } catch {
    buf = Buffer.alloc(0);
  }
  const entry = { status: res.status(), type };
  if (buf.length > 0) {
    if (TEXT_TYPES.test(type)) entry.text = buf.toString('utf8');
    else entry.base64 = buf.toString('base64');
  }
  return entry;
}

function collectRoutes(value, found) {
  if (typeof value === 'string') {
    for (const [re, toRoute] of ID_ROUTES) if (re.test(value)) found.add(toRoute(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectRoutes(v, found);
    return;
  }
  if (value && typeof value === 'object') {
    // タスク（workspaceId と id を持つもの）と委員会（ws- で始まる id）
    if (typeof value.workspaceId === 'string' && typeof value.id === 'string' && !value.id.startsWith('ws-')) {
      found.add(`#/tasks?ws=${encodeURIComponent(value.workspaceId)}&task=${encodeURIComponent(value.id)}`);
    }
    if (typeof value.id === 'string' && /^ws-[a-z0-9-]+$/.test(value.id)) found.add(`#/tasks?ws=${encodeURIComponent(value.id)}`);
    // 受信箱（/api/mailboxes の mbx- で始まる id）
    if (typeof value.id === 'string' && /^mbx-[a-z0-9-]+$/.test(value.id)) found.add(`#/mailbox/${encodeURIComponent(value.id)}`);
    for (const v of Object.values(value)) collectRoutes(v, found);
  }
}

/** 画面の要求が落ち着くまで待つ（/api/ の要求が 0 件のまま 600 ミリ秒）。 */
async function waitIdle(state, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  let quietSince = 0;
  while (Date.now() < until) {
    if (state.inflight === 0) {
      if (!quietSince) quietSince = Date.now();
      if (Date.now() - quietSince >= 600) return;
    } else {
      quietSince = 0;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // 待ちきれなかった（遅い環境では録りこぼしの原因になる）。回数を要約に出す。
  state.timeouts += 1;
}

/** 一覧の絞り込みの選択肢を 1 つずつ選び、終わったら元に戻す。 */
async function driveFilters(page, state, selector) {
  // 折りたたみ（<details>）の中の絞り込みは、開かないと選べない。選ぶと描き直されて閉じることがあるので毎回開く。
  const openDetails = () => page.$$eval('details', (ds) => ds.forEach((d) => {
    if (d.querySelector('select')) d.open = true;
  }));
  await openDetails();
  const selects = page.locator(selector);
  const count = await selects.count();
  for (let i = 0; i < count; i += 1) {
    await openDetails();
    const select = selects.nth(i);
    if (!(await select.isVisible()) || !(await select.isEnabled())) continue;
    const original = await select.inputValue();
    const values = await select.evaluate((el) => [...el.options].map((o) => o.value));
    for (const value of [...values.filter((v) => v !== original), original]) {
      // 選ぶと選択肢が作り直される一覧がある（件数つきのラベルなど）。消えた選択肢は飛ばす。
      try {
        const present = await select.evaluate((el, v) => [...el.options].some((o) => o.value === v), value);
        if (!present) continue;
        await select.selectOption(value, { timeout: 3_000 });
        await waitIdle(state);
      } catch {
        // 選択肢が画面ごと入れ替わった
      }
    }
  }
}

/** 表示の切り替え（VIEW_BUTTONS）を 1 つずつ押し、終わったら最初に選ばれていたものへ戻す。 */
async function driveViews(page, state) {
  const buttons = page.locator(VIEW_BUTTONS);
  const press = async (i) => {
    const button = buttons.nth(i);
    if (!(await button.isVisible()) || !(await button.isEnabled())) return;
    await button.click({ timeout: 3_000 });
    await waitIdle(state);
  };
  const current = await buttons.evaluateAll((els) => els.findIndex((el) => ['aria-pressed', 'aria-selected', 'aria-current'].some((a) => ['true', 'page'].includes(el.getAttribute(a)))));
  // 切り替えた先にだけ出るボタン（連絡先 › 団体の中など）もあるので、数は毎回数え直す。
  for (let i = 0; i < (await buttons.count()); i += 1) {
    try {
      await press(i);
      for (let c = 0; c < (await page.locator(REPORT_CARD).count()); c += 1) {
        await page.locator(REPORT_CARD).nth(c).click({ timeout: 3_000 });
        await waitIdle(state);
        await driveFilters(page, state, LEDGER_SELECTS);
        await page.locator(REPORT_BACK).click({ timeout: 3_000 });
      }
    } catch {
      // 押す前に画面が入れ替わった
    }
  }
  if (current >= 0) await press(current).catch(() => {});
}

/** 応答の中の ID から、行を押したときの詳細を読んで録る。読めないもの（権限が無い・その状態に無い）は録画に残さない。 */
async function readDetails(page, state, get, pending) {
  const ids = new Set();
  const files = new Set();
  for (const [key, entry] of Object.entries(get)) {
    if (!entry.text || !entry.type.includes('json')) continue;
    if (/^\/api\/archives\/gchat\/spaces\/[^/]+\/messages/.test(key)) {
      for (const m of JSON.parse(entry.text).messages ?? []) for (const a of m.attachments ?? []) files.add(`/api/archives/gchat/files/${encodeURIComponent(m.spaceId)}/${m.seq}/${a.index}`);
    }
    for (const m of entry.text.matchAll(/"([a-z]{1,2}_[0-9a-f]{16,20})"/g)) ids.add(m[1]);
    for (const m of entry.text.matchAll(IMAGE_URL)) files.add(m[1]);
  }
  const details = [...ids].flatMap((id) => DETAIL_APIS.flatMap(([re, toUrls]) => (re.test(id) ? toUrls(id) : [])));
  const urls = [...new Set([...details, ...files])].filter((u) => !get[u]);
  if (urls.length === 0) return;
  await page.evaluate(async (list) => {
    for (const u of list) await window.fetch(u).then((r) => r.arrayBuffer()).catch(() => {});
  }, urls);
  await waitIdle(state);
  await Promise.all(pending);
  for (const u of urls) if (get[u] && get[u].status >= 400) delete get[u];
}

async function recordPersona(browser, origin, persona, maxVisits) {
  // No service worker (2026-12-04): every API request stays the page's own, so the counts below see each one.
  const context = await browser.newContext({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  const state = { inflight: 0, timeouts: 0 };
  const get = {};
  const write = {};
  let session = null;
  const pending = [];

  // 議事録の録音（<audio> が読む、2026-12-16）は window.fetch を通らないので、公開デモでは返せない。数えず、録らない
  // （録っても数 MB ふくらむだけ）。
  const isApi = (req) => req.url().startsWith(`${origin}/api/`) && req.resourceType() !== 'media';
  page.on('request', (req) => {
    if (isApi(req)) state.inflight += 1;
  });
  const done = (req) => {
    if (isApi(req)) state.inflight = Math.max(0, state.inflight - 1);
  };
  page.on('requestfailed', done);
  page.on('response', (res) => {
    const req = res.request();
    if (!isApi(req)) return;
    const task = (async () => {
      const url = new URL(req.url());
      const entry = await captureResponse(res);
      const method = req.method();
      if (url.pathname === '/api/session') {
        if (method === 'POST' || (method === 'GET' && entry.text?.includes('"user":{'))) session = entry;
      } else if (method === 'GET') {
        get[url.pathname + url.search] = entry;
      } else {
        write[`${method} ${url.pathname}`] = entry;
      }
      done(req);
    })();
    pending.push(task);
  });

  await page.goto(`${origin}/`);
  await page.locator(`[data-persona="${persona.id}"]`).click();
  await page.waitForFunction(() => document.querySelector('[data-testid="current-user"]') !== null, null, { timeout: 15_000 });
  await waitIdle(state);

  const queue = [...SEED_ROUTES];
  const seen = new Set();
  const visited = [];
  while (queue.length > 0 && visited.length < maxVisits) {
    const hash = queue.shift();
    if (seen.has(hash)) continue;
    seen.add(hash);
    await page.evaluate((h) => {
      window.location.hash = h;
    }, hash);
    await waitIdle(state);
    if (FILTER_ROUTE.test(hash)) await driveFilters(page, state, FILTER_SELECTS);
    if (LEDGER_FILTER_ROUTE.test(hash)) {
      const more = page.locator('[data-testid="ledger-tx-more"][aria-expanded="false"]');
      if (await more.count()) await more.click();
      await driveFilters(page, state, LEDGER_SELECTS);
    }
    if (VIEW_ROUTE.test(hash)) await driveViews(page, state);
    visited.push(hash);
    const links = await page.$$eval('a[href^="#/"]', (as) => as.map((a) => a.getAttribute('href')));
    const found = new Set(links);
    await Promise.all(pending);
    for (const entry of Object.values(get)) {
      if (!entry.text || !entry.type.includes('json')) continue;
      try {
        collectRoutes(JSON.parse(entry.text), found);
      } catch {
        // JSON でない本文は飛ばす
      }
    }
    for (const h of found) if (h && !seen.has(h)) queue.push(h);
  }
  await Promise.all(pending);
  await readDetails(page, state, get, pending);
  await context.close();
  if (!session) throw new Error(`${persona.id} のログインの応答を録れませんでした。`);
  return { session, get, write, visited, unvisited: new Set(queue.filter((h) => !seen.has(h))).size, timeouts: state.timeouts };
}

/**
 * 録画して outDir に index.json と <ペルソナ>.json を書く。戻り値は件数の要約。
 * ペルソナごとに別のサーバーを port から順に立てるので、ほかのペルソナが開いて付いた既読などは混じらない。
 * @param {{ outDir: string, port?: number, maxVisits?: number, workers?: number, only?: string[] }} options
 */
export async function record({ outDir, port = 5191, maxVisits = 400, workers = 3, only = [] }) {
  const browser = await chromium.launch();
  try {
    const first = await startServer(port);
    let anonSession;
    let personas;
    try {
      anonSession = await fetch(`${first.origin}/api/session`).then((r) => r.json());
      personas = await fetch(`${first.origin}/api/personas`).then((r) => r.json());
    } finally {
      await first.stop();
    }
    await rm(outDir, { recursive: true, force: true });
    await mkdir(outDir, { recursive: true });
    const targets = only.length > 0 ? personas.filter((p) => only.includes(p.id)) : personas;
    const summary = new Array(targets.length);
    let next = 0;
    let failure = null;
    const work = async () => {
      while (next < targets.length) {
        // 後ろから録る。最後の「全権限デモ」がいちばん長くかかるので、先に始めたほうが全体が早く終わる。
        const i = targets.length - 1 - next;
        next += 1;
        const persona = targets[i];
        const startedAt = Date.now();
        let server = null;
        try {
          server = await startServer(port + 1 + i);
          await enableBooksFeatures(server.origin);
          const result = await recordPersona(browser, server.origin, persona, maxVisits);
          await writeFile(path.join(outDir, `${persona.id}.json`), JSON.stringify({ session: result.session, get: result.get, write: result.write }));
          const errors = Object.entries(result.get).filter(([, e]) => e.status >= 400).map(([k, e]) => `${e.status} ${k}`);
          summary[i] = { persona: persona.id, visited: result.visited.length, unvisited: result.unvisited, get: Object.keys(result.get).length, write: Object.keys(result.write), errors, timeouts: result.timeouts, seconds: Math.round((Date.now() - startedAt) / 1000) };
        } catch (err) {
          // 1 人でも録れなければ公開しない。残りも止める（ブラウザを閉じると、録画中のほかのペルソナもここへ来る）。
          failure ??= err;
          next = targets.length;
          await browser.close();
        } finally {
          await server?.stop();
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, workers) }, work));
    if (failure) throw failure;
    await writeFile(
      path.join(outDir, 'index.json'),
      JSON.stringify({ generatedAt: new Date().toISOString(), anonymousSession: anonSession, personas }),
    );
    return summary;
  } finally {
    await browser.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const outDir = path.resolve(APP_DIR, args.out ?? '.tmp/pages-demo/data');
  const summary = await record({ outDir, port: Number(args.port ?? 5191), maxVisits: Number(args['max-visits'] ?? 400), workers: Number(args.workers ?? 3), only: args.only ? args.only.split(',') : [] });
  for (const s of summary) {
    console.log(`${s.persona}: 画面 ${s.visited}（残り ${s.unvisited}）・GET ${s.get}・待ちきれず ${s.timeouts}・${s.seconds} 秒・自動の書き込み ${s.write.length}${s.write.length ? `（${s.write.join(', ')}）` : ''}`);
    for (const e of s.errors) console.log(`  ${e}`);
  }
  console.log(`書き出し先: ${outDir}`);
}
