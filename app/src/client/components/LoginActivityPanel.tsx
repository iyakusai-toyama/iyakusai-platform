import { useCallback, useMemo, useState } from 'react';
import type { LoginActivityEventsResponse, LoginActivityResponse, LoginEventKind } from '../../shared/api';
import { api, fmtDate } from '../api';
import { useLoader } from '../useLoader';
import { usePages } from '../usePages';
import { LoadStatus } from './LoadStatus';
import { MoreButton } from './MoreButton';

const KIND: Record<LoginEventKind, string> = {
  login_ok: 'ログイン成功',
  login_failed: 'ログイン失敗',
  login_blocked: 'ログイン制限',
  password_failed: 'パスワード再入力の誤り',
  register_ok: '登録完了',
  register_failed: '登録失敗',
  register_blocked: '登録制限',
  code_issued: '登録コード発行（/register）',
  code_bulk_issued: '登録コード一斉発行',
  email_code_issued: 'メールのログインコード送信',
  email_code_failed: 'メールのログインコードの失敗',
  email_login_ok: 'メールでログイン成功',
  login_email_changed: 'ログイン用メールの変更',
  mfa_asked: '2 段目の確認を求めた',
  mfa_failed: '2 段目の誤り',
  mfa_ok: '2 段目の確認',
  mfa_changed: '2 段目の変更',
  oidc_ok: 'ほかのサイトへのログイン',
  oidc_refused: 'ほかのサイトへのログインを断った',
  mcp_connected: 'AI の接続を許可した',
  mcp_refused: 'AI の接続を断った',
  mcp_revoked: 'AI の接続を終えた',
  screen_viewed: 'みんなの画面で見た',
};

const REASON: Record<string, string> = {
  unknown_id: '該当するIDなし',
  wrong_password: 'パスワードの誤り',
  not_active: '登録が済んでいない',
  account_limit: 'アカウントの試行回数の上限',
  client_limit: '接続元の失敗回数の上限',
  wrong_code: 'コードの誤り',
  no_code: '有効なコードなし',
  unknown_email: '登録のないメールアドレス',
  send_failed: 'メールを送信できなかった',
  email_code: 'メールのコード',
  email_password: 'メールアドレスとパスワード',
  set: '登録',
  cleared: '削除した',
  self_set: '本人が変更',
  own_email: '本人のアドレスの確認',
  mfa: '2 段目（パスキー・認証アプリ）',
  passkey: 'パスキー',
  backup_code: '予備のコード',
  mfa_setup: '2 段目の登録の確認',
  totp_added: '認証アプリを追加',
  passkey_added: 'パスキーを追加',
  totp_removed: '認証アプリを削除',
  passkey_removed: 'パスキーを削除',
  mfa_cleared: '2 段目をすべて削除',
  backup_codes: '予備のコードを作り直し',
  mfa_email_code: 'メールのコード（2 段目）',
  removed_by_admin: '権限設定者が解除',
  removed_other: 'ほかの委員の 2 段目を解除',
  notice_no_email: '知らせのメールを送れない（ログイン用メールが無い）',
  notice_off: '知らせのメールを送れない（メールの送信が無効）',
  notice_failed: '知らせのメールの送信に失敗',
  consent_skipped: '同意の画面を省いた（委員会のサイト）',
  by_member: '本人が取り消した',
  by_admin: '権限設定者が取り消した',
  by_client: 'AI の側から切った',
  token_reused: '古い更新用トークンが使われたため',
  connection_limit: '接続の数の上限で、いちばん古い接続を終えた',
  rotation_not_followed: '更新用トークンの入れ替えに AI が付いてこなかったため（入れ替えない形でつないだ接続）',
};

const STATUS: Record<LoginActivityResponse['accounts'][number]['status'], string> = { active: '登録済み', pending: '登録待ち', retired: '退会' };

const FAILURE_KINDS = new Set<LoginEventKind>(['login_failed', 'login_blocked', 'password_failed', 'register_failed', 'register_blocked', 'email_code_failed', 'mfa_failed']);

type Account = LoginActivityResponse['accounts'][number];

// The accounts are listed by ログインID, as the server sends them, until a header is pressed (2027-01-01: who used the app
// last, 最後のアクセス). The times start with the newest; pressed again, the other way round (as 会計 › 帳簿, TxTable.tsx).
type SortKey = 'id' | 'login' | 'access';
interface Sort {
  key: SortKey;
  dir: 'asc' | 'desc';
}
const SORT_LABEL: Record<SortKey, string> = { id: 'ログインID', login: '最後のログイン', access: '最後のアクセス' };
const FIRST_DIR: Record<SortKey, Sort['dir']> = { id: 'asc', login: 'desc', access: 'desc' };

function sortAccounts(accounts: Account[], { key, dir }: Sort): Account[] {
  if (key === 'id') return dir === 'asc' ? accounts : [...accounts].reverse();
  const of = (a: Account) => {
    const at = key === 'login' ? a.lastLoginAt : a.lastAccessAt;
    return at === null ? null : Date.parse(at);
  };
  // Those without a time stay last either way; equal ones keep the order of ログインID (the sort is stable).
  return [...accounts].sort((a, b) => {
    const x = of(a);
    const y = of(b);
    if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1;
    return dir === 'asc' ? x - y : y - x;
  });
}

/** Access administrators: each account's sign-in record and the sign-in log, to look into failed sign-ins. */
export function LoginActivityPanel() {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<LoginActivityResponse>('GET', '/api/auth/admin/activity', undefined, signal);
    },
    [refresh],
  );
  const activity = useLoader(load);
  const [failuresOnly, setFailuresOnly] = useState(true);
  const [sort, setSort] = useState<Sort>({ key: 'id', dir: FIRST_DIR.id });
  const data = activity.data;
  const accounts = useMemo(() => sortAccounts(data?.accounts ?? [], sort), [data, sort]);
  const sortHead = (key: SortKey) => (
    <th scope="col" aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button
        type="button"
        className="th-sort"
        onClick={() => setSort((s) => ({ key, dir: s.key !== key ? FIRST_DIR[key] : s.dir === 'asc' ? 'desc' : 'asc' }))}
        data-testid={`login-activity-sort-${key}`}
      >
        {SORT_LABEL[key]}
        <span aria-hidden="true">{sort.key === key ? (sort.dir === 'asc' ? '▲' : '▼') : ''}</span>
      </button>
    </th>
  );
  const sinceOf = (read: LoginActivityEventsResponse[]) => (read.length > 1 ? (read.at(-1)!.events.at(-1)?.at ?? null) : (data?.eventsSince ?? null));
  const paged = usePages<LoginActivityEventsResponse>(data, (read) => {
    const before = sinceOf(read);
    return read.at(-1)!.moreEvents && before ? () => api<LoginActivityEventsResponse>('GET', `/api/auth/admin/activity/events/${encodeURIComponent(before)}`) : null;
  });
  const events = paged.pages.flatMap((p) => p.events).filter((e) => !failuresOnly || FAILURE_KINDS.has(e.kind));
  const since = paged.more ? sinceOf(paged.pages) : null;

  return (
    <section className="admin login-activity" aria-labelledby="login-activity-title" data-testid="login-activity">
      <h3 id="login-activity-title">ログインの記録</h3>
      <LoadStatus loader={activity} what="ログインの記録" compact />
      {data && (
        <>
          <p className="hint">
            制限: 1 アカウントあたり 10 分に {data.limits.accountTriesPer10Min} 回・24 時間にパスワードの誤り {data.limits.accountFailuresPerDay} 回まで。
            同じ接続元からの失敗は {data.limits.clientWindowMinutes} 分に {data.limits.clientFailures} 回まで。
          </p>
          <p className="hint">最後のアクセスは、アプリを最後に使った時刻です（5 分ほどずれることがあります）。ログインID・最後のログイン・最後のアクセスは、表の見出しを押すとその順に並びます（もう一度押すと逆の順）。</p>
          <button type="button" className="secondary" onClick={() => setRefresh((n) => n + 1)}>
            更新
          </button>
          <h4>アカウント</h4>
          <div style={{ overflowX: 'auto' }}>
            <table data-testid="login-activity-accounts">
              <thead>
                <tr>
                  <th>名前</th>
                  {sortHead('id')}
                  <th>状態</th>
                  {sortHead('login')}
                  {sortHead('access')}
                  <th>その後の失敗</th>
                  <th>24 時間の失敗</th>
                  <th>登録コード</th>
                </tr>
              </thead>
              <tbody>
                {accounts.map((a) => (
                  <tr key={a.initialLoginId} data-account={a.initialLoginId}>
                    <td>{a.name ?? '（名簿になし）'}</td>
                    <td>
                      {a.studentId ?? '—'}
                      <br />
                      <small>{a.initialLoginId}</small>
                    </td>
                    <td>
                      {STATUS[a.status]}
                      {a.limited && <strong>（制限中）</strong>}
                    </td>
                    <td>{a.lastLoginAt ? fmtDate(a.lastLoginAt) : '—'}</td>
                    <td>{a.lastAccessAt ? fmtDate(a.lastAccessAt) : '—'}</td>
                    <td>{a.failedSinceLogin > 0 ? <strong>{a.failedSinceLogin} 回</strong> : '0 回'}</td>
                    <td>{a.failures24h} 回</td>
                    <td>
                      {a.pendingCode
                        ? `${a.pendingCode.bulk ? '一斉発行' : '/register'}・${fmtDate(a.pendingCode.expiresAt)} まで${a.pendingCode.attempts ? `（誤り ${a.pendingCode.attempts} 回）` : ''}`
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h4>記録（{since ? `${fmtDate(since)} から` : 'すべて'}・新しい順）</h4>
          <label className="checkbox">
            <input type="checkbox" checked={failuresOnly} onChange={(e) => setFailuresOnly(e.target.checked)} />
            失敗と制限だけ表示
          </label>
          {events.length === 0 ? (
            <p className="empty">{failuresOnly ? 'この期間に失敗はありません。' : 'この期間の記録はありません。'}</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table data-testid="login-activity-events">
                <thead>
                  <tr>
                    <th>日時</th>
                    <th>内容</th>
                    <th>入力されたID</th>
                    <th>アカウント</th>
                    <th>接続元</th>
                  </tr>
                </thead>
                <tbody>
                  {events.map((e, i) => (
                    <tr key={`${e.at}-${i}`}>
                      <td>{fmtDate(e.at)}</td>
                      <td>
                        {KIND[e.kind] ?? e.kind}
                        {e.reason && <small>（{REASON[e.reason] ?? e.reason}）</small>}
                        {e.site && <small>（サイト：{e.site}）</small>}
                        {e.target && <small>（見た相手：{`${e.target.name ?? ''} ${e.target.account}`.trim()}）</small>}
                      </td>
                      <td>{e.loginId ?? '—'}</td>
                      <td>{e.account ? `${e.name ?? ''} ${e.account}`.trim() : '—'}</td>
                      <td>{e.client ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <MoreButton of={paged} label="これより前を表示" testId="login-activity-more" />
        </>
      )}
    </section>
  );
}
