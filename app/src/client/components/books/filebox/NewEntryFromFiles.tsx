import { useCallback, useState } from 'react';
import type { AccountView, BooksSettings } from '../../../../shared/books';
import type { FileboxItemView, FileboxTarget } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { EntryForm } from '../EntryForm';
import { TxForm } from '../ledger/TxForm';
import { bundleFields } from './parts';

// 記帳して添付 from 証憑: the books' own entry form (TxForm after the switch to 版 '2', EntryForm before), filled from
// the file — or from several files at once (まとめて記帳, 2026-12-19: their sum, the latest day). Saved, the screen
// that opened it attaches the files (onAttach). Moved here from FileboxSection so the bundle screen uses it too.

export function NewEntryFromFiles({
  items,
  ledger,
  busy,
  onAttach,
}: {
  items: FileboxItemView[];
  /** 版 '2' (取引) rather than 版 '1' (仕訳). */
  ledger: boolean;
  busy: boolean;
  onAttach: (target: FileboxTarget, number: string) => void;
}) {
  const loadSettings = useCallback((signal: AbortSignal) => api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal), []);
  const settings = useLoader(loadSettings);
  // An entry saved but not attached (the attach failed): attaching again is offered instead of a second entry.
  const [saved, setSaved] = useState<{ target: FileboxTarget; number: string } | null>(null);
  if (!settings.data) return <LoadStatus loader={settings} what="科目" />;
  if (saved) {
    return (
      <div className="filebox-attached" data-testid="filebox-saved-not-attached">
        <p>{saved.number} を記帳しました。添付がまだです。</p>
        <button type="button" disabled={busy} onClick={() => onAttach(saved.target, saved.number)}>
          {saved.number} に添付する
        </button>
      </div>
    );
  }
  const b = bundleFields(items);
  const heading = items.length === 1 ? '記帳して、この証憑を添付する' : `記帳して、選んだ証憑 ${items.length} 件を添付する`;
  const done = (target: FileboxTarget, number: string) => {
    setSaved({ target, number });
    onAttach(target, number);
  };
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
      onSaved={(r) => done({ kind: 'tx', id: r.tx.id }, r.tx.number)}
    />
  ) : (
    <EntryForm
      accounts={settings.data.accounts}
      editing={null}
      initial={{ form: 'expense', ...filled }}
      heading={heading}
      submitLabel="記帳して添付"
      onSaved={(journal) => done({ kind: 'journal', id: journal.id }, journal.number)}
    />
  );
}
