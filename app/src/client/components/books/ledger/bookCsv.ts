import type { GeneralLedgerAccount, LedgerGeneral, LedgerJournal } from '../../../../shared/books-double-entry.js';
import type { LedgerCashbook } from '../../../../shared/books-ledger-reports.js';
import { csvText, type CsvValue } from './csvText.js';

// 出納帳・仕訳帳・総勘定元帳 as CSV files (2026-12-12): what the screen shows, a row a line, for a spreadsheet or for
// whoever checks the books. The same form as 帳簿's file (csvText.ts: UTF-8 with a BOM, CRLF, a cell a spreadsheet
// would run kept as text). Amounts are plain numbers; a row of 前の残高 comes first where a balance is carried.
// The imports end in .js, as those of the other screens' modules the tests read (tsconfig.test.json).

/** A file's name: no character a file system refuses. */
export const fileName = (...parts: string[]) => `${parts.join('_').replace(/[\\/:*?"<>|\s]+/g, '-')}.csv`;

/** 出納帳: one account between two days, 前の残高 first, then each row with the balance after it. */
export function cashbookCsv(book: LedgerCashbook): string {
  const head = ['日付', '発生日', '番号', '区分', '科目', '相手先', '摘要', '部局', '入金', '出金', '残高', '出どころ'];
  const rows: CsvValue[][] = [[book.from, '', '', '前の残高', '', '', '', '', null, null, book.openingYen, '']];
  for (const r of book.rows) rows.push([r.date, r.accrualDate, r.number, r.kindLabel, r.what, r.counterparty, r.memo, r.department, r.inYen > 0 ? r.inYen : null, r.outYen > 0 ? r.outYen : null, r.balanceYen, r.sourceLabel]);
  return csvText(head, rows);
}

/** 仕訳帳: one journal a row, the debit and the credit side by side. */
export function journalCsv(journal: LedgerJournal): string {
  const head = ['日付', '番号', '種別', '借方科目', '借方補助科目', '借方金額', '貸方科目', '貸方補助科目', '貸方金額', '相手先', '摘要', '部局', '出どころ'];
  const rows = journal.rows.map((r): CsvValue[] => [r.date, r.number, r.pieceLabel, r.debit.name, r.debit.sub, r.amountYen, r.credit.name, r.credit.sub, r.amountYen, r.counterparty, r.memo, r.department, r.sourceLabel]);
  return csvText(head, rows);
}

/** 総勘定元帳: every row of the accounts given, each account's 前の残高 first. The balance is on the side the account grows on. */
export function generalCsv(ledger: Pick<LedgerGeneral, 'from'>, accounts: readonly GeneralLedgerAccount[]): string {
  const head = ['科目', '補助科目', '区分', '日付', '番号', '種別', '相手科目', '相手先', '摘要', '部局', '借方', '貸方', '残高'];
  const rows: CsvValue[][] = [];
  for (const a of accounts) {
    rows.push([a.name, a.sub, a.kindLabel, ledger.from, '', '前の残高', '', '', '', '', null, null, a.openingYen]);
    for (const r of a.rows) rows.push([a.name, a.sub, a.kindLabel, r.date, r.number, r.pieceLabel, r.counter, r.counterparty, r.memo, r.department, r.debitYen > 0 ? r.debitYen : null, r.creditYen > 0 ? r.creditYen : null, r.balanceYen]);
  }
  return csvText(head, rows);
}

/** 総勘定元帳's list of the accounts (合計残高試算表): the balance before, the period's debit and credit, the balance. */
export function trialCsv(ledger: Pick<LedgerGeneral, 'accounts'>): string {
  const head = ['区分', '科目', '補助科目', '前の残高', '借方', '貸方', '残高'];
  return csvText(
    head,
    ledger.accounts.map((a): CsvValue[] => [a.kindLabel, a.name, a.sub, a.openingYen, a.debitYen, a.creditYen, a.closingYen]),
  );
}
