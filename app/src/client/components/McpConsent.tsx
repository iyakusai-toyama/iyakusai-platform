import { useCallback, useState, type FormEvent } from 'react';
import type { DiscordSessionResponse, SessionResponse } from '../../shared/api';
import { MCP_SCOPE_LABELS, OPT_IN_MCP_SCOPES, type McpRedirect, type McpRequestView, type McpScope } from '../../shared/mcp';
import type { MfaEmailCodeSent, MfaFactorKind, MfaStatusResponse, PasskeyRequestOptions, SecondFactorInput } from '../../shared/mfa';
import { api, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { DiscordLogin } from './DiscordLogin';
import { McpRefusalText } from './McpRefusalText';
import { SecondFactorForm } from './SecondFactorForm';
import './mfa.css';

interface Loaded {
  session: DiscordSessionResponse | null;
  view: McpRequestView | null;
  methods: MfaFactorKind[];
}

const PAGE_ERRORS: Record<string, string> = {
  unknown_client: 'この AI は、接続できる AI として認められていないか、AI の公開している情報を読み取れませんでした。認められている AI なら、AI の側からもう一度接続をやり直してください。',
  bad_redirect_uri: '接続のあとに戻る先が、AI の公開している情報と違います。偽の接続のおそれがあります。このページを閉じてください。',
  invalid_request: '接続の要求の形が正しくありません。',
  busy: '接続の要求が続いています。しばらく待ってから、もう一度やり直してください。',
};

/**
 * The consent page of a connection from an AI assistant (MCP, 2026-12-18, ../../../docs/mcp.md): /mcp-auth/consent#<request>.
 * Like the sign-in to another site (OidcConsent): it says who asks (the name is the assistant's own claim, the host that
 * publishes it is its identity) and where the browser goes back, lets the member narrow the scopes, asks for what is
 * not fresh (the password, the second factor), and connects only when the member presses the button. The request's
 * ID is in the fragment, so it never reaches a server log.
 */
export function McpConsent() {
  const fragment = window.location.hash.replace(/^#/, '');
  const pageError = fragment.startsWith('error=') ? fragment.slice(6) : null;
  const requestId = /^ma_[a-f0-9]{32}$/.test(fragment) ? fragment : null;
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  // The scopes the member unticked: the view is read again after the password and the second factor, and a set of
  // what was left out keeps the choice across those reads (every scope starts ticked, but booking: OPT_IN_MCP_SCOPES
  // starts unticked and is turned on by hand, 2026-12-21).
  const [left, setLeft] = useState<ReadonlySet<McpScope>>(() => new Set(OPT_IN_MCP_SCOPES));

  const load = useCallback(
    async (signal: AbortSignal): Promise<Loaded> => {
      void refresh;
      const s = await api<SessionResponse>('GET', '/api/session', undefined, signal);
      if (!('authMode' in s) || s.authMode !== 'discord') return { session: null, view: null, methods: [] };
      if (!s.user || !requestId) return { session: s, view: null, methods: [] };
      const view = await api<McpRequestView>('POST', '/api/mcp/request/view', { requestId }, signal);
      let methods: MfaFactorKind[] = [];
      if (view.needsMfa && !view.refused) {
        const mfa = await api<MfaStatusResponse>('GET', '/api/auth/mfa', undefined, signal);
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
  const problem = loaded.error ? loaded.error.message : loaded.data && !loaded.data.session ? 'このアプリでは、AI の接続を使えません。' : null;
  const chosen = view ? view.scopes.filter((s) => !left.has(s)) : [];

  const reload = () => setRefresh((n) => n + 1);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (err) {
      const failure = toFailure(err);
      setMessage(failure.message);
      // The password or the second factor went stale while the page was open: read the request again, so the fields
      // to type them come back.
      if (failure.body?.error === 'mcp_reauth') reload();
    } finally {
      setBusy(false);
    }
  }

  const leave = (path: 'approve' | 'deny') =>
    void run(async () => {
      const body = path === 'approve' ? { requestId, scopes: chosen } : { requestId };
      const { redirect } = await api<McpRedirect>('POST', `/api/mcp/request/${path}`, body);
      window.location.assign(redirect);
    });

  const toggle = (scope: McpScope, on: boolean) =>
    setLeft((prev) => {
      const next = new Set(prev);
      if (on) next.delete(scope);
      else next.add(scope);
      return next;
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
    return (
      <main className="login account-login" data-testid="mcp-consent">
        <div className="account-form">
          <h2>AI の接続</h2>
          <p className="status error" role="alert">
            {PAGE_ERRORS[pageError] ?? 'AI の接続を続けられません。'}
          </p>
          <a href="/">統合システムのホームへ</a>
        </div>
      </main>
    );
  }
  if (session && !session.user) return <DiscordLogin session={session} onLoggedIn={reload} />;

  return (
    <main className="login account-login" data-testid="mcp-consent">
      <div className="account-form oidc-consent mcp-consent">
        <h2>AI の接続</h2>
        {!requestId && <p className="status error">接続の手続きが見つかりません。AI の側から、もう一度接続をやり直してください。</p>}
        {problem && (
          <p className="status error" role="alert">
            {problem}
          </p>
        )}
        {view && (
          <>
            {view.registered ? (
              <>
                <p className="oidc-target" data-testid="mcp-registered">
                  <strong>{view.clientName}</strong>（登録の窓口から登録した AI が名乗った名前。確かめられるのは戻り先だけです）を、統合システムのアカウント（{session?.user?.displayName}）につなぎます。
                </p>
                {view.returnUri && (
                  <div className="status warning mcp-return" role="note" data-testid="mcp-return-uri">
                    <strong>戻り先（全体）</strong>
                    <code>{view.returnUri}</code>
                    <span>この AI について確かめられたのは、この戻り先だけです。自分で AI のアプリ（Gemini など）に統合システムを追加し、いま接続を始めたときだけ許可してください。心当たりがなければ［許可しないで戻る］を押してください。</span>
                  </div>
                )}
              </>
            ) : (
              <p className="oidc-target">
                <strong>{view.clientName}</strong>（<strong>{view.clientHost}</strong> が公開している名前）を、統合システムのアカウント（{session?.user?.displayName}）につなぎます。
              </p>
            )}
            <p className="hint">
              許可したあと <strong>{view.returnHost}</strong> に戻ります。
            </p>
            {view.loopback && (
              <p className="status warning" role="note" data-testid="mcp-loopback">
                戻る先は、このパソコンで動いているプログラムです。自分で AI の接続を始めたときだけ進めてください。心当たりがなければ［許可しないで戻る］を押してください。
              </p>
            )}
            {view.refused ? (
              <>
                <p className="status warning" role="status" data-testid="mcp-refused">
                  <McpRefusalText refused={view.refused} newTab />
                </p>
                <button type="button" className="secondary" disabled={busy} onClick={() => leave('deny')}>
                  {view.clientName} に戻る
                </button>
              </>
            ) : (
              <>
                <fieldset className="mcp-scopes">
                  <legend>許可する範囲</legend>
                  {view.scopes.map((scope) => (
                    <label key={scope} className="checkbox">
                      <input type="checkbox" checked={!left.has(scope)} onChange={(e) => toggle(scope, e.target.checked)} disabled={busy} data-testid={`mcp-scope-${scope}`} />
                      {MCP_SCOPE_LABELS[scope]}
                    </label>
                  ))}
                  {chosen.length === 0 && <p className="hint">許可する範囲を 1 つ以上選んでください。</p>}
                </fieldset>
                <ul className="hint mcp-notes">
                  <li>AI はメールを送信できません。下書きを作るところまでです。</li>
                  <li>AI に読ませたメールやタスクの内容は、つないだ AI のサービスに送られます。</li>
                  <li>接続は {view.connectionDays} 日続きます。過ぎたら、AI の側からもう一度接続してください。</li>
                  <li>接続は、統合システムの「設定 › AI の接続」からいつでも取り消せます。</li>
                </ul>
                {view.needsPassword && (
                  <form className="account-form" onSubmit={typePassword} data-testid="mcp-password">
                    <h3>パスワード</h3>
                    <p className="hint">本人であることを確認するため、パスワードを入力してください（{view.windowMinutes} 分以内に入力していれば不要です）。</p>
                    <label>
                      パスワード
                      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
                    </label>
                    <button type="submit" disabled={busy}>
                      確認
                    </button>
                  </form>
                )}
                {!view.needsPassword && view.needsMfa && (
                  <SecondFactorForm
                    title="2段階認証"
                    intro={<p className="hint">{view.windowMinutes} 分以内に入力していれば不要です。</p>}
                    methods={methods}
                    passkey={passkeyOptions}
                    onFactor={passFactor}
                    sendEmailCode={sendEmailCode}
                    testId="mcp-second-factor"
                  />
                )}
                {!view.needsPassword && !view.needsMfa && (
                  <button type="button" disabled={busy || chosen.length === 0} onClick={() => leave('approve')} data-testid="mcp-approve">
                    接続を許可する
                  </button>
                )}
                <button type="button" className="secondary" disabled={busy} onClick={() => leave('deny')}>
                  許可しないで戻る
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
