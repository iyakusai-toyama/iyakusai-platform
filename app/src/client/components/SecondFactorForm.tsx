import { useState, type FormEvent, type ReactNode } from 'react';
import type { MfaFactorKind, PasskeyRequestOptions, SecondFactorInput } from '../../shared/mfa';
import { toFailure } from '../api';
import { getPasskey, passkeyFailureMessage, passkeysSupported } from '../passkey';

/**
 * Asks for the second factor (2026-12-12): the passkey first when the account has one and the browser can use it, the
 * authenticator app's 6 digits, or one of the backup codes. `passkey` is the challenge from the server, or a way to ask
 * for one when the button is pressed (a session passing it again gets a new challenge each time).
 */
export function SecondFactorForm({
  methods,
  passkey,
  onFactor,
  title,
  intro,
  footer,
  testId = 'second-factor',
}: {
  methods: MfaFactorKind[];
  passkey: PasskeyRequestOptions | null | (() => Promise<PasskeyRequestOptions | null>);
  onFactor: (factor: SecondFactorInput) => Promise<void>;
  title: string;
  intro?: ReactNode;
  footer?: ReactNode;
  testId?: string;
}) {
  const canPasskey = methods.includes('passkey') && passkeysSupported();
  const [mode, setMode] = useState<'totp' | 'backup'>(methods.includes('totp') ? 'totp' : 'backup');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof DOMException ? passkeyFailureMessage(err) : toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  const usePasskey = () =>
    void run(async () => {
      const options = typeof passkey === 'function' ? await passkey() : passkey;
      if (!options) throw new DOMException('no passkey', 'NotSupportedError');
      await onFactor({ method: 'passkey', credential: await getPasskey(options) });
    });

  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await onFactor(mode === 'totp' ? { method: 'totp', code: code.trim() } : { method: 'backup', code: code.trim() });
      setCode('');
    });
  };

  const showCodes = methods.includes('totp') || methods.includes('backup');
  return (
    <div className="second-factor" data-testid={testId}>
      <h2>{title}</h2>
      {intro}
      {canPasskey && (
        <button type="button" onClick={usePasskey} disabled={busy} data-testid={`${testId}-passkey`}>
          {busy ? '確認中…' : 'パスキーで確かめる'}
        </button>
      )}
      {methods.includes('passkey') && !passkeysSupported() && <p className="hint">このブラウザではパスキーを使えません。認証アプリのコードか予備のコードを使ってください。</p>}
      {showCodes && (
        <form className="account-form" onSubmit={submitCode}>
          <label>
            {mode === 'totp' ? '認証アプリの 6 桁のコード' : '予備のコード（10 文字）'}
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode={mode === 'totp' ? 'numeric' : 'text'}
              autoComplete="one-time-code"
              autoCapitalize="none"
              maxLength={mode === 'totp' ? 16 : 32}
              required
              data-testid={`${testId}-code`}
            />
          </label>
          <button type="submit" className={canPasskey ? 'secondary' : undefined} disabled={busy}>
            確かめる
          </button>
          {methods.includes('totp') && methods.includes('backup') && (
            <button
              type="button"
              className="link-button"
              onClick={() => {
                setMode(mode === 'totp' ? 'backup' : 'totp');
                setCode('');
                setError(null);
              }}
            >
              {mode === 'totp' ? '予備のコードを使う' : '認証アプリのコードを使う'}
            </button>
          )}
          {!methods.includes('totp') && mode === 'backup' && <p className="hint">パスキーを使えないときは、登録のときに控えた予備のコードを 1 つ入れてください。使ったコードは二度と使えません。</p>}
        </form>
      )}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      {footer}
    </div>
  );
}
