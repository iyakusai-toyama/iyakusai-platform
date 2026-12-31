import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore, moneyBalance } from '../../src/server/books/ledger/index.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { refundLine, validateRefundAccount } from '../../src/shared/books-claims.js';
import { BooksValidationError } from '../../src/shared/books.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 記帳テストの直し (2026-12-20, _目録/設計/会計の使いやすさ見直し_20261211/記帳テスト_20261219/記帳テストの指摘_v1.md):
// - K2: 会計の確定 saves another member's 返金先 (who and when kept and shown to the member); whoever saved it pays that
//   member back no more (返金済みにする・総合振込のファイル・明細の照合) until the member saves it themselves; an
//   account may be kept without its codes, and the transfer file names such a member and leaves them out.
// - N7: 立替の確認の決まり (the days from the day paid, the words for a claim without a receipt) with a version.
// - N6: the transfer's money account, for 「返金した口座」 once the file is made.
// - U2: the claims paid back on the spot that wait for 承認 are counted on the 立替精算 switch.
// On the demo's single-entry book (版 '2'); the demo's personas, synthetic names, codes and amounts only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
/** 会計の確定 (the demo's). */
const EDITOR = 'u-editor-c';
/** A second member given 会計の確定 here. */
const OTHER = 'u-admin';
/** 会計を見る only. */
const VIEWER = 'u-viewer-b';
/** A member who files claims (no accounting permission). */
const MEMBER = 'u-editor-a';
/** A member with no claim. */
const NOBODY = 'u-noaccess-d';
const BASE = '/api/books/ledger/statements';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-proxy-'));
});
afterEach(async () => {
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string) => {
  const a = books.accounts().find((x) => x.name === name && x.sub === '');
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

const ACCOUNT = { method: 'transfer', bankCode: '0310', bankName: '合成銀行', branchCode: '101', branchName: '合成支店', accountType: 1, accountNumber: '1234567', holder: 'ごうせい　いちろう' };
const NO_CODES = { ...ACCOUNT, bankCode: '', branchCode: '' };

async function demoApp(on: string[] = ['claims-refund']) {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0, { bookVersion: '2' })!;
  const books = demo.ledger;
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports()) seeded.removeImport(i.id, 'test', T0);
  let tick = 0;
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(), demoBooks: demo });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}`, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // not JSON
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: json as any, raw: res.rawPayload };
  };
  for (const key of on) {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key, enabled: true })).status).toBe(200);
  }
  demo.payments.setAccess(demo.payments.accessRevision(), { kind: 'user', id: OTHER }, 'accounting.confirm', true, 'test', T0);
  let token = 0;
  /** A claim of this member, approved by 会計の確定 (返金待ち). */
  const owedClaim = async (persona: string, amountYen: number) => {
    token += 1;
    const res = await call(persona, 'POST', '/api/books/claims', { clientToken: `synthetic-proxy-token-${String(token).padStart(4, '0')}`, claim: { spentOn: '2026-09-01', amountYen, payee: '合成商店', purpose: '合成の買い物', department: '', accountId: null, preapproval: '' } });
    expect(res.status).toBe(201);
    const approved = await call(EDITOR, 'POST', `/api/books/claims/${res.json.claim.id}/approve`, { expectedVersion: res.json.claim.version, accountId: idOf(books, '消耗品費') });
    expect(approved.status).toBe(200);
    return approved.json.claim as { id: string; version: number; number: string };
  };
  const versionOf = async (id: string) => (await call(EDITOR, 'GET', `/api/books/claims/${id}`)).json.claim.version as number;
  const pay = async (persona: string, ids: string[]) =>
    call(persona, 'POST', '/api/books/claims/pay', { paidOn: '2026-09-10', moneyAccountId: idOf(books, '普通預金'), claims: await Promise.all(ids.map(async (id) => ({ id, expectedVersion: await versionOf(id) }))) });
  const accountFor = (persona: string, member: string) => call(persona, 'GET', `/api/books/refund-accounts/${member}`);
  const saveFor = (persona: string, member: string, expectedVersion: number, account: unknown) => call(persona, 'PUT', `/api/books/refund-accounts/${member}`, { expectedVersion, account });
  const summaryOf = async (persona: string, member: string) => (await call(persona, 'GET', '/api/books/claims')).json.refunds[member];
  return { books, demo, call, owedClaim, versionOf, pay, accountFor, saveFor, summaryOf };
}

describe('返金先を代わりに登録 (K2)', () => {
  it('lets 会計の確定 save a member’s account, and tells the member who did', async () => {
    const d = await demoApp();
    await d.owedClaim(MEMBER, 1_200);
    // 会計を見る only, oneself, someone unknown: refused.
    expect((await d.accountFor(VIEWER, MEMBER)).status).toBe(403);
    const self = await d.accountFor(EDITOR, EDITOR);
    expect(self.status).toBe(403);
    expect(self.json.message).toContain('ご自身の返金先');
    expect((await d.accountFor(EDITOR, 'u-nobody')).status).toBe(404);
    expect((await d.saveFor(VIEWER, MEMBER, 0, ACCOUNT)).status).toBe(403);

    const empty = await d.accountFor(EDITOR, MEMBER);
    expect(empty.status).toBe(200);
    expect(empty.json).toMatchObject({ account: null, available: true, unreadable: false, version: 0, member: { id: MEMBER } });
    expect(empty.json).not.toHaveProperty('setBy');
    const bad = await d.saveFor(EDITOR, MEMBER, 0, { ...ACCOUNT, accountNumber: '12' });
    expect(bad.status).toBe(422);
    expect(bad.json.details).toMatchObject({ field: 'accountNumber' });
    const saved = await d.saveFor(EDITOR, MEMBER, 0, ACCOUNT);
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.account).toMatchObject({ method: 'transfer', bankCode: '0310', holder: 'ｺﾞｳｾｲ ｲﾁﾛｳ', version: 1 });
    expect(saved.json.setBy).toMatchObject({ name: expect.any(String), at: expect.any(String) });
    expect((await d.saveFor(EDITOR, MEMBER, 0, ACCOUNT)).status).toBe(409);

    // The member sees who saved it on their own 返金先, and the claims' screens say so.
    const own = (await d.call(MEMBER, 'GET', '/api/books/refund-account')).json;
    expect(own.account).toMatchObject({ accountNumber: '1234567' });
    expect(own.setBy.name).toBe(saved.json.setBy.name);
    expect(await d.summaryOf(EDITOR, MEMBER)).toMatchObject({ registered: true, codesMissing: false, setBy: { name: saved.json.setBy.name }, setByYou: true });
    expect(await d.summaryOf(OTHER, MEMBER)).toMatchObject({ setByYou: false });

    // The history keeps that it was saved for the member, never the account.
    const history = d.books.db.prepare("SELECT action, actor_id AS actor, detail_json AS detail FROM history WHERE subject='refund_account' AND subject_id=?").all(MEMBER) as { action: string; actor: string; detail: string }[];
    expect(history).toEqual([{ action: 'refund_account_set', actor: EDITOR, detail: JSON.stringify({ method: 'transfer', forMember: true }) }]);
    expect(JSON.stringify(history)).not.toContain('1234567');

    // The member corrects it: their own now, nothing said about 会計課 any more.
    const fixed = await d.call(MEMBER, 'PUT', '/api/books/refund-account', { expectedVersion: 1, account: { ...ACCOUNT, accountNumber: '7654321' } });
    expect(fixed.status).toBe(200);
    expect(fixed.json).not.toHaveProperty('setBy');
    expect(await d.summaryOf(EDITOR, MEMBER)).toMatchObject({ setBy: null, setByYou: false });
  });

  it('saves the account of a member who has no claim yet (2026-12-31)', async () => {
    const d = await demoApp();
    expect((await d.accountFor(EDITOR, NOBODY)).json).toMatchObject({ account: null, version: 0, member: { id: NOBODY } });
    const saved = await d.saveFor(EDITOR, NOBODY, 0, ACCOUNT);
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    const own = (await d.call(NOBODY, 'GET', '/api/books/refund-account')).json;
    expect(own.account).toMatchObject({ accountNumber: '1234567' });
    expect(own.setBy.name).toBe(saved.json.setBy.name);
    expect((await d.saveFor(VIEWER, NOBODY, 1, ACCOUNT)).status).toBe(403);
  });

  it('keeps whoever saved it from paying the member back until the member saves it, even after another accountant changed it', async () => {
    const d = await demoApp();
    const claim = await d.owedClaim(MEMBER, 1_500);
    expect((await d.saveFor(EDITOR, MEMBER, 0, ACCOUNT)).status).toBe(200);

    const paid = await d.pay(EDITOR, [claim.id]);
    expect(paid.status).toBe(403);
    expect(paid.json.message).toContain(`${claim.number} は、あなたが返金先を代わりに登録した人`);
    expect(paid.json.message).toContain('ほかの「会計の確定」の権限がある人');
    const file = await d.call(EDITOR, 'POST', '/api/books/claims/transfer-file', { claims: [claim.id] });
    expect(file.status).toBe(422);
    expect(file.json.message).toContain('あなたが代わりに登録した');
    // Another accountant makes the file.
    const theirs = await d.call(OTHER, 'POST', '/api/books/claims/transfer-file', { claims: [claim.id] });
    expect(theirs.status).toBe(200);
    expect(new TextDecoder('shift_jis').decode(theirs.raw)).toBe('0310,101,1,1234567,ｺﾞｳｾｲ ｲﾁﾛｳ,1500,,\r\n');

    // Another accountant fixes a typo: both of them are kept from paying (the last one to save is not the only one).
    expect((await d.saveFor(OTHER, MEMBER, 1, { ...ACCOUNT, holder: 'ごうせい　いちろ' })).status).toBe(200);
    expect((await d.pay(EDITOR, [claim.id])).status).toBe(403);
    expect((await d.pay(OTHER, [claim.id])).status).toBe(403);

    // The member saves it: anyone with 会計の確定 pays back again.
    expect((await d.call(MEMBER, 'PUT', '/api/books/refund-account', { expectedVersion: 2, account: ACCOUNT })).status).toBe(200);
    const ok = await d.pay(EDITOR, [claim.id]);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.claims[0].state).toBe('paid');
  });

  it('keeps an account without its codes, and names its member when the transfer file leaves them out', async () => {
    const field = (input: Record<string, unknown>) => {
      try {
        validateRefundAccount(input);
        return null;
      } catch (err) {
        return err instanceof BooksValidationError ? err.field : 'other';
      }
    };
    // A code or its name: either one; a code given is still checked.
    expect(field(NO_CODES)).toBeNull();
    expect(field({ ...NO_CODES, bankName: '' })).toBe('bankCode');
    expect(field({ ...NO_CODES, branchName: '' })).toBe('branchCode');
    expect(field({ ...NO_CODES, bankCode: '31' })).toBe('bankCode');
    expect(refundLine(validateRefundAccount(NO_CODES))).toBe('合成銀行 / 合成支店 / 普通 1234567 / ｺﾞｳｾｲ ｲﾁﾛｳ');

    const d = await demoApp();
    const claim = await d.owedClaim(MEMBER, 980);
    expect((await d.call(MEMBER, 'PUT', '/api/books/refund-account', { expectedVersion: 0, account: NO_CODES })).status).toBe(200);
    expect(await d.summaryOf(EDITOR, MEMBER)).toMatchObject({ method: 'transfer', registered: true, codesMissing: true, line: '合成銀行 / 合成支店 / 普通 1234567 / ｺﾞｳｾｲ ｲﾁﾛｳ' });
    const file = await d.call(EDITOR, 'POST', '/api/books/claims/transfer-file', { claims: [claim.id] });
    expect(file.status).toBe(422);
    // The member by name (the demo's persona), with the reason.
    expect(file.json.message).toContain(`${claim.number}（編集担当Aさんは金融機関コードか支店コードが未入力）`);
    // 会計課 enters the codes for the member: in the file then (made by another accountant).
    expect((await d.saveFor(EDITOR, MEMBER, 1, ACCOUNT)).status).toBe(200);
    expect(await d.summaryOf(OTHER, MEMBER)).toMatchObject({ codesMissing: false });
    expect((await d.call(OTHER, 'POST', '/api/books/claims/transfer-file', { claims: [claim.id] })).status).toBe(200);

    // Cash with an account without codes keeps the account (not emptied as cash without one).
    expect((await d.call(MEMBER, 'PUT', '/api/books/refund-account', { expectedVersion: 2, account: { ...NO_CODES, method: 'cash' } })).status).toBe(200);
    expect((await d.call(MEMBER, 'GET', '/api/books/refund-account')).json.account).toMatchObject({ method: 'cash', bankName: '合成銀行', accountNumber: '1234567' });
  });

  it('refuses 明細の照合 of the member’s claims to the one who saved the account too', async () => {
    const d = await demoApp(['claims-refund', 'statements']);
    const claim = await d.owedClaim(MEMBER, 2_340);
    expect((await d.saveFor(EDITOR, MEMBER, 0, ACCOUNT)).status).toBe(200);
    const statements = new StatementsStore(d.books);
    const bank = idOf(d.books, '普通預金');
    const from = moneyBalance(LedgerStore.of(d.books), bank, '2026-09-09');
    const rows = [{ line: 2, date: '2026/09/10', description: 'ｿｳｺﾞｳﾌﾘｺﾐ', deposit: '', withdrawal: '2,340', balance: (from - 2_340).toLocaleString('en-US') }];
    const preview = await d.call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: true, rows });
    expect((await d.call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    const line = statements.linesOf(bank)[0] as StatementLineRow;
    const body = async () => ({ lineId: line.id, expectedVersion: statements.line(line.id)!.version, claims: [{ id: claim.id, expectedVersion: await d.versionOf(claim.id) }] });
    const refused = await d.call(EDITOR, 'POST', `${BASE}/match-claims`, await body());
    expect(refused.status).toBe(403);
    expect(refused.json.message).toContain('あなたが返金先を代わりに登録した人');
    const ok = await d.call(OTHER, 'POST', `${BASE}/match-claims`, await body());
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json.paid).toEqual([claim.number]);
  });

  it('is not there while the switch is off', async () => {
    const d = await demoApp([]);
    await d.owedClaim(MEMBER, 500);
    expect((await d.accountFor(EDITOR, MEMBER)).status).toBe(404);
    expect((await d.saveFor(EDITOR, MEMBER, 0, ACCOUNT)).status).toBe(404);
  });
});

describe('立替の確認の決まり (N7)・返金した口座 (N6)・件数 (U2)', () => {
  it('reads the defaults, lets 会計の確定 change them with a version, and carries them in the claims’ overview', async () => {
    const d = await demoApp([]);
    expect((await d.call(VIEWER, 'GET', '/api/books/claims/rules')).json.rules).toEqual({ deadlineDays: 0, noReceipt: 'unset', version: 1 });
    expect((await d.call(MEMBER, 'GET', '/api/books/claims/rules')).status).toBe(403);
    expect((await d.call(VIEWER, 'PUT', '/api/books/claims/rules', { expectedVersion: 1, rules: { deadlineDays: 45, noReceipt: 'reject' } })).status).toBe(403);
    const days = await d.call(EDITOR, 'PUT', '/api/books/claims/rules', { expectedVersion: 1, rules: { deadlineDays: 400, noReceipt: 'reject' } });
    expect(days.status).toBe(422);
    expect(days.json.details).toMatchObject({ field: 'deadlineDays' });
    expect((await d.call(EDITOR, 'PUT', '/api/books/claims/rules', { expectedVersion: 1, rules: { deadlineDays: 45, noReceipt: 'maybe' } })).json.details).toMatchObject({ field: 'noReceipt' });
    const saved = await d.call(EDITOR, 'PUT', '/api/books/claims/rules', { expectedVersion: 1, rules: { deadlineDays: 45, noReceipt: 'reject' } });
    expect(saved.status).toBe(200);
    expect(saved.json.rules).toEqual({ deadlineDays: 45, noReceipt: 'reject', version: 2 });
    expect((await d.call(EDITOR, 'PUT', '/api/books/claims/rules', { expectedVersion: 1, rules: { deadlineDays: 0, noReceipt: 'allow' } })).status).toBe(409);
    expect(d.books.db.prepare("SELECT count(*) AS n FROM history WHERE action='claim_rules_updated'").get()).toEqual({ n: 1 });

    // Every member's claims carry them (the form's line); the transfer's account only for 会計の確定.
    const mine = (await d.call(MEMBER, 'GET', '/api/books/claims')).json;
    expect(mine.rules).toEqual({ deadlineDays: 45, noReceipt: 'reject', version: 2 });
    expect(mine.transferMoneyAccountId).toBeNull();
    expect((await d.call(EDITOR, 'GET', '/api/books/claims')).json.transferMoneyAccountId).toBe(idOf(d.books, '普通預金'));
  });

  it('counts the claims paid back on the spot that wait for another member’s 承認 on the 立替精算 switch', async () => {
    const d = await demoApp([]);
    const fiscalYear = (await d.call(EDITOR, 'GET', '/api/books/me')).json.fiscalYear;
    const counts = async () => (await d.call(EDITOR, 'GET', `/api/books/summary?fiscalYear=${fiscalYear}`)).json;
    const before = await counts();
    expect(before.sectionCounts.claimsSpot).toBe(0);
    const spot = await d.call(EDITOR, 'POST', '/api/books/claims/on-behalf', {
      clientToken: 'synthetic-proxy-spot-0001',
      claimantId: VIEWER,
      claim: { spentOn: '2026-09-01', amountYen: 640, payee: '合成ホームセンター', purpose: '合成の養生テープ', department: '', accountId: null, preapproval: '' },
      paidOnTheSpot: { paidOn: '2026-09-01', moneyAccountId: idOf(d.books, '現金'), accountId: idOf(d.books, '消耗品費') },
    });
    expect(spot.status, JSON.stringify(spot.json)).toBe(201);
    const after = await counts();
    expect(after.sectionCounts.claimsSpot).toBe(1);
    // claimsWaiting stays 確認待ち only (the screen adds the two).
    expect(after.claimsWaiting).toBe(before.claimsWaiting);
    expect((await d.call(OTHER, 'POST', `/api/books/claims/${spot.json.claim.id}/spot-approve`, {})).status).toBe(200);
    expect((await counts()).sectionCounts.claimsSpot).toBe(0);
  });
});

describe('nothing of an account in clear', () => {
  it('keeps the accounts saved for a member sealed in the book’s file', async () => {
    const d = await demoApp();
    await d.owedClaim(MEMBER, 700);
    expect((await d.saveFor(EDITOR, MEMBER, 0, ACCOUNT)).status).toBe(200);
    d.books.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const file = readFileSync(path.join(dir, 'demo', 'books.sqlite3'));
    expect(file.includes(Buffer.from('1234567'))).toBe(false);
  });
});
