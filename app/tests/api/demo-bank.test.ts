import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { DEMO_BANK_AUTHORIZE_PATH, DEMO_BANK_DIR, DEMO_BANK_TRANSACTIONS, openDemoBank } from '../../src/server/demo-extras/bank.js';
import { FULL_USER_ID } from '../../src/server/demo-extras/context.js';
import { SESSION_COOKIE } from '../../src/server/http/app.js';
import { composeServer, type ServerRuntime } from '../../src/server/runtime.js';
import { tokyoDate } from '../../src/shared/payments.js';
import { ADMIN, EDITOR_A, EDITOR_C, NOACCESS_D, TEST_HOST, VIEWER_B } from '../helpers.js';

// 銀行の連携のデモ（2026-12-16, src/server/demo-extras/bank.ts）: the demo with its full data connects to a mock bank in
// this process (the real BankService, a fake fetch, an authorization page of its own) and imports its statement into
// 入金確認. Nothing goes out: the global fetch is watched and must never be called. The basic demo has no bank at all.

let dir: string;
let globalFetch: MockInstance<typeof fetch>;
let fetched: string[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'iyakusai-demo-bank-'));
  fetched = [];
  globalFetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    fetched.push(String(input instanceof Request ? input.url : input));
    throw new Error('the demo must not call the global fetch');
  });
});
afterEach(() => {
  globalFetch.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const start = (data: 'full' | 'basic') => composeServer(loadConfig({ SMM_AUTH_MODE: 'demo', SMM_DATA_FILE: join(dir, 'state.json') }, { demoData: data }));

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; body: string; json: any; headers: Record<string, unknown> };

async function call(runtime: ServerRuntime, userId: string | null, method: 'GET' | 'POST', url: string, body?: unknown): Promise<Res> {
  const res = await runtime.app.inject({
    method,
    url,
    headers: {
      host: TEST_HOST,
      ...(userId ? { cookie: `${SESSION_COOKIE}=${userId}` } : {}),
      ...(method === 'POST' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1', 'content-type': 'application/json' } : {}),
    },
    ...(method === 'POST' ? { payload: JSON.stringify(body ?? {}) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON (the authorization page)
  }
  return { status: res.statusCode, body: res.body, json, headers: res.headers };
}

/** 接続する → 模擬の認可の画面 → 「許可する」の行き先（/bank/callback?code&state）を、画面が送るとおりに送る。 */
async function connect(runtime: ServerRuntime, userId: string): Promise<Res> {
  const started = await call(runtime, userId, 'POST', '/api/bank/oauth/start');
  expect(started.status, started.body).toBe(200);
  const authorizeUrl = started.json.authorizeUrl as string;
  expect(authorizeUrl.startsWith(`${DEMO_BANK_AUTHORIZE_PATH}?`)).toBe(true);
  const page = await call(runtime, null, 'GET', authorizeUrl);
  expect(page.status).toBe(200);
  expect(page.headers['cache-control']).toBe('no-store');
  expect(page.body).toContain('デモ（模擬の銀行）');
  expect(page.body).toContain('実際の銀行には接続しません');
  const allow = /href="(\/bank\/callback\?code=[^"]+)"/.exec(page.body)?.[1];
  expect(allow).toBeDefined();
  const back = new URLSearchParams(allow!.replaceAll('&amp;', '&').split('?')[1]);
  return call(runtime, userId, 'POST', '/api/bank/oauth/complete', { state: back.get('state'), code: back.get('code') });
}

describe('銀行の連携 in the demo with its full data', () => {
  it('connects through the mock authorization page, checks the account and imports the statement into 入金確認', async () => {
    const runtime = await start('full');
    try {
      const before = await call(runtime, FULL_USER_ID, 'GET', '/api/bank/status');
      expect(before.status, before.body).toBe(200);
      expect(before.json).toMatchObject({ configured: true, environment: 'demo', environmentLabel: 'デモ（模擬の銀行。実際の銀行には接続しません）', state: 'disconnected', canConnect: true, canCheck: true });
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/payments/statements/bank')).json).toMatchObject({ available: false });

      // A state the app never issued, or another client: the page refuses and gives no code.
      const refused = await call(runtime, null, 'GET', `${DEMO_BANK_AUTHORIZE_PATH}?response_type=code&client_id=other&state=${'a'.repeat(43)}`);
      expect(refused.status).toBe(400);
      expect(refused.body).not.toContain('/bank/callback?code=');

      // 「許可しない」: back with an error, still not connected.
      const denyPage = await call(runtime, null, 'GET', (await call(runtime, FULL_USER_ID, 'POST', '/api/bank/oauth/start')).json.authorizeUrl);
      const deny = new URLSearchParams(/href="\/bank\/callback\?(error=access_denied[^"]+)"/.exec(denyPage.body)![1]!.replaceAll('&amp;', '&'));
      const denied = await call(runtime, FULL_USER_ID, 'POST', '/api/bank/oauth/complete', { state: deny.get('state'), error: deny.get('error') });
      expect(denied.status, denied.body).toBe(502);
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/bank/status')).json).toMatchObject({ state: 'disconnected' });

      const connected = await connect(runtime, FULL_USER_ID);
      expect(connected.status, connected.body).toBe(200);
      expect(connected.json).toMatchObject({ state: 'connected', connectedBy: '全権限デモ', refreshable: true, scopes: ['private:account', 'private:virtual-account'] });
      expect(connected.body).not.toMatch(/demo-(access|refresh)-/);

      const checked = await call(runtime, FULL_USER_ID, 'POST', '/api/bank/check');
      expect(checked.status, checked.body).toBe(200);
      expect(checked.json.accounts).toEqual([
        { branchName: '模擬支店（デモ）', accountTypeName: '普通預金', accountNumberLast4: null, balanceYen: expect.any(Number) },
        // The books' 普通預金 (2026-12-24): 会計 › 銀行明細 reads this one, by its made-up 口座番号.
        { branchName: '模擬第二支店（デモ）', accountTypeName: '普通預金', accountNumberLast4: '0002', balanceYen: expect.any(Number) },
      ]);

      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/payments/statements/bank')).json).toMatchObject({ available: true, environmentLabel: 'デモ（模擬の銀行。実際の銀行には接続しません）' });
      // The screen's default period: the last 30 days.
      const today = tokyoDate();
      const period = { dateFrom: tokyoDate(Date.now() - 30 * 86_400_000), dateTo: today };
      const preview = await call(runtime, FULL_USER_ID, 'POST', '/api/payments/statements/bank', { dryRun: true, ...period });
      expect(preview.status, preview.body).toBe(200);
      const deposits = DEMO_BANK_TRANSACTIONS.filter((t) => t.type === '1').length;
      expect(preview.json.counts).toEqual({ new: deposits, duplicate: 0, withdrawal: DEMO_BANK_TRANSACTIONS.length - deposits, unreadable: 0 });
      expect(preview.json.account).toEqual({ branchName: '模擬支店（デモ）', accountTypeName: '普通預金', accountNumberLast4: null });
      const imported = await call(runtime, FULL_USER_ID, 'POST', '/api/payments/statements/bank', { dryRun: false, ...period, planToken: preview.json.planToken });
      expect(imported.status, imported.body).toBe(200);
      // Read again, the same rows are the ones already imported.
      expect((await call(runtime, FULL_USER_ID, 'POST', '/api/payments/statements/bank', { dryRun: true, ...period })).json.counts).toMatchObject({ new: 0, duplicate: deposits });

      // 入金確認: the mock deposits stand against the unpaid synthetic invoices (demo-extras/books.ts).
      const overview = (await call(runtime, FULL_USER_ID, 'GET', '/api/payments/overview')).json as { unpaid: Array<{ id: string; orgName: string }>; unmatched: Array<{ id: string; description: string; amountYen: number }> };
      const pharmacy = overview.unmatched.find((d) => d.description === 'フリコミ ゴウセイヤツキヨク' && d.amountYen === 50_000);
      expect(pharmacy).toBeDefined();
      const forDeposit = (await call(runtime, FULL_USER_ID, 'GET', `/api/payments/deposits/${pharmacy!.id}`)).json;
      expect(forDeposit.candidates[0].invoice).toMatchObject({ orgName: '合成薬局（例）', amountYen: 50_000 });
      const publisher = overview.unpaid.find((i) => i.orgName === '合成出版（例）');
      const forInvoice = (await call(runtime, FULL_USER_ID, 'GET', `/api/payments/invoices/${publisher!.id}`)).json;
      expect(forInvoice.candidates[0].deposit).toMatchObject({ description: 'フリコミ ゴウセイシユツパン', amountYen: 99_560 });

      // The tokens sit encrypted beside the demo data; the screen and the audit file never carry one.
      const files = readdirSync(join(dir, DEMO_BANK_DIR));
      expect(files).toEqual(expect.arrayContaining(['bank-tokens.json', 'bank-audit.jsonl', 'demo-statement.json']));
      expect(readFileSync(join(dir, DEMO_BANK_DIR, 'bank-tokens.json'), 'utf8')).not.toMatch(/demo-(access|refresh)-/);
      expect(readFileSync(join(dir, DEMO_BANK_DIR, 'bank-audit.jsonl'), 'utf8')).not.toMatch(/demo-(access|refresh)-/);

      const disconnected = await call(runtime, FULL_USER_ID, 'POST', '/api/bank/disconnect');
      expect(disconnected.json).toMatchObject({ state: 'disconnected' });
      expect(fetched).toEqual([]);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);

  it('reads the statement of the books’ 普通預金 into 会計 › 銀行明細: only the lines after those imported', async () => {
    const version = process.env.SMM_DEMO_BOOKS_VERSION;
    process.env.SMM_DEMO_BOOKS_VERSION = '2';
    let runtime: ServerRuntime | null = null;
    try {
      runtime = await start('full');
      const get = async (url: string) => (await call(runtime!, FULL_USER_ID, 'GET', url)).json;
      const features = await get('/api/books/features');
      const on = await runtime.app.inject({
        method: 'PUT',
        url: '/api/books/features',
        headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${FULL_USER_ID}`, origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ expectedVersion: features.version, key: 'statements', enabled: true }),
      });
      expect(on.statusCode, on.body).toBe(200);
      const account = (await get('/api/books/ledger/statements')).accounts.find((a: { name: string }) => a.name === '普通預金') as { accountId: string; lastDate: string; counts: { open: number } };
      const API = '/api/books/ledger/statements/bank';
      expect(await get(`${API}?accountId=${account.accountId}`)).toMatchObject({ available: false, message: expect.stringContaining('まだ接続していません') });
      expect((await connect(runtime, FULL_USER_ID)).json).toMatchObject({ state: 'connected' });
      const offered = await get(`${API}?accountId=${account.accountId}`);
      expect(offered).toMatchObject({ available: true, dateFrom: account.lastDate, dateTo: tokyoDate() });
      const period = { accountId: account.accountId, dateFrom: offered.dateFrom, dateTo: offered.dateTo };
      const preview = (await call(runtime, FULL_USER_ID, 'POST', API, { dryRun: true, ...period })).json;
      expect(preview.counts).toMatchObject({ new: 3, newIn: 1, newOut: 2, unreadable: 0, sameAs: 1 });
      expect(preview.bankAccount).toMatchObject({ branchName: '模擬第二支店（デモ）', accountNumberLast4: '0002' });
      // From the first line on, nothing of the demo's own statement comes in twice.
      const whole = (await call(runtime, FULL_USER_ID, 'POST', API, { dryRun: true, ...period, dateFrom: tokyoDate(Date.now() - 360 * 86_400_000) })).json;
      expect(whole.counts).toMatchObject({ new: 3, sameAs: 1 });
      expect((await call(runtime, FULL_USER_ID, 'POST', API, { dryRun: false, ...period, planToken: preview.planToken })).status).toBe(200);
      const after = (await get('/api/books/ledger/statements')).accounts.find((a: { name: string }) => a.name === '普通預金') as typeof account;
      expect(after.counts.open).toBe(account.counts.open + 3);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await runtime?.app.close();
      if (version === undefined) delete process.env.SMM_DEMO_BOOKS_VERSION;
      else process.env.SMM_DEMO_BOOKS_VERSION = version;
    }
  }, 60_000);

  it('keeps the connection over a restart, and refuses the other personas as with bank.json', async () => {
    let runtime = await start('full');
    expect((await connect(runtime, FULL_USER_ID)).json).toMatchObject({ state: 'connected' });
    await runtime.app.close();
    runtime = await start('full');
    try {
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/bank/status')).json).toMatchObject({ state: 'connected' });
      expect((await call(runtime, FULL_USER_ID, 'POST', '/api/bank/check')).status).toBe(200);

      // No accounting permission and no access management: no bank at all.
      for (const persona of [EDITOR_A, NOACCESS_D]) {
        expect((await call(runtime, persona, 'GET', '/api/bank/status')).status, persona).toBe(403);
        expect((await call(runtime, persona, 'POST', '/api/bank/oauth/start')).status, persona).toBe(403);
        expect((await call(runtime, persona, 'POST', '/api/payments/statements/bank', { dryRun: true, dateFrom: tokyoDate(), dateTo: tokyoDate() })).status, persona).toBe(403);
      }
      // 会計を見る (B) and 会計の確定 (C) see the state and check, but do not connect or disconnect.
      for (const persona of [VIEWER_B, EDITOR_C]) {
        expect((await call(runtime, persona, 'GET', '/api/bank/status')).json, persona).toMatchObject({ canConnect: false, canCheck: true, redirectUri: null });
        expect((await call(runtime, persona, 'POST', '/api/bank/oauth/start')).status, persona).toBe(403);
        expect((await call(runtime, persona, 'POST', '/api/bank/disconnect')).status, persona).toBe(403);
      }
      // The access-only administrator (R13) may connect, as on the real server, but not check (no 会計を見る).
      expect((await call(runtime, ADMIN, 'GET', '/api/bank/status')).json).toMatchObject({ canConnect: true, canCheck: false });
      expect((await call(runtime, ADMIN, 'POST', '/api/bank/check')).status).toBe(403);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 60_000);
});

describe('the mock bank itself', () => {
  it('uses a code once, renews the token past half its life and reads the statement over its pages', async () => {
    let t = Date.parse('2026-12-16T01:00:00Z');
    const bank = openDemoBank(dir, new Date(t).toISOString(), { now: () => t, clock: () => new Date(t).toISOString() });
    const app = Fastify();
    bank.registerPages(app);
    try {
      const page = await app.inject({ method: 'GET', url: bank.service.start('u-full') });
      const back = new URLSearchParams(/href="\/bank\/callback\?(code=[^"]+)"/.exec(page.body)![1]!.replaceAll('&amp;', '&'));
      const grant = { state: back.get('state')!, code: back.get('code')! };
      await bank.service.complete('u-full', grant);
      const first = bank.service.status();
      expect(first).toMatchObject({ state: 'connected', refreshable: true, lastRefreshedAt: null });
      // The same code again: the state is used up, and the mock bank would refuse the code too.
      await expect(bank.service.complete('u-full', grant)).rejects.toThrow();

      t += 20 * 86_400_000;
      const read = await bank.service.statement('u-full', '2026-11-01', '2026-12-16', 3_000);
      expect(read.transactions).toHaveLength(DEMO_BANK_TRANSACTIONS.length);
      expect(read.account).toEqual({ branchName: '模擬支店（デモ）', accountTypeName: '普通預金', accountNumberLast4: null });
      const renewed = bank.service.status();
      expect(renewed.state).toBe('connected');
      expect(renewed.lastRefreshedAt).toBe(new Date(t).toISOString());
      expect(renewed.accessTokenExpiresAt).not.toBe(first.accessTokenExpiresAt);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('接続試験 in the demo', () => {
  it('is not there: only the bank\'s 開発環境 has it', async () => {
    const runtime = await start('full');
    try {
      expect((await call(runtime, FULL_USER_ID, 'GET', '/api/bank/connection-test')).status).toBe(404);
      expect((await call(runtime, FULL_USER_ID, 'POST', '/api/bank/connection-test/run', { id: 64 })).status).toBe(404);
    } finally {
      await runtime.app.close();
    }
  }, 30_000);
});

describe('銀行の連携 in the basic demo', () => {
  it('does not exist: the routes answer 404 (the settings part hides itself) and 入金確認 offers the CSV only', async () => {
    const runtime = await start('basic');
    try {
      expect((await call(runtime, ADMIN, 'GET', '/api/bank/status')).status).toBe(404);
      expect((await call(runtime, ADMIN, 'POST', '/api/bank/oauth/start')).status).toBe(404);
      expect((await call(runtime, null, 'GET', `${DEMO_BANK_AUTHORIZE_PATH}?response_type=code&client_id=demo-client-0001&state=${'a'.repeat(43)}`)).status).toBe(404);
      expect((await call(runtime, EDITOR_C, 'GET', '/api/payments/statements/bank')).json).toEqual({ available: false, environmentLabel: null, message: '銀行の連携が設定されていません。' });
      expect(readdirSync(dir)).not.toContain(DEMO_BANK_DIR);
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      await runtime.app.close();
    }
  }, 30_000);
});
