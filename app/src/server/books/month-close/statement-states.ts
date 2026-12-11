import type { StatementLineState } from '../../../shared/books-statements.js';
import { lineLinks, type LedgerStore } from '../ledger/index.js';
import type { StatementLineRow, StatementsStore } from '../statements/store.js';

// TEMPORARY stand-in (月の締め, 担当 D, 2026-12-12) for 担当 A's statements/state.ts `lineStatuses` (A-2a, not on this
// branch yet): the state of each statement line, with the same name and arguments, so that when A-2a is in, checks.ts
// imports `lineStatuses` from '../statements/state.js' instead and this file is deleted (nothing else changes; the
// count then follows A's one rule, e.g. a line whose key another account's line ties is 未処理 there). A test
// (tests/contacts/books-d-month-close.test.ts) fails while statements/state.ts exists and this file is still used.
// Until then this is A-1's rule as statements/routes.ts `stateOf` has it (A-1 exports no function for it, and this
// part does not change statements/): a line whose key the book has a live link of is 登録済み, else 対象外 when set
// aside, else 未処理.

export function lineStatuses(ledger: LedgerStore, _statements: StatementsStore, lines: readonly StatementLineRow[]): Map<string, { state: StatementLineState }> {
  const links = lineLinks(
    ledger,
    lines.map((l) => l.lineKey),
  );
  return new Map(lines.map((l) => [l.id, { state: links.has(l.lineKey) ? 'booked' : l.excludedAt ? 'excluded' : 'open' }]));
}
