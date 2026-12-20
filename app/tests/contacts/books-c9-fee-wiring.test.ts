import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTx, LedgerStore, setBookVersion, voidTx } from '../../src/server/books/ledger/index.js';
import { BooksStore } from '../../src/server/books/store.js';
import { NameRoster } from '../../src/server/discord-auth/names.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp } from '../../src/server/http/app.js';
import { CommitteeAddresses } from '../../src/server/mailbox/addresses.js';
import { MailboxStore } from '../../src/server/mailbox/store.js';
import { PaymentsStore } from '../../src/server/payments/store.js';
import { CHAIR, PASSWORD, register, setup, testConfig } from '../discord-auth/helpers.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';
import { testMailboxConfig } from '../mailbox/helpers.js';

// 記帳テストの指摘 N11 の残り (2026-12-20) on the app as it runs in production (mailbox/routes.ts, not the demo): 入金確認's
// 「不足の承認を取り消す」 asks the books, opened after 入金確認's routes are registered, whether they keep the
// difference as 支払手数料 (PaymentRouteDeps.feeHeld, put in once the books are open). The demo passes it directly
// (books-c9-deposit-fee.test.ts); this is the way the production server wires it. Synthetic names and amounts only.

const ACCOUNTANT = '1000000000000001040';
const ORIGIN = `http://${TEST_HOST}`;
vi.setConfig({ testTimeout: 90_000 });

let dir: string;
let ctx: ReturnType<typeof setup>;
let mail: MailboxStore;
let books: BooksStore;
let payments: PaymentsStore;
let app: FastifyInstance;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c9-wiring-'));
  writeFileSync(path.join(dir, 'names.json'), JSON.stringify({ version: 1, names: { [CHAIR]: '合成 委員長', [ACCOUNTANT]: '合成 会計' } }));
  ctx = setup({ config: testConfig() });
});
afterEach(async () => {
  await app?.close();
  mail?.close();
  books?.close();
  payments?.close();
  rmSync(dir, { recursive: true, force: true });
});

async function build() {
  const config = testMailboxConfig(path.join(dir, 'mail'), {}, randomBytes(32));
  mail = new MailboxStore(config.dataDir);
  // The books and 入金確認 of the mail folder, kept here to switch the books and book a fee (the routes open them alike).
  books = new BooksStore(config.dataDir);
  payments = new PaymentsStore(config.dataDir);
  const seed = await seedState();
  app = await buildApp({
    store: new StateStore({ ...seed, users: [], grants: [] }, null),
    listenPort: TEST_PORT,
    staticDir: dir,
    clock: () => new Date(ctx.clock.now).toISOString(),
    auth: { mode: 'discord', publicOrigin: 'https://app.example.invalid', publicHost: 'app.example.invalid', trustedProxies: new Set() },
    discord: { service: ctx.service, store: ctx.store, config: ctx.config, names: new NameRoster(path.join(dir, 'names.json')), publicOrigin: null, publicHost: null, trustedProxies: new Set() },
    mailbox: { store: mail, config, addresses: new CommitteeAddresses(config.mailboxes, config.domainAliases), books, payments },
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

describe('N11: 「不足の承認を取り消す」 on the production routes', () => {
  it('is refused while the single-entry book keeps the difference as 支払手数料, and passes once it is withdrawn', async () => {
    await build();
    const chair = await signIn(CHAIR, '21000001');
    const accountant = await signIn(ACCOUNTANT, '21000004');
    const { revision } = (await call('GET', '/api/payments/admin/access', chair.cookie)).json as { revision: number };
    expect((await call('PUT', '/api/payments/admin/access', chair.cookie, { expectedRevision: revision, userId: accountant.id, permission: 'accounting.confirm', on: true })).status).toBe(200);
    const defaults = await call('POST', '/api/books/accounts/defaults', accountant.cookie);
    expect(defaults.status).toBe(200);
    const ids = new Map<string, string>((defaults.json.accounts as { name: string; id: string }[]).map((a) => [a.name, a.id]));
    // An invoice of 5,000 paid 4,560, its 440 accepted as the bank's fee (入金確認's own routes).
    const org = (await call('POST', '/api/organizations', accountant.cookie, { kind: 'sponsor', fiscalYear: 2026, name: '合成商事「手数料」', department: '渉外課', ownerId: null, contactId: null, status: '請求済み', amountYen: 5_000, content: '', nextAction: '', nextDue: null, notes: '' })).json.org.id as string;
    const invoice = (await call('POST', '/api/payments/invoices', accountant.cookie, { clientToken: randomBytes(12).toString('base64url'), invoice: { orgId: org, number: '', amountYen: 5_000, issuedOn: '2026-09-01', dueOn: '2026-09-30', payerKana: 'ゴウセイテスウリヨウ', memo: '' } })).json.invoice;
    const rows = [{ line: 2, date: '2026/09/03', description: 'ﾌﾘｺﾐ ｺﾞｳｾｲﾃｽｳﾘﾖｳ', deposit: '4,560', withdrawal: '', balance: '' }];
    const dry = (await call('POST', '/api/payments/statements/import', accountant.cookie, { dryRun: true, rows })).json;
    expect((await call('POST', '/api/payments/statements/import', accountant.cookie, { dryRun: false, label: '合成の明細', rows, planToken: dry.planToken })).status).toBe(200);
    const depositId = (await call('GET', `/api/payments/invoices/${invoice.id}`, accountant.cookie)).json.candidates[0].deposit.id as string;
    expect((await call('POST', `/api/payments/invoices/${invoice.id}/confirm`, accountant.cookie, { expectedVersion: 1, depositIds: [depositId], acceptShort: { note: '振込手数料差し引き' } })).status).toBe(200);
    const shortBack = () => call('POST', `/api/payments/invoices/${invoice.id}/unconfirm`, accountant.cookie, { expectedVersion: payments.invoice(invoice.id)!.version, depositIds: [] });

    // The double-entry book (版 '1') stops nothing; the fee is checked on the single-entry book only.
    const W = { actor: 'test', now: T0 };
    setBookVersion(books, '2', '合成：試験の切り替え', W);
    const ledger = LedgerStore.of(books);
    // The 支払手数料 入金から記帳 books with the deposit (its id and #2).
    const fee = createTx(
      ledger,
      { kind: 'expense', date: '2026-09-03', accrualDate: '2026-09-03', amountYen: 440, accountId: ids.get('普通預金')!, toAccountId: null, categoryId: ids.get('支払手数料')!, toCategoryId: null, counterparty: '合成商事「手数料」', memo: '振込手数料', department: '', source: 'payments', sourceRef: `${depositId}#2` },
      { ...W, by: 'payments' },
    );
    const refused = await shortBack();
    expect(refused.status).toBe(409);
    expect(refused.json.message).toContain(`支払手数料（${fee.number}）`);
    expect(payments.invoice(invoice.id)!.short_accepted).toBe(1);
    // Withdrawn: it passes.
    voidTx(ledger, fee.id, fee.version, '合成の取り消し', { ...W, by: 'payments' });
    const passed = await shortBack();
    expect(passed.status, JSON.stringify(passed.json)).toBe(200);
    expect(payments.invoice(invoice.id)!.short_accepted).toBe(0);
  });
});
