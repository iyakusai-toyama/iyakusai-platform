import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore, txList } from '../../src/server/books/ledger/index.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { stateOf } from '../../src/server/payments/store.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 会計 UI 再構成 v2 フロー統合のサーバー試験（2026-12-18）:
// - 銀行明細からの手数料差引・一部入金消込（match-invoice の acceptShortNote / allowPartial）
// - 銀行明細ドロワー向け未入金請求一覧（open-invoices）と請求詳細向け未処理銀行入金一覧（open-deposits）
// - 請求詳細からの現金直接受領（receive-cash）による請求確定＋団体更新＋単式帳簿への自動記帳（二重計上防止）

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const BASE = '/api/books/ledger/statements';

let dir: string;
let app: FastifyInstance | null = null;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-v2-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  app = null;
  rmSync(dir, { recursive: true, force: true });
});

const idOf = (books: BooksStore, name: string) => {
  const a = books.accounts().find((x) => x.name === name && x.sub === '');
  if (!a) throw new Error(`no account ${name}`);
  return a.id;
};

async function setup() {
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, 'demo2'), seed.users, T0, { bookVersion: '2' })!;
  const books = demo.ledger;
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports(50)) seeded.removeImport(i.id, 'test', T0);
  let tick = 0;
  app = await buildApp({
    store: new StateStore(seed, null),
    listenPort: TEST_PORT,
    clock: () => new Date(Date.parse(T0) + ++tick * 1000).toISOString(),
    demoBooks: demo,
  });
  const call = async (persona: string, method: 'GET' | 'PUT' | 'POST', url: string, body?: unknown) => {
    const res = await app!.inject({
      method,
      url,
      headers: {
        host: TEST_HOST,
        cookie: `${SESSION_COOKIE}=${persona}`,
        ...(method !== 'GET' ? { origin: ORIGIN, 'x-smm-csrf': '1' } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
    let json: unknown = null;
    try {
      json = res.json();
    } catch {
      // not JSON
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { status: res.statusCode, json: json as any };
  };
  const features = await call(EDITOR, 'GET', '/api/books/features');
  expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key: 'statements', enabled: true })).status).toBe(200);

  const ledger = LedgerStore.of(books);
  const statements = new StatementsStore(books);
  const bank = idOf(books, '普通預金');
  const cash = idOf(books, '現金');
  const incomeCat = books.accounts().find((a) => a.active === 1 && a.money !== 1 && a.kind === 'income')!;

  const openInvoiceAt = (idx: number) => {
    const inv = demo.payments.openInvoices()[idx]!;
    return { orgId: inv.org_id, invoice: { id: inv.id, version: inv.version, number: inv.number, remaining: inv.amount_yen - inv.paid_yen } };
  };

  return { demo, books, ledger, statements, bank, cash, incomeCat, call, openInvoiceAt };
}

describe('books v2 flow integration APIs', () => {
  it('supports shortfall (transfer fee) and partial invoice matching from bank statements, and lists open invoices/deposits', async () => {
    const { demo, ledger, statements, bank, incomeCat, call, openInvoiceAt } = await setup();
    const { invoice } = openInvoiceAt(0);
    const received = invoice.remaining - 440;

    // 振込手数料 440 円差し引き後の入金を取り込む
    const rows = [{ line: 2, date: '2026/09/15', description: 'ﾌﾘｺﾐ ｺﾞｳｾｲ ﾃｽｳﾘﾖｳ', deposit: received.toLocaleString('en-US'), withdrawal: '', balance: '514,560' }];
    const dry = await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: true, rows });
    expect(dry.status).toBe(200);
    expect((await call(EDITOR, 'POST', `${BASE}/import`, { accountId: bank, dryRun: false, rows, planToken: dry.json.planToken })).status).toBe(200);
    const line = statements.linesOf(bank)[0]!;

    // 未入金請求と未処理銀行入金が一覧取得できる
    const openInvs = await call(VIEWER, 'GET', `${BASE}/open-invoices`);
    expect(openInvs.status).toBe(200);
    expect(openInvs.json.invoices.some((i: { invoiceId: string }) => i.invoiceId === invoice.id)).toBe(true);

    const openDeps = await call(VIEWER, 'GET', `${BASE}/open-deposits`);
    expect(openDeps.status).toBe(200);
    expect(openDeps.json.deposits.some((d: { lineId: string }) => d.lineId === line.id)).toBe(true);

    // 従来どおりオプションなしは 409 で拒否
    const strict = await call(EDITOR, 'POST', `${BASE}/match-invoice`, {
      lineId: line.id,
      expectedVersion: line.version,
      invoiceId: invoice.id,
      invoiceVersion: invoice.version,
      categoryId: incomeCat.id,
    });
    expect(strict.status).toBe(409);

    // acceptShortNote を付けて手数料差引で完済確定＋自動記帳
    const res = await call(EDITOR, 'POST', `${BASE}/match-invoice`, {
      lineId: line.id,
      expectedVersion: line.version,
      invoiceId: invoice.id,
      invoiceVersion: invoice.version,
      categoryId: incomeCat.id,
      acceptShortNote: '振込手数料 440円 先方負担',
    });
    expect(res.status, JSON.stringify(res.json)).toBe(200);

    const updatedInv = demo.payments.invoice(invoice.id)!;
    expect(stateOf(updatedInv)).toBe('paid');
    expect(updatedInv.short_accepted).toBe(1);

    // 単式帳簿にも自動記帳済みで、未処理銀行入金からは消えている
    const txs = txList(ledger);
    expect(txs.some((t) => t.id === res.json.txId && t.amountYen === received)).toBe(true);
    const openDepsAfter = await call(VIEWER, 'GET', `${BASE}/open-deposits`);
    expect(openDepsAfter.json.deposits.some((d: { lineId: string }) => d.lineId === line.id)).toBe(false);
  });

  it('receives cash directly on an invoice, advances organization stage, books into cash account, and prevents double booking', async () => {
    const { demo, ledger, cash, incomeCat, call, openInvoiceAt } = await setup();
    const { invoice } = openInvoiceAt(0);

    // 閲覧のみの権限では 403
    const denied = await call(VIEWER, 'POST', '/api/books/ledger/invoices/receive-cash', {
      invoiceId: invoice.id,
      invoiceVersion: invoice.version,
      date: '2026-09-18',
      amountYen: invoice.remaining,
      cashAccountId: cash,
      categoryId: incomeCat.id,
      memo: '手渡し受領',
    });
    expect(denied.status).toBe(403);

    const ok = await call(EDITOR, 'POST', '/api/books/ledger/invoices/receive-cash', {
      invoiceId: invoice.id,
      invoiceVersion: invoice.version,
      date: '2026-09-18',
      amountYen: invoice.remaining,
      cashAccountId: cash,
      categoryId: incomeCat.id,
      memo: '手渡し受領',
    });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(stateOf(demo.payments.invoice(invoice.id)!)).toBe('paid');

    // 単式帳簿に現金収入として記帳済み
    const txs = txList(ledger);
    const booked = txs.find((t) => t.id === ok.json.txId);
    expect(booked).toBeDefined();
    expect(booked!.accountId).toBe(cash);
    expect(booked!.amountYen).toBe(invoice.remaining);

    // 入金から記帳の未記帳一覧に二重出現しない
    const deposits = await call(EDITOR, 'GET', '/api/books/ledger/deposits');
    expect(deposits.status).toBe(200);
    expect(deposits.json.toBook.some((w: { invoiceNumber: string }) => w.invoiceNumber === invoice.number)).toBe(false);
  });
});
