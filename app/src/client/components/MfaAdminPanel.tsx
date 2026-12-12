import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { MfaAdminResponse } from '../../shared/mfa';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './mfa.css';

/**
 * Access administrators (2026-12-12): who has a second factor, and removing a lost one after seeing the person
 * (委員長: in person, or a Discord video call with the face). Another administrator's is removed by a master only, one's
 * own never here. The administrator's own password is asked each time; the member is told by e-mail.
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
    void api('POST', '/api/auth/admin/mfa/remove', { account: person.account, password, confirmedInPerson: true })
      .then(() => {
        setMessage({ text: `${person.name} さんの2段階認証を解除しました。本人には、ログイン用メールがあれば知らせが届きます。本人に、設定 › 2段階認証 からもう一度登録してもらってください。`, error: false });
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
      <p>パスキー・認証アプリ・予備のコードをすべて無くした委員の 2段階認証を解除します。解除する前に、必ず本人に会って（または Discord のビデオ通話で顔を見て）本人であることを確かめてください。メッセージだけの依頼では解除しないでください。</p>
      <p className="hint">権限設定者・マスター管理者の分はマスター管理者だけが解除できます。自分の分はここでは解除できません。解除したことはログインの記録に残ります。</p>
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
                  <strong>{p.name}</strong>（{p.departments.join('・') || '委員'}）パスキー {p.passkeys}・認証アプリ {p.totp ? 'あり' : 'なし'}・予備のコード残り {p.backupCodesLeft}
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
                本人に会って（またはビデオ通話で顔を見て）本人であることを確かめました
              </label>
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
