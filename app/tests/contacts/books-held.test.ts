import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BooksValidationError, type AccountInput } from '../../src/shared/books.js';
import type { ConvAccount, OldJournal } from '../../src/shared/books-conversion.js';
import { isAdvanceAccount, isHeldAccount, isSuspenseAccount, reclassSide, type TxInput } from '../../src/shared/books-ledger.js';
import {
  balanceSheet,
  categoryTotals,
  compareCategoryTotals,
  createTx,
  advanceBalances,
  heldBalances,
  LedgerRefused,
  LedgerStore,
  listTotals,
  moneyBalance,
  openAt,
  openItem,
  planConversion,
  prepaidAt,
  recategorizeTx,
  settleItems,
  surplus,
  voidTx,
  yearCheck,
} from '../../src/server/books/ledger/index.js';
import { conversionPreview, switchToLedger } from '../../src/server/books/ledger/switch.js';
import { BooksRefused, BooksStore, type NewJournal } from '../../src/server/books/store.js';
import { encodeShiftJis } from '../../src/server/books/yayoi.js';
import { entryOf, importPreviewOf, planLedgerImport, recordLedgerImport } from '../../src/server/books/yayoi-ledger/index.js';

// 預り金・仮受金 (2026-12-12): money that came in and is not the committee's income (found money to hand over, a
// payment whose purpose is not known yet) is kept on a 負債 of those names, used as an ordinary transaction's 科目.
// The money moves; the 収支 does not; the balance sheet shows it as 預り; 付け替え turns 仮受金 into a 収入; 弥生 carries
// the same journals both ways. Without such an account every figure is as before. Synthetic data only.

vi.setConfig({ testTimeout: 60_000 });

const NOW = '2026-12-12T10:00:00.000Z';
const W = { actor: 'u_accountant', now: NOW };

let dir: string;
let books: BooksStore;
let ledger: LedgerStore;
let a: Record<'cash' | 'bank' | 'fee' | 'misc' | 'supplies' | 'held' | 'suspense' | 'payable' | 'advance', string>;

const account = (name: string, kind: AccountInput['kind'], money = false, sub = '') =>
  books.createAccount({ name, sub, kind, group: kind === 'income' ? '収入' : kind === 'expense' ? '支出' : kind === 'liability' ? '負債' : '現金・預金', money, label: '', taxClass: '対象外', active: true }, W.actor, NOW).id;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'books-held-'));
  books = new BooksStore(dir);
  a = {
    cash: account('現金', 'asset', true),
    bank: account('普通預金', 'asset', true),
    fee: account('出展料', 'income'),
    misc: account('雑収入', 'income'),
    supplies: account('消耗品費', 'expense'),
    held: account('預り金', 'liability'),
    suspense: account('仮受金', 'liability'),
    payable: account('未払金', 'liability'),
    advance: account('仮払金', 'asset'),
  };
  ledger = LedgerStore.of(books, { beforeSwitch: true });
});

afterEach(() => {
  books.close();
  rmSync(dir, { recursive: true, force: true });
});

const tx = (over: Partial<TxInput> = {}): TxInput => ({
  kind: 'income',
  date: '2026-09-12',
  accrualDate: '2026-09-12',
  amountYen: 2_400,
  accountId: a.cash,
  toAccountId: null,
  categoryId: a.held,
  toCategoryId: null,
  counterparty: '',
  memo: '合成の預り',
  department: '',
  source: 'manual',
  sourceRef: null,
  ...over,
});

const make = (over: Partial<TxInput> = {}) => createTx(ledger, tx(over), { by: over.source ?? 'manual', ...W });

/** The reason a write stopped: a refusal's name, 'validation:<field>' for an input error, 'none' when it went through. */
function stop(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof LedgerRefused) return err.reason;
    if (err instanceof BooksValidationError) return `validation:${err.field}`;
    throw err;
  }
  return 'none';
}

/** Nothing is counted out of place: the year's check holds whatever was written. */
const checked = () => expect(yearCheck(ledger, 2026).unexplainedYen).toBe(0);

describe('which accounts hold money for another', () => {
  it('is a 負債 named 預り金 or 仮受金 (any 補助科目), never a money account or another 負債', () => {
    const acc = (name: string, kind: string, money: number | boolean = 0) => ({ name, kind, money });
    expect(isHeldAccount(acc('預り金', 'liability'))).toBe(true);
    expect(isHeldAccount(acc('仮受金', 'liability'))).toBe(true);
    expect(isHeldAccount({ ...acc('預り金', 'liability'), money: false })).toBe(true);
    expect(isHeldAccount(acc('未払金', 'liability'))).toBe(false);
    expect(isHeldAccount(acc('預り金', 'income'))).toBe(false);
    expect(isHeldAccount(acc('預り金', 'liability', 1))).toBe(false);
    expect(isHeldAccount(null)).toBe(false);
    const withSub = account('預り金', 'liability', false, '拾得物');
    expect(isHeldAccount(books.accounts().find((x) => x.id === withSub))).toBe(true);
    expect(reclassSide(acc('仮受金', 'liability'))).toBe('income');
    expect(reclassSide(acc('消耗品費', 'expense'))).toBe('expense');
  });
});

describe('money held for another', () => {
  it('comes in without income: the money grows, the 収支 does not, the balance sheet holds it as 預り', () => {
    make();
    expect(moneyBalance(ledger, a.cash, '2026-09-12')).toBe(2_400);
    expect(categoryTotals(ledger, 2026)).toEqual([]);
    expect(surplus(ledger, 2026)).toEqual({ incomeYen: 0, expenseYen: 0, surplusYen: 0 });
    const s = balanceSheet(ledger, '2026-10-31');
    expect(s.heldYen).toBe(2_400);
    expect(s.liabilitiesYen).toBe(2_400);
    expect(s.netYen).toBe(0);
    expect(s.byHeld).toEqual([{ accountId: a.held, title: '預り金', balanceYen: 2_400 }]);
    expect(balanceSheet(ledger, '2026-09-11').heldYen).toBe(0);
    expect(openAt(ledger, '2026-10-31')).toEqual([]);
    expect(prepaidAt(ledger, '2026-10-31')).toEqual([]);
    checked();
  });

  it('is handed over with a 支出 of the same 科目: the money and the 預り go down, the 収支 stays at 0', () => {
    make();
    make({ kind: 'expense', date: '2026-11-02', accrualDate: '2026-11-02', memo: '合成の届け出' });
    expect(moneyBalance(ledger, a.cash, '2026-11-02')).toBe(0);
    expect(balanceSheet(ledger, '2026-10-31').heldYen).toBe(2_400);
    expect(balanceSheet(ledger, '2026-11-02').heldYen).toBe(0);
    expect(heldBalances(ledger, '2026-11-02')).toEqual([{ accountId: a.held, title: '預り金', balanceYen: 0 }]);
    expect(surplus(ledger, 2026).surplusYen).toBe(0);
    checked();
  });

  it('takes a converted 収入 put right with 科目を直す: the income leaves the 収支 and is held instead', () => {
    const t = make({ categoryId: a.misc, source: 'migration', sourceRef: 'J-000101' });
    expect(surplus(ledger, 2026).incomeYen).toBe(2_400);
    const fixed = recategorizeTx(ledger, t.id, t.version, { categoryId: a.held }, '拾ったお金は委員会の収入ではない', W);
    expect(fixed.categoryId).toBe(a.held);
    expect(fixed.number).toBe(t.number);
    expect(surplus(ledger, 2026).incomeYen).toBe(0);
    expect(balanceSheet(ledger, '2026-12-31').heldYen).toBe(2_400);
    expect(moneyBalance(ledger, a.cash, '2026-12-31')).toBe(2_400);
    checked();
    // Withdrawn, it holds nothing any more.
    voidTx(ledger, fixed.id, fixed.version, '合成の取り消し', { by: 'manual', ...W });
    expect(balanceSheet(ledger, '2026-12-31').heldYen).toBe(0);
    checked();
  });

  it('turns into a 収入 with a 付け替え from 仮受金 (all of it or a part), and the 収支 grows only then', () => {
    make({ amountYen: 1_800, categoryId: a.suspense, memo: '合成の仮受' });
    expect(surplus(ledger, 2026).surplusYen).toBe(0);
    make({ kind: 'reclass', date: '2026-11-10', accrualDate: '2026-11-10', amountYen: 1_000, accountId: null, categoryId: a.suspense, toCategoryId: a.fee, memo: '出展料と分かった分' });
    expect(categoryTotals(ledger, 2026).map((c) => [c.title, c.actualYen])).toEqual([['出展料', 1_000]]);
    expect(balanceSheet(ledger, '2026-11-10').heldYen).toBe(800);
    // The rest paid back: nothing left held.
    make({ kind: 'expense', date: '2026-11-11', accrualDate: '2026-11-11', amountYen: 800, categoryId: a.suspense, memo: '多かった分の返金' });
    const s = balanceSheet(ledger, '2026-11-30');
    expect(s.heldYen).toBe(0);
    expect(s.netYen).toBe(1_000);
    expect(surplus(ledger, 2026).surplusYen).toBe(1_000);
    checked();
  });

  it('moves between 預り金 and 仮受金, and back from a 収入 onto 預り金, with nothing out of place', () => {
    make({ amountYen: 2_000, categoryId: a.suspense });
    make({ kind: 'reclass', accountId: null, amountYen: 2_000, categoryId: a.suspense, toCategoryId: a.held });
    expect(heldBalances(ledger, '2026-09-12')).toEqual([
      { accountId: a.held, title: '預り金', balanceYen: 2_000 },
      { accountId: a.suspense, title: '仮受金', balanceYen: 0 },
    ]);
    make({ amountYen: 700, categoryId: a.misc });
    make({ kind: 'reclass', accountId: null, amountYen: 700, categoryId: a.misc, toCategoryId: a.held });
    expect(surplus(ledger, 2026).surplusYen).toBe(0);
    expect(balanceSheet(ledger, '2026-09-12').heldYen).toBe(2_700);
    checked();
  });

  it('is left out of a list total of 収入・支出 (as a 移動 is), and counted on its account', () => {
    const held = new Set([a.held]);
    const rows = [make(), make({ categoryId: a.misc, amountYen: 500 }), make({ kind: 'expense', categoryId: a.supplies, amountYen: 200 })];
    expect(listTotals(rows, undefined, held)).toEqual({ inYen: 500, outYen: 200, leftOut: 1 });
    expect(listTotals(rows, a.cash, held)).toEqual({ inYen: 2_900, outYen: 200, leftOut: 0 });
    // Without the set (callers before 2026-12-12), as before.
    expect(listTotals(rows)).toEqual({ inYen: 2_900, outYen: 200, leftOut: 0 });
  });
});

describe('an account of 預り金 that stops being one', () => {
  const input = (over: Partial<AccountInput> = {}): AccountInput => ({ name: '預り金', sub: '', kind: 'liability', group: '負債', money: false, label: '', taxClass: '対象外', active: true, ...over });
  const refusedWhy = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      if (err instanceof BooksRefused) return err.reason;
      throw err;
    }
    return 'none';
  };
  const version = () => books.accounts().find((x) => x.id === a.held)!.version;

  it('is not renamed or made another kind once a transaction holds money on it (a 補助科目 may change)', () => {
    expect(refusedWhy(() => books.updateAccount(a.held, version(), input({ sub: '前の名前' }), W.actor, NOW))).toBe('none');
    expect(refusedWhy(() => books.updateAccount(a.held, version(), input(), W.actor, NOW))).toBe('none');
    make();
    expect(refusedWhy(() => books.updateAccount(a.held, version(), input({ name: '合成負債' }), W.actor, NOW))).toBe('not_editable');
    expect(refusedWhy(() => books.updateAccount(a.held, version(), input({ kind: 'income', group: '収入' }), W.actor, NOW))).toBe('not_editable');
    expect(refusedWhy(() => books.updateAccount(a.held, version(), input({ sub: '拾得物' }), W.actor, NOW))).toBe('none');
    expect(refusedWhy(() => books.updateAccount(a.held, version(), input({ sub: '拾得物', active: false }), W.actor, NOW))).toBe('none');
  });

  it("is caught by the year's check when changed behind the screens: its money does not quietly become 支出", () => {
    make();
    books.db.prepare("UPDATE accounts SET name='合成負債' WHERE id=?").run(a.held);
    // Neither income nor spending: counted nowhere, and the check shows the difference.
    expect(surplus(ledger, 2026).surplusYen).toBe(0);
    expect(balanceSheet(ledger, '2026-12-31').heldYen).toBe(0);
    expect(yearCheck(ledger, 2026).unexplainedYen).toBe(2_400);
  });
});

describe('money handed out to be settled (仮払金)', () => {
  it('is an 資産 named 仮払金, not a money account; it goes on the side of 支出 in a 付け替え', () => {
    const acc = (name: string, kind: string, money: number | boolean = 0) => ({ name, kind, money });
    expect(isAdvanceAccount(acc('仮払金', 'asset'))).toBe(true);
    expect(isAdvanceAccount(acc('仮払金', 'asset', 1))).toBe(false);
    expect(isAdvanceAccount(acc('立替金', 'asset'))).toBe(false);
    expect(isAdvanceAccount(acc('仮払金', 'expense'))).toBe(false);
    expect(isSuspenseAccount(acc('仮払金', 'asset'))).toBe(true);
    expect(isHeldAccount(acc('仮払金', 'asset'))).toBe(false);
    expect(reclassSide(acc('仮払金', 'asset'))).toBe('expense');
  });

  it('is handed out (支出), settled into a 支出 (付け替え) and its change taken back (収入): the 収支 counts only what was spent', () => {
    make({ kind: 'expense', categoryId: a.advance, amountYen: 5_000, memo: '買い出しの前渡し' });
    expect(moneyBalance(ledger, a.cash, '2026-09-12')).toBe(-5_000);
    expect(surplus(ledger, 2026).surplusYen).toBe(0);
    let s = balanceSheet(ledger, '2026-09-12');
    expect(s.advanceYen).toBe(5_000);
    expect(s.assetsYen).toBe(0);
    expect(s.byAdvance).toEqual([{ accountId: a.advance, title: '仮払金', balanceYen: 5_000 }]);
    expect(openAt(ledger, '2026-09-30')).toEqual([]);
    expect(prepaidAt(ledger, '2026-09-30')).toEqual([]);
    checked();
    // The receipts: 3,700 of 消耗品費. The change: 1,300 back into the cash.
    make({ kind: 'reclass', date: '2026-09-15', accrualDate: '2026-09-15', accountId: null, amountYen: 3_700, categoryId: a.advance, toCategoryId: a.supplies, memo: '精算' });
    make({ kind: 'income', date: '2026-09-15', accrualDate: '2026-09-15', categoryId: a.advance, amountYen: 1_300, memo: 'お釣り' });
    s = balanceSheet(ledger, '2026-09-30');
    expect(s.advanceYen).toBe(0);
    expect(moneyBalance(ledger, a.cash, '2026-09-30')).toBe(-3_700);
    expect(categoryTotals(ledger, 2026).map((c) => [c.title, c.actualYen])).toEqual([['消耗品費', 3_700]]);
    expect(surplus(ledger, 2026).surplusYen).toBe(-3_700);
    expect(listTotals(ledger.liveTxs(), undefined, new Set([a.advance, a.held, a.suspense]))).toEqual({ inYen: 0, outYen: 0, leftOut: 3 });
    checked();
  });

  it('is refused a 付け替え to or from a 収入, a 発生日 apart, an item, and a change of its name once used', () => {
    expect(stop(() => make({ kind: 'reclass', accountId: null, categoryId: a.advance, toCategoryId: a.fee }))).toBe('reclass_kinds');
    expect(stop(() => make({ kind: 'reclass', accountId: null, categoryId: a.held, toCategoryId: a.advance }))).toBe('reclass_kinds');
    expect(stop(() => make({ kind: 'expense', categoryId: a.advance, accrualDate: '2026-08-31' }))).toBe('held_accrual');
    expect(stop(() => openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: 'cl_0000000000000009', accrualDate: '2026-10-01', dueDate: null, amountYen: 1_000, categoryId: a.advance, counterparty: '', memo: '', department: '' }, W))).toBe(
      'category_kind',
    );
    make({ kind: 'expense', categoryId: a.advance });
    const v = books.accounts().find((x) => x.id === a.advance)!.version;
    const input: AccountInput = { name: '仮払金', sub: '', kind: 'asset', group: '', money: false, label: '', taxClass: '対象外', active: true };
    let why = 'none';
    try {
      books.updateAccount(a.advance, v, { ...input, name: '合成資産' }, W.actor, NOW);
    } catch (err) {
      if (err instanceof BooksRefused) why = err.reason;
      else throw err;
    }
    expect(why).toBe('not_editable');
    expect(books.updateAccount(a.advance, v, { ...input, sub: '当日の釣り銭' }, W.actor, NOW)?.sub).toBe('当日の釣り銭');
  });

  it('is read from journals (仮払金／現金, 消耗品費／仮払金) and goes to 弥生 the same way', () => {
    const acc = (id: string, name: string, kind: 'asset' | 'expense', money = false) => ({ id, name, sub: '', kind, money });
    const accounts = [acc('ac_00000000000000a1', '現金', 'asset', true), acc('ac_00000000000000a2', '仮払金', 'asset'), acc('ac_00000000000000a3', '消耗品費', 'expense')];
    const [CASH, ADV, SUP] = accounts.map((x) => x.id) as [string, string, string];
    const j = (ref: string, debit: string, credit: string, yen: number) => ({
      ref,
      date: '2026-09-12',
      counterparty: '',
      memo: '合成',
      department: '',
      lines: [
        { side: 'debit' as const, accountId: debit, amountYen: yen, partner: '', department: '' },
        { side: 'credit' as const, accountId: credit, amountYen: yen, partner: '', department: '' },
      ],
    });
    const input = { accounts, journals: [j('J-1', ADV, CASH, 5_000), j('J-2', SUP, ADV, 3_700), j('J-3', CASH, ADV, 1_300)] };
    const plan = planConversion(input);
    expect(plan.mismatches).toEqual([]);
    expect(plan.items).toEqual([]);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.categoryId, t.toCategoryId])).toEqual([
      ['J-1', 'expense', ADV, null],
      ['J-2', 'reclass', ADV, SUP],
      ['J-3', 'income', ADV, null],
    ]);
    expect(compareCategoryTotals(input, plan, 2026)).toEqual([]);
    // To 弥生: 仮払金 → 消耗品費 is 借方 消耗品費／貸方 仮払金.
    const kinds = new Map<string, 'asset' | 'expense'>([[ADV, 'asset'], [SUP, 'expense']]);
    const e = entryOf({ id: 'tx_00000000000000a1', number: 'T-2026-000001', kind: 'reclass', date: '2026-09-15', accrualDate: '2026-09-15', amountYen: 3_700, accountId: null, toAccountId: null, categoryId: ADV, toCategoryId: SUP, counterparty: '', memo: '精算' }, 'whole', null, (id) => kinds.get(id))!;
    expect([e.debitId, e.creditId]).toEqual([SUP, ADV]);
    expect(advanceBalances(ledger, '2026-12-31')).toEqual([]);
  });
});

describe('what is refused', () => {
  it('a 発生日 apart from the day, an item paid onto 預り金, a 付け替え with a 支出, an item of 預り金', () => {
    expect(stop(() => make({ accrualDate: '2026-09-30' }))).toBe('held_accrual');
    expect(stop(() => make({ kind: 'reclass', accountId: null, categoryId: a.suspense, toCategoryId: a.supplies }))).toBe('reclass_kinds');
    expect(stop(() => make({ kind: 'reclass', accountId: null, categoryId: a.supplies, toCategoryId: a.held }))).toBe('reclass_kinds');
    // 未払金 is a list account, not a 科目.
    expect(stop(() => make({ categoryId: a.payable }))).toBe('category_kind');
    expect(stop(() => openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: 'cl_0000000000000001', accrualDate: '2026-10-01', dueDate: null, amountYen: 1_000, categoryId: a.held, counterparty: '', memo: '', department: '' }, W))).toBe(
      'category_kind',
    );
    const it = openItem(ledger, { kind: 'payable', owner: 'claim', ownerRef: 'cl_0000000000000002', accrualDate: '2026-10-01', dueDate: null, amountYen: 1_000, categoryId: a.supplies, counterparty: '', memo: '', department: '' }, W);
    const [paid] = settleItems(ledger, [{ itemId: it.id, expectedVersion: it.version }], { accountId: a.cash, date: '2026-10-05' }, { by: 'claim', ...W });
    expect(stop(() => recategorizeTx(ledger, paid!.id, paid!.version, { categoryId: a.held }, '合成', W))).toBe('held_item');
    // A converted 収入 with a 発生日 apart is not moved onto 預り金 as it is.
    const apart = make({ categoryId: a.misc, accrualDate: '2026-10-01', source: 'migration', sourceRef: 'J-000102' });
    expect(stop(() => recategorizeTx(ledger, apart.id, apart.version, { categoryId: a.held }, '合成', W))).toBe('held_accrual');
  });
});

describe('the conversion of journals (the switch and 弥生 import)', () => {
  const acc = (id: string, name: string, kind: ConvAccount['kind'], money = false): ConvAccount => ({ id, name, sub: '', kind, money });
  const accounts: ConvAccount[] = [
    acc('ac_0000000000000001', '現金', 'asset', true),
    acc('ac_0000000000000002', '預り金', 'liability'),
    acc('ac_0000000000000003', '仮受金', 'liability'),
    acc('ac_0000000000000004', '出展料', 'income'),
    acc('ac_0000000000000005', '雑収入', 'income'),
  ];
  const [CASH, HELD, SUSP, FEE] = accounts.map((x) => x.id);
  const j = (ref: string, date: string, debit: string, credit: string, yen: number): OldJournal => ({
    ref,
    date,
    counterparty: '',
    memo: '合成',
    department: '',
    lines: [
      { side: 'debit', accountId: debit, amountYen: yen, partner: '', department: '' },
      { side: 'credit', accountId: credit, amountYen: yen, partner: '', department: '' },
    ],
  });

  it('reads 現金／預り金 as a 収入 of 預り金, 預り金／現金 as a 支出, 仮受金／出展料 as a 付け替え, and the 収支 agree', () => {
    const input = { accounts, journals: [j('J-1', '2026-09-12', CASH!, HELD!, 2_400), j('J-2', '2026-11-02', HELD!, CASH!, 2_400), j('J-3', '2026-09-12', CASH!, SUSP!, 1_800), j('J-4', '2026-11-10', SUSP!, FEE!, 1_800)] };
    const plan = planConversion(input);
    expect(plan.mismatches).toEqual([]);
    expect(plan.items).toEqual([]);
    expect(plan.txs.map((t) => [t.ref, t.kind, t.accountId, t.categoryId, t.toCategoryId])).toEqual([
      ['J-1', 'income', CASH, HELD, null],
      ['J-3', 'income', CASH, SUSP, null],
      ['J-2', 'expense', CASH, HELD, null],
      ['J-4', 'reclass', null, SUSP, FEE],
    ]);
    expect(compareCategoryTotals(input, plan, 2026)).toEqual([]);
  });

  it('still opens items for 未払金 (a list account), as before', () => {
    const pay = acc('ac_0000000000000006', '未払金', 'liability');
    const exp = acc('ac_0000000000000007', '消耗品費', 'expense');
    const plan = planConversion({ accounts: [...accounts, pay, exp], journals: [j('J-5', '2026-10-01', exp.id, pay.id, 800)] });
    expect(plan.txs).toEqual([]);
    expect(plan.items.map((i) => [i.kind, i.listAccountId, i.categoryId])).toEqual([['payable', pay.id, exp.id]]);
  });
});

describe('弥生', () => {
  it('gets a 付け替え from 仮受金 to a 収入 as 仮受金／収入 (and 収入どうし・支出どうし as before)', () => {
    const kinds = new Map<string, 'income' | 'expense' | 'liability'>([
      ['s', 'liability'],
      ['f', 'income'],
      ['g', 'income'],
      ['x', 'expense'],
      ['y', 'expense'],
    ]);
    const kindOf = (id: string) => kinds.get(id);
    const base = { id: 'tx_0000000000000001', number: 'T-2026-000001', kind: 'reclass' as const, date: '2026-11-10', accrualDate: '2026-11-10', amountYen: 1_000, accountId: null, toAccountId: null, counterparty: '', memo: '合成' };
    const pick = (categoryId: string, toCategoryId: string) => {
      const e = entryOf({ ...base, categoryId, toCategoryId }, 'whole', null, kindOf)!;
      return [e.debitId, e.creditId];
    };
    expect(pick('s', 'f')).toEqual(['s', 'f']);
    expect(pick('f', 's')).toEqual(['f', 's']);
    expect(pick('f', 'g')).toEqual(['f', 'g']);
    expect(pick('x', 'y')).toEqual(['y', 'x']);
    // 収入（預り金）: 借方 口座／貸方 預り金.
    const inEntry = entryOf({ ...base, kind: 'income', accountId: 'c', categoryId: 's', toCategoryId: null }, 'both', null, kindOf)!;
    expect([inEntry.debitId, inEntry.creditId]).toEqual(['c', 's']);
  });

  /** A small old book switched to the single-entry book, then 弥生's file: 現金／預り金, 現金／仮受金, 仮受金／出展料. */
  function switchAndImport(store: BooksStore, ids: { cash: string; supplies: string }) {
    const eq = store.createAccount({ name: '繰越利益', sub: '', kind: 'equity', group: '', money: false, label: '', taxClass: '対象外', active: true }, W.actor, NOW).id;
    store.setOpenings(2026, [{ accountId: ids.cash, amountYen: 10_000 }, { accountId: eq, amountYen: -10_000 }], W.actor, NOW);
    const nj = (date: string, debit: string, credit: string, yen: number): NewJournal => ({
      date,
      fiscalYear: 2026,
      form: 'compound',
      entry: null,
      counterparty: '',
      memo: '合成の仕訳',
      department: '',
      source: 'manual',
      sourceRef: null,
      claimId: null,
      yayoiNo: '',
      yayoiKey: null,
      sticky: 0,
      lines: [
        { side: 'debit', accountId: debit, amountYen: yen, taxClass: '対象外', department: '', partner: '' },
        { side: 'credit', accountId: credit, amountYen: yen, taxClass: '対象外', department: '', partner: '' },
      ],
    });
    store.insertJournal(nj('2026-03-01', ids.supplies, ids.cash, 1_000), null, W.actor, NOW);
    const p = conversionPreview(store);
    expect(p.blockers).toEqual([]);
    switchToLedger(store, { planHash: p.planHash, reason: '試験', actor: W.actor, now: NOW });
    const cell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const row = (no: string, date: string, debit: string, credit: string, yen: number, memo: string) =>
      ['2000', no, '', date, debit, '', '', '対象外', String(yen), '0', credit, '', '', '対象外', String(yen), '0', memo, '', '', '0', '', '', '', '', 'no', '', ''].map(cell).join(',');
    const file = encodeShiftJis(
      [row('11', '2026/09/12', '現金', '預り金', 2_400, '合成の拾得'), row('12', '2026/09/12', '現金', '仮受金', 1_800, '合成の仮受'), row('13', '2026/11/10', '仮受金', '出展料', 1_800, '合成の確定')].map((r) => `${r}\r\n`).join(''),
    );
    const plan = planLedgerImport(store, file);
    expect(importPreviewOf(plan, { dryRun: true, importId: null }).mismatches).toEqual([]);
    recordLedgerImport(store, { data: file, label: 'yayoi.csv', choices: {}, planToken: plan.token }, W.actor, NOW);
    const after = LedgerStore.of(store);
    return { after, made: after.txs("source='yayoi'").map((t) => [t.kind, t.categoryId, t.toCategoryId, t.amountYen]) };
  }

  it('imports 現金／預り金 and 仮受金／収入 after the switch as the same transactions, with nothing to decide', () => {
    const { after, made } = switchAndImport(books, { cash: a.cash, supplies: a.supplies });
    expect(made).toEqual([
      ['income', a.held, null, 2_400],
      ['income', a.suspense, null, 1_800],
      ['reclass', a.suspense, a.fee, 1_800],
    ]);
    expect(balanceSheet(after, '2026-11-30').heldYen).toBe(2_400);
    expect(categoryTotals(after, 2026).find((c) => c.categoryId === a.fee)?.actualYen).toBe(1_800);
    expect(yearCheck(after, 2026).unexplainedYen).toBe(0);
  });

  it('makes 預り金・仮受金 itself when 弥生 names them and the book has none (the second way they come in)', () => {
    const other = mkdtempSync(path.join(tmpdir(), 'books-held-import-'));
    const store = new BooksStore(other);
    try {
      const mk = (name: string, kind: AccountInput['kind'], money = false) =>
        store.createAccount({ name, sub: '', kind, group: '', money, label: '', taxClass: '対象外', active: true }, W.actor, NOW).id;
      const ids = { cash: mk('現金', 'asset', true), supplies: mk('消耗品費', 'expense') };
      mk('出展料', 'income');
      expect(store.accounts().some((x) => isHeldAccount(x))).toBe(false);
      const { after, made } = switchAndImport(store, ids);
      const held = store.accounts().filter((x) => isHeldAccount(x));
      expect(held.map((x) => [x.name, x.kind]).sort()).toEqual([
        ['仮受金', 'liability'],
        ['預り金', 'liability'],
      ]);
      expect(made.map((m) => m[0])).toEqual(['income', 'income', 'reclass']);
      expect(balanceSheet(after, '2026-11-30').heldYen).toBe(2_400);
      expect(yearCheck(after, 2026).unexplainedYen).toBe(0);
    } finally {
      store.close();
      rmSync(other, { recursive: true, force: true });
    }
  });
});
