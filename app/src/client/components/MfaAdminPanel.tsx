import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { MfaAdminRemoveResponse, MfaAdminResponse } from '../../shared/mfa';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './mfa.css';

/**
 * Access administrators (2026-12-12): who has a second factor, and removing a lost one once the person is made sure of
 * (委員長: how is the administrator's call — in person, a video call, a message on LINE or Discord). Another
 * administrator's is removed by a master only, one's own never here. The administrator's own password is asked each
 * time; the member is told at their login e-mail (委員長), and the screen says when they have none.
 */
export function MfaAdminPanel({ onAvailable }: { onAvailable?: (ok: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<MfaAdminResponse>('GET', '/api/auth/admin/mfa', undefined, signal);
    },
    [refresh],
  );
  const list = useLoader(load);
  useEffect(() => {
    if (list.data) onAvailable?.(true);
    else if (list.error && [403, 404].includes(list.error.status)) onAvailable?.(false);
  }, [list.data, list.error, onAvailable]);
  const [target, setTarget] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const people = list.data?.people ?? [];
  const person = people.find((p) => p.account === target) ?? null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!person) return;
    setBusy(true);
    setMessage(null);
    void api<MfaAdminRemoveResponse>('POST', '/api/auth/admin/mfa/remove', { account: person.account, password, confirmed: true })
      .then((answer) => {
        const notice = {
          sending: '本人のログイン用メールに知らせの送信を始めました（届かなかったときは、ログインの記録に「知らせのメールの送信に失敗」と出ます。そのときは本人に直接伝えてください）。',
          no_email: 'ログイン用メールが無いため、本人への知らせは送っていません（記録には残りました）。本人に直接伝えてください。',
          off: 'このサーバーはメールを送れないため、本人への知らせは送っていません（記録には残りました）。本人に直接伝えてください。',
        }[answer.notice];
        const next = answer.notice === 'no_email' ? 'もう一度登録するには、先にログイン用メールの登録が要ります（本人が 設定 › アカウント で、または権限設定者が 設定 › ログイン用メール で）。' : '本人に、設定 › 2段階認証 からもう一度登録してもらってください。';
        setMessage({ text: `${person.name} さんの2段階認証を解除しました。${notice}${next}`, error: false });
        setTarget(null);
        setChecked(false);
        setPassword('');
        setRefresh((n) => n + 1);
      })
      .catch((err: unknown) => setMessage({ text: toFailure(err).message, error: true }))
      .finally(() => setBusy(false));
  };

  const enrolled = people.filter((p) => p.enrolled).length;
  return (
    <section className="mfa-admin" aria-labelledby="mfa-admin-title" data-testid="mfa-admin">
      <h3 id="mfa-admin-title">2段階認証の解除</h3>
      <p>パスキーも認証アプリも無くし、ログイン用メールのコードも使えない委員の 2段階認証を解除します。解除する前に、本人からの依頼であることを確かめてください。確かめ方（会う・ビデオ通話・LINE や Discord の連絡など）は、あなたが判断してください。なりすましの依頼で解除すると、パスワードだけで入れる状態になります。</p>
      <p className="hint">解除すると、本人のログイン用メールに「いつ・だれ（の役割）が解除したか」の知らせが届きます。権限設定者・マスター管理者の分はマスター管理者だけが解除できます。自分の分はここでは解除できません。解除したことはログインの記録に残ります。</p>
      <LoadStatus loader={list} what="2段階認証の一覧" />
      {list.data && (
        <>
          <p>
            登録している委員：{enrolled} 人／{people.length} 人
          </p>
          <ul className="mfa-admin-list">
            {people
              .filter((p) => p.enrolled)
              .map((p) => (
                <li key={p.account} data-testid="mfa-admin-row">
                  <strong>{p.name}</strong>（{p.departments.join('・') || '委員'}）パスキー {p.passkeys}・認証アプリ {p.totp ? 'あり' : 'なし'}・ログイン用メール {p.hasLoginEmail ? 'あり' : 'なし'}{p.backupCodesLeft > 0 ? `・予備のコード残り ${p.backupCodesLeft}` : ''}
                  {p.enrolledAt && `・登録 ${fmtDate(p.enrolledAt)}`}
                  {p.removable && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setTarget(p.account);
                        setChecked(false);
                        setMessage(null);
                      }}
                    >
                      解除…
                    </button>
                  )}
                </li>
              ))}
          </ul>
          {person && (
            <form className="account-form" onSubmit={submit} data-testid="mfa-admin-remove">
              <h4>{person.name} さんの2段階認証を解除</h4>
              <label className="checkbox">
                <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} required />
                本人からの依頼であることを確かめました
              </label>
              {!person.hasLoginEmail && (
                <p className="status warning" role="status">
                  この委員にはログイン用メールが無いため、解除の知らせは届きません（解除はできます。記録には残ります）。本人には直接伝えてください。
                </p>
              )}
              <label>
                あなたのパスワード
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required />
              </label>
              <button type="submit" className="danger" disabled={busy || !checked}>
                {busy ? '解除中…' : '解除する'}
              </button>
              <button type="button" className="secondary" onClick={() => setTarget(null)}>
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
