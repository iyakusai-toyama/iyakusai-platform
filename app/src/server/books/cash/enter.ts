import type { CashEntryInput, CashPerson } from '../../../shared/books-cash.js';
import type { Tx } from '../../../shared/books-ledger.js';
import type { BooksRouteContext } from '../context.js';
import { createTx, type LedgerStore } from '../ledger/index.js';
import { newCashEntryId, type CashEntryRow, type CashStore } from './store.js';

// A movement of cash put in the book, for 現金（金庫） (routes.ts) and 控えの取り込み (backup-import/): the transaction of
// the book and its row of the cash book together. Called inside a transaction, after the input, the account and the
// person who watched were checked.

export interface EnterCashOptions {
  clientToken: string | null;
  /** From this amount on the movement waits for the check of the person who watched. */
  checkYen: number;
  actor: string;
  now: string;
  /** 発生日 when it is another day than the cash moved. */
  accrualDate?: string;
  /** More of where it came from, for its history. */
  detail?: Record<string, unknown>;
}

export function enterCash(ledger: LedgerStore, cash: CashStore, input: CashEntryInput, opts: EnterCashOptions): { entry: CashEntryRow; tx: Tx } {
  const id = newCashEntryId();
  const needsCheck = input.amountYen >= opts.checkYen;
  const tx = createTx(
    ledger,
    {
      kind: input.kind,
      date: input.date,
      accrualDate: opts.accrualDate ?? input.date,
      amountYen: input.amountYen,
      accountId: input.accountId,
      toAccountId: input.kind === 'move' ? input.toAccountId : null,
      categoryId: input.kind === 'move' ? null : input.categoryId,
      toCategoryId: null,
      counterparty: input.counterparty,
      memo: input.memo,
      department: input.department,
      source: 'cash',
      sourceRef: id,
    },
    { by: 'cash', actor: opts.actor, now: opts.now },
  );
  const entry = cash.insertEntry({ id, clientToken: opts.clientToken, txId: tx.id, date: tx.date, enteredBy: opts.actor, enteredAt: opts.now, witnessId: input.witnessId, needsCheck, checkYen: opts.checkYen });
  cash.books.addHistory('cash', id, opts.actor, opts.now, 'cash_entered', { amountYen: input.amountYen, needsCheck, ...opts.detail });
  return { entry, tx };
}

/** Who may be named as the person who watched: the members with 会計を見る (they see 現金の立ち会い確認). */
export const cashWitnesses = ({ deps, can }: Pick<BooksRouteContext, 'deps' | 'can'>): CashPerson[] =>
  deps.people
    .list()
    .filter((u) => !u.disabled && deps.discordUserIdOf(u.id) !== null && can(u, 'accounting.view'))
    .map((u) => ({ id: u.id, name: u.displayName }))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
