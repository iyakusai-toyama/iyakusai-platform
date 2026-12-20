import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LedgerStore, moneyBalance, txList } from '../../src/server/books/ledger/index.js';
import { StatementsStore, type StatementLineRow } from '../../src/server/books/statements/store.js';
import type { BooksStore } from '../../src/server/books/store.js';
import { StateStore } from '../../src/server/domain/store.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { openDemoBooks } from '../../src/server/payments/demo.js';
import { ruleMatches, statementTextKey, type StatementRuleInput } from '../../src/shared/books-statements.js';
import { seedState, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// 口座：明細から記帳 A-4b 明細のルール (委員長の決定 Q4「候補に出すだけ」): rules of the settings offer a line's 科目・
// 相手先・部局 as a candidate and the start of the 登録 form; a rule alone writes nothing to the book, however the
// screens read the lines. On the demo's books after the switch (版 '2'). Synthetic names, amounts and days only; the
// demo's personas (u-editor-c: 会計の確定, u-viewer-b: 会計を見る, u-editor-a: neither).

vi.setConfig({ testTimeout: 60_000 });

const ORIGIN = `http://${TEST_HOST}`;
const EDITOR = 'u-editor-c';
const VIEWER = 'u-viewer-b';
const MEMBER = 'u-editor-a';
const RULES = '/api/books/ledger/statements/rules';

let dir: string;
let app: FastifyInstance | null = null;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-books-c5-'));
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

type Cells = [date: string, description: string, deposit: string, withdrawal: string, balance: string];
const rowsOf = (cells: Cells[]) => cells.map(([date, description, deposit, withdrawal, balance], i) => ({ line: i + 2, date, description, deposit, withdrawal, balance }));
const n = (yen: number) => yen.toLocaleString('en-US');
function statementFrom(from: number, lines: [date: string, description: string, signedYen: number][]): Cells[] {
  let balance = from;
  return lines.map(([date, description, signed]) => {
    balance += signed;
    return [date, description, signed > 0 ? n(signed) : '', signed < 0 ? n(-signed) : '', n(balance)];
  });
}

async function demoApp(opts: { version?: '1' | '2'; on?: string[] } = {}) {
  const version = opts.version ?? '2';
  const seed = await seedState();
  const demo = openDemoBooks(path.join(dir, `demo${version}`), seed.users, T0, version === '2' ? { bookVersion: '2' } : {})!;
  const books = demo.ledger;
  const seeded = new StatementsStore(books);
  for (const i of seeded.imports(50)) seeded.removeImport(i.id, 'test', T0);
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
    return { status: res.statusCode, json: json as any };
  };
  const switchOn = async (key: string, enabled = true) => {
    const features = await call(EDITOR, 'GET', '/api/books/features');
    expect((await call(EDITOR, 'PUT', '/api/books/features', { expectedVersion: features.json.version, key, enabled })).status).toBe(200);
  };
  for (const key of opts.on ?? ['statements']) await switchOn(key);
  const statements = new StatementsStore(books);
  const ledger = LedgerStore.of(books);
  const bank = idOf(books, '普通預金');
  const importInto = async (accountId: string, cells: Cells[]) => {
    const rows = rowsOf(cells);
    const preview = await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: true, rows });
    expect((await call(EDITOR, 'POST', '/api/books/ledger/statements/import', { accountId, dryRun: false, rows, planToken: preview.json.planToken })).status).toBe(200);
    return statements.linesOf(accountId);
  };
  const rule = (over: Partial<StatementRuleInput>): StatementRuleInput => ({
    name: '合成のルール',
    note: '',
    match: 'contains',
    text: 'ﾃｽｳﾘﾖｳ',
    direction: 'out',
    accountId: null,
    categoryId: idOf(books, '支払手数料'),
    counterparty: '',
    department: '',
    active: true,
    ...over,
  });
  const addRule = async (over: Partial<StatementRuleInput>) => {
    const res = await call(EDITOR, 'POST', RULES, rule(over));
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.rule as { id: string; version: number };
  };
  const candidatesOf = async (line: StatementLineRow) => {
    const res = await call(VIEWER, 'GET', `/api/books/ledger/statements/candidates?accountId=${line.accountId}&lineId=${line.id}`);
    expect(res.status).toBe(200);
    return res.json.lines[0];
  };
  /** What the book holds: its transactions (withdrawn too) and its ties of bank lines. */
  const bookState = () => ({
    txs: txList(ledger, { includeVoided: true }).length,
    links: Number((books.db.prepare('SELECT COUNT(*) AS n FROM ledger_line_links').get() as { n: number }).n),
  });
  return { books, call, switchOn, statements, ledger, bank, importInto, rule, addRule, candidatesOf, bookState };
}

describe('明細のルール (A-4b)', () => {
  it('only offers: a rule alone writes nothing to the book, whatever the screens read; a person registers', async () => {
    const d = await demoApp({ on: ['statements', 'month-close'] });
    const before = d.bookState();
    // Typed with small kana and half-width (ﾃｽｳﾘｮｳ); the bank's 摘要 has none (ﾃｽｳﾘﾖｳ).
    await d.addRule({ name: '振込手数料', note: '銀行の振込手数料', match: 'contains', text: 'ﾃｽｳﾘｮｳ', direction: 'out', categoryId: idOf(d.books, '支払手数料'), counterparty: '合成銀行', department: '会計課' });
    await d.addRule({ name: '合成の寄付', match: 'prefix', text: 'ﾌﾘｺﾐ ｺﾞｳｾｲ', direction: 'in', categoryId: idOf(d.books, '学内寄付金') });
    const base = moneyBalance(d.ledger, d.bank, '2026-08-09');
    const [fee, gift] = (await d.importInto(
      d.bank,
      statementFrom(base, [
        ['2026/08/10', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', -440],
        ['2026/08/11', 'ﾌﾘｺﾐ ｺﾞｳｾｲｴｲ', 5_000],
      ]),
    )) as [StatementLineRow, StatementLineRow];

    // Every screen that reads the lines: the candidates, the lines, the overview, 残高照合, the summary, 月の締め.
    const c = await d.candidatesOf(fee);
    expect(c.candidates).toContainEqual(expect.objectContaining({ kind: 'rule', source: 'rule', name: '振込手数料', note: '銀行の振込手数料', categoryId: idOf(d.books, '支払手数料'), counterparty: '合成銀行', department: '会計課' }));
    expect(c.draft).toMatchObject({ kind: 'expense', categoryId: idOf(d.books, '支払手数料'), counterparty: '合成銀行', department: '会計課' });
    expect((await d.candidatesOf(gift)).draft).toMatchObject({ kind: 'income', categoryId: idOf(d.books, '学内寄付金') });
    for (const url of [
      `/api/books/ledger/statements/candidates?accountId=${d.bank}`,
      `/api/books/ledger/statements/lines?accountId=${d.bank}`,
      '/api/books/ledger/statements',
      `/api/books/ledger/statements/reconcile?accountId=${d.bank}`,
      RULES,
      '/api/books/summary',
      '/api/books/ledger/month-close',
    ]) {
      expect((await d.call(VIEWER, 'GET', url)).status, url).toBe(200);
    }
    expect(d.bookState()).toEqual(before);
    const lines = (await d.call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${d.bank}`)).json;
    expect(lines.counts).toEqual({ open: 2, booked: 0, excluded: 0 });
    expect((await d.call(VIEWER, 'GET', `/api/books/ledger/statements/reconcile?accountId=${d.bank}`)).json.last).toMatchObject({ openYen: 4_560, open: 2, unexplainedYen: 0 });

    // The 登録 takes only what is sent: without a 科目 it is refused, and nothing is written.
    const bare = await d.call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: fee.id, expectedVersion: fee.version, counterparty: '', memo: '', department: '' }] });
    expect(bare.status).toBe(422);
    expect(d.bookState()).toEqual(before);
    // A person sends the rule's values: one transaction, and the line is 登録済み.
    const reg = await d.call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: fee.id, expectedVersion: fee.version, categoryId: c.draft.categoryId, counterparty: c.draft.counterparty, memo: c.draft.memo, department: c.draft.department }] });
    expect(reg.status).toBe(200);
    expect(d.bookState()).toEqual({ txs: before.txs + 1, links: before.links + 1 });
    expect(d.ledger.tx(reg.json.registered[0].txId)).toMatchObject({ categoryId: idOf(d.books, '支払手数料'), counterparty: '合成銀行', department: '会計課', amountYen: 440 });
  });

  it('adds a rule after the lines are in (as the form’s check does): the other line stays 未処理, nothing more is written', async () => {
    const d = await demoApp();
    const fees = idOf(d.books, '支払手数料');
    const [first, second] = (await d.importInto(
      d.bank,
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-08-09'), [
        ['2026/08/10', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', -440],
        ['2026/08/20', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', -440],
      ]),
    )) as [StatementLineRow, StatementLineRow];
    const before = d.bookState();
    // A person registers the first line; then the rule is added as the check adds it (the same words, every account).
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: first.id, expectedVersion: first.version, categoryId: fees, counterparty: '合成銀行', memo: '', department: '' }] })).status).toBe(200);
    const after = { txs: before.txs + 1, links: before.links + 1 };
    expect(d.bookState()).toEqual(after);
    const made = await d.addRule({ name: first.description, note: '2026-08-10 の明細の行の登録から', match: 'equals', text: first.description, direction: 'out', accountId: null, categoryId: fees, counterparty: '合成銀行', department: '' });
    const lineState = async () => (await d.call(VIEWER, 'GET', `/api/books/ledger/statements/lines?accountId=${d.bank}`)).json.lines.find((l: { id: string }) => l.id === second.id).state;
    expect(await lineState()).toBe('open');
    expect((await d.candidatesOf(second)).candidates.map((x: { kind: string }) => x.kind)).toEqual(['precedent', 'rule']);
    // Changed and removed: the book and the lines stay as they were.
    expect((await d.call(EDITOR, 'PUT', `${RULES}/${made.id}`, { ...d.rule({ name: '変更', match: 'equals', text: first.description, categoryId: fees, counterparty: '合成銀行（変更）' }), expectedVersion: made.version })).status).toBe(200);
    expect((await d.call(EDITOR, 'POST', `${RULES}/${made.id}/remove`, { expectedVersion: made.version + 1 })).status).toBe(200);
    expect(d.bookState()).toEqual(after);
    expect(await lineState()).toBe('open');
  });

  it('offers the rules of the line’s way and account whose words match, strongest first, and the 前例 starts the form', async () => {
    const d = await demoApp();
    const fees = idOf(d.books, '支払手数料');
    const supplies = idOf(d.books, '消耗品費');
    const ads = idOf(d.books, '広告宣伝費');
    await d.addRule({ name: '含む・短い', match: 'contains', text: 'ﾘﾖｳ', categoryId: supplies });
    await d.addRule({ name: '含む・長い', match: 'contains', text: 'ﾃｽｳﾘﾖｳ', categoryId: supplies });
    await d.addRule({ name: '始まる', match: 'prefix', text: 'ﾌﾘｺﾐ', categoryId: ads });
    await d.addRule({ name: '同じ', match: 'equals', text: 'ﾌﾘｺﾐ ﾃｽｳﾘｮｳ', categoryId: fees });
    // Not for this line: money in, another account, turned off.
    await d.addRule({ name: '入金', match: 'contains', text: 'ﾃｽｳﾘﾖｳ', direction: 'in', categoryId: idOf(d.books, '学内寄付金') });
    await d.addRule({ name: '現金だけ', match: 'contains', text: 'ﾃｽｳ', accountId: idOf(d.books, '現金'), categoryId: fees });
    const off = await d.addRule({ name: '無効', match: 'contains', text: 'ﾌﾘｺﾐﾃ', categoryId: fees });
    const offRule = (await d.call(EDITOR, 'GET', RULES)).json.rules.find((r: { id: string }) => r.id === off.id);
    expect((await d.call(EDITOR, 'PUT', `${RULES}/${off.id}`, { ...d.rule({ name: '無効', match: 'contains', text: 'ﾌﾘｺﾐﾃ', categoryId: fees }), active: false, expectedVersion: offRule.version })).status).toBe(200);
    const [line] = (await d.importInto(d.bank, statementFrom(moneyBalance(d.ledger, d.bank, '2026-08-09'), [['2026/08/10', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', -440]]))) as [StatementLineRow];
    let c = await d.candidatesOf(line);
    // The same words (spaces and small kana forgiven), then the beginning, then the longer words in it; three at most.
    expect(c.candidates.filter((x: { kind: string }) => x.kind === 'rule').map((x: { name: string }) => x.name)).toEqual(['同じ', '始まる', '含む・長い']);
    expect(c.draft.categoryId).toBe(fees);

    // A 前例 of the same 摘要 registered with another 科目: its 科目 starts the form (its 相手先 only on the candidate, N4
    // 2026-12-20), the rule is still offered.
    const [, second] = (await d.importInto(d.bank, statementFrom(moneyBalance(d.ledger, d.bank, '2026-08-09') - 440, [['2026/08/12', 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', -440]]))) as [StatementLineRow, StatementLineRow];
    expect((await d.call(EDITOR, 'POST', '/api/books/ledger/statements/register', { items: [{ lineId: line.id, expectedVersion: line.version, categoryId: supplies, counterparty: '合成文具', memo: '', department: '' }] })).status).toBe(200);
    c = await d.candidatesOf(second);
    expect(c.candidates.map((x: { kind: string }) => x.kind)).toEqual(['precedent', 'rule', 'rule', 'rule']);
    expect(c.draft).toMatchObject({ categoryId: supplies, counterparty: '' });
    expect(c.candidates[0]).toMatchObject({ kind: 'precedent', counterparty: '合成文具' });

    // A rule whose 科目 is turned off offers nothing, and says why.
    const settings = (await d.call(EDITOR, 'GET', '/api/books/settings')).json;
    const account = settings.accounts.find((a: { id: string }) => a.id === ads);
    const { name, sub, kind, group, money, label, taxClass } = account;
    expect((await d.call(EDITOR, 'PUT', `/api/books/accounts/${ads}`, { expectedVersion: account.version, account: { name, sub, kind, group, money, label, taxClass, active: false } })).status).toBe(200);
    c = await d.candidatesOf(second);
    expect(c.candidates.filter((x: { kind: string }) => x.kind === 'rule').map((x: { name: string }) => x.name)).toEqual(['同じ', '含む・長い', '含む・短い']);
    const listed = (await d.call(VIEWER, 'GET', RULES)).json.rules;
    expect(listed.find((r: { name: string }) => r.name === '始まる').problem).toContain('科目が無効');
    expect(listed.find((r: { name: string }) => r.name === '無効')).toMatchObject({ active: false, problem: null });
  });

  it('keeps one active rule per words, way and account; checks the version; removes with a mark; never logs the words', async () => {
    const d = await demoApp();
    const made = await d.addRule({ name: '合成の手数料', match: 'equals', text: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ' });
    // The same words in another spelling (full-width, small kana): the same rule.
    const twice = await d.call(EDITOR, 'POST', RULES, d.rule({ name: '二つ目', match: 'equals', text: 'フリコミ テスウリョウ' }));
    expect(twice.status).toBe(409);
    expect(twice.json.message).toContain('「合成の手数料」がもうあります');
    // Another way, another account, or turned off: allowed.
    await d.addRule({ name: '現金の', match: 'equals', text: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', accountId: idOf(d.books, '現金') });
    await d.addRule({ name: '無効で追加', match: 'equals', text: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', active: false });
    // The version the screen read.
    expect((await d.call(EDITOR, 'PUT', `${RULES}/${made.id}`, { ...d.rule({ name: '変更', match: 'equals', text: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ' }), expectedVersion: made.version + 1 })).status).toBe(409);
    const changed = await d.call(EDITOR, 'PUT', `${RULES}/${made.id}`, { ...d.rule({ name: '変更', match: 'equals', text: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ', counterparty: '合成銀行' }), expectedVersion: made.version });
    expect(changed.status).toBe(200);
    expect(changed.json.rule).toMatchObject({ name: '変更', text: 'フリコミテスウリヨウ', counterparty: '合成銀行', version: made.version + 1, categoryName: '支払手数料', accountName: '' });
    // Turning the other one on beside it is refused.
    const other = (await d.call(EDITOR, 'GET', RULES)).json.rules.find((r: { name: string }) => r.name === '無効で追加');
    expect((await d.call(EDITOR, 'PUT', `${RULES}/${other.id}`, { ...d.rule({ name: '無効で追加', match: 'equals', text: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ' }), active: true, expectedVersion: other.version })).status).toBe(409);
    // Removed with a mark: gone from the list, kept in the file, and its words may be used again.
    expect((await d.call(EDITOR, 'POST', `${RULES}/${made.id}/remove`, { expectedVersion: made.version })).status).toBe(409);
    expect((await d.call(EDITOR, 'POST', `${RULES}/${made.id}/remove`, { expectedVersion: made.version + 1 })).json).toEqual({ removed: true });
    expect((await d.call(VIEWER, 'GET', RULES)).json.rules.map((r: { name: string }) => r.name)).toEqual(['現金の', '無効で追加']);
    expect(d.books.db.prepare('SELECT removed_at FROM stmt_rules WHERE id=?').get(made.id)).toMatchObject({ removed_at: expect.any(String) });
    expect((await d.call(EDITOR, 'POST', `${RULES}/${made.id}/remove`, { expectedVersion: made.version + 2 })).status).toBe(404);
    await d.addRule({ name: '作り直し', match: 'equals', text: 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ' });
    // The history: the 科目 only, never the words nor the name.
    const history = d.books.db.prepare("SELECT action, detail_json FROM history WHERE subject='stmt_rule' ORDER BY id").all() as { action: string; detail_json: string }[];
    expect(history.map((h) => h.action)).toEqual(['statement_rule_added', 'statement_rule_added', 'statement_rule_added', 'statement_rule_changed', 'statement_rule_removed', 'statement_rule_added']);
    for (const h of history) {
      expect(h.detail_json).not.toMatch(/ﾃｽｳ|テスウ|フリコミ|ﾌﾘｺﾐ|合成の手数料|変更|作り直し/);
      expect(JSON.parse(h.detail_json)).toEqual({ categoryName: '支払手数料' });
    }
  });

  it('checks what a rule is (422), the switch (404), the permission (403) and the version (409)', async () => {
    const d = await demoApp({ on: [] });
    expect((await d.call(EDITOR, 'GET', RULES)).status).toBe(404);
    expect((await d.call(EDITOR, 'POST', RULES, d.rule({}))).status).toBe(404);
    await d.switchOn('statements');
    expect((await d.call(MEMBER, 'GET', RULES)).status).toBe(403);
    expect((await d.call(VIEWER, 'GET', RULES)).status).toBe(200);
    expect((await d.call(VIEWER, 'POST', RULES, d.rule({}))).status).toBe(403);
    for (const [over, field] of [
      [{ name: '  ' }, 'name'],
      [{ text: ' ' }, 'text'],
      [{ categoryId: idOf(d.books, '学内寄付金') }, 'categoryId'],
      [{ categoryId: idOf(d.books, '普通預金') }, 'categoryId'],
      [{ categoryId: null }, 'categoryId'],
      [{ accountId: idOf(d.books, '支払手数料') }, 'accountId'],
    ] as const) {
      const res = await d.call(EDITOR, 'POST', RULES, d.rule(over));
      expect(res.status, JSON.stringify(over)).toBe(422);
      expect(res.json.details?.field ?? res.json.field, JSON.stringify(res.json)).toBe(field);
    }
    // Only 相手先 (no 科目) is a rule too.
    expect((await d.call(EDITOR, 'POST', RULES, d.rule({ categoryId: null, counterparty: '合成銀行' }))).status).toBe(201);
    await app!.close();
    app = null;
    const before = await demoApp({ version: '1' });
    expect((await before.call(EDITOR, 'GET', RULES)).status).toBe(409);
  });

  it('offers 預り金・仮受金 too, for money in and out (#276), and starts the form with it; another 負債 is refused', async () => {
    const d = await demoApp();
    const held = idOf(d.books, '預り金');
    expect(d.books.account(held)).toMatchObject({ kind: 'liability', money: 0 });
    await d.addRule({ name: '拾得物', note: '会場で拾ったお金', match: 'contains', text: 'ｼｭｳﾄｸ', direction: 'in', categoryId: held });
    await d.addRule({ name: '拾得物の返還', match: 'contains', text: 'ﾍﾝｶﾝ', direction: 'out', categoryId: held });
    const other = await d.call(EDITOR, 'POST', '/api/books/accounts', { account: { name: '合成の負債', sub: '', kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true } });
    expect(other.status).toBe(201);
    const wrong = await d.call(EDITOR, 'POST', RULES, d.rule({ name: 'ほかの負債', text: 'ｺﾞｳｾｲ', direction: 'in', categoryId: idOf(d.books, '合成の負債') }));
    expect(wrong.status).toBe(422);
    expect(wrong.json.message).toContain('預り金・仮受金・仮払金');
    // 仮払金 (#279), an 資産 that carries no 収支 either: taken for money out and for what came back.
    const advance = await d.call(EDITOR, 'POST', '/api/books/accounts', { account: { name: '仮払金', sub: '合成', kind: 'asset', group: 'その他の資産', money: false, label: '', taxClass: '対象外', active: true } });
    expect(advance.status).toBe(201);
    const advanceId = d.books.accounts().find((a) => a.name === '仮払金' && a.sub === '合成')!.id;
    expect((await d.call(EDITOR, 'POST', RULES, d.rule({ name: '合成の仮払', text: 'ｶﾘﾊﾞﾗｲ', direction: 'out', categoryId: advanceId }))).status).toBe(201);
    expect((await d.call(EDITOR, 'POST', RULES, d.rule({ name: '合成の仮払の戻り', text: 'ｶﾘﾊﾞﾗｲ ﾓﾄﾞﾘ', direction: 'in', categoryId: advanceId }))).status).toBe(201);
    const [taken, back] = (await d.importInto(
      d.bank,
      statementFrom(moneyBalance(d.ledger, d.bank, '2026-08-09'), [
        ['2026/08/10', 'ﾌﾘｺﾐ ｼｭｳﾄｸﾌﾞﾂ', 3_000],
        ['2026/08/11', 'ﾍﾝｶﾝ ｺﾞｳｾｲ', -3_000],
      ]),
    )) as [StatementLineRow, StatementLineRow];
    for (const line of [taken, back]) {
      const c = await d.candidatesOf(line);
      expect(c.candidates.find((x: { kind: string }) => x.kind === 'rule')).toMatchObject({ categoryId: held });
      expect(c.draft.categoryId).toBe(held);
    }
    expect((await d.call(VIEWER, 'GET', RULES)).json.rules.every((r: { problem: string | null }) => r.problem === null)).toBe(true);
    // Registering with it is #276's write gate's (on main): checked once main is merged in.
  });

  it('compares the words forgiving how the same kana are written, and nothing else', () => {
    const key = statementTextKey('ﾌﾘｺﾐ ﾃｽｳﾘｮｳ');
    expect(key).toBe('フリコミテスウリヨウ');
    expect(ruleMatches('equals', key, 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ')).toBe(true);
    expect(ruleMatches('equals', key, 'ﾌﾘｺﾐﾃｽｳﾘﾖｳ ｶ')).toBe(false);
    expect(ruleMatches('prefix', statementTextKey('ﾌﾘｺﾐ'), 'ﾌﾘｺﾐ ｺﾞｳｾｲ')).toBe(true);
    expect(ruleMatches('contains', statementTextKey('ｻｰｸﾙ'), 'ﾌﾘｺﾐ ｺﾞｳｾｲｻ-ｸﾙ')).toBe(true);
    expect(ruleMatches('contains', statementTextKey('abc'), 'ﾌﾘｺﾐ ABC')).toBe(true);
    expect(ruleMatches('contains', statementTextKey('振込'), 'ﾌﾘｺﾐ')).toBe(false);
  });
});
