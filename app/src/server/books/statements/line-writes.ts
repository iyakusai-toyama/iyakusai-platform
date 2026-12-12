import { accountTitle } from '../../../shared/books.js';
import type { Tx } from '../../../shared/books-ledger.js';
import { DomainError } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { createTx, type LedgerStore, type WriteOptions } from '../ledger/index.js';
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
    if (row.excludedAt) conflict('対象外の行です。登録・照合するときは、先に未処理に戻してください。');
    const status = lineStatus(ledger, statements, row);
    if (status.state === 'booked') {
      conflict(status.link?.lineKind === 'payments_deposit' ? 'この行は、入金確認の「入金から記帳」で帳簿に入っています。二重に記帳しないよう、そちらを確認してください。' : 'この行は、もう帳簿に登録済みです。再読み込みしてください。');
    }
    if (status.conflict) {
      conflict(
        `別の口座（${nameOfAccount(status.conflict.accountId)}）の同じ日・同じ摘要・同じ金額の行が、帳簿に結び付いています（残高の列が無い明細では見分けられません）。取り込む口座を間違えていないか確かめてください。両方の口座に本当にある行なら、この行は帳簿に手で記帳して、対象外にしてメモを残してください。`,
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
export function bookDepositIncome(ledger: LedgerStore, row: StatementLineRow, d: { depositId: string; orgName: string; invoiceNumber: string }, categoryId: string, opts: WriteOptions): Tx {
  return createTx(
    ledger,
    {
      kind: 'income',
      date: row.date,
      accrualDate: row.date,
      amountYen: row.amountYen,
      accountId: row.accountId,
      toAccountId: null,
      categoryId,
      toCategoryId: null,
      counterparty: d.orgName,
      memo: `入金 ${d.orgName}（請求 ${d.invoiceNumber}）`.slice(0, 200),
      department: '',
      source: 'payments',
      sourceRef: d.depositId,
    },
    { ...opts, by: 'payments', line: statementLineRef(row) },
  );
}
