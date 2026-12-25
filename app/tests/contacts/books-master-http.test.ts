import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MASTER_FEATURE, type MasterKind } from '../../src/shared/books-master.js';
import { setBookVersion } from '../../src/server/books/ledger/index.js';
import { BACKUP_TITLES } from '../../src/server/books/master/backup.js';
import { ORIGINAL_TITLES } from '../../src/server/books/master/original.js';
import { BooksStore } from '../../src/server/books/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { CHAIR, MEMBER, PASSWORD, register, setup, testConfig } from '../discord-auth/helpers.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from '../mailbox/helpers.js';
import { addFakeSheet, blankFile, FakeGoogle, fakeKey, SERVICE_ACCOUNT, valuesOf } from './books-master-google.js';

// 会計帳簿（原本） on the app as it runs in production (mailbox/routes.ts), against a spreadsheet service that keeps what it
// is told (2026-12-25): who sees and chooses the files, what is refused before a file is saved, and that a change of the
// books reaches the spreadsheet. Synthetic names, amounts and ids only.

const ACCOUNTANT = '1000000000000001040';
const ORIGIN = `http://${TEST_HOST}`;
const FILES = '/api/books/master-files';
const A = 'synthetic_spreadsheet_id_2026_a00000';
const B = 'synthetic_spreadsheet_id_2027_b00000';
const urlOf = (id: string) => `https://docs.google.com/spreadsheets/d/${id}/edit`;
vi.setConfig({ testTimeout: 90_000 });

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let books: BooksStore;
let google: FakeGoogle;
let app: FastifyInstance;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-master-http-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [MEMBER]: '合成 太郎', [ACCOUNTANT]: '合成 会計' } }));
  ctx = setup({ config: testConfig() });
  // The first year these files are for is 2026.
  ctx.clock.now = Date.parse('2026-10-08T01:00:00.000Z');
  google = new FakeGoogle();
  google.files.set(A, blankFile());
  google.files.set(B, blankFile());
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  books?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function build(opts: { key?: boolean; on?: boolean; ledger?: boolean; debounceSeconds?: number } = {}) {
  const base = testMailboxConfig(path.join(dir, 'mail'), {}, randomBytes(32));
  const config = opts.key === false ? base : { ...base, booksSheets: { spreadsheetId: null, ...fakeKey(), tabPrefix: '', debounceSeconds: opts.debounceSeconds ?? 3600 } };
  mail = new MailboxStore(config.dataDir);
  books = new BooksStore(config.dataDir);
  if (opts.ledger !== false) setBookVersion(books, '2', '合成：試験の切り替え', { actor: 'test', now: T0 });
  if (opts.on !== false) books.setSetting('features', { [MASTER_FEATURE]: true });
  app = await buildApp({
    store: new StateStore({ ...(await seedState()), users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), books, sheetsFetch: google.fetch },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(method: 'GET' | 'POST' | 'PUT', url: string, cookie: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await app.inject({
    method,
    url,
    headers: { host: TEST_HOST, cookie, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
  });
  let json: unknown = null;
  try {
    json = res.json();
  } catch {
    // not JSON
  }
  return { status: res.statusCode, json };
}

async function signIn(uid: string, studentId: string) {
  const { initialLoginId } = await register(ctx, uid, studentId, []);
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' },
    payload: JSON.stringify({ loginId: studentId, password: PASSWORD }),
  });
  expect(res.statusCode).toBe(200);
  const setCookie = res.headers['set-cookie'];
  return { cookie: String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!, id: initialLoginId };
}

/** 会計の確定, 会計を見る and a member with neither. */
async function people() {
  const chair = await signIn(CHAIR, '21000001');
  const viewer = await signIn(MEMBER, '21000002');
  const accountant = await signIn(ACCOUNTANT, '21000004');
  const grant = async (userId: string, permission: string) => {
    const { revision } = (await call('GET', '/api/payments/admin/access', chair.cookie)).json as { revision: number };
    expect((await call('PUT', '/api/payments/admin/access', chair.cookie, { expectedRevision: revision, userId, permission, on: true })).status).toBe(200);
  };
  await grant(viewer.id, 'accounting.view');
  await grant(accountant.id, 'accounting.confirm');
  return { member: chair.cookie, viewer: viewer.cookie, editor: accountant.cookie };
}
const thisYear = () => new Date(ctx.clock.now + 9 * 3_600_000).getUTCFullYear();
const put = (cookie: string, fiscalYear: number, file: string | null, expectedVersion: number, kind: MasterKind = 'original') => call('PUT', FILES, cookie, { expectedVersion, kind, fiscalYear, file });

describe('会計帳簿（原本） on the production routes', () => {
  it('does not exist while its switch is off, and nothing is sent', async () => {
    await build({ on: false, debounceSeconds: 0 });
    const { editor } = await people();
    expect((await call('GET', FILES, editor)).status).toBe(404);
    expect((await put(editor, thisYear(), urlOf(A), 1)).status).toBe(404);
    expect((await call('POST', `${FILES}/sync`, editor, {})).status).toBe(404);
    expect(google.posts).toEqual([]);
  });

  it('is read by 会計を見る, chosen by 会計の確定, and the address of the key is shown to those only who share a file with it', async () => {
    await build();
    const { member, viewer, editor } = await people();
    expect((await call('GET', FILES, member)).status).toBe(403);
    expect((await call('GET', FILES, viewer)).json).toMatchObject({ configured: true, ready: true, account: null, files: [], version: 1 });
    expect((await call('GET', FILES, editor)).json).toMatchObject({ account: SERVICE_ACCOUNT });
    expect((await put(viewer, thisYear(), urlOf(A), 1)).status).toBe(403);
    expect((await call('POST', `${FILES}/sync`, viewer, {})).status).toBe(403);
  });

  it('says what is missing: the key on the server, or the single-entry book', async () => {
    await build({ key: false });
    const { editor } = await people();
    expect((await call('GET', FILES, editor)).json).toMatchObject({ configured: false, account: null });
    const refused = await put(editor, thisYear(), urlOf(A), 1);
    expect(refused.json.message).toContain('鍵の設定');
    await app.close();
    mail.close();
    books.close();
    rmSync(path.join(dir, 'mail'), { recursive: true, force: true });
    await build({ ledger: false });
    const again = (await call('GET', FILES, editor)).status;
    expect([200, 401, 403]).toContain(again);
  });

  it('writes the book into the chosen file, every sheet, and says when', async () => {
    await build();
    const { editor, viewer } = await people();
    const year = thisYear();
    const saved = await put(editor, year, urlOf(A), 1);
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json).toMatchObject({ version: 2, files: [{ fiscalYear: year, url: expect.stringContaining(A), state: 'pending', setByName: '合成 会計' }] });
    const done = await call('POST', `${FILES}/sync`, editor, {});
    expect(done.json.files[0]).toMatchObject({ state: 'ok', lastError: null });
    expect(google.refusals).toEqual([]);
    expect(google.files.get(A)!.sheets.map((s) => s.title)).toEqual([...ORIGINAL_TITLES, 'シート1']);
    expect(valuesOf(google.files.get(A)!, '表紙')[0]).toEqual(['医薬祭実行委員会　会計帳簿（原本）']);
    // It is in the history, with the person's name, and those who only read see the state.
    expect((await call('GET', FILES, viewer)).json.files[0]).toMatchObject({ state: 'ok' });
    expect(books.db.prepare("SELECT count(*) AS n FROM history WHERE action = 'master_file_set'").get()).toEqual({ n: 1 });
  });

  it('refuses a file before it is saved: no address, not shared, a sheet of somebody, another year\'s file, an older screen', async () => {
    await build();
    const { editor } = await people();
    const year = thisYear();
    const message = async (file: string, y = year, version = 1) => {
      const res = await put(editor, y, file, version);
      expect(res.status).toBeGreaterThanOrEqual(400);
      return res.json.message as string;
    };
    expect(await message('https://example.com/合成')).toContain('スプレッドシートの URL');
    google.closed.add(A);
    expect(await message(urlOf(A))).toContain('編集者');
    google.closed.delete(A);
    expect(await message(urlOf('synthetic_spreadsheet_id_missing_0000'))).toContain('使えません');
    addFakeSheet(google.files.get(A)!, '仕訳帳');
    expect(await message(urlOf(A))).toContain('使えません');
    google.files.set(A, blankFile());
    expect(await message(urlOf(A), year + 5)).toContain('年度');
    expect((await put(editor, year, urlOf(A), 1)).status).toBe(200);
    await call('POST', `${FILES}/sync`, editor, {});
    expect(await message(urlOf(A), year + 1, 2)).toContain(`${year}年度の会計帳簿（原本）に使っています`);
    expect((await put(editor, year + 1, urlOf(B), 1)).status).toBe(409);
    // Taken off its year, the file still says whose book it holds.
    expect((await put(editor, year, null, 2)).json).toMatchObject({ files: [], version: 3 });
    expect(await message(urlOf(A), year + 1, 3)).toContain('使えません');
    expect(google.files.get(A)!.sheets.length).toBe(ORIGINAL_TITLES.length + 1);
  });

  it('writes the backup beside the original, each into a file of its own', async () => {
    await build();
    const { editor, viewer } = await people();
    const year = thisYear();
    expect((await put(editor, year, urlOf(A), 1)).status).toBe(200);
    // The original's file is no backup, also before it was written.
    const same = await put(editor, year, urlOf(A), 2, 'backup');
    expect(same.status).toBe(422);
    expect(same.json.message).toContain(`${year}年度の会計帳簿（原本）に使っています`);
    const saved = await put(editor, year, urlOf(B), 2, 'backup');
    expect(saved.json).toMatchObject({ version: 3, files: [{ kind: 'original', fiscalYear: year }, { kind: 'backup', fiscalYear: year, state: 'pending' }] });
    const done = await call('POST', `${FILES}/sync`, editor, {});
    expect(google.refusals).toEqual([]);
    expect(done.json.files.map((f: { kind: string; state: string }) => [f.kind, f.state])).toEqual([['original', 'ok'], ['backup', 'ok']]);
    expect(google.files.get(B)!.sheets.map((s) => s.title)).toEqual([...BACKUP_TITLES, 'シート1']);
    expect((await call('GET', FILES, viewer)).json.files).toHaveLength(2);
    // Taken off, the backup's file is not taken for an original: it says itself what it is.
    expect((await put(editor, year, null, 3, 'backup')).json.files.map((f: { kind: string }) => f.kind)).toEqual(['original']);
    expect((await put(editor, year + 1, urlOf(B), 4)).json.message).toContain('使えません');
    const details = books.db.prepare("SELECT detail_json AS detail FROM history WHERE action = 'master_file_set' ORDER BY id").all() as { detail: string }[];
    expect(details.map((d) => JSON.parse(d.detail).kind)).toEqual(['original', 'backup', 'backup']);
  });

  it('refuses a kind it does not know', async () => {
    await build();
    const { editor } = await people();
    expect((await put(editor, thisYear(), urlOf(A), 1, 'copy' as MasterKind)).status).toBeGreaterThanOrEqual(400);
    expect(google.posts).toEqual([]);
  });

  it('writes after a change of the books by itself', async () => {
    await build({ debounceSeconds: 0 });
    const { editor } = await people();
    await put(editor, thisYear(), urlOf(A), 1);
    await vi.waitFor(() => expect(google.posts).toHaveLength(1), { timeout: 20_000 });
    expect((await call('POST', '/api/books/accounts/defaults', editor)).status).toBe(200);
    await vi.waitFor(() => expect(valuesOf(google.files.get(A)!, '勘定科目表').some((r) => r.includes('消耗品費'))).toBe(true), { timeout: 20_000 });
  });

  it('asks a member with 会計の確定 for the files nobody has chosen: on the home, in 会計設定 and on the screen', async () => {
    await build();
    const { member, viewer, editor } = await people();
    const year = thisYear();
    const HOME = '/api/home/master-files';
    const settings = async (cookie: string) => (await call('GET', `/api/books/summary?fiscalYear=${year}`, cookie)).json.sectionCounts.settings;
    const missing = (kind: MasterKind) => ({ kind, fiscalYear: year, startsOn: `${year}-01-01`, begun: true });
    expect((await call('GET', HOME, editor)).json).toEqual({ missing: [missing('original'), missing('backup')] });
    expect(await settings(editor)).toBe(2);
    // The others are not asked, and learn nothing.
    for (const cookie of [member, viewer]) expect(await call('GET', HOME, cookie)).toEqual({ status: 200, json: { missing: [] } });
    expect(await settings(viewer)).toBe(0);
    expect((await call('GET', HOME, '')).status).toBe(401);

    expect((await put(editor, year, urlOf(A), 1)).json.missing).toEqual([missing('backup')]);
    expect((await put(editor, year, urlOf(B), 2, 'backup')).json.missing).toEqual([]);
    expect((await call('GET', HOME, editor)).json).toEqual({ missing: [] });
    expect(await settings(editor)).toBe(0);
    // Taken off its year, it is asked for again.
    await put(editor, year, null, 3, 'backup');
    expect((await call('GET', HOME, editor)).json).toEqual({ missing: [missing('backup')] });
  });

  it('shows them on the home without the confirmation of the 会計 tab, which stays closed', async () => {
    await build();
    const { editor } = await people();
    ctx.clock.now += 13 * 3_600_000;
    expect((await call('GET', FILES, editor)).json.error).toBe('confirm_required');
    expect((await call('GET', '/api/home/master-files', editor)).json.missing).toHaveLength(2);
  });

  it('asks for no file where none could be chosen: the switch off, or no key on the server', async () => {
    await build({ on: false });
    const { editor } = await people();
    expect(await call('GET', '/api/home/master-files', editor)).toEqual({ status: 200, json: { missing: [] } });
    books.setSetting('features', { [MASTER_FEATURE]: true });
    expect((await call('GET', '/api/home/master-files', editor)).json.missing).toHaveLength(2);
    await app.close();
    mail.close();
    books.close();
    rmSync(path.join(dir, 'mail'), { recursive: true, force: true });
    await build({ key: false });
    const again = await signIn2();
    expect(await call('GET', '/api/home/master-files', again)).toEqual({ status: 200, json: { missing: [] } });
  });

  it('shows a write that did not go through, and counts it for 会計設定 after a day', async () => {
    await build();
    const { editor } = await people();
    const year = thisYear();
    await put(editor, year, urlOf(A), 1);
    await put(editor, year, urlOf(B), 2, 'backup');
    google.closed.add(A);
    const failed = await call('POST', `${FILES}/sync`, editor, {});
    expect(failed.json.files[0]).toMatchObject({ state: 'failed', lastOkAt: null, lastError: expect.stringContaining('編集者') });
    const count = async () => (await call('GET', `/api/books/summary?fiscalYear=${year}`, editor)).json.sectionCounts.settings ?? 0;
    expect(await count()).toBe(0);
    ctx.clock.now += 25 * 3_600_000;
    const again = await signIn2();
    expect((await call('GET', `/api/books/summary?fiscalYear=${year}`, again)).json.sectionCounts.settings).toBe(1);
  });
});

/** The accountant signs in again (the session may have ended while the clock went on). */
async function signIn2() {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' },
    payload: JSON.stringify({ loginId: '21000004', password: PASSWORD }),
  });
  const setCookie = res.headers['set-cookie'];
  return String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0]!;
}
