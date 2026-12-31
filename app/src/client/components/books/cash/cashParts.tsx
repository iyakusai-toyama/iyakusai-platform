import { useState, type FormEvent } from 'react';
import { yen } from '../../../../shared/books';
import { CASH_STATE_LABELS, type CashCountView, type CashEntryState, type CashPerson } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { failureOf, type Failure } from '../common';

// Small parts of the 現金 section (担当 B): the state of a movement in words and colour (§4 of the screen rules: the
// colour never stands alone), the person who watched, a short form that asks a reason before an action, and the reason
// of a count's difference written later.

const TONE: Record<CashEntryState, string> = { pending: 'partial', confirmed: 'paid', recorded: 'paid', returned: 'short', voided: '' };

export function CashStateBadge({ state }: { state: CashEntryState }) {
  return (
    <span className={`pay-badge ${TONE[state]}`} data-testid="cash-state">
      {CASH_STATE_LABELS[state]}
    </span>
  );
}

/** + for money into the safe, − for money out of it; a move between two cash accounts shows its amount alone. */
export function signedCash(direction: 1 | -1 | 0, amountYen: number): string {
  if (direction === 0) return yen(amountYen);
  return direction > 0 ? `＋${yen(amountYen)}` : `−${yen(amountYen)}`;
}

/** A field's name with 任意 on the same line (a label of .pay-form is a grid: one line a child). */
export function FieldName({ name }: { name: string }) {
  return (
    <span className="cash-field-name">
      {name}
      <span className="cash-optional">（任意）</span>
    </span>
  );
}

export function WitnessSelect({
  people,
  meId,
  value,
  onChange,
  invalid,
  label = '立ち会った人',
  testId,
}: {
  people: CashPerson[];
  meId: string;
  value: string;
  onChange: (id: string) => void;
  invalid: boolean;
  label?: string;
  testId: string;
}) {
  const others = people.filter((p) => p.id !== meId);
  return (
    <label>
      <FieldName name={label} />
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid} data-testid={testId}>
        <option value="">選ばない</option>
        {others.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

/** The reason of a count's difference, written or changed after the count (実査の一覧). */
export function CountReason({ count, onChanged }: { count: Pick<CashCountView, 'id' | 'reason'>; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState(count.reason);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  if (!open) {
    return (
      <div className="cash-row-actions">
        <button
          type="button"
          className="link-button pay-link"
          onClick={() => {
            setReason(count.reason);
            setError(null);
            setOpen(true);
          }}
          data-testid="cash-count-reason-open"
        >
          {count.reason ? '差の理由を編集' : '差の理由を入力'}
        </button>
      </div>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/api/books/ledger/cash/counts/${count.id}/reason`, { expected: count.reason, reason });
      setOpen(false);
      onChanged();
    } catch (err) {
      setError(failureOf(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="cash-reason" onSubmit={(e) => void submit(e)} noValidate data-testid="cash-count-reason-form">
      <label>
        差の理由
        <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} autoFocus data-testid="cash-count-reason-text" />
      </label>
      {error && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-count-reason-save">
          {busy ? '保存中…' : '保存'}
        </button>
        <button type="button" className="secondary" onClick={() => setOpen(false)} disabled={busy}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

/** A button that opens a reason field under it, then does the action with the reason (取り消す・差し戻す). */
export function ReasonAction({
  label,
  doing,
  placeholderHint,
  run,
  testId,
}: {
  label: string;
  doing: string;
  placeholderHint: string;
  run: (reason: string) => Promise<void>;
  testId: string;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  if (!open) {
    return (
      <button type="button" className="secondary" onClick={() => setOpen(true)} data-testid={testId}>
        {label}
      </button>
    );
  }
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await run(reason);
    } catch (err) {
      setError(failureOf(err));
      setBusy(false);
    }
  };
  return (
    <form className="cash-reason" onSubmit={(e) => void submit(e)} noValidate data-testid={`${testId}-form`}>
      <label>
        理由
        <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} autoFocus data-testid={`${testId}-reason`} />
        <span className="hint">{placeholderHint}</span>
      </label>
      {error && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" className="danger" disabled={busy} data-testid={`${testId}-submit`}>
          {busy ? doing : label}
        </button>
        <button type="button" className="secondary" onClick={() => setOpen(false)} disabled={busy}>
          キャンセル
        </button>
      </div>
    </form>
  );
}
