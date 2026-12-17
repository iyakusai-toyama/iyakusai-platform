import { useCallback } from 'react';
import { SITE_ROLE_LABELS, SITE_ROLES, type OidcLaunchersResponse, type SiteRole, type SiteRolesResponse } from '../../../shared/oidc';
import { api, type ApiFailure } from '../../api';
import { useLoader } from '../../useLoader';
import './site-editor.css';

/** Under the 開く buttons (2026-12-13): where it opens, and what the sign-in asks. */
const LAUNCH_HINT = '別のタブで開きます。統合システムのアカウントでそのまま入れます（このログインのあいだに 2段階認証をまだ入れていないときは、一度だけ入れる画面が出ます）。';

/** What each website role may do in WebGenEngine (its roles: 管理者・編集者・書き手, docs/oidc.md). */
const ROLE_CAN: Record<SiteRole, string> = {
  admin: 'ページ・記事・データを編集して公開でき、WebGenEngine の設定と利用者も管理できます。',
  editor: 'ページ・記事・データを編集して公開できます。',
  writer: 'ページ・記事・データの下書きを編集できます。公開は編集者・管理者が行います（ページと記事は WebGenEngine から公開を依頼できます）。',
};

/** The settings' parts the tab leads to (SettingsView's sections). */
const MFA_HREF = '#/settings/mfa';
const ROLES_HREF = '#/settings/siteroles';
const SITES_HREF = '#/settings/oidc';

/** The app's reading of GET /api/oidc/launchers (App.tsx keeps it: the tab's own presence rests on it too). */
export interface SiteAccessLoad {
  data: OidcLaunchersResponse | null;
  loading: boolean;
  error: ApiFailure | null;
  retry: () => void;
}

/**
 * The Webサイト tab (rebuilt 2026-12-16; before, 2026-11-23〜, the pages and posts of the 2026 editor behind this app).
 * iyakusai.com is written by WebGenEngine on its own (cms, 2026-12-16 00:47), where the members sign in with this app's
 * account (OpenID Connect, docs/oidc.md). So the tab opens it, says what this member's role lets them do there, and —
 * before they press ［開く］ — why the sign-in would be refused (no second factor) and where to put that right; access
 * administrators get the way to the roles, masters the way to the sites' registration. The pages, posts and years of the
 * site are on WebGenEngine's own screens, not repeated here.
 *
 * Who sees the tab (App.tsx): a member with a website role, and the access administrators (who give the roles).
 */
export function SiteView({ access }: { access: SiteAccessLoad }) {
  const a = access.data;
  const launchers = a?.launchers ?? [];
  const role = a?.role ?? null;
  const mfaMissing = !!a && !!role && !a.mfaEnrolled;
  // The first site's public address for ［サイトを見る］ (one site for now: WebGenEngine).
  const siteUrl = launchers.find((l) => l.siteUrl)?.siteUrl ?? null;
  // One main button (ui-guidelines §7): opening the first site; without a second factor, setting it comes first.
  const openButtons = launchers.map((l, i) => (
    <a key={l.id} className={i === 0 && !mfaMissing ? 'button' : 'button secondary'} href={l.url} target="_blank" rel="noopener noreferrer" data-testid="site-launch">
      {l.name}を開く
    </a>
  ));
  return (
    <main className="main site-main" aria-label="Webサイト">
      <section className="site-panel" aria-labelledby="site-title" data-testid="site-panel">
        <div className="site-head">
          <h2 id="site-title" className="site-title">
            Webサイト
          </h2>
          {/* The buttons keep their place while the answer is read again (useLoader keeps the last one): no blinking. */}
          <div className="site-head-actions">
            {mfaMissing && (
              <a className="button" href={MFA_HREF} data-testid="site-mfa">
                2段階認証を設定
              </a>
            )}
            {openButtons}
            {siteUrl && (
              <a className="button secondary" href={siteUrl} target="_blank" rel="noopener noreferrer" data-testid="site-view">
                サイトを見る
              </a>
            )}
          </div>
        </div>
        {launchers.length > 0 && <p className="hint">{LAUNCH_HINT}</p>}

        {access.loading && !a && (
          <p className="status loading" data-testid="site-loading">
            読み込み中…
          </p>
        )}
        {access.error && (
          <p className="status error" role="alert" data-testid="site-failed">
            Webサイトの情報を読み込めませんでした。{access.error.message}{' '}
            <button type="button" className="secondary" onClick={access.retry}>
              再読み込み
            </button>
          </p>
        )}

        {a && <Readiness access={a} />}
        {a && role && <SiteHelp />}
        {a?.manageRoles && <RoleSummary />}
      </section>
    </main>
  );
}

/** This member's role, and what stands between them and the site (the sign-in's refusals, provider.ts refusalOf). */
function Readiness({ access: a }: { access: OidcLaunchersResponse }) {
  const role = a.role;
  if (!role) {
    // The tab is there for an access administrator without a role of their own; anyone else comes only by the address.
    return (
      <section className="site-section" aria-labelledby="site-you-title" data-testid="site-no-role">
        <h3 id="site-you-title">あなたの役割</h3>
        <p>
          {a.manageRoles
            ? 'Webサイトの役割がありません。役割を付与すると、WebGenEngine を開いて編集できます（自分にも付与できます）。'
            : 'Webサイトの役割がありません。編集するには、権限設定者に役割の付与を依頼してください。'}
        </p>
      </section>
    );
  }
  return (
    <section className="site-section" aria-labelledby="site-you-title" data-testid="site-role">
      <h3 id="site-you-title">あなたの役割：{SITE_ROLE_LABELS[role]}</h3>
      <p>{ROLE_CAN[role]}</p>
      {!a.mfaEnrolled && (
        <p className="status warning" role="status" data-testid="site-mfa-missing">
          WebGenEngine に入るには、このアカウントに 2段階認証の設定が必要です。設定していないと、開いたあとのログインで断られます。上の「2段階認証を設定」から設定してください。
        </p>
      )}
      {a.launchers.length === 0 && (
        <p className="status info" role="status" data-testid="site-none-to-open">
          開けるサイトがまだありません（ログインの設定が済んでいないか、止めてあります）。
          {a.registerSites ? (
            <>
              {' '}
              <a href={SITES_HREF}>設定 › ほかのサイトのログイン</a>で、サイトの登録と「開く URL」を確認してください。
            </>
          ) : (
            ' マスター管理者に連絡してください。'
          )}
        </p>
      )}
    </section>
  );
}

/** Where things are edited now (short: WebGenEngine's own screens say the rest). */
function SiteHelp() {
  return (
    <section className="site-section" aria-labelledby="site-help-title" data-testid="site-help">
      <h3 id="site-help-title">編集のしかた</h3>
      <ul className="site-help">
        <li>ページ、出展・協賛などのデータ、ヘッダーとフッター、ブログの記事は、WebGenEngine で編集します。編集した内容は、公開するまでサイトに出ません。</li>
        <li>来年のサイトの準備や年ごとのサイトの切り替え（エディション）は、WebGenEngine で管理者が行います。</li>
      </ul>
    </section>
  );
}

/** For access administrators: how many members hold each role, and the way to give and take them (settings). */
function RoleSummary() {
  const load = useCallback((signal: AbortSignal) => api<SiteRolesResponse>('GET', '/api/oidc/site-roles', undefined, signal), []);
  const roles = useLoader(load);
  const counts = SITE_ROLES.map((r) => ({ r, n: roles.data?.people.filter((p) => p.role === r).length ?? 0 }));
  return (
    <section className="site-section" aria-labelledby="site-roles-sum-title" data-testid="site-roles-summary">
      <div className="site-section-head">
        <h3 id="site-roles-sum-title">Webサイトの役割</h3>
        <a className="button secondary" href={ROLES_HREF} data-testid="site-roles-link">
          役割を設定
        </a>
      </div>
      {roles.data && (
        <p data-testid="site-roles-counts">
          {counts.map(({ r, n }) => `${SITE_ROLE_LABELS[r]} ${n} 人`).join('・')}
        </p>
      )}
      {roles.loading && !roles.data && <p className="status loading">読み込み中…</p>}
      {roles.error && (
        <p className="status error" role="alert">
          役割の一覧を読み込めませんでした。{roles.error.message}{' '}
          <button type="button" className="secondary" onClick={roles.retry}>
            再読み込み
          </button>
        </p>
      )}
      <p className="hint">委員に役割を付与・解除するのは「設定 › 権限 › Webサイト」です。WebGenEngine に入るには、役割と 2段階認証の両方が要ります。</p>
    </section>
  );
}
