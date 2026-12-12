import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { MfaAddedResponse, MfaSetupResponse, MfaStatusResponse, MfaTotpBeginResponse, PasskeyCreationOptions, PasskeyRequestOptions, SecondFactorInput } from '../../shared/mfa';
import { encodeQr, qrPath } from '../../shared/qr';
import { api, fmtDate, toFailure } from '../api';
import { createPasskey, passkeyFailureMessage, passkeysSupported } from '../passkey';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';
import './mfa.css';
import { SecondFactorForm } from './SecondFactorForm';

/**
 * The member's own second factor (2026-12-12): passkeys first, an authenticator app as well, and backup codes. A
 * change starts with the password, then the proof — a code to the login e-mail for the first factor, the current
 * factor afterwards — and is open for 10 minutes. A lost one is removed by an access administrator who made sure the
 * request is the person's own (how is theirs to judge; no self-service way around it: /register does not remove it).
 */
export function MfaPanel({ onChanged, onAvailable }: { onChanged: () => void; onAvailable?: (ok: boolean) => void }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<MfaStatusResponse>('GET', '/api/auth/mfa', undefined, signal);
    },
    [refresh],
  );
  const status = useLoader(load);
  useEffect(() => {
    if (status.data) onAvailable?.(true);
    else if (status.error && [403, 404].includes(status.error.status)) onAvailable?.(false);
  }, [status.data, status.error, onAvailable]);
  // The setup in progress: the proof asked (then null once given) and until when changes are open.
  const [setup, setSetup] = useState<MfaSetupResponse | null>(null);
  const [openUntil, setOpenUntil] = useState<number | null>(null);
  const [password, setPassword] = useState('');
  const [emailCode, setEmailCode] = useState('');
  const [totp, setTotp] = useState<MfaTotpBeginResponse | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [label, setLabel] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const s = status.data;
  // Open once the proof was given; when the 10 minutes run out the server says so and the panel starts again.
  const open = !!setup && openUntil !== null;

  const reset = () => {
    setSetup(null);
    setOpenUntil(null);
    setTotp(null);
    setTotpCode('');
    setEmailCode('');
  };

  async function run(action: () => Promise<void>, success?: string) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      if (success) setMessage({ text: success, error: false });
    } catch (err) {
      const failure = err instanceof DOMException ? null : toFailure(err);
      setMessage({ text: failure ? failure.message : passkeyFailureMessage(err), error: true });
      // The setup ran out: start again from the password.
      if (failure?.body?.error === 'mfa_setup_expired') reset();
    } finally {
      setBusy(false);
    }
  }

  const reload = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };

  const start = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const answer = await api<MfaSetupResponse>('POST', '/api/auth/mfa/setup', { password });
      setPassword('');
      setSetup(answer);
      setOpenUntil(null);
    });
  };

  const proveByEmail = (e: FormEvent) => {
    e.preventDefault();
    if (!setup) return;
    void run(async () => {
      const answer = await api<{ openUntil: string }>('POST', '/api/auth/mfa/setup/prove', { setupId: setup.setupId, code: emailCode.trim() });
      setEmailCode('');
      setOpenUntil(Date.parse(answer.openUntil));
    });
  };

  const proveByFactor = async (factor: SecondFactorInput) => {
    if (!setup) return;
    const answer = await api<{ openUntil: string }>('POST', '/api/auth/mfa/setup/prove', { setupId: setup.setupId, factor });
    setOpenUntil(Date.parse(answer.openUntil));
  };

  const afterAdded = (answer: MfaAddedResponse, what: string) => {
    if (answer.backupCodes) setBackupCodes(answer.backupCodes);
    setMessage({ text: `${what}を登録しました。${answer.backupCodes ? '下の予備のコードを控えてください（この画面を閉じると二度と表示されません）。' : ''}`, error: false });
    reload();
  };

  const addPasskey = () =>
    void run(async () => {
      if (!setup) return;
      const options = await api<PasskeyCreationOptions>('POST', '/api/auth/mfa/passkey/begin', { setupId: setup.setupId });
      const credential = await createPasskey(options);
      afterAdded(await api<MfaAddedResponse>('POST', '/api/auth/mfa/passkey/finish', { setupId: setup.setupId, label: label.trim() || 'パスキー', credential }), 'パスキー');
      setLabel('');
    });

  const beginTotp = () =>
    void run(async () => {
      if (!setup) return;
      setTotp(await api<MfaTotpBeginResponse>('POST', '/api/auth/mfa/totp/begin', { setupId: setup.setupId }));
      setTotpCode('');
    });

  const finishTotp = (e: FormEvent) => {
    e.preventDefault();
    if (!setup) return;
    void run(async () => {
      afterAdded(await api<MfaAddedResponse>('POST', '/api/auth/mfa/totp/finish', { setupId: setup.setupId, code: totpCode.trim() }), '認証アプリ');
      setTotp(null);
      setTotpCode('');
    });
  };

  const remove = (kind: 'passkey' | 'totp' | 'all', id?: string) => {
    if (!setup) return;
    const what = kind === 'all' ? '2段階認証をすべて削除' : kind === 'totp' ? '認証アプリを削除' : 'このパスキーを削除';
    if (!window.confirm(`${what}しますか？`)) return;
    void run(async () => {
      const answer = await api<{ enrolled: boolean }>('POST', '/api/auth/mfa/remove', { setupId: setup.setupId, kind, ...(id ? { id } : {}) });
      if (!answer.enrolled) {
        reset();
        setBackupCodes(null);
      }
      reload();
    }, kind === 'all' ? '2段階認証をすべて削除しました。' : '削除しました。');
  };

  const newBackupCodes = () =>
    void run(async () => {
      if (!setup) return;
      const answer = await api<{ backupCodes: string[] }>('POST', '/api/auth/mfa/backup-codes', { setupId: setup.setupId });
      setBackupCodes(answer.backupCodes);
      reload();
    }, '予備のコードを作り直しました。前のコードは使えません。下の新しいコードを控えてください。');

  const forgetDevices = () =>
    void run(async () => {
      await api('POST', '/api/auth/mfa/devices/forget');
      reload();
    }, '覚えていたブラウザをすべて忘れました。次のパスワードのログインでは、どの端末でも 2 段目を求めます。');

  const date = (value: string | null) => (value ? fmtDate(value) : 'まだ使っていません');

  return (
    <section className="mfa-panel" aria-labelledby="mfa-title" data-testid="mfa-panel">
      <h3 id="mfa-title">2段階認証</h3>
      <p>
        パスワードに加えて、パスキー（指紋・顔・PIN）か認証アプリの 6 桁で本人を確かめます。登録すると、新しいブラウザでのパスワードのログインで求められます（確かめたブラウザでは {s?.rememberDays ?? 30} 日間求めません）。Web サイトの編集画面に入るときは必須です。
      </p>
      <LoadStatus loader={status} what="2段階認証の設定" />
      {s && (
        <>
          {s.enrolled ? (
            <div className="mfa-state">
              <h4>登録しているもの</h4>
              <ul className="mfa-list">
                {s.passkeys.map((p) => (
                  <li key={p.id} data-testid="mfa-passkey">
                    <strong>{p.label}</strong>（パスキー{p.synced ? '・ほかの端末と同期' : ''}）登録 {fmtDate(p.createdAt)}・最後に使った日 {date(p.lastUsedAt)}
                    {open && (
                      <button type="button" className="secondary" disabled={busy} onClick={() => remove('passkey', p.id)}>
                        削除
                      </button>
                    )}
                  </li>
                ))}
                {s.totp && (
                  <li data-testid="mfa-totp">
                    <strong>認証アプリ</strong> 登録 {fmtDate(s.totp.createdAt)}
                    {open && (
                      <button type="button" className="secondary" disabled={busy} onClick={() => remove('totp')}>
                        削除
                      </button>
                    )}
                  </li>
                )}
                <li>
                  予備のコード：残り {s.backupCodesLeft} 個{s.backupCodesAt ? `（${fmtDate(s.backupCodesAt)} に作成）` : ''}
                </li>
              </ul>
              <p className="hint">
                {s.thisDeviceRemembered ? 'このブラウザでは、2 段目を確かめ済みです（覚えている間は求めません）。' : 'このブラウザでは、次のパスワードのログインで 2 段目を求めます。'}覚えているブラウザ：{s.rememberedDevices} 台
              </p>
              {s.rememberedDevices > 0 && (
                <button type="button" className="secondary" disabled={busy} onClick={forgetDevices}>
                  覚えたブラウザをすべて忘れる
                </button>
              )}
            </div>
          ) : (
            <p className="status" role="status">
              まだ登録していません。
              {!s.canEnroll && ' 最初の登録では、ログイン用メールに届く確認コードで本人を確かめます。先に 設定 › アカウント の「ログイン用メール」でアドレスを登録してください。'}
            </p>
          )}

          {!setup && (s.enrolled || s.canEnroll) && (
            <form className="account-form" onSubmit={start}>
              <h4>{s.enrolled ? '追加・削除する' : '登録する'}</h4>
              <p className="hint">{s.enrolled ? 'パスワードと、今の 2 段目（パスキーか認証アプリか予備のコード）で確かめてから変更できます。' : `パスワードと、ログイン用メール（${s.loginEmail ?? ''}）に届く確認コードで確かめてから登録します。`}</p>
              <label>
                パスワード
                <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={1024} required data-testid="mfa-password" />
              </label>
              <button type="submit" disabled={busy}>
                {busy ? '確認中…' : '次へ'}
              </button>
            </form>
          )}

          {setup && !open && setup.proof === 'email' && (
            <form className="account-form" onSubmit={proveByEmail}>
              <h4>確認コード</h4>
              <p className="status" role="status">
                {setup.emailHint} に確認コード（8 桁）を送信しました。10 分以内に入力してください。
              </p>
              <label>
                確認コード
                <input value={emailCode} onChange={(e) => setEmailCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={16} required data-testid="mfa-email-code" />
              </label>
              <button type="submit" disabled={busy}>
                確かめる
              </button>
              <button type="button" className="secondary" onClick={reset}>
                キャンセル
              </button>
            </form>
          )}

          {setup && !open && setup.proof === 'mfa' && (
            <div className="account-form">
              <SecondFactorForm title="今の 2 段目で確かめる" methods={setup.methods} passkey={async () => (await api<{ passkey: PasskeyRequestOptions }>('POST', '/api/auth/mfa/setup/passkey', { setupId: setup.setupId })).passkey} onFactor={proveByFactor} testId="mfa-prove" />
              <button type="button" className="secondary" onClick={reset}>
                キャンセル
              </button>
            </div>
          )}

          {open && (
            <div className="mfa-add" data-testid="mfa-add">
              <h4>追加する</h4>
              <p className="hint">この画面で {openUntil ? new Date(openUntil).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''} まで変更できます。</p>
              {passkeysSupported() ? (
                <div className="account-form">
                  <label>
                    パスキーの名前（どの端末か分かるように）
                    <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} placeholder="例：自分のスマホ" />
                  </label>
                  <button type="button" onClick={addPasskey} disabled={busy} data-testid="mfa-add-passkey">
                    パスキーを追加
                  </button>
                </div>
              ) : (
                <p className="hint">このブラウザではパスキーを作れません。スマホやパソコンの新しいブラウザで登録するか、認証アプリを使ってください。</p>
              )}
              {!s.totp && !totp && (
                <button type="button" className="secondary" onClick={beginTotp} disabled={busy} data-testid="mfa-add-totp">
                  認証アプリを追加
                </button>
              )}
              {totp && (
                <form className="account-form" onSubmit={finishTotp}>
                  <p className="hint">認証アプリ（Google Authenticator・Microsoft Authenticator など）で下の QR コードを読み取るか、キーを入力し、表示された 6 桁を入れてください。</p>
                  <TotpQr uri={totp.uri} />
                  <p className="mfa-secret">
                    キー：<code>{totp.secret.replace(/(.{4})/g, '$1 ').trim()}</code>
                  </p>
                  <label>
                    認証アプリの 6 桁
                    <input value={totpCode} onChange={(e) => setTotpCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={16} required data-testid="mfa-totp-code" />
                  </label>
                  <button type="submit" disabled={busy}>
                    登録する
                  </button>
                </form>
              )}
              {s.enrolled && (
                <>
                  <h4>予備のコード・すべて削除</h4>
                  <button type="button" className="secondary" onClick={newBackupCodes} disabled={busy}>
                    予備のコードを作り直す
                  </button>
                  <button type="button" className="secondary danger" onClick={() => remove('all')} disabled={busy}>
                    2段階認証をすべて削除
                  </button>
                </>
              )}
            </div>
          )}

          {backupCodes && (
            <div className="mfa-backup" role="group" aria-label="予備のコード" data-testid="mfa-backup-codes">
              <h4>予備のコード</h4>
              <p className="status warning">パスキーも認証アプリも使えないときに、1 つずつ 1 回だけ使えます。紙に書き留めるか印刷して、ほかの人に見せないところに保管してください。この画面を閉じると二度と表示されません。</p>
              <ol className="mfa-codes">
                {backupCodes.map((c) => (
                  <li key={c}>
                    <code>{c}</code>
                  </li>
                ))}
              </ol>
              <button type="button" onClick={() => setBackupCodes(null)}>
                控えました
              </button>
            </div>
          )}
          {message && (
            <p className={message.error ? 'status error' : 'status ok'} role={message.error ? 'alert' : 'status'} data-testid="mfa-message">
              {message.text}
            </p>
          )}
          <p className="hint">2 段目をすべて無くしたとき（予備のコードも無いとき）は、委員会の権限設定者に連絡し、本人からの依頼であることを確かめてもらってから解除してもらってください（解除されたことはログイン用メールに届きます）。Discord の /register でパスワードを再設定しても、2段階認証は外れません。</p>
        </>
      )}
    </section>
  );
}

/** The authenticator app's setup as a QR code (drawn here; the secret never goes to another service). */
function TotpQr({ uri }: { uri: string }) {
  let code;
  try {
    code = encodeQr(uri);
  } catch {
    return null;
  }
  const size = code.size + 8;
  return (
    <svg className="mfa-qr" viewBox={`0 0 ${size} ${size}`} width={size * 5} height={size * 5} role="img" aria-label="認証アプリで読み取る QR コード" shapeRendering="crispEdges" data-testid="mfa-qr">
      <rect width={size} height={size} fill="#fff" />
      <path d={qrPath(code)} fill="#000" />
    </svg>
  );
}
