import { useCallback, useState, type FormEvent } from 'react';
import type { DiscordSessionResponse, SessionResponse } from '../../shared/api';
import type { MfaEmailCodeSent, MfaFactorKind, MfaStatusResponse, PasskeyRequestOptions, SecondFactorInput } from '../../shared/mfa';
import { SITE_ROLE_LABELS, type OidcRedirect, type OidcRequestView } from '../../shared/oidc';
import { api, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { DiscordLogin } from './DiscordLogin';
import { SecondFactorForm } from './SecondFactorForm';
import './mfa.css';

interface Loaded {
  session: DiscordSessionResponse | null;
  view: OidcRequestView | null;
  methods: MfaFactorKind[];
}

/**
 * The consent page of a sign-in to another site through this app (2026-12-12): /oidc/consent#<request>. It says which
 * site and where the browser goes back, asks for what is not fresh (the password, the second factor: 委員長, within 60
 * minutes), and goes on only when the member presses the button. The request's ID is in the fragment, so it never
 * reaches a server log; the request is also tied to this browser by a cookie.
 */
export function OidcConsent() {
  const fragment = window.location.hash.replace(/^#/, '');
  const pageError = fragment.startsWith('error=') ? fragment.slice(6) : null;
  const requestId = /^oa_[a-f0-9]{32}$/.test(fragment) ? fragment : null;
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);

  // The session, then the request as this member sees it, and (when it is needed) the ways to pass the second factor.
  const load = useCallback(
    async (signal: AbortSignal): Promise<Loaded> => {
      void refresh;
      const s = await api<SessionResponse>('GET', '/api/session', undefined, signal);
      if (!('authMode' in s) || s.authMode !== 'discord') return { session: null, view: null, methods: [] };
      if (!s.user || !requestId) return { session: s, view: null, methods: [] };
      const view = await api<OidcRequestView>('POST', '/api/oidc/request/view', { requestId }, signal);
      let methods: MfaFactorKind[] = [];
      if (view.needsMfa && !view.refused) {
        const mfa = await api<MfaStatusResponse>('GET', '/api/auth/mfa', undefined, signal);
        // The code to the login e-mail (2026-12-17) only when the server says this session may use it.
        methods = [...(mfa.passkeys.length ? ['passkey' as const] : []), ...(mfa.totp ? ['totp' as const] : []), ...(mfa.emailFactor ? ['email' as const] : []), ...(mfa.backupCodesLeft ? ['backup' as const] : [])];
      }
      return { session: s, view, methods };
    },
    [requestId, refresh],
  );
  const loaded = useLoader(load);
  const session = loaded.data?.session ?? null;
  const view = loaded.data?.view ?? null;
  const methods = loaded.data?.methods ?? [];
  const problem = loaded.error ? loaded.error.message : loaded.data && !loaded.data.session ? 'このアプリでは、ほかのサイトへのログインを使えません。' : null;

  const reload = () => setRefresh((n) => n + 1);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (err) {
      setMessage(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  const leave = (path: 'approve' | 'deny') =>
    void run(async () => {
      const { redirect } = await api<OidcRedirect>('POST', `/api/oidc/request/${path}`, { requestId });
      window.location.assign(redirect);
    });

  const typePassword = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await api('POST', '/api/auth/reauth', { password });
      setPassword('');
      reload();
    });
  };

  const passFactor = async (factor: SecondFactorInput) => {
    await api('POST', '/api/auth/mfa/verify', { factor });
    reload();
  };
  const passkeyOptions = async () => (await api<{ passkey: PasskeyRequestOptions | null }>('POST', '/api/auth/mfa/verify/options', {})).passkey;
  const sendEmailCode = () => api<MfaEmailCodeSent>('POST', '/api/auth/mfa/verify/email', {});

  if (pageError) {
    const text: Record<string, string> = {
      unknown_client: 'このサイトは、ログインできるサイトとして登録されていません。',
      bad_redirect_uri: 'ログインのあとに戻る先が、登録された URL と違います。偽のサイトから来たおそれがあります。このページを閉じてください。',
      invalid_request: 'ログインの要求の形が正しくありません。',
      busy: 'ログインの要求が続いています。しばらく待ってから、もう一度やり直してください。',
    };
    return (
      <main className="login account-login" data-testid="oidc-consent">
        <div className="account-form">
          <h2>ほかのサイトへのログイン</h2>
          <p className="status error" role="alert">
            {text[pageError] ?? 'ログインを続けられません。'}
          </p>
          <a href="/">統合システムのホームへ</a>
        </div>
      </main>
    );
  }
  if (session && !session.user) return <DiscordLogin session={session} onLoggedIn={reload} />;

  return (
    <main className="login account-login" data-testid="oidc-consent">
      <div className="account-form oidc-consent">
        <h2>ほかのサイトへのログイン</h2>
        {!requestId && <p className="status error">ログインの手続きが見つかりません。ログインを始めたサイトに戻って、やり直してください。</p>}
        {problem && (
          <p className="status error" role="alert">
            {problem}
          </p>
        )}
        {view && (
          <>
            <p className="oidc-target">
              <strong>{view.clientName}</strong> に、統合システムのアカウント（{session?.user?.displayName}）でログインします。
            </p>
            <p className="hint">
              ログインのあと <strong>{view.returnHost}</strong> に戻ります。{view.role && `このサイトでの役割：${SITE_ROLE_LABELS[view.role]}`}
            </p>
            {view.refused ? (
              <>
                <p className="status warning" role="status" data-testid="oidc-refused">
                  {view.refused === 'no_role' && 'このサイトに入る役割がありません。入る必要があるときは、委員会の権限設定者に役割を付けてもらってください。'}
                  {view.refused === 'mfa_not_enrolled' && (
                    <>
                      このサイトに入るには、2段階認証（パスキーか認証アプリ）が要ります。
                      <a href="/#/settings/mfa" target="_blank" rel="noopener">
                        設定 › 2段階認証
                      </a>
                      で登録してから、もう一度ログインしてください。
                    </>
                  )}
                  {view.refused === 'temporary_staff' && '臨時スタッフのアカウントでは、このサイトに入れません。'}
                </p>
                <button type="button" className="secondary" disabled={busy} onClick={() => leave('deny')}>
                  {view.clientName} に戻る
                </button>
              </>
            ) : (
              <>
                {view.needsPassword && (
                  <form className="account-form" onSubmit={typePassword} data-testid="oidc-password">
                    <h3>パスワード</h3>
                    <p className="hint">{view.sessionWindow ? '本人であることを確かめるため、パスワードを入れてください（このログインのあいだに一度入れていれば不要です）。' : view.windowMinutes > 0 ? `本人であることを確かめるため、パスワードを入れてください（${view.windowMinutes} 分以内に入れていれば不要です）。` : 'このサイトは、その場でのパスワードの入力を求めています。'}</p>
                    <label>
                      パスワード
                      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
                    </label>
                    <button type="submit" disabled={busy}>
                      確かめる
                    </button>
                  </form>
                )}
                {!view.needsPassword && view.needsMfa && <SecondFactorForm title="2段階認証" methods={methods} passkey={passkeyOptions} onFactor={passFactor} sendEmailCode={sendEmailCode} testId="oidc-second-factor" />}
                {!view.needsPassword && !view.needsMfa && (
                  <button type="button" disabled={busy} onClick={() => leave('approve')} data-testid="oidc-approve">
                    {view.clientName} に進む
                  </button>
                )}
                <button type="button" className="secondary" disabled={busy} onClick={() => leave('deny')}>
                  ログインしないで戻る
                </button>
              </>
            )}
          </>
        )}
        {message && (
          <p className="status error" role="alert">
            {message}
          </p>
        )}
      </div>
    </main>
  );
}
