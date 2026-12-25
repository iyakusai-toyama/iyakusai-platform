import { yen } from '../../../shared/books.js';
import { TX_KIND_LABELS, type TxInput, type TxKind } from '../../../shared/books-ledger.js';
import type { TxChangeView } from '../../../shared/books-ledger-tx.js';
import type { RevisionRow } from '../ledger/index.js';

// What a change of a transaction changed, in words: for the transaction's record on the screen (tx-routes.ts) and for
// 訂正・取消の記録 of 会計帳簿 (master/original.ts), so that both say it the same way.

const CHANGE_FIELDS: { field: keyof TxInput; label: (kind: TxKind) => string }[] = [
  { field: 'kind', label: () => '区分' },
  { field: 'date', label: () => '日付' },
  { field: 'accrualDate', label: () => '発生日' },
  { field: 'amountYen', label: () => '金額' },
  { field: 'accountId', label: (k) => (k === 'move' ? '移す元の口座' : '口座') },
  { field: 'toAccountId', label: () => '移す先の口座' },
  { field: 'categoryId', label: (k) => (k === 'reclass' ? '付け替える元の科目' : '科目') },
  { field: 'toCategoryId', label: () => '付け替える先の科目' },
  { field: 'counterparty', label: () => '相手先' },
  { field: 'memo', label: () => '摘要' },
  { field: 'department', label: () => '部局' },
];

export const TX_ACTION_LABELS: Record<string, string> = {
  created: '記帳しました',
  updated: '変更しました',
  recategorized: '科目を変更しました',
  voided: '取り消しました',
  restored: '取り消しを戻しました',
};

type TitleOf = (id: string) => string;

function shown(field: keyof TxInput, value: unknown, titleOf: TitleOf): string {
  if (value === null || value === undefined || value === '') return '（なし）';
  if (field === 'kind') return TX_KIND_LABELS[value as TxKind] ?? String(value);
  if (field === 'amountYen' && typeof value === 'number') return yen(value);
  if (field === 'accountId' || field === 'toAccountId' || field === 'categoryId' || field === 'toCategoryId') return titleOf(String(value));
  return String(value);
}

/** The fields a change (変更・科目の変更) of a transaction changed; none for the other actions. */
export function txChanges(r: Pick<RevisionRow, 'action' | 'before' | 'after'>, titleOf: TitleOf): TxChangeView[] {
  const { before, after } = r;
  if (!before || !after || (r.action !== 'updated' && r.action !== 'recategorized')) return [];
  const kind = (after.kind ?? before.kind) as TxKind;
  return CHANGE_FIELDS.filter((f) => (before[f.field] ?? null) !== (after[f.field] ?? null)).map((f) => ({
    field: f.field,
    label: f.label(kind),
    before: shown(f.field, before[f.field], titleOf),
    after: shown(f.field, after[f.field], titleOf),
  }));
}
