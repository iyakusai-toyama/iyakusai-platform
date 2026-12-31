// The single-entry book (単式の帳簿, 2026-12-03, the chair's decision): one row a money movement (収入・支出・移動) or a
// move of an amount between two accounts of the same kind (付け替え), with the day the money moved (日付) and the day
// the income or the spending arose (発生日, which decides the fiscal year). What is owed (未収・未払) is kept as items
// of a list, outside the money; a payment or a deposit turns an item into a transaction, so nothing is counted twice.
// The rules shared by the server and the screens. Synthetic data only in tests; no personal data in this file.
// The design: _目録/設計/会計機能の拡張_20261203/書き込み口の形_v1.md (the committee's drive).

import { ACCOUNT_ID, BOOKS_LIMITS, BooksValidationError, isCalendarDate, oneLine } from './books.js';

export const LEDGER_LIMITS = {
  /** The reason of a change (訂正の理由). */
  reason: 2000,
  sourceRef: 80,
  ownerRef: 80,
  /** Items paid or received together in one action: as many as fit in a request's body (64 KB). */
  settleMax: 1000,
  lineId: 80,
  lineKey: 400,
  note: 2000,
  /** Days of one daily balance list. */
  dailyDays: 732,
} as const;

export const TX_ID = /^tx_[0-9a-f]{16}$/;
export const ITEM_ID = /^it_[0-9a-f]{16}$/;

/** 収入 (money comes into an account), 支出 (money leaves one), 移動 (from one account to another), 付け替え (an amount
 * moves from one account of income or spending to another of the same kind; no money moves). */
export const TX_KINDS = ['income', 'expense', 'move', 'reclass'] as const;
export type TxKind = (typeof TX_KINDS)[number];
export const TX_KIND_LABELS: Record<TxKind, string> = { income: '収入', expense: '支出', move: '移動', reclass: '付け替え' };

/** Where a transaction came from; the feature that made it is the one that changes it (the 科目 aside). */
export const TX_SOURCES = ['manual', 'statement', 'payments', 'claim', 'cash', 'purchase', 'migration', 'yayoi'] as const;
export type TxSource = (typeof TX_SOURCES)[number];
export const TX_SOURCE_LABELS: Record<TxSource, string> = {
  manual: '手入力',
  statement: '明細',
  payments: '入金確認',
  claim: '立替精算',
  cash: '現金',
  purchase: '購入申請',
  migration: '移行',
  yayoi: '弥生から',
};

/**
 * 預り金・仮受金 (2026-12-12): money that came in and is not the committee's income yet — found money to hand over, a
 * payment whose purpose is not known yet. A 負債 named so (any 補助科目), not a money account, serves as the 科目 of an
 * ordinary 収入 (it came in) or 支出 (it was handed over or paid back): the money moves, the 収支 does not, and the
 * balance sheet shows what is held as a 負債. A 付け替え moves an amount between it and a 収入 (仮受金 found to be a fee)
 * or between two of them; never to or from a 支出. Named 科目 rather than list items, so 弥生 carries the same journal
 * (預り金・仮受金 are 弥生's own names) and a converted transaction is put right with 科目を直す. app/docs/books-held.md.
 */
export const HELD_ACCOUNT_NAMES = ['預り金', '仮受金'] as const;

/** An account that holds money for another (預り金・仮受金): a 負債 of one of those names, not a money account. */
export const isHeldAccount = (a: { name: string; kind: string; money: number | boolean } | null | undefined): boolean =>
  !!a && a.kind === 'liability' && a.money !== 1 && a.money !== true && (HELD_ACCOUNT_NAMES as readonly string[]).includes(a.name);

/**
 * 仮払金 (2026-12-12): money handed out before it is spent (shopping to be done, change for the day) and settled later
 * with the receipts and what is left — the mirror of 預り金 on the asset side. An 資産 of that name (any 補助科目), not
 * a money account, serves as the 科目 of a 支出 (handed out) or a 収入 (what was left came back); a 付け替え from it to
 * a 支出 settles what was spent (never to or from a 収入). No 収支 until settled; the balance sheet shows it as 仮払.
 */
export const ADVANCE_ACCOUNT_NAMES = ['仮払金'] as const;

/** An account of money handed out to be settled (仮払金): an 資産 of that name, not a money account. */
export const isAdvanceAccount = (a: { name: string; kind: string; money: number | boolean } | null | undefined): boolean =>
  !!a && a.kind === 'asset' && a.money !== 1 && a.money !== true && (ADVANCE_ACCOUNT_NAMES as readonly string[]).includes(a.name);

/** A transaction's 科目 that carries no 収支 (預り金・仮受金・仮払金). */
export const isSuspenseAccount = (a: { name: string; kind: string; money: number | boolean } | null | undefined): boolean => isHeldAccount(a) || isAdvanceAccount(a);

/** The side an amount grows on, for a 付け替え: 預り金・仮受金 grow as a 収入 does (credit), 仮払金 as a 支出 (debit). */
export const reclassSide = (a: { name: string; kind: string; money: number | boolean }): string => (isHeldAccount(a) ? 'income' : isAdvanceAccount(a) ? 'expense' : a.kind);

/** 未収・未払・仮払・預り. Only the first two can be made for now (仮払 and 預り as items wait for their rules: 要件 §6 の 4; 預り金 as a 科目: isHeldAccount). */
export const ITEM_KINDS = ['receivable', 'payable', 'advance', 'held'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const OPEN_ITEM_KINDS = ['receivable', 'payable'] as const;
export type OpenItemKind = (typeof OPEN_ITEM_KINDS)[number];
export const ITEM_KIND_LABELS: Record<ItemKind, string> = { receivable: '未収', payable: '未払', advance: '仮払', held: '預り' };

/** The feature that keeps an item (its list). */
export const ITEM_OWNERS = ['payments', 'claim', 'bill', 'cash', 'purchase', 'migration', 'yayoi'] as const;
export type ItemOwner = (typeof ITEM_OWNERS)[number];

/** T-2026-000123: the fiscal year of 発生日 and the number within that year. */
export const txNumber = (fiscalYear: number, seq: number) => `T-${fiscalYear}-${String(seq).padStart(6, '0')}`;

export interface TxInput {
  kind: TxKind;
  /** The day the money moved (付け替え: the day it takes effect). */
  date: string;
  /** The day the income or the spending arose; the fiscal year and the number go by it. 移動・付け替え: the same as date. */
  accrualDate: string;
  amountYen: number;
  /** 収入・支出: the money account; 移動: the one the money left. */
  accountId: string | null;
  /** 移動: the one the money went to. */
  toAccountId: string | null;
  /** 収入・支出: the account of income or spending; 付け替え: the one the amount leaves. */
  categoryId: string | null;
  /** 付け替え: the one the amount goes to (the same kind). */
  toCategoryId: string | null;
  counterparty: string;
  memo: string;
  department: string;
  source: TxSource;
  /** The record it came from (cl_…, dp_…, a statement line, J-000123#2 for a converted journal). */
  sourceRef: string | null;
}

export interface Tx extends TxInput {
  id: string;
  number: string;
  fiscalYear: number;
  seq: number;
  /** The order it was put in (all years): the order of a day's rows. */
  ord: number;
  clientToken: string | null;
  /** The item (未収・未払) this transaction paid or received, if any. */
  itemId: string | null;
  voided: boolean;
  voidReason: string;
  voidedAt: string | null;
  voidedBy: string | null;
  version: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

export interface ItemInput {
  kind: OpenItemKind;
  owner: ItemOwner;
  /** The owner's record (one live item per owner and record). */
  ownerRef: string;
  accrualDate: string;
  dueDate: string | null;
  amountYen: number;
  /** An account of income or spending. */
  categoryId: string;
  counterparty: string;
  memo: string;
  department: string;
}

export interface Item extends ItemInput {
  id: string;
  fiscalYear: number;
  /** The live transactions that paid or received it, together. */
  settledYen: number;
  /** amountYen − settledYen. */
  openYen: number;
  state: 'open' | 'settled' | 'voided';
  voided: boolean;
  voidReason: string;
  version: number;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

/** One line of a bank statement, as the feature that read it knows it. */
export interface LineRef {
  /** statement: a line of C's statements; payments_deposit: a deposit of the payments screen. */
  kind: 'statement' | 'payments_deposit';
  id: string;
  /** The money account, when known (the payments' deposits do not say). */
  accountId: string | null;
  date: string;
  direction: 'in' | 'out';
  amountYen: number;
  /** lineKey(…): the same bank line read twice has the same key. */
  key: string;
}

// ---- input checks (the format; the server checks the accounts) ------------------------------------------

const fail = (field: string | null, message: string): never => {
  throw new BooksValidationError(field, message);
};

function day(value: unknown, field: string, label: string): string {
  if (typeof value !== 'string' || !isCalendarDate(value)) return fail(field, `${label}は 2026-11-30 の形（年-月-日）で入力してください。`);
  return value;
}

function yen(value: unknown, field: string, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > BOOKS_LIMITS.amountMax) {
    return fail(field, `${label}は 1 から ${BOOKS_LIMITS.amountMax.toLocaleString('en-US')} 円までの整数で入力してください。`);
  }
  return value;
}

function accountRef(value: unknown, field: string, message: string): string {
  if (typeof value !== 'string' || !ACCOUNT_ID.test(value)) return fail(field, message);
  return value;
}

const none = (value: unknown) => value === null || value === undefined || value === '';

function ref(value: unknown, max: number, label: string, field: string): string | null {
  if (none(value)) return null;
  if (typeof value !== 'string' || value.length > max || !/^[\x21-\x7e]+$/.test(value)) return fail(field, `${label}の形式が正しくありません。`);
  return value;
}

function oneOf<T extends string>(value: unknown, list: readonly T[], field: string, message: string): T {
  if (typeof value !== 'string' || !(list as readonly string[]).includes(value)) return fail(field, message);
  return value as T;
}

/** A transaction's input: the fields each kind takes and nothing else (a field of another kind is refused). */
export function validateTxInput(input: unknown): TxInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '取引の形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const kind = oneOf(o.kind, TX_KINDS, 'kind', '収入・支出・移動・付け替えのどれかを選んでください。');
  const date = day(o.date, 'date', '日付');
  const accrualDate = none(o.accrualDate) ? date : day(o.accrualDate, 'accrualDate', '発生日');
  const out: TxInput = {
    kind,
    date,
    accrualDate,
    amountYen: yen(o.amountYen, 'amountYen', '金額'),
    accountId: null,
    toAccountId: null,
    categoryId: null,
    toCategoryId: null,
    counterparty: oneLine(o.counterparty, BOOKS_LIMITS.counterparty, '相手先', 'counterparty'),
    memo: oneLine(o.memo, BOOKS_LIMITS.memo, '摘要', 'memo'),
    department: oneLine(o.department, BOOKS_LIMITS.department, '部局', 'department'),
    source: oneOf(o.source, TX_SOURCES, 'source', '取引の出どころが正しくありません。'),
    sourceRef: ref(o.sourceRef, LEDGER_LIMITS.sourceRef, '元の番号', 'sourceRef'),
  };
  const absent = (field: 'accountId' | 'toAccountId' | 'categoryId' | 'toCategoryId', label: string) => {
    if (!none(o[field])) fail(field, `${TX_KIND_LABELS[kind]}には${label}を入力しません。`);
  };
  if (kind === 'income' || kind === 'expense') {
    out.accountId = accountRef(o.accountId, 'accountId', kind === 'income' ? '入った口座を選んでください。' : '払った口座を選んでください。');
    out.categoryId = accountRef(o.categoryId, 'categoryId', '科目を選んでください。');
    absent('toAccountId', '先の口座');
    absent('toCategoryId', '先の科目');
  } else if (kind === 'move') {
    out.accountId = accountRef(o.accountId, 'accountId', '移す元の口座を選んでください。');
    out.toAccountId = accountRef(o.toAccountId, 'toAccountId', '移す先の口座を選んでください。');
    if (out.accountId === out.toAccountId) fail('toAccountId', '移す元と先に同じ口座は選べません。');
    absent('categoryId', '科目');
    absent('toCategoryId', '先の科目');
  } else {
    out.categoryId = accountRef(o.categoryId, 'categoryId', '付け替える元の科目を選んでください。');
    out.toCategoryId = accountRef(o.toCategoryId, 'toCategoryId', '付け替える先の科目を選んでください。');
    if (out.categoryId === out.toCategoryId) fail('toCategoryId', '付け替える元と先に同じ科目は選べません。');
    absent('accountId', '口座');
    absent('toAccountId', '先の口座');
  }
  if ((kind === 'move' || kind === 'reclass') && accrualDate !== date) fail('accrualDate', `${TX_KIND_LABELS[kind]}の発生日は日付と同じです。`);
  return out;
}

export function validateItemInput(input: unknown): ItemInput {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '一覧の項目の形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const kind = oneOf(o.kind, ITEM_KINDS, 'kind', '未収・未払のどちらかを選んでください。');
  if (kind !== 'receivable' && kind !== 'payable') return fail('kind', `${ITEM_KIND_LABELS[kind]}はまだ登録できません。`);
  const ownerRef = ref(o.ownerRef, LEDGER_LIMITS.ownerRef, '持ち主の番号', 'ownerRef');
  if (ownerRef === null) return fail('ownerRef', '持ち主の番号を入力してください。');
  return {
    kind,
    owner: oneOf(o.owner, ITEM_OWNERS, 'owner', '一覧の持ち主が正しくありません。'),
    ownerRef,
    accrualDate: day(o.accrualDate, 'accrualDate', '発生日'),
    dueDate: none(o.dueDate) ? null : day(o.dueDate, 'dueDate', '期日'),
    amountYen: yen(o.amountYen, 'amountYen', '金額'),
    categoryId: accountRef(o.categoryId, 'categoryId', '科目を選んでください。'),
    counterparty: oneLine(o.counterparty, BOOKS_LIMITS.counterparty, '相手先', 'counterparty'),
    memo: oneLine(o.memo, BOOKS_LIMITS.memo, '摘要', 'memo'),
    department: oneLine(o.department, BOOKS_LIMITS.department, '部局', 'department'),
  };
}

/** The reason of a change, when one was written: what it was before, who and when are kept without it. */
export function optionalReason(value: unknown): string {
  return oneLine(value, LEDGER_LIMITS.reason, '理由', 'reason');
}

/** The reason of a withdrawal (取り消し): required, as nothing else of the record says why it no longer counts. */
export function validateReason(value: unknown): string {
  const reason = optionalReason(value);
  if (!reason) return fail('reason', '取り消す理由を書いてください。');
  return reason;
}

export function validateLineRef(input: unknown): LineRef {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail(null, '明細の行の形式が正しくありません。');
  const o = input as Record<string, unknown>;
  const id = ref(o.id, LEDGER_LIMITS.lineId, '明細の行', 'line');
  if (id === null) return fail('line', '明細の行を選んでください。');
  if (typeof o.key !== 'string' || o.key.length === 0 || o.key.length > LEDGER_LIMITS.lineKey) return fail('line', '明細の行の鍵が正しくありません。');
  return {
    kind: oneOf(o.kind, ['statement', 'payments_deposit'] as const, 'line', '明細の行の種類が正しくありません。'),
    id,
    accountId: none(o.accountId) ? null : accountRef(o.accountId, 'line', '明細の口座が正しくありません。'),
    date: day(o.date, 'line', '明細の日付'),
    direction: oneOf(o.direction, ['in', 'out'] as const, 'line', '明細の入金・出金が正しくありません。'),
    amountYen: yen(o.amountYen, 'line', '明細の金額'),
    key: o.key,
  };
}
