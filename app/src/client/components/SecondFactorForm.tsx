import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import type { MfaEmailCodeSent, MfaFactorKind, PasskeyRequestOptions, SecondFactorInput } from '../../shared/mfa';
import { toFailure } from '../api';
import { getPasskey, passkeyFailureMessage, passkeysSupported } from '../passkey';

/** The server sends an account at most one code mail a minute: asking again sooner would only be refused. */
const RESEND_GAP_MS = 60_000;

type CodeMode = 'totp' | 'email' | 'backup';

/**
 * Asks for the second factor (2026-12-12): the passkey first when the account has one and the browser can use it, the
 * authenticator app's 6 digits, or — when neither can be used — a code sent to the login e-mail (2026-12-17, in place of
 * the backup codes; one given out before still works). `passkey` is the challenge from the server, or a way to ask for
 * one when the button is pressed (a session passing it again gets a new challenge each time). `sendEmailCode` asks the
 * server to send the code for this step; without it the e-mail code is not offered.
 */
export function SecondFactorForm({
  methods,
  passkey,
  onFactor,
  sendEmailCode,
  title,
  intro,
  footer,
  testId = 'second-factor',
}: {
  methods: MfaFactorKind[];
  passkey: PasskeyRequestOptions | null | (() => Promise<PasskeyRequestOptions | null>);
  onFactor: (factor: SecondFactorInput) => Promise<void>;
  sendEmailCode?: () => Promise<MfaEmailCodeSent>;
  title: string;
  intro?: ReactNode;
  footer?: ReactNode;
  testId?: string;
}) {
  const canPasskey = methods.includes('passkey') && passkeysSupported();
  const canEmail = methods.includes('email') && !!sendEmailCode;
  const canBackup = methods.includes('backup');
  // The code field opens on the authenticator app; with only a passkey (and the e-mail), it opens once a code is chosen.
  const [mode, setMode] = useState<CodeMode | null>(methods.includes('totp') ? 'totp' : canBackup && !canEmail ? 'backup' : null);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ hint: string; minutes: number; at: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const waitSeconds = sent ? Math.max(0, Math.ceil((sent.at + RESEND_GAP_MS - now) / 1000)) : 0;
  useEffect(() => {
    if (!waitSeconds) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 1000);
    return () => window.clearTimeout(timer);
  }, [waitSeconds, now]);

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

  const choose = (next: CodeMode) => {
    setMode(next);
    setCode('');
    setError(null);
  };

  const emailCode = () =>
    void run(async () => {
      const answer = await sendEmailCode!();
      const at = Date.now();
      setSent({ hint: answer.emailHint, minutes: Math.max(1, Math.floor(answer.expiresInSeconds / 60)), at });
      setNow(at);
      choose('email');
    });

  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    if (!mode) return;
    void run(async () => {
      await onFactor({ method: mode, code: code.trim() });
      setCode('');
    });
  };

  const others = [...(methods.includes('totp') ? ['認証アプリのコード'] : []), ...(canEmail ? ['ログイン用メールに届くコード'] : []), ...(canBackup ? ['予備のコード'] : [])];
  const label = mode === 'totp' ? '認証アプリの 6 桁のコード' : mode === 'email' ? 'メールの確認コード（8 桁）' : '予備のコード（10 文字）';
  return (
    <div className="second-factor" data-testid={testId}>
      <h2>{title}</h2>
      {intro}
      {canPasskey && (
        <button type="button" onClick={usePasskey} disabled={busy} data-testid={`${testId}-passkey`}>
          {busy ? '確認中…' : 'パスキーで確かめる'}
        </button>
      )}
      {methods.includes('passkey') && !passkeysSupported() && others.length > 0 && <p className="hint">このブラウザではパスキーを使えません。{others.join('か')}を使ってください。</p>}
      {mode === 'email' && sent && (
        <p className="status" role="status" data-testid={`${testId}-email-sent`}>
          {sent.hint} に確認コード（8 桁）を送信しました。{sent.minutes} 分以内に入力してください。
        </p>
      )}
      {mode && (
        <form className="account-form" onSubmit={submitCode}>
          <label>
            {label}
            <input
              value={code}
              onChange={(e) => setCode(e.target.value)}
              inputMode={mode === 'backup' ? 'text' : 'numeric'}
              autoComplete="one-time-code"
              autoCapitalize="none"
              maxLength={mode === 'backup' ? 32 : 16}
              required
              data-testid={`${testId}-code`}
            />
          </label>
          <button type="submit" className={canPasskey ? 'secondary' : undefined} disabled={busy}>
            確かめる
          </button>
          {mode === 'backup' && <p className="hint">前に控えた予備のコードを 1 つ入れてください。使ったコードは二度と使えません。</p>}
        </form>
      )}
      {(canEmail || (methods.includes('totp') && mode !== 'totp') || (canBackup && mode !== 'backup')) && (
        <div className="second-factor-other">
          {methods.includes('totp') && mode !== 'totp' && (
            <button type="button" className="link-button" onClick={() => choose('totp')}>
              認証アプリのコードを使う
            </button>
          )}
          {canEmail && (
            <>
              <p className="hint">パスキーも認証アプリも使えないときは、ログイン用メールに確認コードを送信して入力してください。</p>
              {sent && mode !== 'email' && (
                <button type="button" className="link-button" onClick={() => choose('email')}>
                  届いたメールの確認コードを入力
                </button>
              )}
              <button type="button" className="secondary" onClick={emailCode} disabled={busy || waitSeconds > 0} data-testid={`${testId}-email`}>
                {mode === 'email' && sent ? (waitSeconds > 0 ? `コードを再送信（${waitSeconds} 秒後）` : 'コードを再送信') : 'ログイン用メールにコードを送信'}
              </button>
            </>
          )}
          {canBackup && mode !== 'backup' && (
            <button type="button" className="link-button" onClick={() => choose('backup')}>
              予備のコードを使う
            </button>
          )}
        </div>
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
