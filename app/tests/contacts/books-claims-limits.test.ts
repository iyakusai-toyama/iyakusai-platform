import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BOOKS_LIMITS } from '../../src/shared/books.js';
import { claimsStore } from '../../src/server/books/claims/store.js';
import { demoReceiptPng } from '../../src/server/books/filebox/demo.js';
import { LedgerStore, moneyBalance } from '../../src/server/books/ledger/index.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// The limits of 立替精算 raised out of the way (2026-12-31): a claim of many receipts, a receipt its member adds after
// the approval and after the payment, a long 用途, and many claims paid back at once (返金済みにする, the transfer file,
// a line of the statement). What is still too much is said with how many. On the demo's single-entry book (版 '2'),
// with its personas and synthetic amounts only.

vi.setConfig({ testTimeout: 120_000 });

const ORIGIN = `http://${TEST_HOST}`;
/** 会計の確定 (the demo's). */
const EDITOR = 'u-editor-c';
/** 会計を見る only. */
const VIEWER = 'u-viewer-b';
/** A member who files claims (no accounting permission). */
const MEMBER = 'u-editor-a';
const BASE = '/api/books/ledger/statements';

let dir: string;
let app: FastifyInstance;
let books: BooksStore;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-claims-limits-'));
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0, { bookVersion: '2' })!;
  books = demo.ledger;
  books.setSetting('features', { 'claims-refund': true, statements: true });
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
type Res = { status: number; json: any; raw: Buffer };
const call = async (persona: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Res> => {
  const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json, raw: res.rawPayload };
};
const upload = async (persona: string, claimId: string, name: string, data: Buffer): Promise<Res> => {
  const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const res = await app.inject({ method: 'POST', url: `/api/books/claims/${claimId}/receipts`, headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', cookie: `${SESSION_COOKIE}=${persona}`, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  return { status: res.statusCode, json: res.json(), raw: res.rawPayload };
};
const idOf = (name: string) => books.accounts().find((a) => a.name === name && a.sub === '')!.id;

let tokens = 0;
const token = () => `synthetic-limits-${String(++tokens).padStart(6, '0')}`;
const claimBody = (over: Record<string, unknown> = {}) => ({ spentOn: '2026-09-01', amountYen: 1_000, payee: '合成商店', purpose: '合成の買い物', department: '', accountId: null, preapproval: '', ...over });
const file = async (over: Record<string, unknown> = {}) => (await call(MEMBER, 'POST', '/api/books/claims', { clientToken: token(), claim: claimBody(over) })).json.claim as { id: string; version: number; number: string };
const approve = (claim: { id: string; version: number }) => call(EDITOR, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: idOf('消耗品費') });

/** Claims of the member waiting to be paid back (返金待ち), written straight into the book: `n` of 100 yen. */
const owed = (n: number): { id: string; expectedVersion: number }[] => {
  const claims = claimsStore(books);
  return Array.from({ length: n }, () => {
    const made = claims.createClaim({ spentOn: '2026-09-01', amountYen: 100, payee: '合成商店', purpose: '合成の小物', department: '', accountId: null, preapproval: '' }, 2026, { id: MEMBER, name: '編集担当A' }, token(), T0);
    const ok = claims.approveClaimInLedger(made.id, made.version, idOf('消耗品費'), EDITOR, T0)!;
    return { id: ok.id, expectedVersion: ok.version };
  });
};
/** IDs of claims that are not there, for a request over the limit. */
const madeUp = (n: number) => Array.from({ length: n }, (_, i) => `cl_${i.toString(16).padStart(16, '0')}`);

describe('立替精算: the receipts of a claim', () => {
  it('takes 25 of them, one of 12 MB, and says how large one may be', async () => {
    const claim = await file();
    for (let i = 0; i < 24; i += 1) expect((await upload(MEMBER, claim.id, `${i}.png`, demoReceiptPng(i))).status).toBe(201);
    expect((await upload(MEMBER, claim.id, 'large.png', Buffer.concat([demoReceiptPng(99), Buffer.alloc(12 * 1024 * 1024)]))).status).toBe(201);
    expect((await call(MEMBER, 'GET', `/api/books/claims/${claim.id}`)).json.claim.receipts).toHaveLength(25);
    const over = await upload(MEMBER, claim.id, 'too-large.png', Buffer.concat([demoReceiptPng(98), Buffer.alloc(BOOKS_LIMITS.receiptBytes)]));
    expect([413, 422]).toContain(over.status);
    expect(over.json.message).toContain('15 MB');
  });

  it('takes one from its member after the approval and after the payment, marked for 会計課; only 会計課 takes one off then', async () => {
    const claim = await file();
    expect((await upload(MEMBER, claim.id, 'first.png', demoReceiptPng(1))).status).toBe(201);
    const approved = (await approve(claim)).json.claim;
    expect((await upload(MEMBER, claim.id, 'after-approval.png', demoReceiptPng(2))).status).toBe(201);
    const before = LedgerStore.of(books).itemByOwner('claim', claim.id)!;
    const paid = await call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2026-09-10', moneyAccountId: idOf('普通預金'), claims: [{ id: claim.id, expectedVersion: approved.version }] });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    expect((await upload(MEMBER, claim.id, 'after-payment.png', demoReceiptPng(3))).status).toBe(201);

    const seen = (await call(VIEWER, 'GET', `/api/books/claims/${claim.id}`)).json.claim;
    expect(seen).toMatchObject({ state: 'paid', version: paid.json.claims[0].version });
    const receipts = seen.receipts as { id: string; name: string; addedAfterApproval?: boolean }[];
    expect(receipts.map((r) => [r.name, r.addedAfterApproval ?? false])).toEqual([
      ['first.png', false],
      ['after-approval.png', true],
      ['after-payment.png', true],
    ]);
    // Nothing of the books changed with it.
    expect(LedgerStore.of(books).itemByOwner('claim', claim.id)).toMatchObject({ id: before.id, amountYen: before.amountYen });
    const off = await call(MEMBER, 'POST', `/api/books/receipts/${receipts[2]!.id}/remove`, {});
    expect(off.status).toBe(403);
    expect(off.json.message).toContain('会計課だけ');
    expect((await call(EDITOR, 'POST', `/api/books/receipts/${receipts[2]!.id}/remove`, {})).json).toEqual({ removed: true });
    // One 会計課 adds is not marked: they know of it.
    expect((await upload(EDITOR, claim.id, 'by-office.png', demoReceiptPng(4))).status).toBe(201);
    const last = ((await call(VIEWER, 'GET', `/api/books/claims/${claim.id}`)).json.claim.receipts as { name: string; addedAfterApproval?: boolean }[]).find((r) => r.name === 'by-office.png')!;
    expect(last.addedAfterApproval).toBeUndefined();
  });

  it('takes none on a claim taken back', async () => {
    const claim = await file();
    expect((await call(MEMBER, 'POST', `/api/books/claims/${claim.id}/withdraw`, { expectedVersion: claim.version })).status).toBe(200);
    expect((await upload(MEMBER, claim.id, 'late.png', demoReceiptPng(1))).status).toBe(403);
  });
});

describe('立替精算: many claims at once', () => {
  it('pays back 60 at once, and says how many there may be and how many were chosen', async () => {
    const claims = owed(60);
    const pay = (list: unknown[]) => call(EDITOR, 'POST', '/api/books/claims/pay', { paidOn: '2026-09-10', moneyAccountId: idOf('普通預金'), claims: list });
    const over = await pay(madeUp(BOOKS_LIMITS.settleMax + 1).map((id) => ({ id, expectedVersion: 1 })));
    expect(over.status).toBe(422);
    expect(over.json.message).toBe('一度に返金済みにできるのは 1,000 件までです（選んだのは 1,001 件）。分けてください。');
    const paid = await pay(claims);
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    expect(paid.json.claims).toHaveLength(60);
    expect(paid.json.totalYen).toBe(6_000);
  });

  it('writes the transfer file of 60 claims, one line for the member', async () => {
    const claims = owed(60);
    const account = { method: 'transfer', bankCode: '0310', bankName: '合成銀行', branchCode: '101', branchName: '合成支店', accountType: 1, accountNumber: '1234567', holder: 'ごうせい　いちろう' };
    expect((await call(MEMBER, 'PUT', '/api/books/refund-account', { expectedVersion: 0, account })).status).toBe(200);
    const made = await call(EDITOR, 'POST', '/api/books/claims/transfer-file', { claims: claims.map((c) => c.id) });
    expect(made.status).toBe(200);
    expect(new TextDecoder('shift_jis').decode(made.raw)).toBe('0310,101,1,1234567,ｺﾞｳｾｲ ｲﾁﾛｳ,6000,,\r\n');
    const over = await call(EDITOR, 'POST', '/api/books/claims/transfer-file', { claims: madeUp(BOOKS_LIMITS.settleMax + 1) });
    expect(over.status).toBe(422);
    expect(over.json.message).toContain('選んだのは 1,001 件');
  });

  it('ties a line of the statement to 60 claims', async () => {
    const claims = owed(60);
    const statements = new StatementsStore(books);
    for (const i of statements.imports()) statements.removeImport(i.id, 'test', T0);
    const bank = idOf('普通預金');
    const from = moneyBalance(LedgerStore.of(books), bank, '2026-09-09');
    const rows = [{ line: 2, date: '2026/09/10', description: 'ｿｳｺﾞｳﾌﾘｺﾐ', deposit: '', withdrawal: '6,000', balance: (from - 6_000).toLocaleString('en-US') }];
    const preview = await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: true, rows });
    expect((await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    const line = statements.linesOf(bank)[0]!;
    const over = await call(EDITOR, 'POST', `${BASE}/match-claims`, { lineId: line.id, expectedVersion: line.version, claims: madeUp(BOOKS_LIMITS.settleMax + 1).map((id) => ({ id, expectedVersion: 1 })) });
    expect(over.status).toBe(422);
    expect(over.json.message).toContain('選んだのは 1,001 件');
    const done = await call(EDITOR, 'POST', `${BASE}/match-claims`, { lineId: line.id, expectedVersion: line.version, claims });
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect(done.json.paid).toHaveLength(60);
  });
});

describe('立替精算: the words of a claim', () => {
  it('keeps a 用途 of 1,000 characters, and says so when it is longer', async () => {
    const long = await file({ purpose: 'あ'.repeat(BOOKS_LIMITS.purpose) });
    expect((await call(MEMBER, 'GET', `/api/books/claims/${long.id}`)).json.claim.purpose).toHaveLength(1_000);
    const over = await call(MEMBER, 'POST', '/api/books/claims', { clientToken: token(), claim: claimBody({ purpose: 'あ'.repeat(BOOKS_LIMITS.purpose + 1) }) });
    expect(over.status).toBe(422);
    expect(over.json.message).toContain('1000 文字まで');
    expect(over.json.details).toMatchObject({ field: 'purpose' });
  });
});
