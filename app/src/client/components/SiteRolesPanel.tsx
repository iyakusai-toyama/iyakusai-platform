import { useCallback, useEffect, useState } from 'react';
import { SITE_ROLE_LABELS, SITE_ROLES, type SiteRole, type SiteRolesResponse } from '../../shared/oidc';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './mfa.css';

/**
 * The website's roles (2026-12-12; WebGenEngine's, iyakusai.com since 2026-12-16): 管理者・編集者・書き手 per member, given by access administrators. The
 * website's editor reads the role at each sign-in through this app (a member without one is refused there). The
 * website of 2026 keeps its own list (書ける人・公開できる人), not this one.
 */
export function SiteRolesPanel({ onAvailable }: { onAvailable?: (ok: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<SiteRolesResponse>('GET', '/api/oidc/site-roles', undefined, signal);
    },
    [refresh],
  );
  const data = useLoader(load);
  useEffect(() => {
    if (data.data) onAvailable?.(true);
    else if (data.error && [403, 404].includes(data.error.status)) onAvailable?.(false);
  }, [data.data, data.error, onAvailable]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [filter, setFilter] = useState<'all' | 'given'>('given');

  const change = (account: string, name: string, role: SiteRole | null) => {
    if (!data.data) return;
    setBusy(account);
    setMessage(null);
    void api<SiteRolesResponse>('PUT', '/api/oidc/site-roles', { account, role, expectedVersion: data.data.version })
      .then(() => {
        setMessage({ text: role ? `${name} さんを${SITE_ROLE_LABELS[role]}にしました。次に Web サイトの編集画面へログインするときから効きます。` : `${name} さんの役割を解除しました。編集画面にログイン中なら、そのセッションが切れたあとは入れません。`, error: false });
        setRefresh((n) => n + 1);
      })
      .catch((err: unknown) => {
        setMessage({ text: toFailure(err).message, error: true });
        setRefresh((n) => n + 1);
      })
      .finally(() => setBusy(null));
  };

  const people = data.data?.people ?? [];
  const shown = filter === 'given' ? people.filter((p) => p.role) : people;
  return (
    <section className="site-roles" aria-labelledby="site-roles-title" data-testid="site-roles">
      <h3 id="site-roles-title">Webサイトの役割</h3>
      <p>Webサイトの編集画面（WebGenEngine）に、統合システムのアカウントで入れる人と役割を決めます。入るときは 2段階認証が必要です。</p>
      <ul className="hint">
        <li>管理者：編集画面の設定と利用者を管理し、公開もできる</li>
        <li>編集者：記事やページを書いて公開できる</li>
        <li>書き手：記事やページを書き、公開を依頼する</li>
      </ul>
      <p className="hint">役割を外しても、編集画面にログイン中の人はそのセッションが切れるまで入れます（すぐ止めたいときは、編集画面の管理者が利用者を無効にしてください）。</p>
      <LoadStatus loader={data} what="Web サイトの役割" />
      {data.data && (
        <>
          <div className="chip-row" role="group" aria-label="表示する委員">
            <button type="button" className={filter === 'given' ? '' : 'secondary'} aria-pressed={filter === 'given'} onClick={() => setFilter('given')}>
              役割のある人（{people.filter((p) => p.role).length}）
            </button>
            <button type="button" className={filter === 'all' ? '' : 'secondary'} aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>
              全員（{people.length}）
            </button>
          </div>
          {shown.length === 0 && <p className="status">役割のある人はまだいません。「全員」から選んでください。</p>}
          <ul className="site-roles-list">
            {shown.map((p) => (
              <li key={p.account} data-testid="site-role-row">
                <span>
                  <strong>{p.name}</strong>（{p.departments.join('・') || '委員'}）{p.self && '（自分）'}
                </span>
                <label>
                  <span className="visually-hidden">{p.name} さんの役割</span>
                  <select value={p.role ?? ''} disabled={busy !== null} onChange={(e) => change(p.account, p.name, (e.target.value || null) as SiteRole | null)}>
                    <option value="">なし</option>
                    {SITE_ROLES.map((r) => (
                      <option key={r} value={r}>
                        {SITE_ROLE_LABELS[r]}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            ))}
          </ul>
          {data.data.history.length > 0 && (
            <details>
              <summary>最近の変更</summary>
              <ul>
                {data.data.history.slice(0, 20).map((h, i) => (
                  <li key={i}>
                    {fmtDate(h.at)} {h.actorName} が {h.targetName} を {h.before ? SITE_ROLE_LABELS[h.before] : 'なし'} → {h.after ? SITE_ROLE_LABELS[h.after] : 'なし'}
                  </li>
                ))}
              </ul>
            </details>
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
