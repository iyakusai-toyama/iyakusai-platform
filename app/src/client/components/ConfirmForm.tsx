import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useConfirm } from '../confirm';
import { passkeysSupported } from '../passkey';
import { reauthFailureMessage, reauthWithPasskey, reauthWithPassword } from '../reauth';

/**
 * Confirms the person again on this device (2026-12-25): the passkey first when the account has one and the browser can
 * use it, and the login password. Shared by 会計・連絡先, mail and パスワード帳, so the same thing is asked the same way.
 */
export function ConfirmForm({ submitLabel, onDone, intro, testId, className = '' }: { submitLabel: string; onDone: () => void; intro?: ReactNode; testId: string; className?: string }) {
  const canPasskey = !!useConfirm()?.passkey && passkeysSupported();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<'passkey' | 'password' | null>(null);
  const [error, setError] = useState<{ way: 'passkey' | 'password'; text: string } | null>(null);

  // With a mouse the keyboard starts on the first way to confirm; on a phone the on-screen keyboard would cover it.
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (window.matchMedia?.('(pointer: fine)').matches) form.current?.querySelector<HTMLElement>('button, input')?.focus();
  }, []);

  async function run(way: 'passkey' | 'password') {
    setBusy(way);
    setError(null);
    try {
      await (way === 'passkey' ? reauthWithPasskey() : reauthWithPassword(password));
      setPassword('');
      onDone();
    } catch (err) {
      setError({ way, text: reauthFailureMessage(err) });
    } finally {
      setBusy(null);
    }
  }
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run('password');
  };

  // Under the way that failed.
  const failed = (way: 'passkey' | 'password') =>
    error?.way === way && (
      <p className="status error" role="alert">
        {error.text}
      </p>
    );

  return (
    <form ref={form} className={`account-form confirm-form ${className}`} onSubmit={submit} data-testid={testId}>
      {intro}
      {canPasskey && (
        <>
          <button type="button" onClick={() => void run('passkey')} disabled={busy !== null} data-testid={`${testId}-passkey`}>
            {busy === 'passkey' ? '確認中…' : 'パスキーで開く'}
          </button>
          {failed('passkey')}
          <p className="confirm-or">または</p>
        </>
      )}
      <label>
        ログインのパスワード
        <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
      </label>
      <button type="submit" className={canPasskey ? 'secondary' : undefined} disabled={busy !== null || password.length === 0}>
        {busy === 'password' ? '確認中…' : submitLabel}
      </button>
      {failed('password')}
    </form>
  );
}
