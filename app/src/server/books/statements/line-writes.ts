import { accountTitle } from '../../../shared/books.js';
import type { LineRef, Tx, TxInput } from '../../../shared/books-ledger.js';
import { STATEMENT_FEE_ACCOUNT_NAME } from '../../../shared/books-statements.js';
import { DomainError } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { createTx, linkLine, type LedgerStore, type WriteOptions } from '../ledger/index.js';
import { lineStatus, statementLineRef } from './state.js';
import type { StatementLineRow, StatementsStore } from './store.js';

// What every write of a statement line shares (A-2a's book-routes.ts and A-2b's settle-routes.ts): the line it may tie,
// refused with its own words before the book's write gate; and the 収入 入金から記帳 makes for a deposit of 入金確認,
// made here on the line's account and tied to the line.

export const conflict = (message: string): never => {
  throw new DomainError('conflict', message);
};

/** A line the writes may tie: it exists, the screen read its version, and it is 未処理 without a conflict. */
export function openLineOf(ctx: BooksRouteContext, statements: StatementsStore) {
  const nameOfAccount = (id: string | null) => {
    const a = id ? ctx.store.account(id) : null;
    return a ? accountTitle(a) : '（不明な口座）';
  };
  return (ledger: LedgerStore, lineId: string, expectedVersion: number): StatementLineRow => {
    const row = statements.line(lineId);
    if (!row || row.removedAt) return conflict('この明細の行が見つかりません（取り込みが取り消されたなど）。再読み込みしてください。');
    if (row.version !== expectedVersion) conflict('ほかの人が先に明細の行を変更しました。再読み込みしてから、もう一度操作してください。');
    if (row.excludedAt) conflict('帳簿に入れない行です。登録するときや帳簿の記録と結び付けるときは、先に未処理に戻してください。');
    const status = lineStatus(ledger, statements, row);
    if (status.state === 'booked') {
      conflict(status.link?.lineKind === 'payments_deposit' ? 'この行は、入金確認の「入金から記帳」で帳簿に入っています。二重に記帳しないよう、そちらを確認してください。' : 'この行は、もう帳簿に登録済みです。再読み込みしてください。');
    }
    if (status.conflict) {
      conflict(
        `別の口座（${nameOfAccount(status.conflict.accountId)}）の同じ日・同じ摘要・同じ金額の行が、帳簿に結び付いています（残高の列が無い明細では見分けられません）。取り込む口座を間違えていないか確かめてください。両方の口座に本当にある行なら、この行は帳簿に手で記帳して、「帳簿に入れない」にしてメモを残してください。`,
      );
    }
    return row;
  };
}

/**
 * The 収入 入金から記帳 makes for a deposit of 入金確認 confirmed against an invoice (deposit-routes.ts: source 'payments',
 * the deposit's id, the organization as 相手先, 「入金 団体名（請求 番号）」 as 摘要, no 部局), on this line's account and
 * tied to this line in the same write. Runs inside the caller's BooksStore.tx.
 */
export function bookDepositIncome(ledger: LedgerStore, row: StatementLineRow, d: DepositOfInvoice, categoryId: string, opts: WriteOptions): Tx {
  return createTx(ledger, depositIncomeInput(row, d, categoryId, row.amountYen), { ...opts, by: 'payments', line: statementLineRef(row) });
}

/** A deposit of 入金確認 as the books' writes name it: its id, the organization, the invoice's number. */
export interface DepositOfInvoice {
  depositId: string;
  orgName: string;
  invoiceNumber: string;
}

/** The 収入 of a deposit (入金から記帳's: source 'payments', the deposit's id), on a day and a money account. */
export const depositIncomeInput = (on: { date: string; accountId: string }, d: DepositOfInvoice, categoryId: string, amountYen: number): TxInput => ({
  kind: 'income',
  date: on.date,
  accrualDate: on.date,
  amountYen,
  accountId: on.accountId,
  toAccountId: null,
  categoryId,
  toCategoryId: null,
  counterparty: d.orgName,
  memo: `入金 ${d.orgName}（請求 ${d.invoiceNumber}）`.slice(0, 200),
  department: '',
  source: 'payments',
  sourceRef: d.depositId,
});

/** The source of the 支払手数料 booked with a deposit (N11): the deposit's id and #2, as the switch numbers a deposit's parts. */
export const feeSourceRef = (depositId: string) => `${depositId}#2`;

/**
 * A deposit the payer took the bank's fee off (N11, 2026-12-20: 請求 5,000円, 入金 4,560円): its 収入 of the amount the
 * invoice still asked (5,000円) and a 支払手数料 of the difference (440円), both on the line's day and account, tied to
 * the line together (the money in less the money out is the line's: ledger/write.ts LinkHow net). Both have the source
 * 'payments' and the deposit's id (the fee with #2), so the ways back withdraw both: 結び付けを解除 (book-routes.ts),
 * 入金から記帳's 取り消す (the id and its #…), and 請求管理's 確定を解除 (invoice-cash-routes.ts). Runs inside the
 * caller's BooksStore.tx.
 */
export function bookDepositWithFee(ledger: LedgerStore, row: StatementLineRow, d: DepositOfInvoice, categoryId: string, fee: { categoryId: string; amountYen: number }, opts: WriteOptions): { income: Tx; fee: Tx } {
  return bookDepositPair(ledger, row, statementLineRef(row), d, categoryId, fee, opts);
}

/**
 * The pair of bookDepositWithFee on any line: `on` is the day and money account of both transactions and the money
 * that came in (the line's amount), `line` the line they are tied to — a bank statement's line, or 入金確認's deposit
 * as a line (入金から記帳, deposit-routes.ts: its account is null, and a 収入 counts as money in and a 支出 as money out
 * of it). Not createTx's `line` (one transaction): the two are made, then tied together with `net`.
 */
export function bookDepositPair(
  ledger: LedgerStore,
  on: { date: string; accountId: string; amountYen: number },
  line: LineRef,
  d: DepositOfInvoice,
  categoryId: string,
  fee: { categoryId: string; amountYen: number },
  opts: WriteOptions,
): { income: Tx; fee: Tx } {
  const w = { ...opts, by: 'payments' as const };
  const income = createTx(ledger, depositIncomeInput(on, d, categoryId, on.amountYen + fee.amountYen), w);
  const feeTx = createTx(
    ledger,
    {
      kind: 'expense',
      date: on.date,
      accrualDate: on.date,
      amountYen: fee.amountYen,
      accountId: on.accountId,
      toAccountId: null,
      categoryId: fee.categoryId,
      toCategoryId: null,
      counterparty: d.orgName,
      memo: `振込手数料（${d.orgName} の入金から差し引き・請求 ${d.invoiceNumber}）`.slice(0, 200),
      department: '',
      source: 'payments',
      sourceRef: feeSourceRef(d.depositId),
    },
    w,
  );
  linkLine(ledger, line, [income.id, feeTx.id], '', opts, { net: true });
  return { income: ledger.tx(income.id)!, fee: ledger.tx(feeTx.id)! };
}

/** The 支払手数料 a fee is booked to (STATEMENT_FEE_ACCOUNT_NAME, active), or null. */
export function feeAccountOf(ctx: BooksRouteContext): string | null {
  const fits = ctx.store.accounts().filter((a) => a.name === STATEMENT_FEE_ACCOUNT_NAME && a.active === 1 && a.money !== 1 && a.kind === 'expense');
  return (fits.find((a) => a.sub === '') ?? fits[0])?.id ?? null;
}
