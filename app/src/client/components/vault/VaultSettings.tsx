import { useCallback, useState } from 'react';
import { fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { ImpactNote } from '../ImpactNote';
import { LoadStatus } from '../LoadStatus';
import { VAULT_AWAY_MINUTES, type VaultSettingsResponse } from '../../../shared/vault';
import { vaultApi } from './vaultApi';

const SETTINGS_URL = '/api/vault/settings';

/**
 * The book's setting (2026-12-24), an access administrator's: whether each opening needs the second factor. Who would
 * be shut out is named before it is turned on; turning it off, which weakens the book, asks once.
 */
export function VaultSettings({ onChanged, onFail }: { onChanged: (required: boolean) => void; onFail: (err: unknown) => void }) {
  const load = useCallback((signal: AbortSignal) => vaultApi<VaultSettingsResponse>('GET', SETTINGS_URL, undefined, signal), []);
  const loader = useLoader(load);
  const [saved, setSaved] = useState<VaultSettingsResponse | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const data = saved ?? loader.data;
  const change = async (required: boolean) => {
    setBusy(true);
    try {
      setSaved(await vaultApi<VaultSettingsResponse>('PUT', SETTINGS_URL, { secondFactorRequired: required }));
      setConfirm(false);
      onChanged(required);
    } catch (err) {
      onFail(err);
    } finally {
      setBusy(false);
    }
  };
  const missing = data?.notEnrolled ?? [];
  return (
    <section className="vault-settings" aria-labelledby="vault-settings-title" data-testid="vault-settings">
      <div className="vault-settings-head">
        <h4 id="vault-settings-title">開くたびの2段階認証</h4>
        {data && (
          <span className={`status ${data.secondFactorRequired ? 'ok' : 'info'}`} data-testid="vault-settings-state">
            {data.secondFactorRequired ? '必須' : '求めない'}
          </span>
        )}
      </div>
      <p className="hint">
        必須にすると、パスワード帳を開くたびに、パスキーや認証アプリなどで本人確認をします。ログインのパスワードの入力は今までどおりです。ブラウザーの別のタブから {VAULT_AWAY_MINUTES} 分以内に戻ったときは、もう一度求めません。
      </p>
      <LoadStatus loader={loader} what="設定" compact />
      {data && (
        <>
          {missing.length > 0 && (
            <p className="status warning" data-testid="vault-settings-missing">
              パスワード帳を使える {data.openers} 人のうち、{missing.length} 人が2段階認証を登録していません：{missing.join('、')}。
              {data.secondFactorRequired ? 'この人たちは、登録するまでパスワード帳を開けません。' : '必須にすると、この人たちは登録するまでパスワード帳を開けません。'}
              登録は、本人が「設定 › 2段階認証」で行います。
            </p>
          )}
          <div className="admin-actions">
            {!data.secondFactorRequired ? (
              data.viewerEnrolled ? (
                <button type="button" disabled={busy} onClick={() => void change(true)} data-testid="vault-settings-on">
                  {busy ? '変更中…' : '2段階認証を必須にする'}
                </button>
              ) : (
                <p className="vault-keep">
                  必須にするには、先に自分の2段階認証を登録してください。<a href="#/settings/mfa">2段階認証を登録</a>
                </p>
              )
            ) : confirm ? (
              <div role="group" aria-label="2段階認証の必須をやめる確認">
                <ImpactNote affects={`パスワード帳を使える ${data.openers} 人（ログインのパスワードだけで開けるようになります）`} undo="［2段階認証を必須にする］で、いつでも必須に戻せます。" />
                <div className="admin-actions">
                  <button type="button" className="danger" disabled={busy} onClick={() => void change(false)} data-testid="vault-settings-off-go">
                    {busy ? '変更中…' : '必須をやめる'}
                  </button>
                  <button type="button" className="secondary" disabled={busy} onClick={() => setConfirm(false)}>
                    キャンセル
                  </button>
                </div>
              </div>
            ) : (
              <button type="button" className="secondary major" onClick={() => setConfirm(true)} data-testid="vault-settings-off">
                必須をやめる
              </button>
            )}
          </div>
          {data.changedAt && (
            <p className="hint">
              最後の変更 {fmtDate(data.changedAt)}（{data.changedByName}）
            </p>
          )}
        </>
      )}
    </section>
  );
}
