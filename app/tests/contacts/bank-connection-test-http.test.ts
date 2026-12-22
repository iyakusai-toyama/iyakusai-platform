import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateBankConfig } from '../../src/server/bank/config.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import type { MailboxConfig } from '../../src/server/mailbox/config.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import type { BankTestView } from '../../src/shared/bank.js';
import { CHAIR, MEMBER, PASSWORD, register, ROLE_GENERAL_AFFAIRS, setup, testConfig } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from '../mailbox/helpers.js';

// 接続試験 over HTTP: only with the bank's 開発環境, only for a 権限管理者 with 会計を見る, and no answer or file with a
// token or a full account number. The bank is a fake in this process; synthetic ids, tokens and accounts only.

const ROLE_STAFF = '1000000000000002099';
const ACCOUNTANT = '1000000000000001040';
const STAFF = '1000000000000001050';
const ORIGIN = `http://${TEST_HOST}`;
const URL_VIEW = '/api/bank/connection-test';
const URL_RUN = '/api/bank/connection-test/run';
const SECRETS = ['synthetic-access', 'synthetic-refresh', 'synthetic-secret', 'synthetic-code', '101019876543', '9876543', '5021099622', '1099622'];
vi.setConfig({ testTimeout: 90_000 });

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let app: FastifyInstance;
let bankCalls: string[];

const bankFetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  bankCalls.push(url.pathname);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname === '/ganb/api/auth/v1/token') return json({ access_token: 'synthetic-access-1', expires_in: 2_592_000, refresh_token: 'synthetic-refresh-1', scope: 'private:account private:virtual-account' });
  if (url.pathname.endsWith('/v1/accounts')) return json({ accounts: [{ accountId: '101019876543', branchName: '合成支店', accountTypeCode: '01', accountTypeName: '普通預金', accountNumber: '9876543' }] });
  if (url.pathname.endsWith('/va/list')) return json({ hasNext: false, vAccounts: [{ vaId: '5021099622', vaAccountNumber: '1099622', vaTypeName: '継続型', vaStatusName: '利用可能', vaStatusChangePossibleCode: '1' }] });
  if (url.pathname.endsWith('/va/status-change')) return json({ errorCode: 'WG_ERR_100', errorMessage: 'synthetic-detail 5021099622' }, 400);
  return json({}, 404);
}) as typeof fetch;

async function build(environment: 'development' | 'sunabar' | null) {
  const mailDir = path.join(dir, 'mail');
  let config: MailboxConfig = testMailboxConfig(mailDir, {}, randomBytes(32));
  if (environment) {
    const bank = validateBankConfig({ version: 1, environment, clientId: 'synthetic-client-0001', redirectUri: 'https://app.example.invalid/bank/callback' }, mailDir, 'synthetic-secret-0001', randomBytes(32));
    // The gap between requests is checked in tests/unit; here it would only slow the tests down.
    config = { ...config, bank: { ...bank, requestGapMs: 1 } };
  }
  mail = new MailboxStore(config.dataDir);
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), bankFetch },
  });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-bank-test-http-'));
  bankCalls = [];
  writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>synthetic</title>');
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [ACCOUNTANT]: '合成 会計' } }));
  ctx = setup({ config: testConfig({ departmentRoleIds: { [ROLE_STAFF]: '臨時スタッフ', [ROLE_GENERAL_AFFAIRS]: '総務部' } }) });
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Res = { status: number; json: any; body: string };

async function call(method: 'GET' | 'POST' | 'PUT', url: string, cookie: string | null, body?: unknown, headers: Record<string, string> = { origin: ORIGIN, 'x-smm-csrf': '1' }): Promise<Res> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, ...(method !== 'GET' ? headers : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  return { status: res.statusCode, json: res.json(), body: res.body };
}

async function signIn(uid: string, studentId: string, roles: string[] = []) {
  const { initialLoginId } = await register(ctx, uid, studentId, roles);
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ loginId: studentId, password: PASSWORD }) });
  expect(res.statusCode).toBe(200);
  return { cookie: String([res.headers['set-cookie']].flat()[0]).split(';')[0]!, id: initialLoginId };
}

async function grantView(chairCookie: string, userId: string) {
  const { revision } = (await call('GET', '/api/payments/admin/access', chairCookie)).json as { revision: number };
  expect((await call('PUT', '/api/payments/admin/access', chairCookie, { expectedRevision: revision, userId, permission: 'accounting.view', on: true })).status).toBe(200);
}

async function connect(cookie: string) {
  const started = await call('POST', '/api/bank/oauth/start', cookie, {});
  const state = new URL(started.json.authorizeUrl as string).searchParams.get('state')!;
  expect((await call('POST', '/api/bank/oauth/complete', cookie, { state, code: 'synthetic-code' })).status).toBe(200);
}

describe('the connection test: where and for whom', () => {
  it('needs both 権限管理者 and 会計を見る, and the CSRF header', async () => {
    await build('development');
    const chair = await signIn(CHAIR, '21000001');
    const member = await signIn(MEMBER, '21000002');
    const accountant = await signIn(ACCOUNTANT, '21000004');
    const staff = await signIn(STAFF, '21000005', [ROLE_STAFF]);
    await grantView(chair.cookie, accountant.id);
    const both = async (cookie: string | null) => [(await call('GET', URL_VIEW, cookie)).status, (await call('POST', URL_RUN, cookie, { id: 13 })).status];

    expect(await both(null)).toEqual([401, 401]);
    for (const who of [member, accountant, staff, chair]) expect(await both(who.cookie)).toEqual([403, 403]);
    await grantView(chair.cookie, chair.id);
    expect((await call('GET', URL_VIEW, chair.cookie)).status).toBe(200);
    // Not connected yet: nothing is asked of the bank.
    expect((await call('POST', URL_RUN, chair.cookie, { id: 13 })).json).toMatchObject({ error: 'bank_not_connected' });
    expect((await call('POST', URL_RUN, chair.cookie, { id: 13 }, { origin: ORIGIN })).status).toBe(403);
    expect(bankCalls).toEqual([]);
  });

  it.each(['sunabar', null] as const)('is not there with another bank or none (%s)', async (environment) => {
    await build(environment);
    const chair = await signIn(CHAIR, '21000001');
    await grantView(chair.cookie, chair.id);
    if (environment) await connect(chair.cookie);
    bankCalls = [];
    expect((await call('GET', URL_VIEW, chair.cookie)).status).toBe(404);
    for (const body of [{ id: 7 }, { id: 13 }, { id: 59, account: null }, { id: 64 }]) expect((await call('POST', URL_RUN, chair.cookie, body)).status).toBe(404);
    expect(bankCalls).toEqual([]);
    expect(readdirSync(path.join(dir, 'mail'))).not.toContain('bank-connection-test.jsonl');
  });
});

describe('the connection test: running', () => {
  it('runs the tests with accounts chosen by ref, and shows no token or full account number', async () => {
    await build('development');
    const chair = await signIn(CHAIR, '21000001');
    await grantView(chair.cookie, chair.id);
    await connect(chair.cookie);
    const answers: Res[] = [];
    const run = async (body: unknown) => {
      const res = await call('POST', URL_RUN, chair.cookie, body);
      answers.push(res);
      return res;
    };
    const view = async () => {
      const res = await call('GET', URL_VIEW, chair.cookie);
      answers.push(res);
      return res.json as BankTestView;
    };

    expect((await run({ id: 13 })).json.result).toMatchObject({ ok: true, status: 200, count: 1, by: '合成 委員長' });
    expect((await run({ id: 7 })).json.result).toMatchObject({ ok: true, status: 200 });
    expect((await run({ id: 59, account: (await view()).accounts[0]!.ref })).json.result).toMatchObject({ ok: true, count: 1 });
    const target = (await view()).virtualAccounts[0]!;
    expect(target.label).toBe('下4桁 9622・継続型・利用可能');
    // A refusal by the bank is a result of the test, not an error of the app.
    const refused = await run({ id: 62, target: target.ref, change: '1' });
    expect(refused.status).toBe(200);
    expect(refused.json.result).toMatchObject({ ok: false, status: 400, note: expect.stringContaining('WG_ERR_100') });

    const after = await view();
    expect(after.tests.map((t) => t.id)).toEqual([5, 6, 7, 13, 14, 15, 16, 17, 59, 60, 61, 62, 63, 64]);
    expect(after.tests.filter((t) => t.last?.ok).map((t) => t.id)).toEqual([5, 6, 7, 13, 59]);
    expect(after.tooMany.count).toBe(0);
    const files = readdirSync(path.join(dir, 'mail')).filter((n) => n.startsWith('bank')).map((n) => readFileSync(path.join(dir, 'mail', n), 'utf8'));
    for (const text of [...answers.map((a) => a.body), ...files]) for (const secret of [...SECRETS, 'synthetic-detail']) expect(text).not.toContain(secret);
  });

  it('refuses a body that does not fit its test before the bank is asked', async () => {
    await build('development');
    const chair = await signIn(CHAIR, '21000001');
    await grantView(chair.cookie, chair.id);
    await connect(chair.cookie);
    bankCalls = [];
    const day = { dateFrom: '2026-12-01', dateTo: '2026-12-22' };
    const issue = { id: 61, account: 'x', type: '2', count: 1, holderName: '', position: '1' };
    for (const body of [{ id: 5 }, { id: 18 }, {}, { id: 13, path: '/transfer/request' }, { id: 15, ...day }, { id: 15, account: 'x', dateFrom: '12/01', dateTo: '12/22' }, { ...issue, count: 11 }, { ...issue, count: 0 }, { id: 62, target: 'x', change: '4' }]) {
      expect((await call('POST', URL_RUN, chair.cookie, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call('POST', URL_RUN, chair.cookie, issue)).status).toBe(409);
    expect(bankCalls).toEqual([]);
  });
});
