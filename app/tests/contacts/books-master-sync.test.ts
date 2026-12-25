import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTx, LedgerStore } from '../../src/server/books/ledger/index.js';
import { masterFiles, saveMasterFiles } from '../../src/server/books/master/files.js';
import type { BookSheet } from '../../src/server/books/master/grid.js';
import type { WaitingInvoice } from '../../src/server/books/master/invoices.js';
import { MasterSync, masterState, missingMasterFiles, staleMasterFiles } from '../../src/server/books/master/sync.js';
import { SheetsError, type SheetsFailure } from '../../src/server/books/sheets.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { MASTER_FEATURE } from '../../src/shared/books-master.js';
import { seedState, T0 } from '../helpers.js';
import { idOf, W } from './books-ledger-shapes.js';

// When the files of 会計帳簿（原本・控え） are written (2026-12-25). The writer here only notes what it is given. Synthetic data only.

const A = 'synthetic_spreadsheet_id_2026_a00000';
const B = 'synthetic_spreadsheet_id_2027_b00000';

let dir: string;
let books: BooksStore;
let close: () => void;
let clock: number;
let writes: { id: string; mark: string; at: string }[];
let fail: SheetsFailure | null;
/** Files that cannot be written. */
let broken: Set<string>;
let invoices: WaitingInvoice[];
let held: Promise<void> | null;
let sent: Map<string, readonly BookSheet[]>;
let sync: MasterSync;

const at = (iso: string) => (clock = Date.parse(iso));
const files = (...list: [number, string][]) => saveMasterFiles(books, list.map(([fiscalYear, spreadsheetId]) => ({ kind: 'original' as const, fiscalYear, spreadsheetId, setAt: '2026-12-01T00:00:00.000Z', setBy: 'u-editor-c' })), 2);
const spend = (date: string, amountYen: number) =>
  createTx(LedgerStore.of(books), { kind: 'expense', date, accrualDate: date, amountYen, accountId: idOf(books, '現金'), toAccountId: null, categoryId: idOf(books, '雑費'), toCategoryId: null, counterparty: '', memo: '合成の支出', department: '', source: 'manual', sourceRef: null }, { ...W, by: 'manual' });
const make = (opts: { debounceMs?: number; tickMs?: number } = {}) =>
  new MasterSync({
    store: books,
    writer: {
      account: 'books-writer@synthetic-project.iam.gserviceaccount.com',
      check: async () => undefined,
      entries: async () => null,
      write: async (id, mark, sheets, writtenAt) => {
        await held;
        if (fail) throw new SheetsError(fail);
        if (broken.has(id)) throw new SheetsError('forbidden');
        writes.push({ id, mark, at: writtenAt });
        sent.set(id, sheets);
      },
    },
    nameOf: () => '合成',
    invoices: () => invoices,
    now: () => clock,
    debounceMs: opts.debounceMs ?? 3_600_000,
    tickMs: opts.tickMs,
  });

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-master-sync-'));
  const demo = openDemoBooks(path.join(dir, 'demo'), (await seedState()).users, T0, { bookVersion: '2' })!;
  books = demo.ledger;
  books.setSetting('features', { [MASTER_FEATURE]: true });
  close = () => [demo.contacts, demo.organizations, demo.payments, demo.ledger].forEach((s) => s.close());
  at('2026-12-25T03:00:00.000Z');
  writes = [];
  fail = null;
  broken = new Set();
  invoices = [];
  sent = new Map();
  held = null;
  sync = make();
});
afterEach(() => {
  sync.close();
  close();
  rmSync(dir, { recursive: true, force: true });
});

describe('会計帳簿（原本・控え）: the files still to be chosen', () => {
  const missing = () => missingMasterFiles(books, clock).map((m) => `${m.fiscalYear} ${m.kind}${m.begun ? ' begun' : ''}`);
  const both = (...years: number[]) => saveMasterFiles(books, years.flatMap((fiscalYear) => (['original', 'backup'] as const).map((kind) => ({ kind, fiscalYear, spreadsheetId: `synthetic_spreadsheet_id_${fiscalYear}_${kind}`, setAt: '2026-12-01T00:00:00.000Z', setBy: 'u-editor-c' }))), 2);

  it('asks for the next year from a month before its first day, in Japan, until both files are chosen', () => {
    both(2026, 2027);
    // 23:59 on 30 November 2027 and 0:00 on 1 December in Japan.
    at('2027-11-30T14:59:00.000Z');
    expect(missing()).toEqual([]);
    at('2027-11-30T15:00:00.000Z');
    expect(missing()).toEqual(['2028 original', '2028 backup']);
    expect(missingMasterFiles(books, clock)[0]).toEqual({ kind: 'original', fiscalYear: 2028, startsOn: '2028-01-01', begun: false });
    files([2026, A], [2027, B], [2028, 'synthetic_spreadsheet_id_2028_c00000']);
    // Originals only: this year's backup is missing too.
    expect(missing()).toEqual(['2027 backup begun', '2028 backup']);
    both(2026, 2027, 2028);
    expect(missing()).toEqual([]);
  });

  it('goes on asking once the year has begun, year after year without a change of the app, and not for a year that is over', () => {
    both(2026, 2027);
    at('2028-02-01T03:00:00.000Z');
    expect(missing()).toEqual(['2028 original begun', '2028 backup begun']);
    at('2035-12-15T03:00:00.000Z');
    expect(missing()).toEqual(['2035 original begun', '2035 backup begun', '2036 original', '2036 backup']);
  });

  it('follows the first month of the fiscal year, and never asks for a year before the first one', () => {
    books.setSetting('fiscalStartMonth', 4);
    expect(books.fiscalStartMonth()).toBe(4);
    both(2026);
    at('2027-02-28T03:00:00.000Z');
    expect(missing()).toEqual([]);
    at('2027-03-01T03:00:00.000Z');
    expect(missing()).toEqual(['2027 original', '2027 backup']);
    // January 2026 is still in the fiscal year 2025, which has no files.
    saveMasterFiles(books, [], 3);
    at('2026-01-20T03:00:00.000Z');
    expect(missing()).toEqual([]);
  });

  it('asks for nothing while the switch is off', () => {
    books.setSetting('features', {});
    expect(missing()).toEqual([]);
  });
});

describe('会計帳簿（原本）: when it is written', () => {
  it('writes nothing while the switch is off, whatever asks', async () => {
    files([2026, A]);
    books.setSetting('features', {});
    sync.request();
    expect(sync.pending()).toBe(false);
    await sync.run(true);
    expect(writes).toEqual([]);
    expect(staleMasterFiles(books, clock + 1e12)).toBe(0);
  });

  it('writes after a change, not again for the same book on the same day, and once on the next day', async () => {
    files([2026, A]);
    await sync.run();
    await sync.run();
    expect(writes).toEqual([{ id: A, mark: 'original:2026', at: '2026/12/25 12:00' }]);
    spend('2026-12-24', 500);
    await sync.run();
    expect(writes).toHaveLength(2);
    // 15:10 UTC is the next day in Japan.
    at('2026-12-25T15:10:00.000Z');
    await sync.run();
    expect(writes.map((w) => w.at)).toEqual(['2026/12/25 12:00', '2026/12/25 12:00', '2026/12/26 00:10']);
    // The button writes whatever the state is.
    await sync.run(true);
    expect(writes).toHaveLength(4);
  });

  it('begins a year on its first day, keeps the year before for a month, and then writes that one only when it changes', async () => {
    files([2026, A], [2027, B]);
    await sync.run();
    expect(writes.map((w) => w.id)).toEqual([A]);
    at('2027-01-01T01:00:00.000Z');
    await sync.run();
    expect(writes.map((w) => w.id)).toEqual([A, A, B]);
    at('2027-01-31T01:00:00.000Z');
    await sync.run();
    expect(writes.map((w) => w.id)).toEqual([A, A, B, A, B]);
    at('2027-02-15T01:00:00.000Z');
    await sync.run();
    expect(writes.slice(5).map((w) => w.id)).toEqual([B]);
    spend('2026-12-30', 700);
    await sync.run();
    // The book of 2027 begins with what 2026 left: both change.
    expect(writes.slice(6).map((w) => w.id)).toEqual([A, B]);
  });

  it('keeps what went wrong and since when, tries again, and forgets it once a write went through', async () => {
    files([2026, A]);
    await sync.run();
    fail = 'forbidden';
    at('2026-12-26T01:00:00.000Z');
    await sync.run();
    expect(masterState(books, { kind: 'original', fiscalYear: 2026, spreadsheetId: A })).toMatchObject({ lastOkAt: '2026-12-25T03:00:00.000Z', lastError: 'forbidden', failingSince: '2026-12-26T01:00:00.000Z' });
    expect(sync.pending()).toBe(true);
    at('2026-12-26T20:00:00.000Z');
    await sync.run();
    expect(masterState(books, { kind: 'original', fiscalYear: 2026, spreadsheetId: A }).failingSince).toBe('2026-12-26T01:00:00.000Z');
    expect(staleMasterFiles(books, clock)).toBe(0);
    expect(staleMasterFiles(books, Date.parse('2026-12-27T01:00:00.000Z'))).toBe(1);
    fail = null;
    await sync.run();
    expect(masterState(books, { kind: 'original', fiscalYear: 2026, spreadsheetId: A })).toMatchObject({ lastError: null, failingSince: null });
    expect(staleMasterFiles(books, clock)).toBe(0);
  });

  it('says a file is behind when nobody writes it any more, and never one whose year has not begun or is long over', () => {
    files([2026, A], [2028, B]);
    const behind = (iso: string) => staleMasterFiles(books, Date.parse(iso));
    // Chosen on 12/1, never written.
    expect(behind('2026-12-02T23:00:00.000Z')).toBe(0);
    expect(behind('2026-12-03T01:00:00.000Z')).toBe(1);
    expect(behind('2027-06-01T00:00:00.000Z')).toBe(0);
    expect(behind('2028-01-01T12:00:00.000Z')).toBe(0);
    expect(behind('2028-01-04T00:00:00.000Z')).toBe(1);
  });

  it('writes again what changed while a write was on its way', async () => {
    files([2026, A]);
    let let_go = () => {};
    held = new Promise((resolve) => (let_go = resolve));
    const first = sync.run();
    spend('2026-12-24', 900);
    const second = sync.run();
    let_go();
    await Promise.all([first, second]);
    expect(writes).toHaveLength(2);
    await sync.run();
    expect(writes).toHaveLength(2);
  });

  it('keeps nothing of a write to a file that was changed for another on the way', async () => {
    files([2026, A]);
    let let_go = () => {};
    held = new Promise((resolve) => (let_go = resolve));
    const running = sync.run();
    files([2026, B]);
    let_go();
    await running;
    expect(masterState(books, { kind: 'original', fiscalYear: 2026, spreadsheetId: B })).toMatchObject({ lastOkAt: null, lastError: null });
    await sync.run();
    expect(writes.map((w) => w.id)).toEqual([A, B]);
  });

  it('writes one file although the other cannot be written', async () => {
    files([2026, A], [2027, B]);
    at('2027-01-10T01:00:00.000Z');
    const broken = make();
    const write = vi.spyOn(broken.writer, 'write').mockImplementation(async (id) => {
      if (id === A) throw new SheetsError('not_found');
    });
    await broken.run();
    broken.close();
    expect(write).toHaveBeenCalledTimes(2);
    expect(masterState(books, { kind: 'original', fiscalYear: 2026, spreadsheetId: A }).lastError).toBe('not_found');
    expect(masterState(books, { kind: 'original', fiscalYear: 2027, spreadsheetId: B }).lastOkAt).not.toBeNull();
  });

  it('writes a change at once although the retry of another file is minutes away', async () => {
    files([2026, A], [2027, B]);
    at('2027-01-10T01:00:00.000Z');
    sync.close();
    sync = make({ debounceMs: 20 });
    const write = vi.spyOn(sync.writer, 'write').mockImplementation(async (id, mark, _sheets, writtenAt) => {
      if (id === A) throw new SheetsError('forbidden');
      writes.push({ id, mark, at: writtenAt });
    });
    await sync.run();
    expect(writes).toHaveLength(1);
    // Only the retry is to come: the file that was written is up to date.
    expect([sync.pending(), sync.behindAChange()]).toEqual([true, false]);
    spend('2027-01-09', 300);
    sync.request();
    expect(sync.behindAChange()).toBe(true);
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    expect(write).toHaveBeenCalledTimes(4);
    await vi.waitFor(() => expect(sync.behindAChange()).toBe(false));
  });

  it('by itself: after the pause of a change, and when the day has changed', async () => {
    files([2026, A]);
    sync.close();
    sync = make({ debounceMs: 20, tickMs: 20 });
    sync.request();
    await vi.waitFor(() => expect(writes).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 80));
    expect(writes).toHaveLength(1);
    at('2026-12-26T03:00:00.000Z');
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    // Nothing after it is closed.
    sync.close();
    at('2026-12-27T03:00:00.000Z');
    await new Promise((r) => setTimeout(r, 80));
    expect(writes).toHaveLength(2);
  });
});

describe('会計帳簿（控え）: when it is written', () => {
  const C = 'synthetic_spreadsheet_id_2026_c00000';
  const both = () => {
    const by = { setAt: '2026-12-01T00:00:00.000Z', setBy: 'u-editor-c' };
    saveMasterFiles(books, [{ kind: 'backup', fiscalYear: 2026, spreadsheetId: C, ...by }, { kind: 'original', fiscalYear: 2026, spreadsheetId: A, ...by }], 2);
  };
  const backup = { kind: 'backup' as const, fiscalYear: 2026, spreadsheetId: C };
  const linksOf = (id: string) => sent.get(id)!.flatMap((s) => ('rows' in s ? s.rows.flatMap((r) => r.cells) : [])).flatMap((c) => (c !== null && typeof c === 'object' && 'url' in c ? [c.url] : []));

  it('comes after the original of its year, each with its own mark, and they lead to each other', async () => {
    both();
    expect(masterFiles(books).files.map((f) => f.kind)).toEqual(['original', 'backup']);
    await sync.run();
    expect(writes.map((w) => [w.id, w.mark])).toEqual([[A, 'original:2026'], [C, 'backup:2026']]);
    expect(linksOf(A)).toEqual([expect.stringContaining(C)]);
    expect(linksOf(C)).toEqual([expect.stringContaining(A)]);
  });

  it('is written although the original cannot be, and the other way round', async () => {
    both();
    broken = new Set([A]);
    await sync.run();
    expect(writes.map((w) => w.id)).toEqual([C]);
    expect(masterState(books, backup).lastError).toBeNull();
    expect(masterState(books, { kind: 'original', fiscalYear: 2026, spreadsheetId: A }).lastError).toBe('forbidden');
    broken = new Set([C]);
    await sync.run(true);
    expect(writes.map((w) => w.id)).toEqual([C, A]);
    expect(masterState(books, backup)).toMatchObject({ lastError: 'forbidden', lastOkAt: '2026-12-25T03:00:00.000Z' });
    // Behind after a day: the backup alone.
    at('2026-12-26T04:00:00.000Z');
    expect(staleMasterFiles(books, clock)).toBe(1);
  });

  it('is written again when an invoice that waits changes, and the original is not', async () => {
    both();
    sync.close();
    sync = make({ debounceMs: 0 });
    sync.request();
    await vi.waitFor(() => expect(writes).toHaveLength(2));
    invoices = [{ id: 'inv-1', number: '2026-SK-001', orgName: '合成物産', memo: '', issuedOn: null, dueOn: null, amountYen: 1_000, paidYen: 0, categoryId: null }];
    sync.request();
    await vi.waitFor(() => expect(writes).toHaveLength(3));
    expect(writes[2]!.id).toBe(C);
  });

  it('keeps no other thing of a file than before in the books: an older image still finds its originals', () => {
    both();
    expect(books.setting('masterFiles', null)).toEqual([{ fiscalYear: 2026, spreadsheetId: A, setAt: '2026-12-01T00:00:00.000Z', setBy: 'u-editor-c' }]);
    expect(books.setting('masterFilesVersion', 0)).toBe(2);
  });
});
