import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { fiscalRange, fiscalYearOf, tokyoDate } from '../../src/shared/books.js';
import { claimsStore } from '../../src/server/books/claims/store.js';
import { claimAccrualJournal } from '../../src/server/books/claims/views.js';
import { fileboxStore } from '../../src/server/books/filebox/store.js';
import { bookMode } from '../../src/server/books/ledger/mode.js';
import { LedgerStore } from '../../src/server/books/ledger/store.js';
import { isSelf, requireNotSelf } from '../../src/server/books/not-self.js';
import { StatementsStore } from '../../src/server/books/statements/store.js';
import { RECEIPTS_DIR } from '../../src/server/books/store.js';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { addBooksDemoExtras, DEMO_CONTACTS, DEMO_INVOICES, DEMO_ORGS } from '../../src/server/demo-extras/books.js';
import { claimToken, DEMO_CLAIMS, DEMO_ENTRIES, DEMO_FILES, journalToken, txToken } from '../../src/server/demo-extras/books-ledger.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { openDemoBooks, type DemoBooks } from '../../src/server/payments/demo.js';
import { accountingPermissionsOf } from '../../src/server/payments/routes.js';
import { stateOf } from '../../src/server/payments/store.js';

// デモの追加層の会計まわり（demo-extras/books.ts・books-ledger.ts）: openDemoBooks の種のあとに足し、2 回目は何も
// 足さない。版 '1'・版 '2'、年度の初めの起動。合成データだけ、一時フォルダは OS の一時フォルダの下。

const NOW = '2026-12-16T03:00:00.000Z';
const NEXT_DAY = '2026-12-17T03:00:00.000Z';
const NEW_YEAR = '2027-01-03T00:00:00.000Z';

const users = () => [...structuredClone(SAMPLE_USERS), FULL_USER];

const dirs: string[] = [];
const live = new Set<DemoBooks>();

function closeBooks(books: DemoBooks): void {
  if (!live.delete(books)) return;
  books.ledger.close();
  books.payments.close();
  books.organizations.close();
  books.contacts.close();
}

/** `dir` を渡すと同じフォルダを開き直す（起動のし直し）。 */
function open(now: string, bookVersion: '1' | '2' = '1', dir?: string): { books: DemoBooks; ctx: DemoExtrasContext; dir: string } {
  const root = dir ?? mkdtempSync(path.join(tmpdir(), 'iyakusai-demo-extras-books-'));
  if (!dir) dirs.push(root);
  const list = users();
  const books = openDemoBooks(path.join(root, 'demo'), list, now, { bookVersion })!;
  live.add(books);
  return { books, ctx: { now, users: list }, dir: root };
}

afterEach(() => {
  for (const books of [...live]) closeBooks(books);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 普通預金の明細の残高が、並びのとおりに続く（前の行の残高 ± その行の金額）。 */
function expectBalancesChain(books: DemoBooks): void {
  const lines = new StatementsStore(books.ledger).linesOf(books.ledger.accountNamed('普通預金')!.id);
  expect(lines.length).toBeGreaterThan(13);
  for (let k = 1; k < lines.length; k += 1) {
    const prev = lines[k - 1]!;
    const line = lines[k]!;
    expect(line.balanceYen).toBe(prev.balanceYen! + (line.direction === 'in' ? line.amountYen : -line.amountYen));
  }
}

const count = (db: { prepare(sql: string): { get(): unknown } }, sql: string) => Number((db.prepare(sql).get() as { n: number }).n);

/** 各部分の件数と、足しすぎ（履歴・権限の記録・版の番号・ファイル）を見るための数。 */
function snapshot(books: DemoBooks) {
  const s = books.ledger;
  const receipts = path.join(s.root, RECEIPTS_DIR);
  return {
    contacts: books.contacts.count(),
    organizations: books.organizations.page({ terms: [] }, 1, 0).total,
    invoices: count(books.payments.db, 'SELECT count(*) AS n FROM invoices'),
    deposits: books.payments.deposits().length,
    allocations: count(books.payments.db, 'SELECT count(*) AS n FROM allocations'),
    paymentsHistory: count(books.payments.db, 'SELECT count(*) AS n FROM history'),
    accessRevision: books.payments.accessRevision(),
    accessEvents: books.payments.accessEvents(10_000).length,
    journals: s.allJournals().length,
    txs: count(s.db, 'SELECT count(*) AS n FROM ledger_tx'),
    items: count(s.db, 'SELECT count(*) AS n FROM ledger_items'),
    claims: claimsStore(s).allClaims().length,
    files: fileboxStore(s).list('all', 0, 10_000).length,
    receiptFiles: existsSync(receipts) ? readdirSync(receipts, { recursive: true }).length : 0,
    statementLines: new StatementsStore(s).liveLines().length,
    booksHistory: count(s.db, 'SELECT count(*) AS n FROM history'),
    booksRevision: s.revision(),
  };
}

const mine = <T extends { client_token: string | null }>(rows: T[], prefix: string) => rows.filter((r) => r.client_token?.startsWith(prefix));

describe('会計の追加データ（版 1）', () => {
  it('部分ごとに足し、2 回目（翌日の起動を含む）は何も足さない', () => {
    const { books, ctx } = open(NOW);
    const before = snapshot(books);
    addBooksDemoExtras(books, ctx);
    const after = snapshot(books);
    expect(after.contacts).toBe(before.contacts + DEMO_CONTACTS.length);
    expect(after.organizations).toBe(before.organizations + DEMO_ORGS.length);
    expect(after.invoices).toBe(before.invoices + DEMO_INVOICES.length);
    expect(after.deposits).toBe(before.deposits + 5);
    // 取引 16・後払い 1・立替の承認 3 と返金 2。
    expect(after.journals).toBe(before.journals + DEMO_ENTRIES.length + 1 + 3 + 2);
    expect(after.txs).toBe(before.txs);
    expect(after.claims).toBe(before.claims + DEMO_CLAIMS.length);
    expect(after.files).toBe(before.files + DEMO_FILES.length);
    expect(after.receiptFiles).toBe(before.receiptFiles + DEMO_FILES.length);
    expect(after.statementLines).toBe(before.statementLines + 13);
    expect(after.accessEvents).toBe(before.accessEvents + 2);
    // 目安の合計: 連絡先 13・団体 12・請求 8・仕訳 26 ほか。
    expect(after).toMatchObject({ contacts: 13, organizations: 12, invoices: 8, claims: 7, files: 14, statementLines: 20 });

    addBooksDemoExtras(books, ctx);
    expect(snapshot(books)).toEqual(after);
    addBooksDemoExtras(books, { ...ctx, now: NEXT_DAY });
    expect(snapshot(books)).toEqual(after);
  });

  it('u-full は会計の確定と証憑の権限を持つ（会計を見るも含む）', () => {
    const { books, ctx } = open(NOW);
    expect(accountingPermissionsOf(books.payments, FULL_USER)).toEqual([]);
    addBooksDemoExtras(books, ctx);
    expect(accountingPermissionsOf(books.payments, FULL_USER)).toEqual(['accounting.view', 'accounting.confirm', 'accounting.filebox']);
    // 既存の種の権限はそのまま。
    expect(books.payments.grants().filter((g) => g.user_id !== FULL_USER_ID)).toEqual([
      { user_id: 'u-editor-c', permission: 'accounting.confirm' },
      { user_id: 'u-viewer-b', permission: 'accounting.view' },
    ]);
  });

  it('請求は未入金・一部入金・入金済みがあり、入金済みの団体は段階が進む', () => {
    const { books, ctx } = open(NOW);
    addBooksDemoExtras(books, ctx);
    const year = Number(tokyoDate(NOW).slice(0, 4));
    const states = books.payments.invoicesOfYear(year).map(stateOf);
    expect(states.filter((s) => s === 'paid')).toHaveLength(2);
    expect(states.filter((s) => s === 'partial')).toHaveLength(1);
    expect(states.filter((s) => s === 'open')).toHaveLength(5);
    const statusOf = (name: string) => books.organizations.allOfYear(year).find((o) => o.data.name === name)?.data.status;
    expect(statusOf('合成製薬株式会社（例）')).toBe('入金済み');
    expect(statusOf('合成研究会「サンプル」')).toBe('入金済み');
    expect(statusOf('合成ドラッグストア（例）')).toBe('請求済み');
    // 入金: 確定 3・対象外 1・候補として残る 1（既存の 4 行は未確定のまま）。
    const extra = books.payments.deposits().filter((d) => books.payments.imports().find((i) => i.id === d.import_id)?.label.includes('追加'));
    expect(extra.filter((d) => d.invoice_id !== null)).toHaveLength(3);
    expect(extra.filter((d) => d.excluded === 1)).toHaveLength(1);
    const extraIds = new Set(extra.map((d) => d.id));
    expect(books.payments.deposits().filter((d) => !extraIds.has(d.id) && d.invoice_id !== null)).toHaveLength(0);
  });

  it('立替: u-full 以外の名義の確認待ちを u-full が承認でき、u-full の申請は本人には承認できない', () => {
    const { books, ctx } = open(NOW);
    addBooksDemoExtras(books, ctx);
    const claims = claimsStore(books.ledger);
    const extra = mine(claims.allClaims(), 'demo-extra-claim-');
    expect(extra.map((c) => c.state).sort()).toEqual(['approved', 'paid', 'paid', 'rejected', 'submitted', 'submitted']);
    for (const c of extra.filter((x) => x.approved_by)) expect(isSelf(c.approved_by!, c.claimant_id)).toBe(false);

    const others = claims.allClaims().filter((c) => c.state === 'submitted' && c.claimant_id !== FULL_USER_ID);
    expect(others.length).toBeGreaterThanOrEqual(2);
    const target = claims.claimByToken(claimToken(0))!;
    expect(target.claimant_id).toBe('u-editor-a');
    expect(accountingPermissionsOf(books.payments, FULL_USER)).toContain('accounting.confirm');
    expect(() => requireNotSelf(FULL_USER_ID, target.claimant_id, 'own')).not.toThrow();
    const spending = books.ledger.account(target.account_id!)!;
    const owed = books.ledger.account(books.ledger.setting<string>('claimAccountId', ''))!;
    const approved = claims.approveClaim(target.id, target.version, spending.id, (c) => claimAccrualJournal(c, spending, owed, fiscalYearOf(c.spent_on)), FULL_USER_ID, NEXT_DAY)!;
    expect(approved).toMatchObject({ state: 'approved', approved_by: FULL_USER_ID });

    const own = claims.claimByToken(claimToken(DEMO_CLAIMS.length - 1))!;
    expect(own).toMatchObject({ claimant_id: FULL_USER_ID, state: 'submitted' });
    expect(() => requireNotSelf(FULL_USER_ID, own.claimant_id, 'own')).toThrow();
  });

  it('証憑は添付済み・未処理・対象外があり、添付先は足した仕訳', () => {
    const { books, ctx } = open(NOW);
    addBooksDemoExtras(books, ctx);
    const names = new Set(DEMO_FILES.map((f) => f.name));
    const extra = fileboxStore(books.ledger).list('all', 0, 10_000).filter((r) => names.has(r.file_name));
    expect(extra).toHaveLength(DEMO_FILES.length);
    expect(extra.filter((r) => r.state === 'attached').map((r) => r.owner_kind)).toEqual(['journal', 'journal', 'journal']);
    expect(extra.filter((r) => r.state === 'open')).toHaveLength(5);
    expect(extra.filter((r) => r.state === 'ignored')).toHaveLength(1);
    const pamphlet = extra.find((r) => r.file_name === DEMO_FILES[0]!.name)!;
    expect(pamphlet.owner_id).toBe(books.ledger.journalByToken(journalToken(1))!.id);
  });

  it('日付は今年度の初日から今日まで、明細の残高は並びのとおりに続く', () => {
    const { books, ctx } = open(NOW);
    addBooksDemoExtras(books, ctx);
    const today = tokyoDate(NOW);
    const { from } = fiscalRange(fiscalYearOf(today));
    const within = (d: string | null) => d === null || (d >= from && d <= today);
    for (const j of mine(books.ledger.allJournals(), 'demo-extra-journal-')) expect(within(j.date)).toBe(true);
    for (const c of mine(claimsStore(books.ledger).allClaims(), 'demo-extra-claim-')) expect(within(c.spent_on) && within(c.paid_on)).toBe(true);
    for (const d of books.payments.deposits()) if (d.booked_on <= today) expect(d.booked_on >= `${today.slice(0, 4)}-01-01`).toBe(true);
    expectBalancesChain(books);
    expect(new StatementsStore(books.ledger).liveLines().every((l) => l.date <= today)).toBe(true);
  });

  it('アドレスは予約ドメインだけ、電話番号・住所は入れない', () => {
    const { books, ctx } = open(NOW);
    addBooksDemoExtras(books, ctx);
    const all = books.contacts.all();
    expect(all).toHaveLength(13);
    for (const c of all) {
      for (const e of c.data.emails) expect(e.address).toMatch(/^[a-z0-9.-]+@[a-z0-9.-]+\.(example|invalid)$/);
      expect(c.data.phones).toEqual([]);
      expect(c.data.address).toBe('');
    }
    const text = JSON.stringify([all, books.organizations.allOfYear(Number(NOW.slice(0, 4))), books.payments.invoicesOfYear(Number(NOW.slice(0, 4)))]);
    expect(text).not.toMatch(/https?:\/\//);
    expect(text).not.toMatch(/\d{2,4}-\d{2,4}-\d{3,4}/);
  });
});

describe('会計の追加データ（版 2: 単式の帳簿）', () => {
  it('仕訳でなく取引で足し、立替は未払から返金し、証憑は取引に添付する。2 回目は何も足さない', () => {
    const { books, ctx } = open(NOW, '2');
    expect(bookMode(books.ledger)).toBe('ledger');
    const before = snapshot(books);
    addBooksDemoExtras(books, ctx);
    const after = snapshot(books);
    expect(after.journals).toBe(before.journals);
    // 取引 16 と立替の返金 2。未払: 後払い 1 と承認した立替 3。
    expect(after.txs).toBe(before.txs + DEMO_ENTRIES.length + 2);
    expect(after.items).toBe(before.items + 1 + 3);
    expect(after.claims).toBe(before.claims + DEMO_CLAIMS.length);
    expect(after.statementLines).toBe(before.statementLines + 13);
    const ledger = LedgerStore.of(books.ledger);
    expect(ledger.txByToken(txToken(0))).toMatchObject({ kind: 'expense', amountYen: 165_000, source: 'manual' });
    const names = new Set(DEMO_FILES.map((f) => f.name));
    const attached = fileboxStore(books.ledger).list('all', 0, 10_000).filter((r) => names.has(r.file_name) && r.state === 'attached');
    expect(attached.map((r) => r.owner_kind)).toEqual(['tx', 'tx', 'tx']);
    const paid = mine(claimsStore(books.ledger).allClaims(), 'demo-extra-claim-').filter((c) => c.state === 'paid');
    expect(paid).toHaveLength(2);
    for (const c of paid) expect(ledger.itemByOwner('claim', c.id)?.settledYen).toBe(c.amount_yen);

    addBooksDemoExtras(books, ctx);
    expect(snapshot(books)).toEqual(after);
    addBooksDemoExtras(books, { ...ctx, now: NEXT_DAY });
    expect(snapshot(books)).toEqual(after);
  });
});

describe('年度の初めの起動（1 月 3 日）', () => {
  for (const version of ['1', '2'] as const) {
    it(`版 ${version}: 例外なく足し、日付は新しい年度の中で今日まで`, () => {
      const { books, ctx } = open(NEW_YEAR, version);
      const before = snapshot(books);
      addBooksDemoExtras(books, ctx);
      const after = snapshot(books);
      expect(after.claims).toBe(before.claims + DEMO_CLAIMS.length);
      expect(after.files).toBe(before.files + DEMO_FILES.length);
      const today = tokyoDate(NEW_YEAR);
      const within = (d: string | null) => d === null || (d >= '2027-01-01' && d <= today);
      for (const j of mine(books.ledger.allJournals(), 'demo-extra-journal-')) expect(within(j.date)).toBe(true);
      for (const c of mine(claimsStore(books.ledger).allClaims(), 'demo-extra-claim-')) expect(within(c.spent_on) && within(c.paid_on)).toBe(true);
      const txDates = (books.ledger.db.prepare("SELECT date FROM ledger_tx WHERE client_token LIKE 'demo-extra-%'").all() as { date: string }[]).map((r) => r.date);
      expect(txDates).toHaveLength(version === '2' ? DEMO_ENTRIES.length : 0);
      for (const d of txDates) expect(within(d)).toBe(true);
      expectBalancesChain(books);
      addBooksDemoExtras(books, ctx);
      expect(snapshot(books)).toEqual(after);
    });
  }
});

describe('起動のし直し（同じフォルダを開き直して、もう一度呼ぶ）', () => {
  for (const version of ['1', '2'] as const) {
    it(`版 ${version}: 既存の種も追加も足されない`, () => {
      const first = open(NOW, version);
      addBooksDemoExtras(first.books, first.ctx);
      const after = snapshot(first.books);
      closeBooks(first.books);
      const again = open(NEXT_DAY, version, first.dir);
      addBooksDemoExtras(again.books, again.ctx);
      expect(snapshot(again.books)).toEqual(after);
    });
  }
});
