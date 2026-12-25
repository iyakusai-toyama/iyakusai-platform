import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HomeBooks } from '../../src/shared/books-home.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { ADMIN, EDITOR_A, EDITOR_C, NOACCESS_D, seedState, T0, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';
import { recordedNotices, type RecordedNotice } from '../push-helpers.js';
import { idOf } from './books-ledger-shapes.js';

// 会計 on the app's home and the notices of the 立替 (2026-12-26, 会計とUIの見直し §5): 会計課 gets the counts of what waits,
// every member the counts of their own 立替, and a claim sent back or paid back is told to its member only. The demo's
// personas (EDITOR_C 会計の確定, VIEWER_B 会計を見る, EDITOR_A and NOACCESS_D neither) and synthetic amounts.

let dir: string;
let app: FastifyInstance;
let books: BooksStore;
let told: RecordedNotice[];

async function build(bookVersion: '1' | '2' = '2') {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${bookVersion}`), seed.users, T0, { bookVersion })!;
  books = demo.ledger;
  // Whatever the demo came with, so that the numbers below are this file's own.
  books.db.exec('DELETE FROM claims');
  expect(demo.payments.setAccess(demo.payments.accessRevision(), { kind: 'user', id: EDITOR_A }, 'accounting.confirm', true, ADMIN, T0)).not.toBe('conflict');
  const push = recordedNotices();
  told = push.told;
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo, push: push.service });
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-home-'));
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (persona: string, method: 'GET' | 'POST', url: string, body?: unknown) => {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: `http://${TEST_HOST}`, 'x-smm-csrf': '1' } : {}) },
    ...(body !== undefined ? { payload: body as object } : {}),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
  return { status: res.statusCode, json: res.json() as any };
};
const home = async (persona: string): Promise<HomeBooks> => {
  const res = await call(persona, 'GET', '/api/home/books');
  expect(res.status).toBe(200);
  return res.json;
};

let tokens = 0;
interface Claim {
  id: string;
  version: number;
}
const file = async (persona: string, over: Record<string, unknown> = {}): Promise<Claim> => {
  const claim = { spentOn: '2026-09-10', amountYen: 1_234, payee: '合成文具店', purpose: '合成の文具', department: '', accountId: null, preapproval: '', ...over };
  const res = await call(persona, 'POST', '/api/books/claims', { clientToken: `synthetic-home-${String(++tokens).padStart(6, '0')}`, claim });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return res.json.claim;
};
const approve = async (claim: Claim, persona = EDITOR_C): Promise<Claim> => {
  const res = await call(persona, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: idOf(books, '消耗品費') });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return res.json.claim;
};
const reject = (claim: Claim, persona = EDITOR_C) => call(persona, 'POST', `/api/books/claims/${claim.id}/reject`, { expectedVersion: claim.version, note: '合成の理由' });
const pay = (claims: Claim[], persona = EDITOR_C) =>
  call(persona, 'POST', '/api/books/claims/pay', { paidOn: '2026-09-30', moneyAccountId: idOf(books, '普通預金'), claims: claims.map((c) => ({ id: c.id, expectedVersion: c.version })) });

describe('GET /api/home/books', () => {
  it('gives 会計課 the same counts as 会計’s own switches, and nobody else', async () => {
    await build();
    await file(NOACCESS_D);
    await file(VIEWER_B);
    books.setSetting('features', { ...books.setting<Record<string, boolean>>('features', {}), filebox: true });
    const h = await home(EDITOR_C);
    const summary = (await call(EDITOR_C, 'GET', '/api/books/summary')).json;
    expect(h.works).toBe(true);
    expect(h.waiting.find((w) => w.section === 'claims-review')).toEqual({ section: 'claims-review', n: 2 });
    for (const w of h.waiting) if (w.section !== 'claims-review') expect(w.n, w.section).toBe(summary.sectionCounts[w.section]);
    // The demo's own 証憑, so that the comparison is of something.
    expect(summary.sectionCounts.filebox).toBeGreaterThan(0);
    expect(h.waiting.map((w) => w.section)).toEqual(['claims-review', 'filebox']);
    expect(h.waiting.every((w) => w.n > 0)).toBe(true);
    for (const other of [VIEWER_B, NOACCESS_D]) expect(await home(other)).toMatchObject({ works: false, waiting: [], claims: { submitted: 1 } });
  });

  it('counts a member’s own 立替 by state, of any fiscal year, and says no amount, name or purpose', async () => {
    await build();
    await file(NOACCESS_D, { spentOn: '2025-12-20' });
    await approve(await file(NOACCESS_D));
    await reject(await file(NOACCESS_D, { purpose: '合成の秘密の用途' }));
    expect((await pay([await approve(await file(NOACCESS_D))])).status).toBe(200);
    const res = await call(NOACCESS_D, 'GET', '/api/home/books');
    expect(res.json).toEqual({ works: false, waiting: [], claims: { submitted: 1, approved: 1, rejected: 1 } });
    expect(await home(VIEWER_B)).toMatchObject({ claims: { submitted: 0, approved: 0, rejected: 0 } });
  });

  it('works on the books of version 1 too, where 会計を見る does the work', async () => {
    await build('1');
    await file(NOACCESS_D);
    expect(await home(VIEWER_B)).toMatchObject({ works: true, waiting: expect.arrayContaining([{ section: 'claims', n: 1 }]) });
    expect(await home(NOACCESS_D)).toMatchObject({ works: false, waiting: [], claims: { submitted: 1 } });
  });
});

describe('自分の申請 across the turn of the year', () => {
  it('lists the claims of other years while they are not finished, as the home counts them', async () => {
    await build();
    const old = await file(NOACCESS_D, { spentOn: '2025-12-20' });
    const now = await file(NOACCESS_D);
    const mine = async () => ((await call(NOACCESS_D, 'GET', '/api/books/claims?fiscalYear=2026')).json.mine as Claim[]).map((c) => c.id);
    expect(await mine()).toEqual([now.id, old.id]);
    expect((await pay([await approve(old)])).status).toBe(200);
    expect(await mine()).toEqual([now.id]);
  });
});

describe('the notices of a 立替', () => {
  it('tells its member that it was sent back or paid back, without the amount, and opens the claim', async () => {
    await build();
    const a = await file(NOACCESS_D, { purpose: '合成のペンキ', amountYen: 98_765 });
    expect((await reject(a)).status).toBe(200);
    expect(told).toEqual([
      { userIds: [NOACCESS_D], kind: 'claim', message: { title: '立替が差し戻されました', body: '合成のペンキ', url: `/#/books/claims?c=${a.id}`, tag: `claim-${a.id}` } },
    ]);
    told.length = 0;
    const b = await approve(await file(NOACCESS_D, { purpose: '合成の布' }));
    expect(told).toEqual([]);
    expect((await pay([b])).status).toBe(200);
    expect(told.map((t) => [t.userIds, t.message.title, t.message.body, t.message.url])).toEqual([[[NOACCESS_D], '立替が返金されました', '合成の布', `/#/books/claims?c=${b.id}`]]);
    expect(JSON.stringify(told)).not.toMatch(/98,?765/);
  });

  it('gives one notice per member for several paid back together, and none for a refused write', async () => {
    await build();
    const one = await approve(await file(NOACCESS_D, { purpose: '合成の用途 1' }));
    const two = await approve(await file(NOACCESS_D, { purpose: '合成の用途 2' }));
    const other = await approve(await file(VIEWER_B, { purpose: '合成の用途 3' }));
    expect((await pay([{ ...one, version: one.version + 1 }])).status).toBe(409);
    expect(told).toEqual([]);
    expect((await pay([one, two, other])).status).toBe(200);
    expect(told.map((t) => [t.userIds, t.message.body, t.message.url])).toEqual([
      [[NOACCESS_D], '合成の用途 1 ほか 1 件', '/#/books/claims'],
      [[VIEWER_B], '合成の用途 3', `/#/books/claims?c=${other.id}`],
    ]);
  });

  it('says nothing when the cash was handed back on the spot, or to the one who sent back their own', async () => {
    await build();
    const spot = { paidOn: '2026-09-20', moneyAccountId: idOf(books, '現金'), accountId: idOf(books, '消耗品費') };
    const claim = { spentOn: '2026-09-10', amountYen: 500, payee: '合成文具店', purpose: '合成の文具', department: '', accountId: null, preapproval: '' };
    expect((await call(EDITOR_C, 'POST', '/api/books/claims/on-behalf', { clientToken: 'synthetic-home-spot-01', claimantId: NOACCESS_D, claim, paidOnTheSpot: spot })).status).toBe(201);
    await reject(await file(EDITOR_C));
    expect(told).toEqual([]);
  });
});
