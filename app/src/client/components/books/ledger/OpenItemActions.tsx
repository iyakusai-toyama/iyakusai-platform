import { useState, type KeyboardEvent } from 'react';
import { yen } from '../../../../shared/books';
import { LEDGER_LIMITS } from '../../../../shared/books-ledger';
import type { ClosedItemLine, OpenItemActionResult, OpenItemLine, OpenItemNow } from '../../../../shared/books-ledger-reports';
import { api, fmtDate } from '../../../api';
import { failureOf, newClientToken, todayInJapan } from '../common';

// 清算済にする・取り消す on a line of 未収・未払 (版 '2', P1-9, 2026-12-07): the form opened under the line, as 期首 and
// the transaction's 取り消す open theirs. The chair's word is 清算済 (not 返金). 清算済にする makes the transaction of
// the money (支出 for 未払, 収入 for 未収) on the day and account chosen, for all that is left; 取り消す (with a reason)
// takes the item off the list without money, or only its rest when something was paid on it. Esc or やめる closes.

export type OpenItemAction = 'settle' | 'void';

/** The line's name in a sentence: its 相手先, else its 摘要. */
export const lineName = (r: Pick<OpenItemLine, 'counterparty' | 'memo'>) => r.counterparty || r.memo || '（相手先なし）';

interface FormProps {
  line: OpenItemLine & { now: OpenItemNow };
  /** The form's id (the row's button controls it). */
  id: string;
  onDone: (result: OpenItemActionResult) => void;
  onCancel: () => void;
  /** Read the list again (after someone else's change). */
  onReload: () => void;
}

interface FormError {
  message: string;
  field: string | null;
  conflict: boolean;
}

const closeOnEsc = (onCancel: () => void, busy: boolean) => (e: KeyboardEvent) => {
  if (e.key === 'Escape' && !busy) {
    e.stopPropagation();
    onCancel();
  }
};

function FieldError({ error, field }: { error: FormError | null; field: string }) {
  return error && error.field === field ? (
    <p className="field-error" role="alert">
      {error.message}
    </p>
  ) : null;
}

function FormFailure({ error, fields, onReload }: { error: FormError | null; fields: string[]; onReload: () => void }) {
  if (!error || fields.includes(error.field ?? '')) return null;
  return (
    <div className="status error" role="alert">
      {error.message}
      {error.conflict && (
        <button type="button" className="secondary" onClick={onReload}>
          再読み込み
        </button>
      )}
    </div>
  );
}

export function SettleItemForm({ line, id, accounts, onDone, onCancel, onReload }: FormProps & { accounts: { id: string; title: string }[] }) {
  const now = line.now;
  const payable = line.kind === 'payable';
  const [date, setDate] = useState(todayInJapan);
  // The account is chosen each time (one account only: that one), so that no payment goes to a default by mistake.
  const [accountId, setAccountId] = useState(accounts.length === 1 ? accounts[0]!.id : '');
  // One click of 清算済にする: sent again (a slow network), it makes no second transaction.
  const [token] = useState(newClientToken);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);

  const send = async () => {
    if (busy) return;
    if (!date) {
      setError({ message: '日付を入力してください。', field: 'date', conflict: false });
      return;
    }
    if (!accountId) {
      setError({ message: `${payable ? '払った' : '受け取った'}口座を選んでください。`, field: 'accountId', conflict: false });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onDone(await api<OpenItemActionResult>('POST', `/api/books/ledger/items/${encodeURIComponent(line.id)}/settle`, { expectedVersion: now.version, clientToken: token, date, accountId }));
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, field: f.field, conflict: f.conflict });
    } finally {
      setBusy(false);
    }
  };

  const partly = now.settledYen > 0;
  return (
    <form
      id={id}
      className="pay-form ledger-rep-open-form"
      aria-label={`清算済にする：${lineName(line)}の${line.kindLabel}`}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onKeyDown={closeOnEsc(onCancel, busy)}
      data-testid="ledger-rep-settle-form"
    >
      <p className="ledger-rep-open-ask">
        {partly
          ? `「${lineName(line)}」の${line.kindLabel}の残り ${yen(now.openYen)} を清算済にします。`
          : `「${lineName(line)}」の${line.kindLabel} ${yen(now.openYen)} を清算済にします。`}
      </p>
      <p className="hint">
        {`選んだ日と口座で、${yen(now.openYen)} を${payable ? '払った支出' : '受け取った収入'}の取引を記帳し、この${line.kindLabel}を一覧から外します。科目（${line.categoryTitle}）と発生日（${line.accrualDate}）は項目のままです。`}
        {partly && `${payable ? '払った' : '受け取った'} ${yen(now.settledYen)} とあわせて全額になります。`}
      </p>
      <label>
        {payable ? '払った日' : '受け取った日'}
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required aria-invalid={error?.field === 'date'} autoFocus data-testid="ledger-rep-settle-date" />
      </label>
      <FieldError error={error} field="date" />
      <label>
        {payable ? '払った口座' : '入った口座'}
        <select value={accountId} onChange={(e) => setAccountId(e.target.value)} aria-invalid={error?.field === 'accountId'} data-testid="ledger-rep-settle-account">
          {accounts.length !== 1 && <option value="">選んでください</option>}
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </select>
      </label>
      {accounts.length === 0 && <p className="hint">使える口座（現金・預金）がありません。「科目と設定」で口座の印を付けた科目を使うにしてください。</p>}
      <FieldError error={error} field="accountId" />
      <FormFailure error={error} fields={['date', 'accountId']} onReload={onReload} />
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="ledger-rep-settle-confirm">
          {busy ? '記帳しています…' : '清算済にする'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

export function VoidItemForm({ line, id, onDone, onCancel, onReload }: FormProps) {
  const now = line.now;
  const payable = line.kind === 'payable';
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FormError | null>(null);

  const send = async () => {
    if (busy) return;
    if (reason.trim() === '') {
      setError({ message: '取り消す理由を書いてください（記録に残ります）。', field: 'reason', conflict: false });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onDone(await api<OpenItemActionResult>('POST', `/api/books/ledger/items/${encodeURIComponent(line.id)}/void`, { expectedVersion: now.version, reason }));
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.message, field: f.field, conflict: f.conflict });
    } finally {
      setBusy(false);
    }
  };

  const partly = now.settledYen > 0;
  const paid = payable ? '払った' : '受け取った';
  return (
    <form
      id={id}
      className="pay-form ledger-rep-open-form"
      aria-label={`取り消す：${lineName(line)}の${line.kindLabel}`}
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
      onKeyDown={closeOnEsc(onCancel, busy)}
      data-testid="ledger-rep-void-form"
    >
      <p className="ledger-rep-open-ask">
        {partly ? `「${lineName(line)}」の${line.kindLabel}の残り ${yen(now.openYen)} を取り消します。` : `「${lineName(line)}」の${line.kindLabel} ${yen(now.openYen)} を取り消します。`}
      </p>
      <p className="hint">
        {`${payable ? '払う' : '受け取る'}必要がなくなったときに使います（お金が動いたときは「清算済にする」）。取引は作りません。`}
        {partly
          ? `${paid} ${yen(now.settledYen)} はそのままで、この${line.kindLabel}の金額を ${yen(now.settledYen)} にします。`
          : `この${line.kindLabel}を一覧と科目（${line.categoryTitle}）の実績から外します。`}
        理由と一緒に記録に残り、この画面からは戻せません。
      </p>
      <label>
        取り消す理由（必須・記録に残ります）
        <input type="text" autoComplete="off" value={reason} maxLength={LEDGER_LIMITS.reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} autoFocus data-testid="ledger-rep-void-reason" />
      </label>
      <FieldError error={error} field="reason" />
      <FormFailure error={error} fields={['reason']} onReload={onReload} />
      <div className="actions">
        <button type="submit" className="danger" disabled={busy} data-testid="ledger-rep-void-confirm">
          {busy ? '取り消し中…' : '取り消す'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

/** 清算済にした・取り消した on this screen: the record stays after the item leaves the list. */
export function ClosedItems({ rows }: { rows: ClosedItemLine[] }) {
  if (rows.length === 0) return null;
  return (
    <details className="books-history" data-testid="ledger-rep-open-closed">
      <summary>{`清算済にした・取り消した記録（新しい順に ${rows.length} 件）`}</summary>
      <ul className="pay-plan">
        {rows.map((r) => (
          <li key={r.id}>
            <span>{`${fmtDate(r.at)} · ${r.actorName}`}</span>
            <span>
              {`「${lineName(r)}」の${r.kindLabel} ${yen(r.amountYen)}：${r.text}`}
              {r.reason && `（理由：${r.reason}）`}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
