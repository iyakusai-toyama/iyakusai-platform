import type { LineRef } from '../../../shared/books-ledger.js';
import type { StatementLineState } from '../../../shared/books-statements.js';
import { lineLinks, type LedgerStore, type LineLinkView } from '../ledger/index.js';
import type { StatementLineRow, StatementsStore } from './store.js';

// The state of a statement line (口座：明細から記帳), decided in one place for the lists, the counts, 対象外, taking an
// import back and the writes of A-2. The book's links are read by the line's key (ledger/read.ts lineLinks):
// - 登録済み: the key is tied by this line itself, or by 入金確認's deposit of the same bank line (入金から記帳 or its
//   別に記帳済み mark). It wins over 対象外.
// - a conflict: the key is tied by another account's line (a statement without a balance column repeats a line in
//   two accounts, or a statement went into the wrong account). That money is not in this account's books, so the line
//   stays 未処理 (the month's close counts it); the write gate refuses a second tie of the key, so the writes here
//   refuse it first with their own words. Its ways out: 対象外 (with a note), or taking its import back.
// - 対象外: this part's own mark. 未処理: none of these.

export interface LineStatus {
  state: StatementLineState;
  /** The link that makes the line 登録済み (its own, or 入金確認's deposit of the same bank line). */
  link: LineLinkView | null;
  /** Tied by this line itself: A-2 may untie it, and its import cannot be taken back. */
  own: boolean;
  /** Another line of the same key is tied (another account's, as a rule). */
  conflict: { lineId: string; accountId: string | null } | null;
}

/** The state of each line, by its id. */
export function lineStatuses(ledger: LedgerStore, statements: StatementsStore, lines: readonly StatementLineRow[]): Map<string, LineStatus> {
  const links = lineLinks(
    ledger,
    lines.map((l) => l.lineKey),
  );
  const out = new Map<string, LineStatus>();
  for (const l of lines) {
    const link = links.get(l.lineKey) ?? null;
    const own = link !== null && link.lineKind === 'statement' && link.lineId === l.id;
    const fromDeposit = link !== null && link.lineKind === 'payments_deposit';
    if (link && !own && !fromDeposit) {
      out.set(l.id, { state: l.excludedAt ? 'excluded' : 'open', link: null, own: false, conflict: { lineId: link.lineId, accountId: statements.line(link.lineId)?.accountId ?? null } });
      continue;
    }
    const tied = own || fromDeposit ? link : null;
    out.set(l.id, { state: tied ? 'booked' : l.excludedAt ? 'excluded' : 'open', link: tied, own, conflict: null });
  }
  return out;
}

export function lineStatus(ledger: LedgerStore, statements: StatementsStore, line: StatementLineRow): LineStatus {
  return lineStatuses(ledger, statements, [line]).get(line.id)!;
}

/** A stored line as the book's write gate takes it. */
export function statementLineRef(line: StatementLineRow): LineRef {
  return { kind: 'statement', id: line.id, accountId: line.accountId, date: line.date, direction: line.direction, amountYen: line.amountYen, key: line.lineKey };
}
