import { useCallback, useEffect, useRef, useState } from 'react';
import type { BankCheckResponse, BankConnectionState, BankStartResponse, BankStatusResponse } from '../../../shared/bank';
import { api, fmtDate, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { Facts } from '../books/common';
import { ImpactNote } from '../ImpactNote';
import { LoadStatus } from '../LoadStatus';
import { BankConnectionTest } from './BankConnectionTest';
import { takeBankReturnResult } from './return-flow';
import '../payments/payments.css';
import './bank.css';

const STATE_LABEL: Record<BankConnectionState, string> = { disconnected: '未接続', connected: '接続済み', expired: '期限切れ', reconnect_required: '要再接続' };
const STATE_TONE: Record<BankConnectionState, string> = { disconnected: '', connected: 'paid', expired: 'partial', reconnect_required: 'short' };
const SCOPE_LABEL: Record<string, string> = { 'private:account': '口座の照会（残高・入出金明細）', 'private:virtual-account': '振込入金口座の照会・発行・変更' };
const yen = (n: number) => `${n.toLocaleString('ja-JP')} 円`;

type Busy = 'connect' | 'check' | 'disconnect' | null;

/**
 * 銀行の連携 (2026-11-06): the state of the connection to the bank's API and its three actions. 権限管理者 connect
 * (the browser goes to the bank and comes back to /bank/callback) and disconnect; 会計を見る check the connection.
 * Nobody else sees the panel (the status answers 403). No token is ever on this screen.
 */
export function BankPanel({ onAvailable }: { onAvailable?: (available: boolean) => void } = {}) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<BankStatusResponse>('GET', '/api/bank/status', undefined, signal);
    },
    [refresh],
  );
  const status = useLoader(load);
  const [busy, setBusy] = useState<Busy>(null);
  // The result of the return from the bank (set by the /bank/callback screen) shows here once.
  const [result, setResult] = useState<{ text: string; error: boolean } | null>(() => takeBankReturnResult());
  const [checked, setChecked] = useState<BankCheckResponse | null>(null);
  const ref = useRef<HTMLElement>(null);
  const cameBack = useRef(result !== null);

  useEffect(() => {
    if (cameBack.current && status.data) {
      cameBack.current = false;
      ref.current?.scrollIntoView({ block: 'start' });
    }
  }, [status.data]);

  const s = status.data;
  // Not for this person (403), not on this server (404), or not set up and not theirs to set up: no part at all.
  const absent = status.error?.status === 403 || (status.error?.status === 404 && !s) || (!!s && !s.configured && !s.canConnect);
  const known = !status.loading || s !== null;
  useEffect(() => {
    if (known) onAvailable?.(!absent);
  }, [known, absent, onAvailable]);
  if (absent) return null;

  const connect = async () => {
    setBusy('connect');
    setResult(null);
    try {
      const { authorizeUrl } = await api<BankStartResponse>('POST', '/api/bank/oauth/start', {});
      window.location.assign(authorizeUrl);
    } catch (err) {
      setResult({ text: toFailure(err).message, error: true });
      setBusy(null);
    }
  };
  const check = async () => {
    setBusy('check');
    setResult(null);
    setChecked(null);
    try {
      setChecked(await api<BankCheckResponse>('POST', '/api/bank/check', {}));
    } catch (err) {
      setResult({ text: toFailure(err).message, error: true });
    } finally {
      setBusy(null);
      setRefresh((n) => n + 1);
    }
  };
  const disconnect = async () => {
    if (!window.confirm('銀行との接続を切ります。保存したトークンを削除するため、再接続するには銀行の画面でもう一度許可が必要です。切りますか？')) return;
    setBusy('disconnect');
    setResult(null);
    setChecked(null);
    try {
      await api<BankStatusResponse>('POST', '/api/bank/disconnect', {});
      setResult({ text: '接続を切りました。銀行側の許可は期限まで残ります。', error: false });
    } catch (err) {
      setResult({ text: toFailure(err).message, error: true });
    } finally {
      setBusy(null);
      setRefresh((n) => n + 1);
    }
  };

  const connected = s?.state === 'connected';
  // The demo's mock bank (2026-12-16): its own authorization page in this app, no real bank, no sunabar portal.
  const demo = s?.environment === 'demo';
  return (
    <section ref={ref} className="bank-panel" aria-label="銀行の連携" id="bank-connection">
      <h3>{demo ? '銀行の連携（模擬の銀行）' : '銀行の連携（GMOあおぞらネット銀行）'}</h3>
      <LoadStatus loader={status} what="銀行の連携の状態" compact />
      {s && !s.configured && (
        <p className="hint">
          このサーバーには銀行の連携が設定されていません。運用者が bank.json・クライアントシークレットのファイル・トークン用の鍵を置くと、ここから接続できます（手順は docs/bank.md）。
        </p>
      )}
      {s?.configured && (
        <>
          <p>
            <span className={`pay-badge ${STATE_TONE[s.state]}`}>{STATE_LABEL[s.state]}</span> {s.environmentLabel}
          </p>
          <Facts
            items={[
              ['許可の範囲', s.scopes.length > 0 ? s.scopes.map((x) => SCOPE_LABEL[x] ?? x).join('、') : null],
              ['接続した人', s.connectedBy && s.connectedAt ? `${s.connectedBy}（${fmtDate(s.connectedAt)}）` : null],
              ['トークンの期限', s.accessTokenExpiresAt ? `${fmtDate(s.accessTokenExpiresAt)}${s.refreshable ? '（期限前に自動で更新します）' : '（期限が来たら再接続してください）'}` : connected ? '銀行から期限の知らせがありません' : null],
              ['最後の更新', s.lastRefreshedAt ? fmtDate(s.lastRefreshedAt) : null],
            ]}
          />
          {s.lastError && (
            <p className="status error" role="alert">
              {fmtDate(s.lastError.at)}：{s.lastError.message}
            </p>
          )}
          <div className="admin-actions">
            {s.canConnect && !connected && (
              <button type="button" disabled={busy !== null} onClick={() => void connect()}>
                {busy === 'connect' ? '銀行の画面へ移動中…' : s.state === 'disconnected' ? '銀行と接続する' : '銀行と再接続'}
              </button>
            )}
            {s.canCheck && connected && (
              <button type="button" disabled={busy !== null} onClick={() => void check()}>
                {busy === 'check' ? '確認中…' : '接続を確認'}
              </button>
            )}
          </div>
          {result && (
            <p className={`status ${result.error ? 'error' : 'ok'}`} role={result.error ? 'alert' : 'status'}>
              {result.text}
            </p>
          )}
          {checked && (
            <div role="status">
              <p className="status ok">{fmtDate(checked.checkedAt)} に銀行から口座を {checked.accounts.length} 件読めました。</p>
              {checked.accounts.length > 0 && (
                <table className="bank-accounts">
                  <thead>
                    <tr>
                      <th>支店</th>
                      <th>科目</th>
                      <th>口座番号</th>
                      <th className="num">残高</th>
                    </tr>
                  </thead>
                  <tbody>
                    {checked.accounts.map((a, i) => (
                      <tr key={i}>
                        <td>{a.branchName ?? '—'}</td>
                        <td>{a.accountTypeName ?? '—'}</td>
                        <td>{a.accountNumberLast4 ? `下4桁 ${a.accountNumberLast4}` : '—'}</td>
                        <td className="num">{a.balanceYen === null ? '—' : yen(a.balanceYen)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
          {demo && (
            <p className="hint" data-testid="bank-demo-note">
              デモです。模擬の銀行につなぐだけで、実際の銀行には接続しません。読める口座と入出金明細は合成のデータです。接続したあとは、会計の入金確認の「明細を取り込む」で「銀行から（API）」を選ぶと、模擬の銀行の明細を取り込めます。
            </p>
          )}
          {s.canConnect && !connected && (
            <p className="hint">
              {demo
                ? '模擬の銀行の画面で「許可する」を押すと、接続が完了します（ログインは要りません）。'
                : '銀行の画面でログインし「許可する」を押すと、接続が完了します。60 秒以内に戻らないと許可は無効になります。'}
            </p>
          )}
          {!demo && s.canConnect && s.redirectUri && (
            <p className="hint">
              {s.environment === 'sunabar' ? (
                <>
                  銀行の画面（sunabar ポータルのアカウント設定）の Redirect_uri には <code>{s.redirectUri}</code> を登録してください。スコープは private:account と private:virtual-account だけを ON にします（振込の権限は使いません）。
                </>
              ) : (
                <>
                  銀行に届け出たリダイレクト URL が <code>{s.redirectUri}</code> と同じか確認してください。違うと接続できません（変更は銀行への届け出が必要です）。
                </>
              )}
            </p>
          )}
          {!demo && <p className="hint">サーバーを復元したときは、再接続してください。</p>}
          {s.canConnect && connected && (
            <div className="bank-disconnect">
              <ImpactNote
                quiet
                affects="銀行から明細・入金を取り込む全員（切ると、接続し直すまで取り込めません。取り込み済みの記録は残ります）"
                undo="［銀行と接続する］を押し、銀行の画面でもう一度許可します。"
              />
              <button type="button" className="secondary major" disabled={busy !== null} onClick={() => void disconnect()}>
                {busy === 'disconnect' ? '切っています…' : '接続を切る'}
              </button>
            </div>
          )}
          {s.environment === 'development' && s.canConnect && (s.canCheck ? <BankConnectionTest connected={connected} refresh={refresh} onRan={() => setRefresh((n) => n + 1)} /> : <p className="hint">銀行の接続試験を行うには、「会計を見る」の権限も必要です。</p>)}
        </>
      )}
    </section>
  );
}
