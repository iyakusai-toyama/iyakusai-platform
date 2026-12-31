import { useEffect, useState, type FormEvent } from 'react';
import type { DiscordSessionResponse, EmailCodeResponse } from '../../shared/api';
import type { MfaEmailCodeSent, MfaLoginRequired, PasskeyRequestOptions, SecondFactorInput } from '../../shared/mfa';
import { looksLikeEmail, normalizeLoginEmail } from '../../shared/login-email';

/** The server sends an account at most one code mail a minute: asking again sooner would only replace the code. */
const RESEND_GAP_MS = 60_000;
import { api, toFailure } from '../api';
import { CardReaderLogin } from './CardLogin';
import { SecondFactorForm } from './SecondFactorForm';
import './mfa.css';

/**
 * Sign-in with the student ID and password, and first registration with the code that the Bot sends by
 * Discord DM after `/register`. The registration form opens at /register (the link in that DM).
 * Login by e-mail (2026-11-30, when the server has it on): the login ID field takes the registered address too, and
 * a code sent to that address signs in when Discord or the Bot cannot be used.
 */
export function DiscordLogin({ session, onLoggedIn }: { session: DiscordSessionResponse; onLoggedIn: () => void }) {
  const emailLogin = session.emailLogin === true;
  const [mode, setMode] = useState<'login' | 'register' | 'email'>(window.location.pathname === '/register' ? 'register' : 'login');
  const [discordDown, setDiscordDown] = useState(false);
  const [loginId, setLoginId] = useState('');
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [initialLoginId, setInitialLoginId] = useState('');
  const [code, setCode] = useState('');
  const [studentId, setStudentId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The password was right and the account asks for its second factor (2026-12-12): the next step, in this browser.
  const [mfa, setMfa] = useState<MfaLoginRequired['mfa'] | null>(null);
  const { minLength, maxLength } = session.passwordPolicy;

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setDiscordDown(false);
    try {
      await action();
    } catch (err) {
      const failure = toFailure(err);
      setError(failure.message);
      // The Bot host did not answer: the student ID cannot sign in now, the registered address can.
      if (failure.status === 503) setDiscordDown(true);
    } finally {
      setBusy(false);
    }
  }

  const switchTo = (next: 'login' | 'register' | 'email') => {
    setError(null);
    setDiscordDown(false);
    setMode(next);
  };

  const done = () => {
    setPassword('');
    setConfirmation('');
    if (window.location.pathname === '/register' || window.location.pathname === '/login') window.history.replaceState(null, '', '/');
    onLoggedIn();
  };

  const submitLogin = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const answer = await api<{ ok: true } | MfaLoginRequired>('POST', '/api/auth/login', { loginId: loginId.trim(), password });
      if ('mfa' in answer) {
        setPassword('');
        setMfa(answer.mfa);
        return;
      }
      done();
    });
  };

  const length = [...password].length;
  const passwordProblem = length > 0 && length < minLength ? `パスワードは ${minLength} 文字以上にしてください。` : length > maxLength ? `パスワードは ${maxLength} 文字以内にしてください。` : null;
  const mismatch = confirmation.length > 0 && confirmation !== password;
  const submitRegister = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const answer = await api<{ ok: true } | MfaLoginRequired>('POST', '/api/auth/register', { initialLoginId: initialLoginId.trim().toLowerCase(), code: code.trim(), studentId: studentId.trim(), password });
      // A password reset by /register keeps the second factor: it is asked here too.
      if ('mfa' in answer) {
        setPassword('');
        setConfirmation('');
        setMfa(answer.mfa);
        return;
      }
      done();
    });
  };

  if (mfa) {
    const finish = async (factor: SecondFactorInput) => {
      await api('POST', '/api/auth/mfa/login', { challengeId: mfa.challengeId, factor });
      setMfa(null);
      done();
    };
    return (
      <main className="login account-login" data-testid="discord-login">
        <div className="account-form">
          <SecondFactorForm
            title="2段階認証"
            methods={mfa.methods}
            passkey={async () => (await api<{ passkey: PasskeyRequestOptions }>('POST', '/api/auth/mfa/login/passkey', { challengeId: mfa.challengeId })).passkey}
            onFactor={finish}
            sendEmailCode={() => api<MfaEmailCodeSent>('POST', '/api/auth/mfa/login/email', { challengeId: mfa.challengeId })}
            testId="login-second-factor"
            intro={<p className="hint">パスワードを確認しました。登録したパスキーか認証アプリで、本人であることを確かめてください。確かめたこのブラウザでは、30 日間は 2 段目を求めません。</p>}
            footer={
              <>
                <p className="hint">パスキーも認証アプリも使えず、ログイン用メールも受け取れないときは、委員会の権限設定者に連絡し、本人からの依頼であることを確かめてもらってから、2段目を解除してもらってください。</p>
                <button type="button" className="secondary" onClick={() => { setMfa(null); setError(null); }}>
                  ログインへ戻る
                </button>
              </>
            }
          />
        </div>
      </main>
    );
  }

  if (mode === 'email') return <EmailCodeLogin initialEmail={looksLikeEmail(loginId) ? loginId.trim() : ''} onBack={() => switchTo('login')} onLoggedIn={done} />;

  return (
    <main className="login account-login" data-testid="discord-login">
      {mode === 'login' && <CardReaderLogin onLoggedIn={onLoggedIn} />}
      {mode === 'login' ? (
        <form className="account-form" onSubmit={submitLogin}>
          <h2>ログイン</h2>
          <p className="hint">
            医薬祭アカウントの{emailLogin ? '学籍番号（またはログイン用のメールアドレス）' : '学籍番号'}とパスワードを入力してください。この端末では {session.sessionDays} 日間ログインしたままになります。
          </p>
          <label>
            {emailLogin ? '学籍番号またはメールアドレス' : '学籍番号'}
            <input
              value={loginId}
              onChange={(e) => setLoginId(e.target.value)}
              autoComplete="username"
              inputMode={emailLogin ? 'email' : 'text'}
              autoCapitalize={emailLogin ? 'none' : 'characters'}
              required
              maxLength={emailLogin ? 254 : 64}
            />
          </label>
          <label>
            パスワード
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required maxLength={1024} />
          </label>
          <button type="submit" disabled={busy}>
            ログイン
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
              {discordDown && emailLogin && ' 学籍番号の代わりにメールアドレスでログインするか、「メールでログイン」を使ってください。'}
            </p>
          )}
          {emailLogin && (
            <>
              <button type="button" className="secondary" onClick={() => switchTo('email')} data-testid="email-login-open">
                メールでログイン
              </button>
              <p className="hint">Discord や Bot が止まっているときは、登録したメールアドレスに届くコードでログインできます。</p>
            </>
          )}
          <p className="hint">
            はじめて使うとき・パスワードを忘れたときは、医薬祭の Discord サーバーで <code>/register</code> を実行し、届いた DM のログインIDと登録コードで初回登録してください。
          </p>
          <button type="button" className="secondary" onClick={() => switchTo('register')}>
            初回登録へ
          </button>
        </form>
      ) : (
        <form className="account-form" onSubmit={submitRegister}>
          <h2>初回登録</h2>
          <p className="hint">
            Bot から届いた DM のログインIDと登録コードを入力し、学籍番号とパスワードを設定してください。<code>/register</code> のコードは 30 分間有効です。
          </p>
          <label>
            ログインID（DM に書かれた iy- で始まる番号）
            <input value={initialLoginId} onChange={(e) => setInitialLoginId(e.target.value)} placeholder="iy-00000000" autoComplete="off" required maxLength={16} />
          </label>
          <label>
            登録コード（8 桁）
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required maxLength={16} />
          </label>
          <label>
            学籍番号（次回からのログインID）
            <input value={studentId} onChange={(e) => setStudentId(e.target.value)} autoComplete="username" autoCapitalize="characters" maxLength={32} placeholder="登録済みの人・委員会の名簿にある人は空欄でも可" />
          </label>
          <label>
            パスワード（{minLength}〜{maxLength} 文字）
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required maxLength={1024} />
          </label>
          <label>
            パスワード（確認）
            <input type="password" value={confirmation} onChange={(e) => setConfirmation(e.target.value)} autoComplete="new-password" required maxLength={1024} />
          </label>
          {(passwordProblem || mismatch) && <p className="status error">{passwordProblem ?? 'パスワードが一致しません。'}</p>}
          <button type="submit" disabled={busy || !!passwordProblem || mismatch || confirmation.length === 0}>
            登録してログイン
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          <button type="button" className="secondary" onClick={() => switchTo('login')}>
            ログインへ戻る
          </button>
        </form>
      )}
    </main>
  );
}

/**
 * Sign-in by a code sent to the login e-mail: the address, then the code from the mail, in this browser. The server
 * answers the same whether or not the address is registered, so the screen says where the code goes only if it is.
 */
function EmailCodeLogin({ initialEmail, onBack, onLoggedIn }: { initialEmail: string; onBack: () => void; onLoggedIn: () => void }) {
  const [email, setEmail] = useState(initialEmail);
  const [challenge, setChallenge] = useState<{ id: string; email: string; until: number } | null>(null);
  // The last code asked for. Within a minute the server sends no new mail, and a new request would end the code already
  // on its way (the browser keeps one request): the screen goes back to that code instead.
  const [last, setLast] = useState<{ id: string; email: string; at: number; until: number } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const wait = last ? Math.max(0, Math.ceil((last.at + RESEND_GAP_MS - now) / 1000)) : 0;
  useEffect(() => {
    if (wait <= 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 1000);
    return () => window.clearTimeout(timer);
  }, [wait, now]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  const send = (e?: FormEvent) => {
    e?.preventDefault();
    const sentTo = email.trim();
    const same = last && normalizeLoginEmail(sentTo) !== null && normalizeLoginEmail(sentTo) === normalizeLoginEmail(last.email);
    if (same && Date.now() - last.at < RESEND_GAP_MS && last.until > Date.now()) {
      setError(null);
      setChallenge({ id: last.id, email: last.email, until: last.until });
      return;
    }
    void run(async () => {
      const answer = await api<EmailCodeResponse>('POST', '/api/auth/email/code', { email: sentTo });
      const at = Date.now();
      const until = at + answer.expiresInSeconds * 1000;
      setLast({ id: answer.challengeId, email: sentTo, at, until });
      setNow(at);
      setChallenge({ id: answer.challengeId, email: sentTo, until });
      setCode('');
    });
  };

  const verify = (e: FormEvent) => {
    e.preventDefault();
    if (!challenge) return;
    void run(async () => {
      await api('POST', '/api/auth/email/login', { challengeId: challenge.id, code: code.trim() });
      onLoggedIn();
    });
  };

  const until = challenge ? new Date(challenge.until).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';

  return (
    <main className="login account-login" data-testid="discord-login">
      {!challenge ? (
        <form className="account-form" onSubmit={send} data-testid="email-login">
          <h2>メールでログイン</h2>
          <p className="hint">ログイン用に登録したメールアドレスに、ログインコード（8 桁）を送信します。</p>
          <label>
            メールアドレス
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" inputMode="email" autoCapitalize="none" required maxLength={254} />
          </label>
          <button type="submit" disabled={busy}>
            {busy ? '送信中…' : 'コードを送信'}
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          <p className="hint">登録されていないアドレスには届きません。登録は 設定 › アカウント で行うか、権限管理者に依頼してください。</p>
          <button type="button" className="secondary" onClick={onBack}>
            ログインへ戻る
          </button>
        </form>
      ) : (
        <form className="account-form" onSubmit={verify} data-testid="email-login-code">
          <h2>コードの入力</h2>
          <p className="status" role="status">
            {challenge.email} が登録済みなら、ログインコードを送信しました。{until} までに 8 桁を入力してください。
          </p>
          <label>
            ログインコード（8 桁）
            <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" required maxLength={16} />
          </label>
          <button type="submit" disabled={busy}>
            ログイン
          </button>
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          <p className="hint">届かないときは、迷惑メールのフォルダを確認してください。再送信すると、前のコードは使えなくなります。</p>
          <button type="button" className="secondary" disabled={busy || wait > 0} onClick={() => send()}>
            {wait > 0 ? `コードを再送信（あと ${wait} 秒）` : 'コードを再送信'}
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setChallenge(null);
              setError(null);
            }}
          >
            アドレスを入力し直す
          </button>
        </form>
      )}
    </main>
  );
}
