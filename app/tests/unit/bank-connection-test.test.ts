import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BankTestInput } from '../../src/shared/bank.js';
import { BankTestLog } from '../../src/server/bank/connection-log.js';
import { BankConnectionTest } from '../../src/server/bank/connection-test.js';
import { validateBankConfig, type BankConfig } from '../../src/server/bank/config.js';
import { BankService } from '../../src/server/bank/service.js';

// 接続試験 without HTTP: every API of the bank's test sheet against a fake 開発環境 in this process. Synthetic client,
// tokens, accounts and names only; no request leaves the process.

const SECRET = 'synthetic-secret-0001-abcdef';
const T0 = Date.parse('2026-12-22T03:00:00.000Z');
const BASE = 'https://stg-api.gmo-aozora.com/ganb/api/corporation/v1';
const ACCOUNT_ID = '101019876543';
const VA_ID = '5021099622';
const HOLDER = 'ｺﾞｳｾｲｲｲﾝｶｲ';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-bank-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const config = (environment: string): BankConfig => validateBankConfig({ version: 1, environment, clientId: 'synthetic-client-0001', redirectUri: 'https://app.example.invalid/bank/callback' }, dir, SECRET, randomBytes(32));

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string;
}
type Answer = { status: number; body: unknown } | 'network' | (() => Promise<Response>);

const va = (changes: Record<string, unknown> = {}) => ({ vaId: VA_ID, vaBranchCode: '502', vaAccountNumber: '1099622', vaHolderNameKana: HOLDER, vaTypeCode: '2', vaTypeName: '継続型', vaStatusCode: '1', vaStatusName: '利用可能', vaStatusChangePossibleCode: '1', raId: ACCOUNT_ID, ...changes });

/** The bank's normal answers (法人口座編 1.21.0), by path. `next` answers the coming requests of a path first. */
function fakeBank() {
  const calls: Call[] = [];
  const next: Record<string, Answer[]> = {};
  let grants = 0;
  const normal: Record<string, () => { status: number; body: unknown }> = {
    '/token': () => ({ status: 200, body: { access_token: `synthetic-access-${(grants += 1)}`, expires_in: 3600, refresh_token: `synthetic-refresh-${grants}`, scope: 'private:account private:virtual-account' } }),
    '/accounts': () => ({ status: 200, body: { accounts: [
      { accountId: ACCOUNT_ID, branchName: '合成支店', accountTypeCode: '01', accountTypeName: '普通預金（有利息）', accountNumber: '9876543' },
      { accountId: '101119876543', branchName: '合成支店', accountTypeCode: '11', accountTypeName: '円定期預金', accountNumber: '9876543' },
    ] } }),
    '/accounts/balances': () => ({ status: 200, body: { balances: [{ accountId: ACCOUNT_ID, balance: '1500000' }] } }),
    '/accounts/transactions': () => ({ status: 200, body: { hasNext: false, transactions: [{ transactionDate: '2026-12-01', transactionType: '1', amount: '30000', remarks: '合成の入金' }] } }),
    '/accounts/deposit-transactions': () => ({ status: 200, body: { accountId: ACCOUNT_ID, hasNext: true, nextItemKey: '20261201000000000001', count: '2', paymentArrivals: [{ amount: '1' }, { amount: '2' }] } }),
    '/accounts/transactions/zengin-format': () => ({ status: 200, body: { accountId: ACCOUNT_ID, accountNumber: '9876543', hasNext: false, transactions: [] } }),
    '/va/list': () => ({ status: 200, body: { hasNext: false, count: '1', vAccounts: [va()] } }),
    '/va/deposit-transactions': () => ({ status: 200, body: { raId: ACCOUNT_ID, hasNext: false, vaTransactions: [{ vaId: VA_ID, depositAmount: '10000' }] } }),
    '/va/issue': () => ({ status: 201, body: { vaTypeCode: '2', vaTypeName: '継続型', vaHolderNameKana: HOLDER, vaList: [{ vaId: '5021099701', vaAccountNumber: '1099701' }, { vaId: '5021099702', vaAccountNumber: '1099702' }] } }),
    '/va/status-change': () => ({ status: 200, body: { vAccounts: [va({ vaStatusCode: '2', vaStatusName: '停止中', vaStatusChangePossibleCode: '2' })] } }),
    '/va/holdername-setting': () => ({ status: 200, body: { vaHolderNameResults: [{ vaId: VA_ID, vaHolderNameKana: `${HOLDER}ﾃｽﾄ`, resultCode: '1' }] } }),
    '/va/close-request': () => ({ status: 200, body: { acceptDate: '2026-12-22' } }),
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ method: init?.method ?? 'GET', url, headers: { ...(init?.headers as Record<string, string>) }, body: typeof init?.body === 'string' ? init.body : '' });
    expect(init?.redirect).toBe('error');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const where = url.startsWith(BASE) ? new URL(url).pathname.slice(new URL(BASE).pathname.length) : url.endsWith('/ganb/api/auth/v1/token') ? '/token' : url;
    const answer = next[where]?.shift() ?? normal[where]?.() ?? { status: 404, body: {} };
    if (answer === 'network') throw new TypeError('fetch failed');
    if (typeof answer === 'function') return answer();
    return new Response(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  return { calls, next, fetchImpl };
}

async function connected() {
  const clock = { now: T0 };
  const bank = fakeBank();
  const starts: number[] = [];
  const service = new BankService(config('development'), {
    fetch: (async (input, init) => {
      starts.push(clock.now);
      return bank.fetchImpl(input, init);
    }) as typeof fetch,
    now: () => clock.now,
    clock: () => new Date(clock.now).toISOString(),
    sleep: async (ms) => {
      clock.now += ms;
    },
  });
  const state = new URL(service.start('chair')).searchParams.get('state')!;
  await service.complete('chair', { state, code: 'synthetic-code' });
  const test = service.connectionTest!;
  const run = (input: BankTestInput) => test.run('chair', input);
  const account = async () => {
    await run({ id: 13 });
    return test.view().accounts[0]!.ref;
  };
  const virtual = async () => {
    await run({ id: 59, account: null });
    return test.view().virtualAccounts[0]!.ref;
  };
  /** The requests from here on. */
  const mark = () => {
    const from = bank.calls.length;
    return () => bank.calls.slice(from);
  };
  return { clock, bank, service, test, run, account, virtual, mark, starts };
}

const logText = () => readFileSync(path.join(dir, 'bank-connection-test.jsonl'), 'utf8');
const lines = () => logText().trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
const PERIOD = { dateFrom: '2026-12-01', dateTo: '2026-12-22' };

describe('each API of the test sheet', () => {
  it('records the authorization and the first token when the bank is connected (5, 6)', async () => {
    const { service, test, bank } = await connected();
    expect(bank.calls.map((c) => [c.method, c.url])).toEqual([['POST', 'https://stg-api.gmo-aozora.com/ganb/api/auth/v1/token']]);
    expect(Object.fromEntries(new URLSearchParams(bank.calls[0]!.body))).toEqual({ grant_type: 'authorization_code', code: 'synthetic-code', redirect_uri: 'https://app.example.invalid/bank/callback' });
    const view = test.view();
    expect(view.tests.find((t) => t.id === 5)!.last).toMatchObject({ ok: true, status: null, actor: 'chair' });
    expect(view.tests.find((t) => t.id === 6)!.last).toMatchObject({ ok: true, status: 200, actor: 'chair' });
    const state = new URL(service.start('chair')).searchParams.get('state')!;
    await expect(service.complete('chair', { state, error: 'access_denied' })).rejects.toThrow(/許可されませんでした/);
    expect(test.view().tests.find((t) => t.id === 5)).toMatchObject({ last: { ok: false }, lastOk: { ok: true } });
  });

  it('renews the token before its time when asked (7)', async () => {
    const { service, run, mark } = await connected();
    const sent = mark();
    expect(await run({ id: 7 })).toMatchObject({ test: 7, ok: true, status: 200, actor: 'chair' });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]).toMatchObject({ method: 'POST', url: 'https://stg-api.gmo-aozora.com/ganb/api/auth/v1/token' });
    expect(Object.fromEntries(new URLSearchParams(sent()[0]!.body))).toEqual({ grant_type: 'refresh_token', refresh_token: 'synthetic-refresh-1' });
    expect(await service.accessToken()).toBe('synthetic-access-2');
    expect(readFileSync(path.join(dir, 'bank-audit.jsonl'), 'utf8')).toContain('"action":"refreshed","actor":"chair"');
  });

  it('reads the accounts and offers only 円普通預金 for the statements (13, 14)', async () => {
    const { test, run, mark } = await connected();
    const sent = mark();
    expect(await run({ id: 13 })).toMatchObject({ ok: true, status: 200, count: 2 });
    expect(await run({ id: 14 })).toMatchObject({ ok: true, status: 200, count: 1 });
    expect(sent().map((c) => [c.method, c.url, c.headers['x-access-token']])).toEqual([
      ['GET', `${BASE}/accounts`, 'synthetic-access-1'],
      ['GET', `${BASE}/accounts/balances`, 'synthetic-access-1'],
    ]);
    expect(test.view().accounts.map((a) => a.label)).toEqual(['下4桁 6543・合成支店・普通預金（有利息）']);
  });

  it.each([
    [15, '/accounts/transactions', 1, ''],
    [16, '/accounts/deposit-transactions', 2, '続きのページがあります'],
    [17, '/accounts/transactions/zengin-format', 0, ''],
  ] as const)('reads one account and period by GET (%i)', async (id, where, count, note) => {
    const { run, account, mark } = await connected();
    const ref = await account();
    const sent = mark();
    const result = await run({ id, account: ref, ...PERIOD });
    expect(result).toMatchObject({ ok: true, status: 200, count });
    expect(result.note).toContain(note);
    expect(sent()).toHaveLength(1);
    const url = new URL(sent()[0]!.url);
    expect([sent()[0]!.method, url.origin + url.pathname]).toEqual(['GET', BASE + where]);
    expect(Object.fromEntries(url.searchParams)).toEqual({ accountId: ACCOUNT_ID, ...PERIOD });
    expect(sent()[0]!.headers).toMatchObject({ 'x-access-token': 'synthetic-access-1', Accept: 'application/json;charset=UTF-8' });
  });

  it('lists the virtual accounts by POST, all or of one account (59)', async () => {
    const { run, account, test, mark } = await connected();
    const ref = await account();
    const sent = mark();
    expect(await run({ id: 59, account: null })).toMatchObject({ ok: true, status: 200, count: 1 });
    await run({ id: 59, account: ref });
    expect(sent().map((c) => [c.method, c.url, JSON.parse(c.body)])).toEqual([
      ['POST', `${BASE}/va/list`, {}],
      ['POST', `${BASE}/va/list`, { raId: ACCOUNT_ID }],
    ]);
    expect(sent()[0]!.headers).toMatchObject({ 'Content-Type': 'application/json;charset=UTF-8', 'x-access-token': 'synthetic-access-1' });
    expect(test.view().virtualAccounts).toEqual([{ ref: expect.any(String), label: `下4桁 9622・継続型・利用可能・${HOLDER}`, changeable: '1' }]);
  });

  it('reads the deposits of a parent account or of one virtual account (60)', async () => {
    const { run, account, virtual, mark } = await connected();
    const [parent, one] = [await account(), await virtual()];
    const sent = mark();
    expect(await run({ id: 60, target: parent, ...PERIOD })).toMatchObject({ ok: true, count: 1 });
    await run({ id: 60, target: one, ...PERIOD });
    expect(sent().map((c) => c.method)).toEqual(['GET', 'GET']);
    expect(sent().map((c) => new URL(c.url).pathname)).toEqual(Array(2).fill('/ganb/api/corporation/v1/va/deposit-transactions'));
    expect(sent().map((c) => Object.fromEntries(new URL(c.url).searchParams))).toEqual([{ raId: ACCOUNT_ID, ...PERIOD }, { vaId: VA_ID, ...PERIOD }]);
  });

  it('issues, with a name in half-width kana only when one is given (61)', async () => {
    const { run, account, mark } = await connected();
    const ref = await account();
    const sent = mark();
    expect(await run({ id: 61, account: ref, type: '2', count: 2, holderName: 'テストだいがく', position: '2' })).toMatchObject({ ok: true, status: 201, count: 2, note: expect.stringContaining('9701・9702') });
    await run({ id: 61, account: ref, type: '1', count: 1, holderName: '', position: '1' });
    expect(sent().map((c) => [c.method, c.url, JSON.parse(c.body)])).toEqual([
      ['POST', `${BASE}/va/issue`, { vaTypeCode: '2', issueRequestCount: '2', raId: ACCOUNT_ID, vaHolderNameKana: 'ﾃｽﾄﾀﾞｲｶﾞｸ', vaHolderNamePos: '2' }],
      ['POST', `${BASE}/va/issue`, { vaTypeCode: '1', issueRequestCount: '1', raId: ACCOUNT_ID }],
    ]);
  });

  it('changes the state of one virtual account and offers what can come next (62)', async () => {
    const { run, virtual, test, mark } = await connected();
    const ref = await virtual();
    const sent = mark();
    expect(await run({ id: 62, target: ref, change: '1' })).toMatchObject({ ok: true, status: 200, note: '停止：下4桁 9622 は「停止中」になりました。' });
    expect(sent().map((c) => [c.method, c.url, JSON.parse(c.body)])).toEqual([['POST', `${BASE}/va/status-change`, { vaStatusChangeCode: '1', vaIdList: [{ vaId: VA_ID }] }]]);
    // The same account keeps its ref.
    expect(test.view().virtualAccounts).toEqual([{ ref, label: `下4桁 9622・継続型・停止中・${HOLDER}`, changeable: '2' }]);
  });

  it('sets and removes the additional name, and reads the result inside the 200 (63)', async () => {
    const { run, virtual, bank, mark } = await connected();
    const ref = await virtual();
    const sent = mark();
    expect(await run({ id: 63, target: ref, change: '1', holderName: 'テスト', position: '1' })).toMatchObject({ ok: true, status: 200, count: 1 });
    await run({ id: 63, target: ref, change: '2', holderName: 'テスト', position: '2' });
    expect(sent().map((c) => [c.method, c.url, JSON.parse(c.body)])).toEqual([
      ['POST', `${BASE}/va/holdername-setting`, { vaHolderNameChangeCode: '1', vaHolderNameSettingList: [{ vaId: VA_ID, vaHolderNameKana: 'ﾃｽﾄ', vaHolderNamePos: '1' }] }],
      ['POST', `${BASE}/va/holdername-setting`, { vaHolderNameChangeCode: '2', vaHolderNameSettingList: [{ vaId: VA_ID }] }],
    ]);
    bank.next['/va/holdername-setting'] = [{ status: 200, body: { vaHolderNameResults: [{ vaId: VA_ID, resultCode: '2' }] } }];
    expect(await run({ id: 63, target: ref, change: '1', holderName: 'テスト', position: '1' })).toMatchObject({ ok: false, status: 200, note: expect.stringContaining('失敗') });
  });

  it('asks for the end of the contract with an empty body (64)', async () => {
    const { run, mark } = await connected();
    const sent = mark();
    expect(await run({ id: 64 })).toMatchObject({ ok: true, status: 200, note: '解約の申込みを受け付けました（受付日 2026-12-22）。' });
    expect(sent().map((c) => [c.method, c.url, c.body])).toEqual([['POST', `${BASE}/va/close-request`, '{}']]);
  });

  it('refuses what cannot be asked before the bank is reached', async () => {
    const { run, account, virtual, mark } = await connected();
    const [parent, one] = [await account(), await virtual()];
    const sent = mark();
    await expect(run({ id: 15, account: 'unknown', ...PERIOD })).rejects.toMatchObject({ code: 'conflict' });
    await expect(run({ id: 62, target: parent, change: '3' })).rejects.toMatchObject({ code: 'conflict' });
    await expect(run({ id: 16, account: parent, dateFrom: '2026-12-22', dateTo: '2026-12-01' })).rejects.toMatchObject({ code: 'validation' });
    await expect(run({ id: 17, account: parent, dateFrom: '2026-02-30', dateTo: '2026-12-01' })).rejects.toMatchObject({ code: 'validation' });
    await expect(run({ id: 61, account: parent, type: '2', count: 1, holderName: '合成', position: '1' })).rejects.toMatchObject({ code: 'validation' });
    await expect(run({ id: 63, target: one, change: '1', holderName: ' ', position: '1' })).rejects.toMatchObject({ code: 'validation' });
    expect(sent()).toEqual([]);
  });
});

describe('only the 開発環境', () => {
  it('has no connection test and no record with another bank, and cannot be given one', async () => {
    const bank = fakeBank();
    const deps = { fetch: bank.fetchImpl, now: () => T0, clock: () => new Date(T0).toISOString() };
    for (const c of [config('sunabar'), { ...config('sunabar'), environment: 'demo' as const }]) {
      const service = new BankService(c, deps);
      expect(service.connectionTest).toBeNull();
      const state = new URL(service.start('chair'), 'https://app.example.invalid').searchParams.get('state')!;
      await expect(service.complete('chair', { state, error: 'access_denied' })).rejects.toThrow();
      expect(() => new BankConnectionTest(c, { fetch: bank.fetchImpl, log: new BankTestLog(path.join(dir, 'x.jsonl'), deps.clock), withToken: (use) => use('synthetic'), renew: async () => undefined })).toThrow(/development/);
    }
    expect(existsSync(path.join(dir, 'bank-connection-test.jsonl'))).toBe(false);
    expect(bank.calls).toEqual([]);
  });
});

describe('a request that changes something is sent once', () => {
  const issue = (account: string): BankTestInput => ({ id: 61, account, type: '2', count: 1, holderName: '', position: '1' });

  it.each([
    ['the network fails', 'network', null],
    ['the gateway times out', { status: 504, body: {} }, 504],
    ['the answer cannot be read', { status: 201, body: 'not json' }, 201],
  ] as const)('says the outcome is unknown when %s', async (_name, answer, status) => {
    const { run, account, bank, mark } = await connected();
    const ref = await account();
    bank.next['/va/issue'] = [answer];
    const sent = mark();
    expect(await run(issue(ref))).toMatchObject({ ok: false, status, note: expect.stringContaining('一覧照会」で状態を確認してから') });
    expect(sent()).toHaveLength(1);
  });

  it('renews the token after a 401 but leaves the second try to the member; a read is tried again', async () => {
    const { run, account, bank, mark, test } = await connected();
    const ref = await account();
    bank.next['/va/issue'] = [{ status: 401, body: { errorCode: 'WG_ERR_001' } }];
    const sent = mark();
    expect(await run(issue(ref))).toMatchObject({ test: 61, ok: false, status: 401 });
    expect(sent().map((c) => new URL(c.url).pathname.split('/').at(-1))).toEqual(['issue', 'token']);
    expect(test.view().tests.find((t) => t.id === 7)!.last).toMatchObject({ ok: true, actor: null });
    await run(issue(ref));
    expect(sent()).toHaveLength(3);
    expect(sent()[2]!.headers['x-access-token']).toBe('synthetic-access-2');

    bank.next['/va/list'] = [{ status: 401, body: {} }];
    const reads = mark();
    expect(await run({ id: 59, account: null })).toMatchObject({ ok: true, status: 200 });
    expect(reads().map((c) => new URL(c.url).pathname.split('/').at(-1))).toEqual(['list', 'token', 'list']);
  });

  it('refuses a second press while the first is running', async () => {
    const { run, account, bank, mark } = await connected();
    const ref = await account();
    let answer!: (r: Response) => void;
    bank.next['/va/issue'] = [() => new Promise<Response>((resolve) => (answer = resolve))];
    const sent = mark();
    const first = run(issue(ref));
    await expect.poll(() => sent().length).toBe(1);
    await expect(run(issue(ref))).rejects.toMatchObject({ code: 'conflict' });
    await expect(run({ id: 13 })).rejects.toMatchObject({ code: 'conflict' });
    answer(new Response(JSON.stringify({ vaList: [{ vaId: '5021099703' }] }), { status: 201 }));
    expect(await first).toMatchObject({ ok: true });
    expect(sent()).toHaveLength(1);
    expect(await run({ id: 13 })).toMatchObject({ ok: true });
  });
});

describe('the record', () => {
  it('counts every 429, also outside the tests, and never tries again by itself', async () => {
    const { run, service, bank, test, mark } = await connected();
    expect(test.view().tooMany).toMatchObject({ count: 0, lastAt: null, since: '2026-12-22T03:00:00.000Z' });
    const limited = { status: 429, body: { errorCode: 'WG_ERR_154', errorMessage: 'synthetic-detail' } };
    bank.next['/va/list'] = [limited];
    bank.next['/accounts/balances'] = [limited];
    const sent = mark();
    expect(await run({ id: 59, account: null })).toMatchObject({ ok: false, status: 429, note: expect.stringContaining('1 分ほど待って') });
    await expect(service.check('accountant')).rejects.toMatchObject({ bankKind: 'rate_limited' });
    expect(sent()).toHaveLength(3);
    expect(test.view().tooMany.count).toBe(2);
    expect(test.view().tests.find((t) => t.id === 13)!.last).toMatchObject({ ok: true, actor: 'accountant', count: 2 });
  });

  it('gives the bank error code in short words, never its message', async () => {
    const { run, bank } = await connected();
    bank.next['/accounts/balances'] = [{ status: 400, body: { errorCode: 'WG_ERR_100', errorMessage: 'synthetic-detail' } }];
    bank.next['/va/close-request'] = [{ status: 403, body: { errorCode: VA_ID, errorMessage: 'synthetic-detail' } }];
    expect((await run({ id: 14 })).note).toBe('銀行が照会を受け付けませんでした（HTTP 400）。エラーコードは WG_ERR_100 です。');
    // A value that is not a code (it could be an account number) is left out.
    expect((await run({ id: 64 })).note).toBe('この API を使う許可が銀行にありません。');
    expect(logText()).not.toContain('synthetic-detail');
  });

  it('holds no token, code, secret or full account number, and outlives a restart', async () => {
    const { run, account, virtual, test, service, clock } = await connected();
    const [parent, one] = [await account(), await virtual()];
    await run({ id: 7 });
    await run({ id: 15, account: parent, ...PERIOD });
    await run({ id: 60, target: one, ...PERIOD });
    await run({ id: 61, account: parent, type: '2', count: 2, holderName: '', position: '1' });
    await run({ id: 62, target: one, change: '1' });
    await run({ id: 63, target: one, change: '1', holderName: 'テスト', position: '1' });
    for (const text of [logText(), JSON.stringify(test.view())]) {
      for (const secret of ['synthetic-', '9876543', ACCOUNT_ID, VA_ID, '1099622', '1099701']) expect(text).not.toContain(secret);
    }
    expect(lines().map((l) => l.test)).toEqual([5, 6, 13, 59, 7, 15, 60, 61, 62, 63]);
    expect(Object.keys(lines()[0]!)).toEqual(['at', 'test', 'status', 'ok', 'actor', 'count', 'note']);

    // A line cut short is skipped; the lists are read again after a restart.
    appendFileSync(path.join(dir, 'bank-connection-test.jsonl'), '{"at":"2026-');
    const again = new BankService(service.config, { fetch, now: () => clock.now, clock: () => new Date(clock.now).toISOString() }).connectionTest!.view();
    expect(again.tests).toEqual(test.view().tests);
    expect(again.accounts).toEqual([]);
  });

  it('keeps the gap between the requests, the tests and the rest in one line', async () => {
    const { run, account, service, starts } = await connected();
    const ref = await account();
    await Promise.all([run({ id: 16, account: ref, ...PERIOD }), service.check('accountant')]);
    await run({ id: 64 });
    expect(starts).toHaveLength(6);
    for (let i = 1; i < starts.length; i += 1) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(1_200);
  });
});
