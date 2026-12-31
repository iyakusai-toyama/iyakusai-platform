import { useId, useState, type RefObject } from 'react';
import { sendAtFromLocal, sendAtLabel } from '../../shared/mailSchedule';

// When a mail is sent (2026-12-31): the date and time field of the compose form, of an approval and of a scheduled mail.
// The value is what the browser's field holds ("2027-01-01T00:00"), always read as Japan time.

/** The time used last in this page, offered again: many mails go out at the same one. In memory only. */
let lastUsed = '';
export function rememberSendTime(local: string): void {
  lastUsed = local;
}

/** Whether this instant is over. */
export const hasPassed = (iso: string, now: Date = new Date()) => Date.parse(iso) <= now.getTime();

/** Why the time cannot be used, or null. */
export function sendTimeProblem(local: string, now: Date = new Date()): string | null {
  const at = sendAtFromLocal(local);
  if (!at) return '送信する日時は、実在する日時で入力してください。';
  return hasPassed(at, now) ? '送信する日時は、今より後にしてください。' : null;
}

/**
 * The field is filled in part (a date without a time): the browser then says it is empty, which must not be taken for
 * "no time". Read from the field itself when the form is checked.
 */
export const isHalfFilled = (field: HTMLInputElement | null) => field?.validity.badInput === true;

export function SendTimeInput({
  id,
  value,
  onChange,
  error,
  hint,
  clearable = false,
  disabled = false,
  inputRef,
  testId,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null | undefined;
  hint?: string;
  /** The field may be empty (the compose form: no time), and says how to empty it. */
  clearable?: boolean;
  disabled?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
  testId: string;
}) {
  const own = useId();
  // A half-filled field already has the value '': a new field empties it.
  const [cleared, setCleared] = useState(0);
  const again = lastUsed && lastUsed !== value && !sendTimeProblem(lastUsed) ? lastUsed : null;
  const describedBy = [error ? `${own}-error` : '', hint ? `${own}-hint` : ''].filter(Boolean).join(' ');
  return (
    <div className="send-time">
      <div className="send-time-row">
        <input key={cleared} ref={inputRef} id={id} type="datetime-local" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} {...(error ? { 'aria-invalid': true as const } : {})} {...(describedBy ? { 'aria-describedby': describedBy } : {})} data-testid={testId} />
        {clearable && (value || error) && (
          <button
            type="button"
            className="quiet"
            disabled={disabled}
            onClick={() => {
              setCleared((n) => n + 1);
              onChange('');
            }}
            data-testid={`${testId}-clear`}
          >
            日時を消す
          </button>
        )}
        {again && (
          <button type="button" className="quiet" disabled={disabled} onClick={() => onChange(again)} data-testid={`${testId}-again`}>
            前回と同じ {sendAtLabel(sendAtFromLocal(again)!)} にする
          </button>
        )}
      </div>
      {error && (
        <p className="field-error" id={`${own}-error`}>
          {error}
        </p>
      )}
      {hint && (
        <p className="field-hint" id={`${own}-hint`}>
          {hint}
        </p>
      )}
    </div>
  );
}
