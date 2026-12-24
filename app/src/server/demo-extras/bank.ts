import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BANK_CALLBACK_PATH, BANK_SCOPES } from '../../shared/bank.js';
import { tokyoDate } from '../../shared/payments.js';
import type { BankFetch } from '../bank/client.js';
import { BANK_AUDIT_FILE, BANK_TOKEN_FILE, type BankConfig } from '../bank/config.js';
import { BankService } from '../bank/service.js';
import { writeFileDurable } from '../durable-file.js';
import { DEMO_BOOK_ACCOUNT_NUMBER, shiftDay } from './books-ledger.js';

// 銀行の連携のデモ（デモの追加層、2026-12-16）: 本物の BankService（接続・トークンの保管・明細の読み込み）を、模擬の銀行に
// つなぐ。銀行の側は、このプロセスの中の偽物だけが答える。
// - 認可の画面: DEMO_BANK_AUTHORIZE_PATH。「デモ（模擬の銀行）」と書いた短い画面で、「許可する」で /bank/callback に戻す。
// - トークンと照会の API: `fetch` が答える（グローバルの fetch は呼ばない）。宛先は予約ドメイン（.invalid）だけなので、
//   取り違えても外へは届かない。トークンは形だけを見るので、再起動のあとも接続済みのまま使える。
// - 口座は 2 つ。1 つ目の入出金明細（入金確認が読む）: 合成の入出金。日付は最初に起動した日（demo-statement.json に残す）からの相対なので、
//   データを残して別の日に起動しても、同じ入金がもう一度「新しい入金」になることはない。会計の追加データ（books.ts）の
//   未入金の請求（合成薬局・合成出版・合成ドラッグストアの残り）に当たる入金を入れてある。
// - 2 つ目（2026-12-24、会計 › 銀行明細が読む）: デモの帳簿の普通預金と同じ口座番号の口座。明細は帳簿の側が渡す
//   （books-ledger.ts の demoBankLines: 取り込み済みの明細と、まだ取り込んでいない行）。帳簿が無ければ、この口座も無い。
// 保存先はデモのデータの横の demo-bank/（トークンは公開のデモ鍵で暗号化。秘密の値は無い）。最初は未接続で始まる。
// 人・団体・支店・口座番号はすべて架空。1 つ目の口座は口座番号を持たない（画面には「—」と出る）。

export const DEMO_BANK_AUTHORIZE_PATH = '/bank/demo-authorize';
export const DEMO_BANK_DIR = 'demo-bank';
const STATEMENT_FILE = 'demo-statement.json';

/** 模擬の銀行の宛先（予約ドメイン。偽の fetch だけが答える）。 */
const HOST = 'https://bank.demo.invalid';
const CLIENT_ID = 'demo-client-0001';
const CLIENT_SECRET = 'demo-client-secret/not-a-secret';
/** トークンを暗号化する鍵。デモの合成データのためだけの、公開の値（秘密ではない）。 */
export const DEMO_BANK_TOKEN_KEY = Buffer.from('iyakusai-demo-bank-token-key/not-a-secret/2026-12-16'.padEnd(64, '.'), 'utf8');

const ACCOUNT_ID = 'demo-account-01';
const BRANCH_NAME = '模擬支店（デモ）';
const BOOK_ACCOUNT_ID = 'demo-account-02';
const BOOK_BRANCH_NAME = '模擬第二支店（デモ）';
/** 最初の行の前の残高。 */
const OPENING_BALANCE = 1_180_000;
const CODE_TTL_MS = 10 * 60_000;
const MAX_CODES = 20;
const PAGE_SIZE = 15;
const TOKEN_LIFE_SECONDS = 30 * 86_400;
const STATE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ACCESS_TOKEN = /^demo-access-[A-Za-z0-9_-]{32}$/;
const REFRESH_TOKEN = /^demo-refresh-[A-Za-z0-9_-]{32}$/;

interface DemoTransaction {
  /** 最初に起動した日から何日前か。 */
  daysAgo: number;
  /** 1=入金、2=出金（銀行の API の transactionType）。 */
  type: '1' | '2';
  /** 銀行の書き方（半角カナ）。取り込みで NFKC にする。 */
  remarks: string;
  amountYen: number;
}

/** 普通預金の入出金（日付の古い順）。入金 9・出金 15。 */
export const DEMO_BANK_TRANSACTIONS: readonly DemoTransaction[] = [
  { daysAgo: 28, type: '2', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲｲﾝｻﾂ(ｶ', amountYen: 88_000 },
  { daysAgo: 28, type: '2', remarks: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', amountYen: 145 },
  { daysAgo: 26, type: '1', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲｺｳｴﾝｶｲ', amountYen: 30_000 },
  { daysAgo: 24, type: '2', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾚﾝﾀﾙ(ｶ', amountYen: 64_900 },
  { daysAgo: 24, type: '2', remarks: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', amountYen: 145 },
  { daysAgo: 22, type: '1', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾌﾞﾝｶﾌﾞ', amountYen: 5_000 },
  { daysAgo: 20, type: '1', remarks: 'ｺﾞｳｾｲﾀﾞｲｶﾞｸ ﾎｼﾞﾖｷﾝ', amountYen: 150_000 },
  { daysAgo: 18, type: '2', remarks: 'ATM ｼﾕﾂｷﾝ', amountYen: 30_000 },
  { daysAgo: 16, type: '2', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲｵﾝｷﾖｳｻ-ﾋﾞｽ', amountYen: 55_000 },
  { daysAgo: 16, type: '2', remarks: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', amountYen: 145 },
  { daysAgo: 14, type: '2', remarks: 'ﾃﾞﾋﾞﾂﾄ ｺﾞｳｾｲﾎ-ﾑｾﾝﾀ-', amountYen: 12_430 },
  { daysAgo: 13, type: '1', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲ ﾀﾛｳ', amountYen: 2_000 },
  { daysAgo: 11, type: '1', remarks: 'ATM ﾆﾕｳｷﾝ', amountYen: 12_000 },
  { daysAgo: 10, type: '2', remarks: 'ﾃﾞﾋﾞﾂﾄ ｺﾞｳｾｲｺﾋﾟ-', amountYen: 3_300 },
  { daysAgo: 9, type: '1', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾔｷﾕｳﾌﾞ', amountYen: 5_000 },
  { daysAgo: 8, type: '2', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾍﾞﾝﾄｳ', amountYen: 21_600 },
  { daysAgo: 8, type: '2', remarks: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', amountYen: 145 },
  { daysAgo: 5, type: '2', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾎｹﾝ(ｶ', amountYen: 8_000 },
  { daysAgo: 5, type: '2', remarks: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', amountYen: 145 },
  // 合成薬局（例）の請求 50,000 円（books.ts）に当たる入金。
  { daysAgo: 2, type: '1', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾔﾂｷﾖｸ', amountYen: 50_000 },
  // 合成ドラッグストア（例）の請求の残り 100,000 円（1 回目は CSV で取り込み済み）。
  { daysAgo: 1, type: '1', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾄﾞﾗﾂｸﾞｽﾄｱ(ｶ', amountYen: 100_000 },
  { daysAgo: 1, type: '2', remarks: 'ﾃﾞﾋﾞﾂﾄ ｺﾞｳｾｲﾌﾞﾝｸﾞ', amountYen: 4_180 },
  // 合成出版（例）の請求 100,000 円から振込手数料 440 円を引いた入金（差額を認めるかの判断の例）。
  { daysAgo: 0, type: '1', remarks: 'ﾌﾘｺﾐ ｺﾞｳｾｲｼﾕﾂﾊﾟﾝ', amountYen: 99_560 },
  { daysAgo: 0, type: '2', remarks: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', amountYen: 145 },
];

/** 明細の 1 行（日付の古い順。残高はその行のあと）。 */
export interface DemoStatementRow {
  date: string;
  type: '1' | '2';
  remarks: string;
  amountYen: number;
  balanceYen: number;
}

/** 明細の行（日付・残高つき）。最初に起動した日 `anchor` からの相対。 */
export function demoBankStatement(anchor: string): DemoStatementRow[] {
  let balance = OPENING_BALANCE;
  return DEMO_BANK_TRANSACTIONS.map((t) => {
    balance += t.type === '1' ? t.amountYen : -t.amountYen;
    return { date: shiftDay(anchor, -t.daysAgo), type: t.type, remarks: t.remarks, amountYen: t.amountYen, balanceYen: balance };
  });
}

const anchorFile = z.object({ version: z.literal(1), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) });

/** 明細の基準の日: 最初に起動した日。無いか読めないときは今日にして残す。 */
function anchorDay(dir: string, now: string): string {
  const file = join(dir, STATEMENT_FILE);
  try {
    if (existsSync(file)) return anchorFile.parse(JSON.parse(readFileSync(file, 'utf8'))).day;
  } catch {
    // 読めないファイルは、今日で作り直す（合成データだけ）。
  }
  const day = tokyoDate(now);
  writeFileDurable(file, `${JSON.stringify({ version: 1, day })}\n`);
  return day;
}

/** 模擬の銀行に向けた設定。bank.json からは作れない（environment 'demo' は validateBankConfig が受け付けない）。 */
function demoBankConfig(dir: string): BankConfig {
  return {
    environment: 'demo',
    accountType: 'corporation',
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    clientAuth: 'basic',
    // トークンの要求に添えるだけ（模擬の認可の画面は、いつも同じオリジンの /bank/callback に戻す）。
    redirectUri: `https://app.demo.invalid${BANK_CALLBACK_PATH}`,
    scopes: [...BANK_SCOPES],
    tokenKey: DEMO_BANK_TOKEN_KEY,
    tokenFile: join(dir, BANK_TOKEN_FILE),
    auditFile: join(dir, BANK_AUDIT_FILE),
    endpoints: { authorize: DEMO_BANK_AUTHORIZE_PATH, token: `${HOST}/oauth/token`, api: `${HOST}/api/v1` },
    requestGapMs: 0,
  };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json;charset=UTF-8' } });
const token = (kind: 'access' | 'refresh') => `demo-${kind}-${randomBytes(24).toString('base64url')}`;

export interface DemoBankClock {
  now: () => number;
  clock: () => string;
}

interface DemoAccount {
  accountId: string;
  branchCode: string;
  branchName: string;
  accountNumber: string | null;
  rows: DemoStatementRow[];
}

/** 模擬の銀行と、それにつないだ BankService。 */
export class DemoBank {
  readonly service: BankService;
  /** 模擬の銀行の API（トークンと照会）。グローバルの fetch は使わない。 */
  readonly fetch: BankFetch;
  readonly #accounts: DemoAccount[];
  readonly #codes = new Map<string, number>();
  readonly #now: () => number;

  constructor(dir: string, anchor: string, clock: DemoBankClock, bookRows: DemoStatementRow[]) {
    this.#accounts = [
      { accountId: ACCOUNT_ID, branchCode: '001', branchName: BRANCH_NAME, accountNumber: null, rows: demoBankStatement(anchor) },
      ...(bookRows.length > 0 ? [{ accountId: BOOK_ACCOUNT_ID, branchCode: '002', branchName: BOOK_BRANCH_NAME, accountNumber: DEMO_BOOK_ACCOUNT_NUMBER, rows: bookRows }] : []),
    ];
    this.#now = clock.now;
    this.fetch = ((input: string | URL | Request, init?: RequestInit) => Promise.resolve(this.#answer(input, init))) as BankFetch;
    this.service = new BankService(demoBankConfig(dir), { fetch: this.fetch, now: clock.now, clock: clock.clock });
  }

  /** 認可の画面（GET DEMO_BANK_AUTHORIZE_PATH）を足す。 */
  registerPages(app: FastifyInstance): void {
    app.get(DEMO_BANK_AUTHORIZE_PATH, async (request, reply) => {
      const q = (request.query ?? {}) as Record<string, unknown>;
      const state = typeof q.state === 'string' ? q.state : '';
      reply.header('Cache-Control', 'no-store').type('text/html; charset=utf-8');
      if (q.response_type !== 'code' || q.client_id !== CLIENT_ID || !STATE_PATTERN.test(state)) {
        return reply.code(400).send(authorizePage(null));
      }
      return reply.send(authorizePage({ code: this.#issueCode(), state }));
    });
  }

  #issueCode(): string {
    const now = this.#now();
    for (const [code, at] of this.#codes) if (now - at > CODE_TTL_MS) this.#codes.delete(code);
    while (this.#codes.size >= MAX_CODES) this.#codes.delete(this.#codes.keys().next().value!);
    const code = randomBytes(24).toString('base64url');
    this.#codes.set(code, now);
    return code;
  }

  #answer(input: string | URL | Request, init?: RequestInit): Response {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.origin !== HOST) return json(404, {});
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    if (url.pathname === '/oauth/token') return method === 'POST' ? this.#token(headers, typeof init?.body === 'string' ? init.body : '') : json(405, {});
    if (method !== 'GET') return json(405, {});
    if (!ACCESS_TOKEN.test(headers.get('x-access-token') ?? '')) return json(401, { errorCode: 'unauthorized' });
    if (url.pathname === '/api/v1/accounts') {
      return json(200, { accounts: this.#accounts.map(({ rows: _, ...a }) => ({ ...a, accountTypeCode: '01', accountTypeName: '普通預金' })) });
    }
    if (url.pathname === '/api/v1/accounts/balances') {
      return json(200, { balances: this.#accounts.map((a) => ({ accountId: a.accountId, balance: String(a.rows.at(-1)?.balanceYen ?? OPENING_BALANCE) })) });
    }
    if (url.pathname === '/api/v1/accounts/transactions') return this.#transactions(url.searchParams);
    return json(404, {});
  }

  #token(headers: Headers, body: string): Response {
    if (headers.get('authorization') !== `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`, 'utf8').toString('base64')}`) return json(401, { error: 'invalid_client' });
    const params = new URLSearchParams(body);
    const grant = params.get('grant_type');
    if (grant === 'authorization_code') {
      const code = params.get('code') ?? '';
      const issuedAt = this.#codes.get(code);
      // 一度だけ使える。
      this.#codes.delete(code);
      if (issuedAt === undefined || this.#now() - issuedAt > CODE_TTL_MS) return json(400, { error: 'invalid_grant' });
    } else if (grant === 'refresh_token') {
      if (!REFRESH_TOKEN.test(params.get('refresh_token') ?? '')) return json(400, { error: 'invalid_grant' });
    } else {
      return json(400, { error: 'unsupported_grant_type' });
    }
    return json(200, { access_token: token('access'), token_type: 'Bearer', expires_in: TOKEN_LIFE_SECONDS, refresh_token: token('refresh'), scope: BANK_SCOPES.join(' ') });
  }

  #transactions(q: URLSearchParams): Response {
    const from = q.get('dateFrom') ?? '';
    const to = q.get('dateTo') ?? '';
    const next = q.get('nextItemKey');
    const account = this.#accounts.find((a) => a.accountId === q.get('accountId'));
    if (!account || !/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || (next !== null && !/^\d{1,4}$/.test(next))) return json(400, {});
    const rows = account.rows.filter((r) => r.date >= from && r.date <= to);
    const start = next === null ? 0 : Number(next);
    const page = rows.slice(start, start + PAGE_SIZE);
    const more = start + PAGE_SIZE < rows.length;
    return json(200, {
      accountId: account.accountId,
      currencyCode: 'JPY',
      dateFrom: from,
      dateTo: to,
      hasNext: more,
      ...(more ? { nextItemKey: String(start + PAGE_SIZE) } : {}),
      transactions: page.map((r, i) => ({ transactionDate: r.date, valueDate: r.date, transactionType: r.type, amount: String(r.amountYen), remarks: r.remarks, balance: String(r.balanceYen), itemKey: String(start + i + 1) })),
    });
  }
}

/**
 * デモのデータのフォルダ `dataDir` の横に demo-bank/ を作り（あれば使い）、模擬の銀行を開く。最初は未接続。
 * `bookRows`: 帳簿の普通預金の明細（基準の日を受け取る。books-ledger.ts の demoBankLines）。
 */
export function openDemoBank(dataDir: string, now: string, clock: DemoBankClock = { now: () => Date.now(), clock: () => new Date().toISOString() }, bookRows: (anchor: string) => DemoStatementRow[] = () => []): DemoBank {
  const dir = join(dataDir, DEMO_BANK_DIR);
  const anchor = anchorDay(dir, now);
  return new DemoBank(dir, anchor, clock, bookRows(anchor));
}

const SCOPE_LABELS: Record<string, string> = { 'private:account': '口座の照会（残高・入出金明細）', 'private:virtual-account': '振込入金口座の照会・発行・変更' };

const PAGE_STYLE = [
  ':root{color-scheme:light dark;font-family:system-ui,-apple-system,"Segoe UI","Hiragino Sans","Yu Gothic UI",sans-serif;line-height:1.6}',
  'body{margin:0;background:#eef1f4;color:#1d2430}',
  'main{max-width:32rem;margin:3rem auto;padding:1.5rem 1.75rem;background:#fff;border-radius:12px;box-shadow:0 1px 4px rgba(0,0,0,.12)}',
  '.tag{display:inline-block;margin:0;padding:.1rem .7rem;border-radius:999px;background:#fff3cd;color:#664d03;font-size:.85rem;font-weight:700}',
  'h1{font-size:1.3rem;margin:.75rem 0 .5rem}',
  'ul{padding-left:1.25rem}',
  '.actions{display:flex;gap:.75rem;flex-wrap:wrap;margin:1.25rem 0 1rem}',
  '.actions a{display:inline-block;padding:.6rem 1.3rem;border-radius:8px;text-decoration:none;font-weight:700}',
  '.allow{background:#1f5fbf;color:#fff}',
  '.deny{border:1px solid #8a94a3;color:inherit}',
  '.note{font-size:.85rem;color:#505a69}',
  '@media (prefers-color-scheme:dark){body{background:#14181d;color:#e6e9ee}main{background:#1f252c;box-shadow:none}.note{color:#a9b1bc}}',
  '@media (max-width:480px){main{margin:0;border-radius:0;min-height:100vh;box-sizing:border-box}}',
].join('');

/** 模擬の銀行の認可の画面。スクリプトもフォームも使わない（アプリの CSP のまま）。クエリの値は埋めない（state は形を確かめたもの）。 */
function authorizePage(grant: { code: string; state: string } | null): string {
  const body = grant
    ? [
        '<h1>模擬の銀行：接続の許可</h1>',
        '<p>これはデモ用の模擬の銀行の画面です。実際の銀行には接続しません。ログインも要りません。</p>',
        '<p>基盤（デモ）が、次の照会の許可を求めています。振込の権限は求めていません。</p>',
        `<ul>${BANK_SCOPES.map((s) => `<li>${SCOPE_LABELS[s] ?? s}</li>`).join('')}</ul>`,
        '<div class="actions">',
        `<a class="allow" href="${BANK_CALLBACK_PATH}?code=${encodeURIComponent(grant.code)}&amp;state=${encodeURIComponent(grant.state)}">許可する</a>`,
        `<a class="deny" href="${BANK_CALLBACK_PATH}?error=access_denied&amp;state=${encodeURIComponent(grant.state)}">許可しない</a>`,
        '</div>',
        '<p class="note">「許可する」を押すと基盤に戻り、接続が完了します。読める入出金明細は合成のデータです。</p>',
      ]
    : ['<h1>模擬の銀行：接続できません</h1>', '<p>要求の形が正しくありません。基盤の設定の「銀行の連携」から、もう一度「銀行と接続する」を押してください。</p>'];
  return [
    '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>模擬の銀行（デモ）</title><style>${PAGE_STYLE}</style></head>`,
    '<body><main><p class="tag">デモ（模擬の銀行）</p>',
    ...body,
    '</main></body></html>',
  ].join('');
}
