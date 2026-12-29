import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { launchUrlProblem, OIDC_CLIENT_ID, redirectUriProblem, siteUrlProblem, SITE_ROLE_LABELS, SITE_ROLES, type OidcClientInput, type OidcClientsResponse, type OidcClientView, type SiteRole } from '../../shared/oidc';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { impactText } from './ImpactNote';
import { LoadStatus } from './LoadStatus';
import './mfa.css';

interface Draft {
  id: string;
  name: string;
  redirectUris: string;
  roles: 'site' | 'none';
  roleClaim: string;
  roleValues: Record<SiteRole, string>;
  enabled: boolean;
  skipConsent: boolean;
  launchUrl: string;
  siteUrl: string;
}

const blank: Draft = { id: '', name: '', redirectUris: '', roles: 'site', roleClaim: 'roles', roleValues: { admin: 'admin', editor: 'editor', writer: 'writer' }, enabled: true, skipConsent: false, launchUrl: '', siteUrl: '' };
const toDraft = (c: OidcClientView): Draft => ({ id: c.id, name: c.name, redirectUris: c.redirectUris.join('\n'), roles: c.roles, roleClaim: c.roleClaim, roleValues: { ...c.roleValues }, enabled: c.enabled, skipConsent: c.skipConsent, launchUrl: c.launchUrl ?? '', siteUrl: c.siteUrl ?? '' });

/**
 * The sites that may sign members in through this app (2026-12-12): masters register each with its redirect URIs and
 * how the website's role is given; for the committee's own site (2026-12-13), whether the consent page may be left out
 * and the address the members' 開く button opens (on the Webサイト tab). The client's secret is a file in the machine's secrets (never on this screen); the
 * list says whether it is in place.
 */
export function OidcClientsPanel({ onAvailable }: { onAvailable?: (ok: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<OidcClientsResponse>('GET', '/api/oidc/clients', undefined, signal);
    },
    [refresh],
  );
  const data = useLoader(load);
  useEffect(() => {
    if (data.data) onAvailable?.(true);
    else if (data.error && [403, 404].includes(data.error.status)) onAvailable?.(false);
  }, [data.data, data.error, onAvailable]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const uris = draft ? draft.redirectUris.split('\n').map((u) => u.trim()).filter(Boolean) : [];
  const uriProblem = uris.map(redirectUriProblem).find(Boolean) ?? null;
  // The two parts of the committee's own site go with the website's role only (the server refuses them otherwise).
  const site = draft?.roles === 'site';
  const launchUrl = site ? (draft?.launchUrl.trim() ?? '') : '';
  const launchProblem = launchUrl ? launchUrlProblem(launchUrl) : null;
  const siteUrl = site ? (draft?.siteUrl.trim() ?? '') : '';
  const siteUrlError = siteUrl ? siteUrlProblem(siteUrl) : null;
  const idProblem = draft && !editing && draft.id && !OIDC_CLIENT_ID.test(draft.id) ? 'ID は英小文字・数字・- にしてください。' : null;

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!draft || !data.data) return;
    setBusy(true);
    setMessage(null);
    const body: OidcClientInput = { name: draft.name.trim(), redirectUris: uris, roles: draft.roles, roleClaim: draft.roleClaim.trim(), roleValues: draft.roleValues, enabled: draft.enabled, skipConsent: site && draft.skipConsent, launchUrl: launchUrl || null, siteUrl: siteUrl || null, expectedVersion: data.data.version };
    void api<OidcClientsResponse>('PUT', `/api/oidc/clients/${encodeURIComponent(draft.id)}`, body)
      .then(() => {
        setMessage({ text: `${draft.name} を保存しました。`, error: false });
        setDraft(null);
        setEditing(null);
        setRefresh((n) => n + 1);
      })
      .catch((err: unknown) => setMessage({ text: toFailure(err).message, error: true }))
      .finally(() => setBusy(false));
  };

  const remove = (c: OidcClientView) => {
    const ask = impactText(`${c.name} を削除しますか？`, {
      affects: `統合システムのアカウントで ${c.name} にログインする全員（ログインできなくなります）`,
      undo: '［サイトを追加］から、同じ ID・戻り先・役割で登録し直します。',
    });
    if (!data.data || !window.confirm(ask)) return;
    setBusy(true);
    void api('POST', `/api/oidc/clients/${encodeURIComponent(c.id)}/delete`, { expectedVersion: data.data.version })
      .then(() => {
        setMessage({ text: `${c.name} を削除しました。`, error: false });
        setRefresh((n) => n + 1);
      })
      .catch((err: unknown) => setMessage({ text: toFailure(err).message, error: true }))
      .finally(() => setBusy(false));
  };

  const d = data.data;
  return (
    <section className="oidc-clients" aria-labelledby="oidc-clients-title" data-testid="oidc-clients">
      <h3 id="oidc-clients-title">ほかのサイトのログイン</h3>
      <p>統合システムのアカウントでログインできるサイト（OpenID Connect のクライアント）を登録します。登録したサイトにだけ答えます。ログインには、そのときのログインのあいだにパスワードと 2段階認証を入れたことが必要です（サイトがもっと短い時間を求めれば、そちら）。</p>
      <LoadStatus loader={data} what="登録したサイト" />
      {d && (
        <>
          <p className="hint">{d.issuer ? `発行元：${d.issuer}（発見の文書：${d.discovery}）` : '発行元は止まっています（鍵の置き場 SMM_OIDC_DIR が設定されていません）。登録だけはできます。'}</p>
          <ul className="oidc-client-list">
            {d.clients.map((c) => (
              <li key={c.id} data-testid="oidc-client-row">
                <div>
                  <strong>{c.name}</strong>（ID：<code>{c.id}</code>）{c.enabled ? '' : '・停止中'}
                </div>
                <div className="hint">戻り先：{c.redirectUris.join('、')}</div>
                <div className="hint">
                  役割：{c.roles === 'site' ? `Webサイトの役割を「${c.roleClaim}」で渡す（${SITE_ROLES.map((r) => `${SITE_ROLE_LABELS[r]}＝${c.roleValues[r]}`).join('・')}）。役割の無い人は入れない` : '渡さない'}
                </div>
                {c.roles === 'site' && (c.skipConsent || c.launchUrl || c.siteUrl) && (
                  <div className="hint">
                    {c.skipConsent ? '同意の画面：条件がそろえば出さない（委員会のサイト）' : '同意の画面：毎回出す'}
                    {c.launchUrl ? `・開く URL：${c.launchUrl}` : ''}
                    {c.siteUrl ? `・公開サイト：${c.siteUrl}` : ''}
                  </div>
                )}
                <div className={c.secretReady ? 'hint' : 'status warning'}>{c.secretReady ? 'クライアントの秘密：置いてあります' : `クライアントの秘密がありません（サーバーの鍵の置き場に clients/${c.id}.secret を置くまで、このサイトはログインを終えられません）`}</div>
                <div className="hint">
                  {fmtDate(c.updatedAt)} {c.updatedByName ?? ''} が保存
                </div>
                <button
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => {
                    setDraft(toDraft(c));
                    setEditing(c.id);
                  }}
                >
                  編集
                </button>
                <button type="button" className="secondary major" disabled={busy} onClick={() => remove(c)}>
                  削除
                </button>
              </li>
            ))}
          </ul>
          {!draft && (
            <button
              type="button"
              onClick={() => {
                setDraft(blank);
                setEditing(null);
              }}
            >
              サイトを追加
            </button>
          )}
          {draft && (
            <form className="account-form" onSubmit={save} data-testid="oidc-client-form">
              <h4>{editing ? `${draft.name} を編集` : 'サイトを追加'}</h4>
              <label>
                ID（クライアントの ID。英小文字・数字・-）
                <input value={draft.id} onChange={(e) => setDraft({ ...draft, id: e.target.value })} disabled={!!editing} maxLength={40} required pattern="[a-z0-9][a-z0-9-]*" />
              </label>
              {idProblem && <p className="field-error">{idProblem}</p>}
              <label>
                表示名（ログインの画面に出る名前）
                <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} maxLength={40} required />
              </label>
              <label>
                戻り先の URL（1 行に 1 つ。完全に一致したものだけ受け付けます）
                <textarea value={draft.redirectUris} onChange={(e) => setDraft({ ...draft, redirectUris: e.target.value })} rows={3} required />
              </label>
              {uriProblem && <p className="field-error">{uriProblem}</p>}
              <label>
                役割の出し方
                <select value={draft.roles} onChange={(e) => setDraft({ ...draft, roles: e.target.value as 'site' | 'none' })}>
                  <option value="site">Webサイトの役割を渡す（役割の無い人は入れない）</option>
                  <option value="none">渡さない</option>
                </select>
              </label>
              {draft.roles === 'site' && (
                <>
                  <label>
                    役割の主張の名前
                    <input value={draft.roleClaim} onChange={(e) => setDraft({ ...draft, roleClaim: e.target.value })} maxLength={32} required />
                  </label>
                  {SITE_ROLES.map((r) => (
                    <label key={r}>
                      {SITE_ROLE_LABELS[r]}の値
                      <input value={draft.roleValues[r]} onChange={(e) => setDraft({ ...draft, roleValues: { ...draft.roleValues, [r]: e.target.value } })} maxLength={40} required />
                    </label>
                  ))}
                  <label className="checkbox">
                    <input type="checkbox" checked={draft.skipConsent} onChange={(e) => setDraft({ ...draft, skipConsent: e.target.checked })} aria-describedby="oidc-skip-consent-help" />
                    同意の画面を出さない（委員会のサイト）
                  </label>
                  <p className="hint" id="oidc-skip-consent-help">
                    次がすべてそろうときだけ省き、そのままサイトに戻します：この端末でアプリにログイン中、このログインのあいだにパスワードと 2段階認証を入れた、その委員に役割がある、サイトが入れ直しを求めていない。そろわなければ、今までどおり同意の画面を出します。省いたことはログインの記録に残ります。委員会が運営するサイトにだけ使ってください。
                  </p>
                  <label>
                    開く URL（任意。https）
                    <input type="url" inputMode="url" value={draft.launchUrl} onChange={(e) => setDraft({ ...draft, launchUrl: e.target.value })} maxLength={512} aria-describedby="oidc-launch-url-help" />
                  </label>
                  <p className="hint" id="oidc-launch-url-help">
                    入れると、このサイトの役割を持つ委員に、「Webサイト」タブで［{draft.name.trim() || '表示名'}を開く］ボタンが出ます。別のタブで開きます。
                  </p>
                  {launchProblem && <p className="field-error">{launchProblem}</p>}
                  <label>
                    公開サイトのアドレス（任意。https）
                    <input type="url" inputMode="url" value={draft.siteUrl} onChange={(e) => setDraft({ ...draft, siteUrl: e.target.value })} maxLength={512} aria-describedby="oidc-site-url-help" />
                  </label>
                  <p className="hint" id="oidc-site-url-help">
                    入れると、「Webサイト」タブに［サイトを見る］ボタンが出ます（例：https://iyakusai.com/）。
                  </p>
                  {siteUrlError && <p className="field-error">{siteUrlError}</p>}
                </>
              )}
              <label className="checkbox">
                <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} />
                ログインを受け付ける
              </label>
              <button type="submit" disabled={busy || !!uriProblem || !!idProblem || !!launchProblem || !!siteUrlError}>
                保存
              </button>
              <button
                type="button"
                className="secondary"
                onClick={() => {
                  setDraft(null);
                  setEditing(null);
                }}
              >
                キャンセル
              </button>
            </form>
          )}
        </>
      )}
      {message && (
        <p className={message.error ? 'status error' : 'status ok'} role={message.error ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
    </section>
  );
}
