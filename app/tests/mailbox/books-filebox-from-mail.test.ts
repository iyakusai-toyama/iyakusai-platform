import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedDemoLedger } from '../../src/server/books/demo.js';
import { mailMemo } from '../../src/server/books/filebox/from-mail.js';
import { demoInvoicePdf, demoPagesPdf, demoReceiptPng } from '../../src/server/books/filebox/demo.js';
import { BooksStore } from '../../src/server/books/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { FILEBOX_LIMITS, mayBeReceipt } from '../../src/shared/books-filebox.js';
import { CHAIR, MEMBER, PASSWORD, register, setup } from '../discord-auth/helpers.js';
import { seedState, TEST_HOST, TEST_PORT } from '../helpers.js';
import { CONTACT, ingest, rawMail, testMailboxConfig } from './helpers.js';

// 会計に渡す on a mail's attachment (2026-12-26): from the committee mail into 証憑, in the Discord login mode like
// production. Synthetic mail, people and papers only.

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const KEY = randomBytes(32);
const HOUR = 3_600_000;

let dir: string;
let ctx: ReturnType<typeof setup>;
let app: FastifyInstance;
let mail: MailboxStore;
let chair: string;
let member: string;
const ids: Record<string, string> = {};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
type Json = any;

const call = async (cookie: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown): Promise<{ status: number; json: Json }> => {
  const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie, ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { payload: JSON.stringify(body) } : {}) });
  return { status: res.statusCode, json: res.json() as Json };
};
const grant = async (who: 'chair' | 'member', permission: string, on = true) => {
  const { revision } = (await call(chair, 'GET', '/api/payments/admin/access')).json;
  expect((await call(chair, 'PUT', '/api/payments/admin/access', { expectedRevision: revision, userId: ids[who], permission, on })).status).toBe(200);
};
const switchBox = async (on: boolean) => {
  const f = (await call(chair, 'GET', '/api/books/features')).json;
  expect((await call(chair, 'PUT', '/api/books/features', { expectedVersion: f.version, key: 'filebox', enabled: on })).status).toBe(200);
};

/** Takes a mail in as the collector does; the message as its reader sees it. */
async function receive(subject: string, attachments: { filename: string; contentType: string; content: Buffer }[], more: { from?: string; headers?: string[] } = {}) {
  await ingest(app, KEY, TEST_HOST, rawMail({ to: CONTACT, subject, attachments, ...more }), { now: ctx.clock.now });
  const threads = (await call(chair, 'GET', '/api/inbox')).json.items as { threadId: string; subject: string }[];
  const thread = threads.find((t) => t.subject === subject)!;
  return (await call(chair, 'GET', `/api/threads/${thread.threadId}`)).json.receipts[0] as { receiptId: string; attachments: { id: string; filename: string; contentType: string }[] };
}
const PDF = { filename: '請求書.pdf', contentType: 'application/pdf', content: demoInvoicePdf(['INVOICE', 'Total 1,000 JPY']) };

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-filebox-mail-'));
  ctx = setup();
  const config = testMailboxConfig(path.join(dir, 'mail'), { idleHours: 12 }, KEY);
  mkdirSync(config.dataDir, { recursive: true });
  const books = new BooksStore(config.dataDir);
  seedDemoLedger(books, [], new Date(ctx.clock.now).toISOString());
  books.setSetting('features', { filebox: true });
  books.close();
  mail = new MailboxStore(config.dataDir);
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases) },
  });
  const [a, b] = [await register(ctx, CHAIR, '21000001'), await register(ctx, MEMBER, '21000002')];
  [chair, member] = [`__Host-iy_session=${a.sessionToken}`, `__Host-iy_session=${b.sessionToken}`];
  [ids.chair, ids.member] = [a.initialLoginId, b.initialLoginId];
  await grant('chair', 'accounting.confirm');
});
afterEach(async () => {
  await app.close();
  mail.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('会計に渡す', () => {
  it('puts the attachment in 証憑 once, with the mail in its memo, and everyone who reads the mail sees it was', async () => {
    const m = await receive('11月分のご請求', [PDF, { filename: '写真.png', contentType: 'image/png', content: demoReceiptPng(1) }]);
    const url = `/api/receipts/${m.receiptId}/filebox`;
    expect((await call(chair, 'GET', url)).json).toEqual({ canSend: true, sent: [] });
    expect((await call(member, 'GET', url)).json).toEqual({ canSend: false, sent: [] });

    const before = (await call(chair, 'GET', '/api/books/filebox')).json;
    const first = await call(chair, 'POST', url, { attachmentId: m.attachments[0]!.id });
    expect(first).toMatchObject({ status: 201, json: { already: false, sent: { attachmentId: m.attachments[0]!.id, canOpen: true } } });
    const list = (await call(chair, 'GET', '/api/books/filebox')).json;
    expect(list.counts.open).toBe(before.counts.open + 1);
    expect(list.items[0]).toMatchObject({ no: first.json.sent.no, state: 'open', memo: 'メール「11月分のご請求」（取引先 担当）の添付', partner: '', kind: null, file: { name: '請求書.pdf', type: 'application/pdf' }, pages: 1 });

    // Pressed again, or by someone else at the same time: nothing is added.
    const again = await call(chair, 'POST', url, { attachmentId: m.attachments[0]!.id });
    expect(again).toMatchObject({ status: 200, json: { already: true, sent: { no: first.json.sent.no } } });
    const both = await Promise.all([1, 2].map(() => call(chair, 'POST', url, { attachmentId: m.attachments[1]!.id })));
    expect(both.map((r) => r.json.already).sort()).toEqual([false, true]);
    expect((await call(chair, 'GET', '/api/books/filebox')).json.counts.open).toBe(before.counts.open + 2);

    // A member without the books sees the number and who, and no way into 会計.
    const seen = (await call(member, 'GET', url)).json;
    expect(seen.canSend).toBe(false);
    expect(seen.sent).toHaveLength(2);
    expect(seen.sent[0]).toMatchObject({ no: first.json.sent.no, canOpen: false });
    // The file is the one that came.
    expect(list.items[0].file.bytes).toBe(PDF.content.length);
  });

  it('is for 証憑を入れる; who has only that sees the file they put in', async () => {
    const m = await receive('備品の領収書', [PDF]);
    const url = `/api/receipts/${m.receiptId}/filebox`;
    const body = { attachmentId: m.attachments[0]!.id };
    expect(await call(member, 'POST', url, body)).toMatchObject({ status: 403 });
    expect((await call(chair, 'GET', url)).json.sent).toEqual([]);
    await grant('member', 'accounting.filebox');
    expect((await call(member, 'GET', url)).json.canSend).toBe(true);
    expect(await call(member, 'POST', url, body)).toMatchObject({ status: 201, json: { sent: { canOpen: true } } });
    expect((await call(member, 'GET', '/api/books/filebox')).json.items).toHaveLength(1);
  });

  it('refuses what is not a photo or a PDF inside, whatever its name says, and an attachment that is not there', async () => {
    const m = await receive('名前だけの PDF', [{ filename: '明細.pdf', contentType: 'application/pdf', content: Buffer.from('合成の文字だけ') }]);
    const url = `/api/receipts/${m.receiptId}/filebox`;
    expect(await call(chair, 'POST', url, { attachmentId: m.attachments[0]!.id })).toMatchObject({ status: 422 });
    expect((await call(chair, 'POST', url, { attachmentId: 'att99' })).status).toBe(404);
    expect((await call(chair, 'POST', url, { attachmentId: '../x' })).status).toBe(400);
    expect((await call(chair, 'POST', '/api/receipts/rc_0000000000000000/filebox', { attachmentId: 'att1' })).status).toBe(404);
    expect((await call(chair, 'GET', url)).json.sent).toEqual([]);
  });

  it('reads the pages of a scan, so that it can be cut', async () => {
    const m = await receive('レシート 3 枚', [{ filename: 'scan.pdf', contentType: 'application/octet-stream', content: demoPagesPdf([['A'], ['B'], ['C']]) }]);
    expect((await call(chair, 'POST', `/api/receipts/${m.receiptId}/filebox`, { attachmentId: m.attachments[0]!.id })).status).toBe(201);
    expect((await call(chair, 'GET', '/api/books/filebox')).json.items[0]).toMatchObject({ pages: 3, canSplit: true });
  });

  it('is behind the mail’s own lock, and not there while 証憑 is switched off', async () => {
    const m = await receive('ロックの確認', [PDF]);
    const url = `/api/receipts/${m.receiptId}/filebox`;
    ctx.clock.now += 13 * HOUR;
    expect((await call(chair, 'GET', url)).status).toBe(401);
    expect((await call(chair, 'POST', url, { attachmentId: m.attachments[0]!.id })).status).toBe(401);
    const again = await app.inject({ method: 'POST', url: '/api/auth/reauth', headers: { host: TEST_HOST, cookie: chair, origin: ORIGIN, 'x-smm-csrf': '1', 'content-type': 'application/json' }, payload: JSON.stringify({ password: PASSWORD }) });
    expect(again.statusCode).toBe(200);
    chair = ([] as string[]).concat(again.headers['set-cookie'] ?? []).find((c) => c.startsWith('__Host-iy_session='))!.split(';')[0]!;
    expect((await call(chair, 'GET', url)).status).toBe(200);
    await switchBox(false);
    expect((await call(chair, 'GET', url)).status).toBe(404);
    expect((await call(chair, 'POST', url, { attachmentId: m.attachments[0]!.id })).status).toBe(404);
  });
});

describe('the words and the files', () => {
  it('names the mail whole, without the address', () => {
    const from = { name: '', address: 'someone@partner.example' };
    expect(mailMemo({ subject: 'ご請求', from })).toBe('メール「ご請求」の添付');
    expect(mailMemo({ subject: 'ご請求', from: { name: "'合成 太郎' via 会計課", address: CONTACT }, originalFrom: { name: '合成 太郎', address: 'taro@partner.example' } })).toBe('メール「ご請求」（合成 太郎）の添付');
    expect(mailMemo({ subject: `${'長い件名'.repeat(60)}\n改行`, from: { name: '名前'.repeat(60), address: '' } })).toBe(`メール「${'長い件名'.repeat(60)} 改行」（${'名前'.repeat(60)}）の添付`);
    // A sender whose address could not be read has it in its name: left out like any address.
    expect(mailMemo({ subject: 'ご請求', from: { name: 'Tanaka@Sales <taro@partner.example>', address: '' } })).toBe('メール「ご請求」の添付');
    // Longer than any real subject: cut where it says so, and within what a memo may hold.
    const long = mailMemo({ subject: '長'.repeat(5_000), from: { name: '名'.repeat(500), address: '' } });
    expect(long).toMatch(/^メール「長+…」（名+…）の添付$/);
    expect(long.length).toBeLessThanOrEqual(FILEBOX_LIMITS.memo);
  });

  it('offers it for photos and PDFs, by the type or the name', () => {
    expect(mayBeReceipt({ filename: 'a.PDF', contentType: 'application/octet-stream' })).toBe(true);
    expect(mayBeReceipt({ filename: 'scan', contentType: 'image/jpeg' })).toBe(true);
    expect(mayBeReceipt({ filename: '見積.xlsx', contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })).toBe(false);
    expect(mayBeReceipt({ filename: 'photo.heic', contentType: 'image/heic' })).toBe(false);
  });
});
