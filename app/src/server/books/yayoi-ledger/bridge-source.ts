import type { Item, Tx } from '../../../shared/books-ledger.js';
import type { BridgeSource } from '../ledger/double-entry.js';
import type { BooksStore } from '../store.js';
import { bridgeChoice, resolveBridges } from './bridges.js';
import { bridgeRoleOf } from './halves.js';
import { importedListAccounts } from './keys.js';
import { LegacyJournals, type LegacyItemOrigin } from './legacy.js';

// The account between a 発生 and its 決済, for 仕訳帳・総勘定元帳 (ledger/double-entry.ts, 2026-12-12): chosen as the
// export to 弥生 chooses it (export.ts), so the committee's own journals and 弥生's name the same account for the same
// transaction. Reads only.

/** The list account an item sat on as 弥生 has it: from the old books (legacy.ts), or from 弥生's accrual on an import. */
export function listAccountIdOf(item: Pick<Item, 'owner' | 'ownerRef'> | null, origin: LegacyItemOrigin | null, importedLists: ReadonlyMap<string, string>): string | null {
  const imported = item?.owner === 'yayoi' ? (importedLists.get(item.ownerRef) ?? null) : null;
  return origin?.listAccountId ?? imported;
}

/** The bridge accounts of the books as they are set now, read once for a list. */
export function bridgeSource(books: BooksStore): BridgeSource {
  const accounts = new Map(books.accounts().map((a) => [a.id, a]));
  const bridges = resolveBridges(books, [...accounts.values()]);
  const legacy = LegacyJournals.read(books);
  const imported = importedListAccounts(books);
  const listOf = (item: Item | null) => listAccountIdOf(item, item ? legacy.ofItem(item) : null, imported);
  return {
    ofTx: (tx: Tx, item: Item | null) => bridgeChoice(bridgeRoleOf(tx, item), listOf(item), accounts, bridges),
    // An item's own row: the kind of the item decides (bridgeRoleOf reads the days only when there is no item).
    ofItem: (item: Item) => bridgeChoice(bridgeRoleOf({ kind: item.kind === 'receivable' ? 'income' : 'expense', date: item.accrualDate, accrualDate: item.accrualDate }, item), listOf(item), accounts, bridges),
  };
}
