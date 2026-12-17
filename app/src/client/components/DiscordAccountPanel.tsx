import { useState, type FormEvent } from 'react';
import type { DiscordSessionResponse, OwnEmailCodeResponse } from '../../shared/api';
import { MFA_REQUIRED, type MfaEmailCodeSent, type MfaFactorKind, type MfaStatusResponse, type PasskeyRequestOptions, type SecondFactorInput } from '../../shared/mfa';
import { api, toFailure } from '../api';
import { SecondFactorForm } from './SecondFactorForm';
import './mfa.css';
import { forgetThisDevice, stopOtherDevices } from '../push';

/** Settings for the Discord account: student ID (the login ID), login e-mail, password, and signing out everywhere. */
export function DiscordAccountPanel({ session, onChanged }: { session: DiscordSessionResponse; onChanged: () => void }) {
  const [studentId, setStudentId] = useState(session.account?.studentId ?? '');
  const [studentPassword, setStudentPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const { minLength, maxLength } = session.passwordPolicy;

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ text: success, error: false });
      onChanged();
    } catch (err) {
      setMessage({ text: toFailure(err).message, error: true });
    } finally {
      setBusy(false);
    }
  }

  const saveStudentId = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', '/api/auth/student-id', { studentId: studentId.trim(), password: studentPassword });
      setStudentPassword('');
    }, '学籍番号を保存しました。次回からこの番号でログインします。');
  };

  const changePassword = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', '/api/auth/password', { currentPassword, newPassword });
      setCurrentPassword('');
      setNewPassword('');
      // The other devices' sign-ins ended: their notifications stop too (2026-12-04); this device keeps its own.
      await stopOtherDevices();
    }, 'パスワードを変更しました。ほかの端末のログインはすべて終了しました。');
  };

  const logoutEverywhere = () =>
    void run(async () => {
      // Every device of this person stops receiving notifications too (2026-12-04): a lost phone among them. A server
      // without notifications answers 404.
      await forgetThisDevice();
      await stopOtherDevices();
      await api('POST', '/api/auth/logout', { everywhere: true });
    }, 'すべての端末からログアウトしました。');

  return (
    <div className="discord-account" data-testid="discord-account">
      {/* The login ID and the departments are in the facts above this panel (設定 › アカウント, 2026-11-06). */}
      <form onSubmit={saveStudentId} className="account-form">
        <h4>学籍番号（ログインID）</h4>
        <label>
          学籍番号
          <input value={studentId} onChange={(e) => setStudentId(e.target.value)} autoCapitalize="characters" maxLength={32} required />
        </label>
        <label>
          パスワード（確認のため）
          <input type="password" value={studentPassword} onChange={(e) => setStudentPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
        </label>
        <button type="submit" disabled={busy}>
          保存
        </button>
      </form>
      {session.emailLogin && !session.account?.temporaryStaff && <OwnLoginEmail current={session.account?.loginEmail ?? null} onChanged={onChanged} />}
      <form onSubmit={changePassword} className="account-form">
        <h4>パスワードの変更</h4>
        <label>
          今のパスワード
          <input type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
        </label>
        <label>
          新しいパスワード（{minLength}〜{maxLength} 文字）
          <input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" maxLength={1024} required />
        </label>
        <button type="submit" disabled={busy}>
          変更する
        </button>
      </form>
      <h4>端末をなくしたとき</h4>
      <p className="hint">すべての端末のログインを終了します。この端末も再ログインが必要になります。</p>
      <button type="button" className="secondary" disabled={busy} onClick={logoutEverywhere}>
        すべての端末からログアウト
      </button>
      {message && (
        <p className={message.error ? 'status error' : 'status'} role={message.error ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
    </div>
  );
}

/**
 * The member's own login e-mail (2026-12-01): the new address and the password, then the code sent to that address.
 * Its own messages stay beside it, so a mistake here is not mixed up with the other forms of the panel. A member with a
 * second factor passes it here first when the server asks (2026-12-17: within 10 minutes on this session), then sends the
 * same entry again.
 */
function OwnLoginEmail({ current, onChanged }: { current: string | null; onChanged: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState<{ id: string; email: string; until: number } | null>(null);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  // The second factor asked before the change (2026-12-17): the ways this session can pass it, from GET /api/auth/mfa.
  const [stepUp, setStepUp] = useState<MfaFactorKind[] | null>(null);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (err) {
      const failure = toFailure(err);
      setMessage({ text: failure.message, error: true });
      if (failure.body?.error === MFA_REQUIRED) {
        // Asked at the confirmation: the code was tied to this session, whose key the pass replaces. Start from the address again.
        setPending(null);
        setCode('');
        try {
          const mfa = await api<MfaStatusResponse>('GET', '/api/auth/mfa');
          setStepUp([...(mfa.passkeys.length ? ['passkey' as const] : []), ...(mfa.totp ? ['totp' as const] : []), ...(mfa.emailFactor ? ['email' as const] : []), ...(mfa.backupCodesLeft ? ['backup' as const] : [])]);
        } catch (loadErr) {
          setMessage({ text: toFailure(loadErr).message, error: true });
        }
      }
    } finally {
      setBusy(false);
    }
  }

  const passFactor = async (factor: SecondFactorInput) => {
    await api('POST', '/api/auth/mfa/verify', { factor });
    setStepUp(null);
    setMessage({ text: '2 段目を確認しました。入力はそのままです。もう一度［確認コードを送信］を押してください。', error: false });
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const to = email.trim();
      const answer = await api<OwnEmailCodeResponse>('POST', '/api/auth/login-email/code', { email: to, password });
      setPassword('');
      setCode('');
      setPending({ id: answer.challengeId, email: to, until: Date.now() + answer.expiresInSeconds * 1000 });
    });
  };

  const confirm = (e: FormEvent) => {
    e.preventDefault();
    if (!pending) return;
    void run(async () => {
      const answer = await api<{ loginEmail: string }>('POST', '/api/auth/login-email/confirm', { challengeId: pending.id, code: code.trim() });
      setPending(null);
      setEmail('');
      setCode('');
      setMessage({ text: `ログイン用のメールアドレスを ${answer.loginEmail} にしました。前のアドレスで入っていたほかの端末はログアウトします。`, error: false });
      onChanged();
    });
  };

  const until = pending ? new Date(pending.until).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';

  return (
    <div className="own-login-email" data-testid="own-login-email">
      {!pending ? (
        <form onSubmit={send} className="account-form">
          <h4>ログイン用メール</h4>
          <p className="hint">
            {current ? `いまのアドレス：${current}。` : 'まだ登録していません。'}
            Discord が止まっているときも、このアドレスでログインできます。委員会の受信箱やグループのアドレスは使えません。
          </p>
          <label>
            {current ? '新しいメールアドレス' : 'メールアドレス'}
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" inputMode="email" autoCapitalize="none" maxLength={254} required />
          </label>
          <label>
            パスワード（確認のため）
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
          </label>
          <button type="submit" disabled={busy || !!stepUp}>
            {busy ? '送信中…' : '確認コードを送信'}
          </button>
        </form>
      ) : (
        <form onSubmit={confirm} className="account-form">
          <h4>ログイン用メール</h4>
          <p className="status" role="status">
            {pending.email} に確認コードを送信しました。{until} までに 8 桁を入力してください。
          </p>
          <label>
            確認コード（8 桁）
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={16} required />
          </label>
          <button type="submit" disabled={busy}>
            変更する
          </button>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              setPending(null);
              setMessage(null);
            }}
          >
            キャンセル
          </button>
        </form>
      )}
      {message && (
        <p className={message.error ? 'status error' : 'status ok'} role={message.error ? 'alert' : 'status'} data-testid="own-login-email-message">
          {message.text}
        </p>
      )}
      {stepUp && (
        <div className="account-form">
          <SecondFactorForm
            title="2段階認証"
            methods={stepUp}
            passkey={async () => (await api<{ passkey: PasskeyRequestOptions | null }>('POST', '/api/auth/mfa/verify/options', {})).passkey}
            onFactor={passFactor}
            sendEmailCode={() => api<MfaEmailCodeSent>('POST', '/api/auth/mfa/verify/email', {})}
            testId="own-login-email-second-factor"
            intro={<p className="hint">ログイン用メールを変更する前に、登録したパスキーか認証アプリで本人であることを確認します{stepUp.includes('email') ? '（今のアドレスに届くコードも使えます）' : ''}。</p>}
          />
          <button type="button" className="secondary" onClick={() => setStepUp(null)}>
            キャンセル
          </button>
        </div>
      )}
    </div>
  );
}
