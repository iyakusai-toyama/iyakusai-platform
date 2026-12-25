import { ITEM_KIND_LABELS, type Item, type Tx } from '../../../shared/books-ledger.js';
import type { PaymentsStore } from '../../payments/store.js';
import type { LedgerStore } from '../ledger/index.js';
import { SettleNumbers } from '../master/backup.js';
import { itemNumbers } from '../master/figures.js';
import type { BooksStore } from '../store.js';

// What 「消し込む番号」 stands for (控えの取り込み, 2026-12-26). The sheet offers what waited when the app last wrote it;
// by the time a row is taken in, it may have been settled on a screen, or a payment planned may be past its day. So a
// number is looked up in the whole book, not only among what waits now. A number that two things have in common is
// theirs both: which one was meant cannot be told.

export interface InvoiceTarget {
  id: string;
  number: string;
  orgName: string;
  waiting: boolean;
}

export type Target = { item: Item } | { tx: Tx } | { invoice: InvoiceTarget };

/** As XMATCH compares them: capitals and small letters are the same. */
const key = (number: string) => number.toLowerCase();

export function targetIndex(store: BooksStore, ledger: LedgerStore, payments: PaymentsStore | null, fiscalYear: number): (number: string) => Target[] {
  const index = new Map<string, Target[]>();
  const add = (forms: readonly string[], t: Target) => {
    for (const form of forms) index.set(key(form), [...(index.get(key(form)) ?? []), t]);
  };
  const numberOf = itemNumbers(store);
  for (const item of ledger.items()) if (item.kind === 'receivable' || item.kind === 'payable') add(SettleNumbers.forms(numberOf(item), item.id, ITEM_KIND_LABELS[item.kind]), { item });
  for (const tx of ledger.liveTxs()) if (!tx.itemId && (tx.kind === 'income' || tx.kind === 'expense')) add(SettleNumbers.forms(tx.number, tx.id, ''), { tx });
  if (payments) {
    const open = payments.openInvoices();
    const waiting = new Set(open.map((i) => i.id));
    // The years around the file's: an invoice of the year before may wait for its money, or have come in since.
    const all = new Map([...[fiscalYear - 1, fiscalYear, fiscalYear + 1].flatMap((y) => payments.invoicesOfYear(y)), ...open].map((i) => [i.id, i]));
    for (const i of all.values()) add(SettleNumbers.forms(i.number, i.id, '請求'), { invoice: { id: i.id, number: i.number, orgName: i.org_name, waiting: waiting.has(i.id) } });
  }
  return (number) => index.get(key(number)) ?? [];
}
