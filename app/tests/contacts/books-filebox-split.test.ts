import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { PDFDocument } from 'pdf-lib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSplitParts, FILEBOX_LIMITS, type FileboxItemView, type FileboxList, type FileboxSplitResponse } from '../../src/shared/books-filebox.js';
import { demoPagesPdf, demoReceiptPng } from '../../src/server/books/filebox/demo.js';
import { FileboxPdfError, openFileboxPdf } from '../../src/server/books/filebox/pdf.js';
import { fileboxStore } from '../../src/server/books/filebox/store.js';
import { setBookVersion } from '../../src/server/books/ledger/mode.js';
import { LedgerStore } from '../../src/server/books/ledger/store.js';
import { createTx } from '../../src/server/books/ledger/write.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import type { PaymentsStore } from '../../src/server/payments/store.js';
import { ADMIN, EDITOR_C, NOACCESS_D, seedState, T0, TEST_HOST, TEST_PORT, VIEWER_B } from '../helpers.js';

// ページで分ける (2026-12-14): a PDF of 証憑 holding several papers (a scan of a stack of receipts, a receipt a page) cut
// into files of its own on the server, the PDF itself set aside and kept. Synthetic PDFs only (demo.ts demoPagesPdf).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the answers are read loosely here
type Res = { status: number; json: any };

let dir: string;
let app: FastifyInstance;
let books: BooksStore;
let payments: PaymentsStore;

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-filebox-split-'));
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo'), seed.users, T0)!;
  books = demo.ledger;
  payments = demo.payments;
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

const upload = async (persona: string, filename: string, data: Buffer): Promise<FileboxItemView> => {
  const boundary = `----synthetic${randomBytes(8).toString('hex')}`;
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const res = await app.inject({ method: 'POST', url: '/api/books/filebox', headers: { host: TEST_HOST, origin: ORIGIN, 'x-smm-csrf': '1', cookie: `${SESSION_COOKIE}=${persona}`, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  expect(res.statusCode).toBe(201);
  return res.json().item as FileboxItemView;
};

const grantFilebox = (persona: string) => payments.setAccess(payments.accessRevision(), { kind: 'user', id: persona }, 'accounting.filebox', true, ADMIN, T0);
/** The part on; 証憑を入れる for 閲覧担当B (会計を見る), 編集担当C (会計の確定) and NOACCESS_D (nothing else). */
const on = () => {
  books.setSetting('features', { filebox: true });
  grantFilebox(VIEWER_B);
  grantFilebox(EDITOR_C);
  grantFilebox(NOACCESS_D);
};
const list = async (state = 'open', persona = EDITOR_C) => (await call(persona, 'GET', `/api/books/filebox?state=${state}`)).json as FileboxList;
const detail = async (id: string, persona = EDITOR_C, state = 'open') => (await call(persona, 'GET', `/api/books/filebox/${id}?state=${state}`)).json;
const split = (persona: string, item: FileboxItemView, parts: { first: number; last: number }[], expectedVersion = item.version) => call(persona, 'POST', `/api/books/filebox/${item.id}/split`, { expectedVersion, parts });
const fileOf = async (persona: string, item: FileboxItemView) => (await app.inject({ method: 'GET', url: `/api/books/receipts/${item.file.id}`, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${persona}` } })).rawPayload;
/** How many pages a PDF has. */
const pagesOf = async (data: Buffer) => (await PDFDocument.load(data)).getPageCount();

/** A scan of three receipts, a receipt a page: the second and third are one shop's receipt and its card slip. */
const SCAN = demoPagesPdf([
  ['RECEIPT', 'Synthetic Shop A', 'Total 1,100 JPY'],
  ['RECEIPT', 'Synthetic Shop B', 'Total 2,200 JPY'],
  ['CARD SLIP', 'Synthetic Shop B', '2,200 JPY'],
]);

/** The same PDF said to be protected (an /Encrypt in its trailer): pdf-lib cannot copy its pages. */
const PROTECTED = Buffer.from(SCAN.toString('latin1').replace('/Root 1 0 R >>', '/Root 1 0 R /Encrypt << /Filter /Standard /V 1 /R 2 /O (x) /U (y) /P -4 >> >>'), 'latin1');

describe('ページで分ける: how many pages', () => {
  it('reads a PDF’s pages when it is put in; a photo has none; a PDF it cannot cut is 0', async () => {
    on();
    const scan = await upload(NOACCESS_D, 'スキャン_3枚.pdf', SCAN);
    expect(scan).toMatchObject({ pages: 3, canSplit: true, splitFrom: null, splitInto: [] });
    const one = await upload(NOACCESS_D, '請求書.pdf', demoPagesPdf([['INVOICE']]));
    expect(one).toMatchObject({ pages: 1, canSplit: false });
    expect(await upload(NOACCESS_D, 'レシート.png', demoReceiptPng(1))).toMatchObject({ pages: null, canSplit: false });
    expect(await upload(NOACCESS_D, '制限付き.pdf', PROTECTED)).toMatchObject({ pages: 0, canSplit: false });
    expect(await upload(NOACCESS_D, '壊れた.pdf', Buffer.from('%PDF-1.4\nnot a pdf\n'))).toMatchObject({ pages: 0, canSplit: false });
  });

  it('reads the pages of a PDF put in before (or by the import API) once, when it is listed or opened, without a new version', async () => {
    on();
    const files = fileboxStore(books);
    const before = files.add({ name: 'スキャン.pdf', type: 'application/pdf', data: SCAN }, null, EDITOR_C, T0);
    expect(before.pages).toBeNull();
    // The demo's invoice too (put in by the demo without it).
    const listed = (await list('all')).items;
    expect(listed.find((i) => i.id === before.id)).toMatchObject({ pages: 3, canSplit: true, version: before.version });
    expect(listed.find((i) => i.file.name === '請求書_合成印刷.pdf')).toMatchObject({ pages: 1 });
    expect(files.item(before.id)).toMatchObject({ pages: 3, version: before.version, updated_at: before.updated_at });
    const other = files.add({ name: 'スキャン2.pdf', type: 'application/pdf', data: SCAN }, null, EDITOR_C, T0);
    const history = books.history('box', other.id).length;
    const revision = books.revision();
    expect((await detail(other.id)).item).toMatchObject({ pages: 3, canSplit: true, version: other.version });
    // Not a change of what the file is: no history, nothing new for the master sheet.
    expect(books.history('box', other.id).length).toBe(history);
    expect(books.revision()).toBe(revision);
  });
});

describe('ページで分ける: cutting', () => {
  it('cuts a PDF into files of its own in page order, keeps the PDF as 対象外, and the files stay the uploader’s', async () => {
    on();
    const scan = await upload(NOACCESS_D, 'スキャン_3枚.pdf', SCAN);
    const before = await list('all');
    // 会計の確定 cuts a file another member put in: page 1 alone, pages 2 and 3 together.
    const res = await split(EDITOR_C, scan, [
      { first: 1, last: 1 },
      { first: 2, last: 3 },
    ]);
    expect(res.status).toBe(200);
    const done = res.json as FileboxSplitResponse;
    expect(done.item).toMatchObject({ id: scan.id, state: 'ignored', canSplit: false, canIgnore: false, canAttach: false });
    const [p1, p23] = done.parts;
    expect(done.item.splitInto).toEqual([
      { id: p1!.id, no: p1!.no, first: 1, last: 1 },
      { id: p23!.id, no: p23!.no, first: 2, last: 3 },
    ]);
    // Numbered so that the list (newest first) reads in page order.
    expect(p1!.no).toBe(p23!.no + 1);
    expect(p23!.no).toBe(scan.no + 1);
    expect(p1).toMatchObject({ state: 'open', pages: 1, canSplit: false, amountYen: null, partner: '', file: { name: 'スキャン_3枚_p1.pdf', type: 'application/pdf' }, splitFrom: { id: scan.id, no: scan.no, first: 1, last: 1 }, uploadedAt: scan.uploadedAt, uploadedByName: scan.uploadedByName });
    expect(p23).toMatchObject({ state: 'open', pages: 2, file: { name: 'スキャン_3枚_p2-3.pdf' }, splitFrom: { id: scan.id, no: scan.no, first: 2, last: 3 } });
    // The files are the pages themselves; the PDF is kept as it was.
    expect(await pagesOf(await fileOf(EDITOR_C, p1!))).toBe(1);
    expect(await pagesOf(await fileOf(EDITOR_C, p23!))).toBe(2);
    expect((await fileOf(EDITOR_C, scan)).equals(SCAN)).toBe(true);
    // The counts: one more in all (3 − 1 + … : the PDF moves to 対象外, two files come in).
    const after = await list('all');
    expect(after.counts).toEqual({ ...before.counts, open: before.counts.open + 1, ignored: before.counts.ignored + 1, all: before.counts.all + 2 });
    const open = (await list('open')).items.map((i) => i.id);
    expect(open.slice(0, 2)).toEqual([p1!.id, p23!.id]);
    // › from page 1 goes to pages 2–3.
    expect((await detail(p1!.id)).next).toBe(p23!.id);
    // The member who put the PDF in still sees (and may work on) the files made of it, and may open them.
    const own = await list('all', NOACCESS_D);
    expect(own.items.map((i) => i.id)).toEqual(expect.arrayContaining([scan.id, p1!.id, p23!.id]));
    expect(own.items.find((i) => i.id === p1!.id)).toMatchObject({ canEdit: true, canOpenFile: true });
    expect((await fileOf(NOACCESS_D, p1!)).length).toBeGreaterThan(0);
    // The history says what was done, on both sides.
    expect((await detail(scan.id, EDITOR_C, 'all')).history.map((h: { text: string }) => h.text)).toContain(`ページで 2 件に分けました（No.${p23!.no}〜No.${p1!.no}）`);
    expect((await detail(p23!.id)).history.map((h: { text: string }) => h.text)).toEqual([`No.${scan.no} の 2〜3 ページから作りました`]);
  });

  it('answers the same parts sent again with what was made; other parts or an old version are refused', async () => {
    on();
    const scan = await upload(EDITOR_C, 'スキャン.pdf', SCAN);
    const every = [
      { first: 1, last: 1 },
      { first: 2, last: 2 },
      { first: 3, last: 3 },
    ];
    // An old screen: 409, nothing made.
    expect((await split(EDITOR_C, scan, every, scan.version + 1)).status).toBe(409);
    const first = await split(EDITOR_C, scan, every);
    expect(first.status).toBe(200);
    const counts = (await list('all')).counts;
    // The screen did not hear the answer and sends it again: the same files, nothing new.
    const again = await split(EDITOR_C, scan, every);
    expect(again.status).toBe(200);
    expect(again.json.parts.map((p: FileboxItemView) => p.id)).toEqual(first.json.parts.map((p: FileboxItemView) => p.id));
    expect((await list('all')).counts).toEqual(counts);
    // Another screen asks for other parts: refused.
    const other = await split(EDITOR_C, scan, [
      { first: 1, last: 2 },
      { first: 3, last: 3 },
    ]);
    expect(other.status).toBe(409);
    expect(other.json.message).toContain('先にページで分けました');
    // The PDF cannot come back as a whole (every page would be there twice).
    const kept = (await detail(scan.id, EDITOR_C, 'all')).item as FileboxItemView;
    const back = await call(EDITOR_C, 'POST', `/api/books/filebox/${scan.id}/restore`, { expectedVersion: kept.version });
    expect(back.status).toBe(409);
    expect(back.json.message).toContain('未処理に戻せません');
  });

  it('cuts a scan of 60 receipts at once, and says how many pages there may be when there are more (2026-12-31)', async () => {
    on();
    const pages = (n: number) => demoPagesPdf(Array.from({ length: n }, (_, i) => [`RECEIPT ${i + 1}`]));
    const each = (n: number) => Array.from({ length: n }, (_, i) => ({ first: i + 1, last: i + 1 }));
    const scan = await upload(EDITOR_C, 'スキャン_60枚.pdf', pages(60));
    const done = await split(EDITOR_C, scan, each(60));
    expect(done.status, JSON.stringify(done.json)).toBe(200);
    expect((done.json as FileboxSplitResponse).parts).toHaveLength(60);
    const long = await upload(EDITOR_C, 'スキャン_長い.pdf', pages(FILEBOX_LIMITS.splitPages + 1));
    expect(long).toMatchObject({ pages: FILEBOX_LIMITS.splitPages + 1, canSplit: false });
    const refused = await split(EDITOR_C, long, [{ first: 1, last: 2 }, { first: 3, last: FILEBOX_LIMITS.splitPages }]);
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain(`この PDF は ${FILEBOX_LIMITS.splitPages + 1} ページ`);
    expect((await detail(long.id)).item).toMatchObject({ state: 'open', splitInto: [] });
    // Nothing half-written is left beside the receipts.
    expect(readdirSync(books.receiptsDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('takes only parts that cover every page once, in order', async () => {
    on();
    const scan = await upload(EDITOR_C, 'スキャン.pdf', SCAN);
    const wrong = [
      [{ first: 1, last: 3 }], // one part: nothing to cut
      [
        { first: 1, last: 1 },
        { first: 3, last: 3 },
      ], // page 2 left out
      [
        { first: 1, last: 2 },
        { first: 2, last: 3 },
      ], // page 2 twice
      [
        { first: 2, last: 3 },
        { first: 1, last: 1 },
      ], // out of order
      [
        { first: 1, last: 1 },
        { first: 2, last: 4 },
      ], // no page 4
    ];
    for (const parts of wrong) expect([400, 422]).toContain((await split(EDITOR_C, scan, parts)).status);
    expect((await detail(scan.id)).item).toMatchObject({ state: 'open', splitInto: [] });
    expect(checkSplitParts([{ first: 1, last: 1 }, { first: 2, last: 3 }], 3)).not.toBeNull();
    expect(checkSplitParts([{ first: 1, last: 1 }, { first: 2, last: 3 }], 4)).toBeNull();
  });

  it('is for whoever may change the file: who put it in, or 会計の確定; not a photo, an attached file or a protected PDF', async () => {
    on();
    const theirs = await upload(NOACCESS_D, 'スキャン.pdf', SCAN);
    // 会計を見る and 証憑を入れる, but not the one who put it in: 403.
    expect((await detail(theirs.id, VIEWER_B)).item.canSplit).toBe(false);
    expect((await split(VIEWER_B, theirs, [{ first: 1, last: 1 }, { first: 2, last: 3 }])).status).toBe(403);
    // Who put it in may.
    expect((await split(NOACCESS_D, theirs, [{ first: 1, last: 2 }, { first: 3, last: 3 }])).status).toBe(200);

    const photo = await upload(EDITOR_C, 'レシート.png', demoReceiptPng(2));
    expect((await split(EDITOR_C, photo, [{ first: 1, last: 1 }, { first: 2, last: 2 }])).status).toBe(422);
    const locked = await upload(EDITOR_C, '制限付き.pdf', PROTECTED);
    const refused = await split(EDITOR_C, locked, [{ first: 1, last: 1 }, { first: 2, last: 3 }]);
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain('制限');

    // Attached: take it off first.
    const scan = await upload(EDITOR_C, 'スキャン2.pdf', SCAN);
    const journal = books.journalsOfYear(2026, false)[0]!;
    const attached = await call(EDITOR_C, 'POST', `/api/books/filebox/${scan.id}/attach`, { expectedVersion: scan.version, target: { kind: 'journal', id: journal.id } });
    expect(attached.status).toBe(200);
    const res = await split(EDITOR_C, attached.json.item, [{ first: 1, last: 1 }, { first: 2, last: 3 }]);
    expect(res.status).toBe(409);
    expect(res.json.message).toContain('添付を解除');
  });

  it('keeps a cut PDF let back to 未処理 by an older version from being cut twice or attached whole; it can be set aside', async () => {
    on();
    const scan = await upload(EDITOR_C, 'スキャン.pdf', SCAN);
    expect((await split(EDITOR_C, scan, [{ first: 1, last: 1 }, { first: 2, last: 3 }])).status).toBe(200);
    // What the app before 2026-12-14 does on 未処理に戻す (it does not know the PDF was cut; checked on main 25dd4de).
    books.db.prepare('UPDATE filebox_items SET ignored_at=NULL, ignored_by=NULL, version=version+1 WHERE id=?').run(scan.id);
    const back = (await detail(scan.id)).item as FileboxItemView;
    expect(back).toMatchObject({ state: 'open', canSplit: false, canAttach: false, canIgnore: true });
    expect(back.splitInto).toHaveLength(2);
    const journal = books.journalsOfYear(2026, false)[0]!;
    const attach = await call(EDITOR_C, 'POST', `/api/books/filebox/${scan.id}/attach`, { expectedVersion: back.version, target: { kind: 'journal', id: journal.id } });
    expect(attach.status).toBe(409);
    expect(attach.json.message).toContain('分けてできた証憑を付けてください');
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${scan.id}/ignore`, { expectedVersion: back.version })).status).toBe(200);
  });

  it('lets a file kept too large be cut again, and stops before the files come to more than the limits', async () => {
    on();
    const scan = await upload(EDITOR_C, 'スキャン.pdf', SCAN);
    // Pages 2 and 3 kept together by mistake: that file is a PDF of 2 pages, and can be cut in its turn.
    const [, p23] = ((await split(EDITOR_C, scan, [{ first: 1, last: 1 }, { first: 2, last: 3 }])).json as FileboxSplitResponse).parts;
    expect(p23).toMatchObject({ pages: 2, canSplit: true });
    const again = (await split(EDITOR_C, p23!, [{ first: 1, last: 1 }, { first: 2, last: 2 }])).json as FileboxSplitResponse;
    expect(again.parts.map((p) => [p.pages, p.splitFrom?.no, p.file.name])).toEqual([
      [1, p23!.no, 'スキャン_p2-3_p1.pdf'],
      [1, p23!.no, 'スキャン_p2-3_p2.pdf'],
    ]);
    // The limits of what is made, one file and all together (pdf.ts; small limits here instead of the real ones).
    const pdf = await openFileboxPdf(SCAN);
    const parts = [{ first: 1, last: 1 }, { first: 2, last: 2 }, { first: 3, last: 3 }];
    const sizesOf = async (limits?: { each: number; total: number }) => {
      const sizes: number[] = [];
      for await (const d of pdf.cut(parts, limits)) sizes.push(d.length);
      return sizes;
    };
    const sizes = await sizesOf();
    expect(sizes).toHaveLength(3);
    await expect(sizesOf({ each: Math.max(...sizes) - 1, total: 1e9 })).rejects.toThrow(FileboxPdfError);
    await expect(sizesOf({ each: 1e9, total: sizes[0]! + sizes[1]! })).rejects.toThrow('合わせて大きすぎます');
  });

  it('works the same on the single-entry book (版 2): each file attached to its own transaction', async () => {
    on();
    setBookVersion(books, '2', '試験', { actor: EDITOR_C, now: T0 });
    const id = (name: string) => books.accountNamed(name)!.id;
    const tx = (amountYen: number, memo: string) =>
      createTx(
        LedgerStore.of(books),
        { kind: 'expense', date: '2026-10-15', accrualDate: '2026-10-15', amountYen, accountId: id('現金'), toAccountId: null, categoryId: id('消耗品費'), toCategoryId: null, counterparty: '合成商店', memo, department: '', source: 'manual', sourceRef: null },
        { by: 'manual', actor: EDITOR_C, now: T0 },
      );
    const a = tx(1_100, '合成の買い物 A');
    const b = tx(2_200, '合成の買い物 B');
    const scan = await upload(EDITOR_C, 'スキャン.pdf', SCAN);
    const done = (await split(EDITOR_C, scan, [{ first: 1, last: 1 }, { first: 2, last: 3 }])).json as FileboxSplitResponse;
    for (const [part, t] of [
      [done.parts[0]!, a],
      [done.parts[1]!, b],
    ] as const) {
      const res = await call(EDITOR_C, 'POST', `/api/books/filebox/${part.id}/attach`, { expectedVersion: part.version, target: { kind: 'tx', id: t.id } });
      expect(res.json.item).toMatchObject({ state: 'attached', attached: { kind: 'tx', number: t.number } });
      expect(books.receipts('tx', t.id).map((r) => r.id)).toEqual([part.file.id]);
    }
    expect((await list('ignored')).items.map((i) => i.id)).toContain(scan.id);
  });

  it('lets each file made of the pages be attached on its own; the PDF it came from cannot be', async () => {
    on();
    const scan = await upload(EDITOR_C, 'スキャン.pdf', SCAN);
    const done = (await split(EDITOR_C, scan, [{ first: 1, last: 1 }, { first: 2, last: 3 }])).json as FileboxSplitResponse;
    const [j1, j2] = books.journalsOfYear(2026, false);
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${done.parts[0]!.id}/attach`, { expectedVersion: done.parts[0]!.version, target: { kind: 'journal', id: j1!.id } })).status).toBe(200);
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${done.parts[1]!.id}/attach`, { expectedVersion: done.parts[1]!.version, target: { kind: 'journal', id: j2!.id } })).status).toBe(200);
    expect((await call(EDITOR_C, 'POST', `/api/books/filebox/${scan.id}/attach`, { expectedVersion: done.item.version, target: { kind: 'journal', id: j1!.id } })).status).toBe(409);
    expect((await list('attached')).items.map((i) => i.id)).toEqual(expect.arrayContaining([done.parts[0]!.id, done.parts[1]!.id]));
  });
});
