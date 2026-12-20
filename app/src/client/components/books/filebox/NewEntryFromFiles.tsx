import { useCallback } from 'react';
import type { AccountView, BooksSettings } from '../../../../shared/books';
import type { FileboxItemView } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { EntryForm } from '../EntryForm';
import { TxForm } from '../ledger/TxForm';
import { bundleFields } from './parts';

// 記帳して添付 from 証憑: the books' own entry form (TxForm after the switch to 版 '2', EntryForm before), filled from
// the file — or from several files at once (まとめて記帳, 2026-12-19: their sum, the latest day). The files go with
// the entry in the same request (`filebox`, 2026-12-19): the entry is made with every file on it, or nothing is made
// and the form stays with the reason (a file changed or taken meanwhile is named). Before, the entry was made first
// and the file attached after it, and an attach refused left the entry without its file.

export function NewEntryFromFiles({
  items,
  ledger,
  onSaved,
}: {
  items: FileboxItemView[];
  /** 版 '2' (取引) rather than 版 '1' (仕訳). */
  ledger: boolean;
  /** Made, with the files on it: its number. */
  onSaved: (number: string) => void;
}) {
  const loadSettings = useCallback((signal: AbortSignal) => api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal), []);
  const settings = useLoader(loadSettings);
  if (!settings.data) return <LoadStatus loader={settings} what="科目" />;
  const b = bundleFields(items);
  const heading = items.length === 1 ? '記帳して、この証憑を添付する' : `記帳して、選んだ証憑 ${items.length} 件を添付する`;
  const files = items.map((i) => ({ id: i.id, expectedVersion: i.version }));
  const filled = { ...(b.date ? { date: b.date } : {}), ...(b.amountYen !== null ? { amountYen: b.amountYen } : {}), counterparty: b.partner, memo: b.memo };
  return ledger ? (
    <TxForm
      accounts={settings.data.accounts}
      editing={null}
      initial={filled}
      heading={heading}
      submitLabel="記帳して添付"
      withReceipts={false}
      fromInvoice={items.length > 0 && items.every((i) => i.kind === 'invoice')}
      attachFiles={files}
      onSaved={(r) => onSaved(r.tx.number)}
    />
  ) : (
    <EntryForm accounts={settings.data.accounts} editing={null} initial={{ form: 'expense', ...filled }} heading={heading} submitLabel="記帳して添付" attachFiles={files} onSaved={(journal) => onSaved(journal.number)} />
  );
}
