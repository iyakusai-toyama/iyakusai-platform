// 仕訳帳・総勘定元帳 of the single-entry book (版 '2', 2026-12-12): the book's transactions and what is left of its
// 未収・未払, put together as debit and credit so that the committee can hand in the books an audit asks for. Nothing
// is kept: every answer is made from the book as it is now, in the way the export to 弥生 makes its journals (a 収入・
// 支出 whose 日付 and 発生日 differ is two journals through 未払金・未収入金・前払金・前受金・立替金). The server makes the
// journals (ledger/double-entry.ts) and checks them against what ledger/read.ts counts; the screens only show them.
// Behind the switch 'double-entry' (off by default). The design: app/docs/books-double-entry.md.
// Synthetic data only in tests; no personal data in this file.

import type { AccountKind } from './books.js';

export const DOUBLE_ENTRY_FEATURE = 'double-entry';

/**
 * One journal of two lines: 'both' (a 収入・支出 whose money moved on the day it arose), 'accrual' and 'payment' (its
 * two halves when the days differ), 'whole' (a 移動 or a 付け替え), 'open' (what is left of an item of 未収・未払: it
 * arose and no money moved yet).
 */
export const JOURNAL_PIECES = ['both', 'accrual', 'payment', 'whole', 'open'] as const;
export type JournalPiece = (typeof JOURNAL_PIECES)[number];

/** A side of a journal as the screens name it. */
export interface JournalAccount {
  /** The account's id; `bridge:<role>` when the books have no account for 未払金・未収入金… (shown by that name). */
  key: string;
  /** 科目名 and 補助科目, apart (the CSV has a column each). */
  name: string;
  sub: string;
  /** As the screens show the account. */
  title: string;
}

export interface JournalLine {
  /** The row's key within one answer. */
  key: string;
  /** The day of the journal: 発生日 for the 発生 half and for what is left of an item, 日付 otherwise. */
  date: string;
  /** T-2026-000123; empty for what is left of an item (it has no transaction yet). */
  number: string;
  piece: JournalPiece;
  /** 発生・決済・未収・未払; empty for a journal that is the whole of its transaction. */
  pieceLabel: string;
  debit: JournalAccount;
  credit: JournalAccount;
  amountYen: number;
  counterparty: string;
  memo: string;
  department: string;
  /** Where it came from (手入力・明細・立替精算…); for an item, who keeps it. */
  sourceLabel: string;
  /** The transaction (null for an item). */
  txId: string | null;
}

/** What both answers say about the period. */
export interface DoubleEntryPeriod {
  fiscalYear: number;
  /** The fiscal year's first and last day: the period is inside them. */
  yearFrom: string;
  yearTo: string;
  from: string;
  to: string;
}

/** GET /api/books/ledger/journal */
export interface LedgerJournal extends DoubleEntryPeriod {
  rows: JournalLine[];
  /** The sum of the rows: the debit side and the credit side are both this. */
  totalYen: number;
}

/** A row of an account's ledger. */
export interface GeneralLedgerRow {
  key: string;
  date: string;
  number: string;
  pieceLabel: string;
  /** The account on the other side (相手科目). */
  counter: string;
  counterparty: string;
  memo: string;
  department: string;
  /** The amount on this account's debit side, or 0. */
  debitYen: number;
  creditYen: number;
  /** The balance after the row, on the side the account grows on (below zero: on the other side). */
  balanceYen: number;
}

/** money: a money account; list: 未収・未払・前払・前受 and the like; category: a 科目 of income or spending. */
export type GeneralLedgerRole = 'money' | 'list' | 'category';

export interface GeneralLedgerAccount extends JournalAccount {
  kind: AccountKind;
  kindLabel: string;
  role: GeneralLedgerRole;
  /** The side the account grows on: the balances are on this side. */
  side: 'debit' | 'credit';
  /**
   * The balance before the period: a money account's at the end of the day before (with its 期首 when it starts inside
   * the period), a list account's from everything before, a 科目's from the fiscal year's first day (0 on that day).
   */
  openingYen: number;
  /** The period's debit and credit sums. */
  debitYen: number;
  creditYen: number;
  /** At the end of the period. */
  closingYen: number;
  rows: GeneralLedgerRow[];
}

/** A figure of these ledgers that is not what the book counts (none expected: shown in red when there is one). */
export interface DoubleEntryDifference {
  /** The account, or 未収・未払・前払・前受 together. */
  title: string;
  /** At the end of the period, from these journals. */
  hereYen: number;
  /** The same as 残高と予算・貸借対照表 count it (ledger/read.ts). */
  bookYen: number;
}

/** GET /api/books/ledger/general-ledger */
export interface LedgerGeneral extends DoubleEntryPeriod {
  /** The accounts with a balance or a row in the period: 資産・負債・収入・支出, then by name. */
  accounts: GeneralLedgerAccount[];
  /** The period's sums over every account (the two are equal). */
  debitYen: number;
  creditYen: number;
  /** 正味財産 (資産 − 負債) before and at the end of the period, and the period's 収支差額: end − start = surplus. */
  net: { startYen: number; endYen: number; surplusYen: number };
  differences: DoubleEntryDifference[];
}
