import type { TxListResponse } from '../../../../shared/books-ledger-tx';
import { csvText } from './csvText';
import { rowInOut } from './txText';

// 帳簿's list as a CSV file (2026-12-11, R4): the rows as listed (the conditions applied, newest first), for a
// spreadsheet or to check against 弥生. The file's form (BOM, CRLF, quotes, a formula kept as text) is csvText.ts's,
// shared with 出納帳・仕訳帳・総勘定元帳 (bookCsv.ts, 2026-12-12).

export function txCsv(data: TxListResponse): string {
  const withBalance = data.accountId !== null;
  const head = ['日付', '発生日', '番号', '区分', '口座', '移動先の口座', '科目', '付け替え先の科目', '相手先', '摘要', '部局', '金額', '入金', '出金', ...(withBalance ? ['残高'] : []), '出どころ', '領収書', '取り消し'];
  const rows = data.txs.map((t) => {
    const { inYen, outYen } = t.voided ? { inYen: null, outYen: null } : rowInOut(t, data.accountId);
    return [
      t.date,
      t.accrualDate,
      t.number,
      t.kindLabel,
      t.accountTitle ?? '',
      t.toAccountTitle ?? '',
      t.categoryTitle ?? '',
      t.toCategoryTitle ?? '',
      t.counterparty,
      t.memo,
      t.department,
      t.amountYen,
      inYen,
      outYen,
      ...(withBalance ? [t.balanceYen ?? null] : []),
      t.sourceLabel,
      t.receiptCount ?? 0,
      t.voided ? '取り消し' : '',
    ];
  });
  return csvText(head, rows);
}

/** Save a text as a file of the browser's downloads. */
export function saveText(name: string, text: string, type = 'text/csv;charset=utf-8'): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
