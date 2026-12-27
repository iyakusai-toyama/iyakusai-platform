import { useEffect } from 'react';
import { closeThrown, onPutBack, putBackHeld, throwHeld, useHeldEntries, useThrownEntry, type HeldEntry, type HeldForm } from '../heldForms';
import { MailIcon } from './MailIcons';

// What the screens say of 書きかけ (2026-12-26, ../heldForms.ts): above a list, that there is one, with the way back to it;
// at the head of a form, that it opened with what was left. 破棄 and キャンセル ask nothing: a line at the bottom left says
// it is gone and takes it back, as after a mail is discarded (ui-guidelines §7・§12).

/** At the head of a form that is kept. `onReset` opens the form anew (its key changes): empty, or with what is put back. */
export function HeldLine({ form, disabled = false, onReset }: { form: HeldForm; disabled?: boolean; onReset: () => void }) {
  const { key } = form;
  useEffect(() => (key === null ? undefined : onPutBack(key, onReset)), [key, onReset]);
  if (!form.restored) return null;
  return (
    <p className="status info held-line" role="status" data-testid="held-restored">
      <span>書きかけの内容を戻しました。</span>
      <button
        type="button"
        className="secondary"
        disabled={disabled}
        onClick={() => {
          form.discard();
          onReset();
        }}
      >
        書きかけを破棄
      </button>
    </p>
  );
}

/** Above a list: what was left of the forms opened from it (`prefix`: the start of their keys; `of`: which of those). */
export function HeldList({ prefix, of, onResume }: { prefix: string; of?: (rest: string) => boolean; onResume: (entry: HeldEntry) => void }) {
  const entries = useHeldEntries().filter((e) => e.key.startsWith(prefix) && (!of || of(e.key.slice(prefix.length))));
  return entries.map((e) => (
    <p key={e.key} className="status info held-line" role="status" data-testid="held-left">
      <span>
        書きかけの{e.what}があります{e.label && `（${e.label}）`}。
      </span>
      <span className="held-buttons">
        <button type="button" className="secondary" onClick={() => onResume(e)}>
          続きを書く
        </button>
        <button type="button" className="secondary" onClick={() => throwHeld(e.key)}>
          破棄
        </button>
      </span>
    </p>
  ));
}

/** Once in the app: what was just thrown away, and 元に戻す (12 seconds). */
export function HeldUndo() {
  const thrown = useThrownEntry();
  if (!thrown) return null;
  return (
    <div className="dock-notice" role="status" data-testid="held-undo">
      <span>書きかけの{thrown.what}を破棄しました。</span>
      <button type="button" className="dock-notice-action" onClick={() => putBackHeld(thrown)}>
        元に戻す
      </button>
      <button type="button" className="dock-notice-close" aria-label="この知らせを閉じる" onClick={closeThrown}>
        <MailIcon name="close" size={18} />
      </button>
    </div>
  );
}
