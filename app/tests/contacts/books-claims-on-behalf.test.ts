import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { yen } from '../../src/shared/books.js';
import type { FileboxCandidates, FileboxItemView, FileboxList } from '../../src/shared/books-filebox.js';
import { monthChecks } from '../../src/server/books/month-close/checks.js';
import { setBookVersion } from '../../src/server/books/ledger/mode.js';
import { monthRange } from '../../src/shared/books-month-close.js';
import { LedgerStore } from '../../src/server/books/ledger/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import type { PaymentsStore } from '../../src/server/payments/store.js';
import { ADMIN, EDITOR_A, EDITOR_C, NOACCESS_D, seedState, T0, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// 証憑から立替精算を記帳する (2026-12-19, design _目録/設計/会計の使いやすさ見直し_20261211/証憑から立替を記帳_v1.md):
// - 会計の確定 records a claim for the member who spent (代わりに登録), with a file of 証憑 attached in the same
//   transaction; whoever recorded it may not approve it (the chair's decision (a)); one's own is an ordinary claim;
// - until it is approved, its member and 会計の確定 both change it, withdraw it (its file goes back to the box) and add
//   or take off its receipts, and the history says who changed what (2026-12-31);
// - a file of 証憑 goes on a claim filed without its receipt (the candidates list the year's claims).
// The demo's personas, synthetic amounts and the demo's made-up files only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
type Res = { status: number; json: any };
/** 編集担当C records; 編集担当A (given 会計の確定 here) is the other accountant; 閲覧担当B spent the money. */
const RECORDER = EDITOR_C;
const OTHER = EDITOR_A;
const SPENDER = VIEWER_B;

let dir: string;
let app: FastifyInstance;
let books: BooksStore;
let payments: PaymentsStore;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-on-behalf-'));
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0)!;
  books = demo.ledger;
  payments = demo.payments;
  expect(payments.setAccess(payments.accessRevision(), { kind: 'user', id: OTHER }, 'accounting.confirm', true, ADMIN, T0)).not.toBe('conflict');
  books.setSetting('features', { filebox: true });
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
});
afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const call = async (persona: string, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown): Promise<Res> => {
  const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}) }, ...(body !== undefined ? { payload: body as object } : {}) });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
};

let tokens = 0;
const token = () => `synthetic-onbehalf-${String(++tokens).padStart(4, '0')}`;
const claimBody = (over: Record<string, unknown> = {}) => ({ spentOn: '2026-06-10', amountYen: 1_234, payee: '合成文具店', purpose: '合成の文具', department: '合成課', accountId: null, preapproval: '', ...over });
const openFile = async (): Promise<FileboxItemView> => {
  const l = (await call(RECORDER, 'GET', '/api/books/filebox?state=open')).json as FileboxList;
  return l.items[0]!;
};
const accountId = async (name: string) => ((await call(RECORDER, 'GET', '/api/books/settings')).json.accounts as { id: string; name: string }[]).find((a) => a.name === name)!.id;
const record = (persona: string, body: Record<string, unknown>) => call(persona, 'POST', '/api/books/claims/on-behalf', body);

describe('代わりに登録: who may record, for whom', () => {
  it('lists the committee members to choose from, the person asking marked, for 会計の確定 only', async () => {
    const l = await call(RECORDER, 'GET', '/api/books/claims/claimants');
    expect(l.status).toBe(200);
    const people = l.json.claimants as { id: string; self?: boolean }[];
    expect(people.map((c) => c.id)).toContain(SPENDER);
    expect(people.filter((c) => c.self).map((c) => c.id)).toEqual([RECORDER]);
    expect((await call(SPENDER, 'GET', '/api/books/claims/claimants')).status).toBe(403);
  });

  it('refuses a member without 会計の確定, and someone who is not a member', async () => {
    expect((await record(SPENDER, { clientToken: token(), claimantId: NOACCESS_D, claim: claimBody() })).status).toBe(403);
    const nobody = await record(RECORDER, { clientToken: token(), claimantId: 'u-nobody', claim: claimBody() });
    expect(nobody.status).toBe(422);
    expect(books.db.prepare('SELECT count(*) AS n FROM claims WHERE claimant_id=?').get('u-nobody')).toEqual({ n: 0 });
  });

  it('records one’s own as an ordinary claim, approved by another member; never paid back on the spot (2026-12-31)', async () => {
    const file = await openFile();
    const cash = await accountId('現金');
    const spending = await accountId('消耗品費');
    const spot = await record(RECORDER, { clientToken: token(), claimantId: RECORDER, claim: claimBody(), paidOnTheSpot: { paidOn: '2026-06-11', moneyAccountId: cash, accountId: spending } });
    expect(spot.status).toBe(403);
    expect(spot.json.message).toContain('ご自身の立替は「その場で返金した」では登録できません');
    const made = await record(RECORDER, { clientToken: token(), claimantId: RECORDER, claim: claimBody({ amountYen: 1_500 }), filebox: { id: file.id, expectedVersion: file.version } });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const claim = made.json.claim;
    expect(claim).toMatchObject({ claimantId: RECORDER, mine: true, state: 'submitted', recordedByName: null, recordedByMe: false, amountYen: 1_500 });
    expect(claim.receipts).toHaveLength(1);
    const approve = (persona: string) => call(persona, 'POST', `/api/books/claims/${claim.id}/approve`, { expectedVersion: claim.version, accountId: spending });
    expect((await approve(RECORDER)).status).toBe(403);
    expect((await approve(OTHER)).status).toBe(200);
  });
});

describe('代わりに登録: with a file of 証憑', () => {
  it('records the claim with its file in one go, once for the same click, and shows who recorded it', async () => {
    const file = await openFile();
    const body = { clientToken: token(), claimantId: SPENDER, claim: claimBody({ amountYen: 2_500 }), filebox: { id: file.id, expectedVersion: file.version } };
    const made = await record(RECORDER, body);
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const claim = made.json.claim;
    expect(claim.claimantId).toBe(SPENDER);
    expect(claim.state).toBe('submitted');
    expect(claim.recordedByName).toBeTruthy();
    expect(claim.recordedByMe).toBe(true);
    expect(claim.receipts).toHaveLength(1);
    // The same click again: the same claim, the file attached once.
    const again = await record(RECORDER, body);
    expect(again.status).toBe(201);
    expect(again.json.claim.id).toBe(claim.id);
    expect(again.json.claim.receipts).toHaveLength(1);
    // The file says where it went.
    const f = (await call(RECORDER, 'GET', `/api/books/filebox/${file.id}`)).json.item as FileboxItemView;
    expect(f.state).toBe('attached');
    expect(f.attached).toMatchObject({ kind: 'claim', id: claim.id, number: claim.number, amountYen: 2_500 });
    // The member sees it among their own, with who recorded it, and may open its receipt.
    const mine = (await call(SPENDER, 'GET', '/api/books/claims')).json.mine as { id: string; recordedByName: string | null; recordedByMe: boolean }[];
    const seen = mine.find((c) => c.id === claim.id)!;
    expect(seen.recordedByName).toBe(claim.recordedByName);
    expect(seen.recordedByMe).toBe(false);
    const history = (await call(RECORDER, 'GET', `/api/books/claims/${claim.id}`)).json.history as { text: string }[];
    expect(history.map((h) => h.text)).toContain(`代わりに登録しました（${yen(2_500)}）`);
  });

  it('records nothing when the file was changed meanwhile or is not open', async () => {
    const file = await openFile();
    const before = Number((books.db.prepare('SELECT count(*) AS n FROM claims').get() as { n: number }).n);
    const stale = await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), filebox: { id: file.id, expectedVersion: file.version + 1 } });
    expect(stale.status).toBe(409);
    const attachedOne = ((await call(RECORDER, 'GET', '/api/books/filebox?state=attached')).json as FileboxList).items[0]!;
    const taken = await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), filebox: { id: attachedOne.id, expectedVersion: attachedOne.version } });
    expect(taken.status).toBe(409);
    expect(Number((books.db.prepare('SELECT count(*) AS n FROM claims').get() as { n: number }).n)).toBe(before);
    expect(books.db.prepare('SELECT count(*) AS n FROM claim_recorders').get()).toEqual({ n: 0 });
  });
});

describe('代わりに登録: several files on one claim (まとめて, 2026-12-19)', () => {
  it('records one claim with every chosen file, or nothing when one cannot go on', async () => {
    const open = ((await call(RECORDER, 'GET', '/api/books/filebox?state=open')).json as FileboxList).items;
    expect(open.length).toBeGreaterThanOrEqual(3);
    const refs = open.map((f) => ({ id: f.id, expectedVersion: f.version }));
    const count = () => Number((books.db.prepare('SELECT count(*) AS n FROM claims').get() as { n: number }).n);
    const before = count();
    const stale = await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), fileboxItems: [refs[0]!, { ...refs[1]!, expectedVersion: refs[1]!.expectedVersion + 1 }] });
    expect(stale.status).toBe(409);
    expect(JSON.stringify(stale.json)).toContain(`証憑 No.${open[1]!.no}`);
    expect(count()).toBe(before);
    // Not both ways of sending files.
    expect((await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), filebox: refs[0], fileboxItems: refs })).status).toBeGreaterThanOrEqual(400);
    expect(count()).toBe(before);
    const made = await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody({ amountYen: 4_321 }), fileboxItems: refs });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    expect(made.json.claim.receipts).toHaveLength(open.length);
    for (const f of open) {
      const now = (await call(RECORDER, 'GET', `/api/books/filebox/${f.id}`)).json.item as FileboxItemView;
      expect(now.attached).toMatchObject({ kind: 'claim', id: made.json.claim.id });
    }
  });
});

describe('代わりに登録: approval by someone else (the chair’s decision (a))', () => {
  it('refuses the recorder’s approval and takes another accountant’s', async () => {
    const made = (await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody() })).json.claim;
    const spending = await accountId('消耗品費');
    const mine = await call(RECORDER, 'POST', `/api/books/claims/${made.id}/approve`, { expectedVersion: made.version, accountId: spending });
    expect(mine.status).toBe(403);
    expect(mine.json.message).toContain('代わりに登録したため');
    const other = await call(OTHER, 'POST', `/api/books/claims/${made.id}/approve`, { expectedVersion: made.version, accountId: spending });
    expect(other.status, JSON.stringify(other.json)).toBe(200);
    expect(other.json.claim.state).toBe('approved');
    // The recorder may pay it back once someone else approved it (the rule is about the check).
    const money = await accountId('普通預金');
    const paid = await call(RECORDER, 'POST', '/api/books/claims/pay', { paidOn: '2026-06-20', moneyAccountId: money, claims: [{ id: made.id, expectedVersion: other.json.claim.version }] });
    expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    // Paid back: no longer among the candidates of a file (design v1 §3-1: 確認待ち・差し戻し・返金待ち only).
    const file = await openFile();
    const c = (await call(RECORDER, 'GET', `/api/books/filebox/${file.id}/candidates?q=${encodeURIComponent(made.number)}`)).json as FileboxCandidates;
    expect(c.candidates.map((x) => x.id)).not.toContain(made.id);
  });

  it('works the same in the single-entry book: the other accountant’s approval puts it on the list of 未払', async () => {
    const made = (await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody() })).json.claim;
    setBookVersion(books, '2', '試験', { actor: RECORDER, now: T0 });
    const spending = await accountId('消耗品費');
    expect((await call(RECORDER, 'POST', `/api/books/claims/${made.id}/approve`, { expectedVersion: made.version, accountId: spending })).status).toBe(403);
    const ok = await call(OTHER, 'POST', `/api/books/claims/${made.id}/approve`, { expectedVersion: made.version, accountId: spending });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(LedgerStore.of(books).itemByOwner('claim', made.id)?.amountYen).toBe(1_234);
  });
});

describe('代わりに登録: its member and 会計課 both change it until it is approved (2026-12-31)', () => {
  const put = (persona: string, claim: { id: string; version: number }, over: Record<string, unknown>) => call(persona, 'PUT', `/api/books/claims/${claim.id}`, { expectedVersion: claim.version, claim: claimBody(over) });
  const words = async (id: string) => ((await call(RECORDER, 'GET', `/api/books/claims/${id}`)).json.history as { text: string; actorName: string }[]).map((h) => [h.actorName, h.text]);

  it('takes the change of 会計課 and of its member, and the history says who changed what from what', async () => {
    const made = (await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody() })).json.claim;
    const spending = await accountId('消耗品費');
    const byOffice = await put(OTHER, made, { amountYen: 1_300, payee: '合成ホームセンター', accountId: spending });
    expect(byOffice.status, JSON.stringify(byOffice.json)).toBe(200);
    expect(byOffice.json.claim).toMatchObject({ amountYen: 1_300, payee: '合成ホームセンター', claimantId: SPENDER, state: 'submitted', recordedByName: made.recordedByName });
    const byMember = await put(SPENDER, byOffice.json.claim, { amountYen: 1_300, payee: '合成ホームセンター', accountId: spending, department: '' });
    expect(byMember.status, JSON.stringify(byMember.json)).toBe(200);
    const said = await words(made.id);
    expect(said).toContainEqual([expect.any(String), `申請を変更しました（金額：${yen(1_234)} → ${yen(1_300)}、払った先：合成文具店 → 合成ホームセンター、科目：（空） → 消耗品費）`]);
    expect(said).toContainEqual([expect.any(String), '申請を変更しました（部局：合成課 → （空））']);
    expect(new Set(said.map(([who]) => who)).size).toBe(3);
    // The one who recorded it changes it too, and still does not approve it.
    const byRecorder = await put(RECORDER, byMember.json.claim, { amountYen: 1_310 });
    expect(byRecorder.status).toBe(200);
    expect((await call(RECORDER, 'POST', `/api/books/claims/${made.id}/approve`, { expectedVersion: byRecorder.json.claim.version, accountId: spending })).status).toBe(403);
  });

  it('is changed by nobody else, and by nobody once approved', async () => {
    const made = (await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody() })).json.claim;
    expect((await put(NOACCESS_D, made, { amountYen: 1 })).status).toBe(404);
    // A claim its member filed is not 会計課's to change (they turn it down with a reason).
    const filed = (await call(SPENDER, 'POST', '/api/books/claims', { clientToken: token(), claim: claimBody() })).json.claim;
    expect((await put(OTHER, filed, { amountYen: 1 })).status).toBe(404);
    const approved = (await call(OTHER, 'POST', `/api/books/claims/${made.id}/approve`, { expectedVersion: made.version, accountId: await accountId('消耗品費') })).json.claim;
    expect((await put(OTHER, approved, { amountYen: 1 })).status).toBe(409);
    expect((await put(SPENDER, approved, { amountYen: 1 })).status).toBe(409);
  });

  it('lets its member take a receipt off and withdraw it; the files go back to the box', async () => {
    const [a, b] = ((await call(RECORDER, 'GET', '/api/books/filebox?state=open')).json as FileboxList).items as [FileboxItemView, FileboxItemView];
    const made = (await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), fileboxItems: [a, b].map((f) => ({ id: f.id, expectedVersion: f.version })) })).json.claim;
    const stateOf = async (id: string) => ((await call(RECORDER, 'GET', `/api/books/filebox/${id}`)).json.item as FileboxItemView).state;
    expect((await call(SPENDER, 'POST', `/api/books/receipts/${a.file.id}/remove`, {})).json).toEqual({ removed: true, returnedToFilebox: true });
    expect(await stateOf(a.id)).toBe('open');
    expect((await call(NOACCESS_D, 'POST', `/api/books/claims/${made.id}/withdraw`, { expectedVersion: made.version })).status).toBe(404);
    const gone = await call(SPENDER, 'POST', `/api/books/claims/${made.id}/withdraw`, { expectedVersion: made.version });
    expect(gone.status, JSON.stringify(gone.json)).toBe(200);
    expect(gone.json.claim.state).toBe('withdrawn');
    expect(await stateOf(b.id)).toBe('open');
  });

  it('lets 会計の確定 withdraw it, and the file goes back to the box', async () => {
    const file = await openFile();
    const made = (await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), filebox: { id: file.id, expectedVersion: file.version } })).json.claim;
    expect((await call(OTHER, 'POST', `/api/books/claims/${made.id}/withdraw`, { expectedVersion: made.version })).json.claim.state).toBe('withdrawn');
    const f = (await call(RECORDER, 'GET', `/api/books/filebox/${file.id}`)).json.item as FileboxItemView;
    expect(f).toMatchObject({ state: 'open', attached: null });
  });
});

describe('証憑を申請に付ける (a receipt handed over on paper for a claim filed without it)', () => {
  it('lists the year’s claims among the candidates, attaches to one, and takes it off back to the box', async () => {
    const filed = await call(SPENDER, 'POST', '/api/books/claims', { clientToken: token(), claim: claimBody({ amountYen: 777 }) });
    expect(filed.status).toBe(201);
    const claim = filed.json.claim;
    const file = await openFile();
    const c = (await call(RECORDER, 'GET', `/api/books/filebox/${file.id}/candidates?q=${encodeURIComponent(claim.number)}`)).json as FileboxCandidates;
    expect(c.candidates.map((x) => x.id)).toContain(claim.id);
    expect(c.candidates.find((x) => x.id === claim.id)).toMatchObject({ kind: 'claim', amountYen: 777, receipts: 0 });
    const att = await call(RECORDER, 'POST', `/api/books/filebox/${file.id}/attach`, { expectedVersion: file.version, target: { kind: 'claim', id: claim.id } });
    expect(att.status, JSON.stringify(att.json)).toBe(200);
    const seen = (await call(SPENDER, 'GET', `/api/books/claims/${claim.id}`)).json.claim;
    expect(seen.receipts).toHaveLength(1);
    // Its member takes it off while the claim waits: it goes back to the box, not marked removed.
    const off = await call(SPENDER, 'POST', `/api/books/receipts/${seen.receipts[0].id}/remove`, {});
    expect(off.json).toEqual({ removed: true, returnedToFilebox: true });
    expect(((await call(RECORDER, 'GET', `/api/books/filebox/${file.id}`)).json.item as FileboxItemView).state).toBe('open');
  });

  it('refuses a claim taken back, and leaves those out of the candidates', async () => {
    const filed = (await call(SPENDER, 'POST', '/api/books/claims', { clientToken: token(), claim: claimBody({ amountYen: 778 }) })).json.claim;
    expect((await call(SPENDER, 'POST', `/api/books/claims/${filed.id}/withdraw`, { expectedVersion: filed.version })).status).toBe(200);
    const file = await openFile();
    const c = (await call(RECORDER, 'GET', `/api/books/filebox/${file.id}/candidates?q=${encodeURIComponent(filed.number)}`)).json as FileboxCandidates;
    expect(c.candidates.map((x) => x.id)).not.toContain(filed.id);
    const att = await call(RECORDER, 'POST', `/api/books/filebox/${file.id}/attach`, { expectedVersion: file.version, target: { kind: 'claim', id: filed.id } });
    expect(att.status).toBe(422);
  });
});

describe('その場で返金した立替 (cash handed back with the receipt, 2026-12-19)', () => {
  const claimsCheck = () => monthChecks({ store: books, ledger: LedgerStore.of(books), today: '2026-07-01', featureOn: () => true, own: () => undefined }, monthRange('2026-06')).find((c) => c.key === 'claims')!;

  it('records, approves and pays it back at once, then waits for another accountant’s check (and so does the month)', async () => {
    const spending = await accountId('消耗品費');
    const cash = await accountId('現金');
    const body = { clientToken: token(), claimantId: SPENDER, claim: claimBody({ amountYen: 880 }), paidOnTheSpot: { paidOn: '2026-06-11', moneyAccountId: cash, accountId: spending } };
    const made = await record(RECORDER, body);
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    const claim = made.json.claim;
    expect(claim).toMatchObject({ state: 'paid', paidOn: '2026-06-11', paidOnTheSpot: true, spotCheck: null, accountId: spending });
    // The same click again: the same claim, paid once.
    const again = await record(RECORDER, body);
    expect(again.json.claim.id).toBe(claim.id);
    expect(again.json.claim.version).toBe(claim.version);
    const history = (await call(RECORDER, 'GET', `/api/books/claims/${claim.id}`)).json.history as { text: string }[];
    expect(history.map((h) => h.text)).toContain('その場で返金した立替として登録しました（2026-06-11）');
    // The recorder only booked it: the history does not say they approved it.
    expect(history.some((h) => h.text.startsWith('承認して'))).toBe(false);
    // Waiting for someone else's look: on the list and in the month's check.
    expect(((await call(OTHER, 'GET', '/api/books/claims')).json.spotUnchecked as { id: string }[]).map((c) => c.id)).toContain(claim.id);
    expect(claimsCheck()).toMatchObject({ state: 'open' });
    expect(claimsCheck().text).toContain('その場で返金した立替のうち');
    // Not the recorder, not its member; another accountant, once (the same check again changes nothing).
    expect((await call(RECORDER, 'POST', `/api/books/claims/${claim.id}/spot-approve`, {})).status).toBe(403);
    expect((await call(SPENDER, 'POST', `/api/books/claims/${claim.id}/spot-approve`, {})).status).toBe(403);
    const ok = await call(OTHER, 'POST', `/api/books/claims/${claim.id}/spot-approve`, {});
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.claim.spotCheck.byName).toBeTruthy();
    const after = (await call(OTHER, 'GET', `/api/books/claims/${claim.id}`)).json.history as { text: string }[];
    expect(after.map((h) => h.text)).toContain('その場で返金した立替を承認しました');
    const twice = await call(OTHER, 'POST', `/api/books/claims/${claim.id}/spot-approve`, {});
    expect(twice.json.claim.version).toBe(ok.json.claim.version);
    expect((await call(OTHER, 'GET', '/api/books/claims')).json.spotUnchecked).toEqual([]);
    expect(claimsCheck().state).toBe('ok');
  });

  it('pays it from the money account in the single-entry book', async () => {
    setBookVersion(books, '2', '試験', { actor: RECORDER, now: T0 });
    const cash = await accountId('現金');
    const made = await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody({ amountYen: 660 }), paidOnTheSpot: { paidOn: '2026-06-12', moneyAccountId: cash, accountId: await accountId('消耗品費') } });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    expect(made.json.claim.state).toBe('paid');
    const ledger = LedgerStore.of(books);
    const item = ledger.itemByOwner('claim', made.json.claim.id)!;
    const paid = ledger.txsOfItem(item.id);
    expect(paid).toHaveLength(1);
    expect(paid[0]).toMatchObject({ accountId: cash, amountYen: 660, date: '2026-06-12' });
  });

  it('refuses a missing or wrong 科目 or account and records nothing; a claim not paid on the spot is not checked', async () => {
    const before = Number((books.db.prepare('SELECT count(*) AS n FROM claims').get() as { n: number }).n);
    const cash = await accountId('現金');
    expect((await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), paidOnTheSpot: { paidOn: '2026-06-11', moneyAccountId: cash } })).status).toBe(400);
    const income = await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), paidOnTheSpot: { paidOn: '2026-06-11', moneyAccountId: cash, accountId: await accountId('学内寄付金') } });
    expect(income.status).toBe(422);
    const notMoney = await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody(), paidOnTheSpot: { paidOn: '2026-06-11', moneyAccountId: await accountId('消耗品費'), accountId: await accountId('消耗品費') } });
    expect(notMoney.status).toBe(422);
    expect(Number((books.db.prepare('SELECT count(*) AS n FROM claims').get() as { n: number }).n)).toBe(before);
    const plain = (await record(RECORDER, { clientToken: token(), claimantId: SPENDER, claim: claimBody() })).json.claim;
    expect(plain.paidOnTheSpot).toBe(false);
    expect((await call(OTHER, 'POST', `/api/books/claims/${plain.id}/spot-approve`, {})).status).toBe(409);
  });
});
