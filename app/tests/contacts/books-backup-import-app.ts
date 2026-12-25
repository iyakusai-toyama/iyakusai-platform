import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect } from 'vitest';
import { CashStore } from '../../src/server/books/cash/store.js';
import { claimNumber, claimsStore, type ClaimRow } from '../../src/server/books/claims/store.js';
import { LedgerStore } from '../../src/server/books/ledger/index.js';
import { ENTRY_FIRST } from '../../src/server/books/master/entry.js';
import { MasterWriter } from '../../src/server/books/master/grid.js';
import { saveMasterFiles } from '../../src/server/books/master/files.js';
import { waitingInvoices } from '../../src/server/books/master/invoices.js';
import { MasterSync } from '../../src/server/books/master/sync.js';
import { sheetDate, SheetsClient } from '../../src/server/books/sheets.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks, type DemoBooks } from '../../src/server/payments/demo.js';
import { BACKUP_IMPORT_FEATURE, type BackupImportResult, type BackupPlan, type BackupRowView, type BackupWritten } from '../../src/shared/books-backup.js';
import { MASTER_FEATURE } from '../../src/shared/books-master.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';
import { recordedNotices, type RecordedNotice } from '../push-helpers.js';
import { idOf } from './books-ledger-shapes.js';
import { blankFile, FakeGoogle, fakeKey, typeInto } from './books-master-google.js';

// The demo's books after the switch (版 '2') with a 控え on the spreadsheet service of the tests: what the tests of
// 控えの取り込み share. Today is 2026-12-20. Synthetic names and amounts only; the demo's personas (u-editor-c: 会計の確定,
// u-viewer-b: 会計を見る, u-editor-a: a member without either, u-admin: gives the permissions).

export const EDITOR = 'u-editor-c';
export const VIEWER = 'u-viewer-b';
export const MEMBER = 'u-editor-a';
export const FILE = 'synthetic_spreadsheet_id_backup_2026';
export const ORIGIN = `http://${TEST_HOST}`;
export const IMPORT = '/api/books/backup-import';
const key = fakeKey();

export type Entry = Partial<Record<keyof BackupWritten, string | number>>;
const COLUMNS: (keyof BackupWritten)[] = ['date', 'way', 'account', 'category', 'amount', 'memo', 'counterparty', 'settles', 'accrualDate', 'receipt', 'writer'];

export interface Backup {
  books: BooksStore;
  /** The notices the app handed over to be sent. */
  told: RecordedNotice[];
  demo: DemoBooks;
  ledger: LedgerStore;
  cash: CashStore;
  google: FakeGoogle;
  id: (name: string) => string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  call: (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => Promise<{ status: number; json: any }>;
  setToday: (iso: string) => void;
  /** People write on row n (H-00n) of 「記帳」; null empties a cell. */
  type: (n: number, entry: { [K in keyof BackupWritten]?: string | number | null }) => void;
  /** The app writes the 控え (会計設定 › 外部連携 › 今すぐ書き込む). */
  write: () => Promise<void>;
  /** 控えを読む. */
  read: (persona?: string) => Promise<BackupPlan>;
  /** The row of the last reading. */
  row: (plan: BackupPlan, n: number) => BackupRowView;
  take: (plan: BackupPlan, rows: unknown[], persona?: string) => Promise<{ status: number; json: BackupImportResult & { message?: string } }>;
  /** An approved claim (or one waiting for its check). */
  claim: (claimant: { id: string; name: string }, amountYen: number, approved?: boolean) => { row: ClaimRow; number: string };
  switches: (on: Record<string, boolean>) => void;
}

/** A spending in cash as people write it; `over` replaces parts of it. */
export const spending = (over: { [K in keyof BackupWritten]?: string | number | null } = {}) => ({ date: '2026-12-10', way: '出金', account: '現金', category: '消耗品費', amount: 1_200, memo: '合成の養生テープ', counterparty: '合成商店', writer: '合成 記帳', ...over });

const cellOf = (key: keyof BackupWritten, v: string | number | null) => ((key === 'date' || key === 'accrualDate') && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? sheetDate(v) : v);

export const demoDir = { dir: '' };
let app: FastifyInstance | null = null;
let master: MasterSync | null = null;

export function useDemoDir(): void {
  beforeEach(() => {
    demoDir.dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-backup-import-'));
  });
  afterEach(async () => {
    master?.close();
    await app?.close();
    app = null;
    master = null;
    rmSync(demoDir.dir, { recursive: true, force: true });
  });
}

export async function backupApp(opts: { features?: Record<string, boolean>; version?: '1' | '2'; file?: boolean; key?: boolean; write?: boolean } = {}): Promise<Backup> {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(demoDir.dir, 'demo'), seed.users, T0, opts.version === '1' ? {} : { bookVersion: '2' })!;
  const books = demo.ledger;
  let now = Date.parse('2026-12-20T01:00:00.000Z');
  const google = new FakeGoogle();
  google.files.set(FILE, blankFile());
  const invoices = () => waitingInvoices(books, demo.payments, demo.organizations);
  master = opts.key === false ? null : new MasterSync({ store: books, writer: new MasterWriter(new SheetsClient(key, google.fetch, () => now)), nameOf: (id) => id, invoices, now: () => now, debounceMs: 3_600_000 });
  demo.master = master;
  const switches = (on: Record<string, boolean>) => books.setSetting('features', { ...books.setting<Record<string, boolean>>('features', {}), ...on });
  switches({ [MASTER_FEATURE]: true, [BACKUP_IMPORT_FEATURE]: true, ...opts.features });
  if (opts.file !== false) saveMasterFiles(books, [{ kind: 'backup', fiscalYear: 2026, spreadsheetId: FILE, setAt: T0, setBy: EDITOR }], 2);
  const push = recordedNotices();
  app = await buildApp({ store: new StateStore(seed, null), listenPort: TEST_PORT, clock: () => new Date((now += 1000)).toISOString(), demoBooks: demo, push: push.service });

  const call: Backup['call'] = async (persona, method, url, body) => {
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
    return { status: res.statusCode, json };
  };
  const write = async () => {
    expect((await call(EDITOR, 'POST', '/api/books/master-files/sync', {})).status).toBe(200);
    expect(google.refusals).toEqual([]);
  };
  if (opts.version !== '1' && opts.file !== false && opts.key !== false && opts.write !== false) await write();

  let n = 0;
  return {
    books,
    told: push.told,
    demo,
    ledger: LedgerStore.of(books, { beforeSwitch: true }),
    cash: new CashStore(books),
    google,
    id: (name) => idOf(books, name),
    call,
    setToday: (iso) => (now = Date.parse(iso)),
    type: (row, entry) => {
      for (const [k, v] of Object.entries(entry)) expect(typeInto(google.files.get(FILE)!, '記帳', ENTRY_FIRST + row - 1, COLUMNS.indexOf(k as keyof BackupWritten) + 2, cellOf(k as keyof BackupWritten, v ?? null))).toBe(true);
    },
    write,
    read: async (persona = EDITOR) => {
      const res = await call(persona, 'POST', `${IMPORT}/read`, { fiscalYear: 2026 });
      expect(res.status, JSON.stringify(res.json)).toBe(200);
      return res.json.plan as BackupPlan;
    },
    row: (plan, row) => plan.rows.find((r) => r.number === `H-${String(row).padStart(3, '0')}`)!,
    take: (plan, rows, persona = EDITOR) => call(persona, 'POST', IMPORT, { fiscalYear: plan.fiscalYear, token: plan.token, rows }),
    claim: (claimant, amountYen, approved = true) => {
      const claims = claimsStore(books);
      const at = '2026-12-05T01:00:00.000Z';
      const row = claims.createClaim({ spentOn: '2026-12-04', amountYen, payee: '合成書店', purpose: '合成の参考書', department: '総務課', accountId: null, preapproval: '' }, 2026, claimant, `synthetic-claim-token-${String((n += 1)).padStart(6, '0')}`, at);
      if (approved) claims.approveClaimInLedger(row.id, row.version, idOf(books, '消耗品費'), 'u-admin', at);
      return { row: claims.claim(row.id)!, number: claimNumber(row.fiscal_year, row.seq) };
    },
    switches,
  };
}
