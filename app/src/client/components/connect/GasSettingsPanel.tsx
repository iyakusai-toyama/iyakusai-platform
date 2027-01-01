import { useCallback, useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import SCRIPT from '../../../../deploy/unified/gas/iyakusai_connect.gs?raw';
import type { BatchKind } from '../../../shared/connect';
import { GAS_MODE_LABELS, GAS_STATUS_LABELS, type GasConnection, type GasMode, type GasSaved, type GasSettings } from '../../../shared/gasConnect';
import { REAUTH_REQUIRED } from '../../../shared/mailbox';
import { api, fmtDate, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { ImpactNote } from '../ImpactNote';
import { LoadStatus } from '../LoadStatus';
import { CopyButton } from './CopyButton';
import { n } from './count';
import { intoView } from './intoView';

// 設定 › 外部との連携 (2027-01-01, ../../../../docs/connect.md): the connections with which the committee's Google Apps
// Script asks the app to send mail and official LINE messages. Each belongs to a member and sends by that member's
// right. Its key is shown once; the script to paste is the one of the repository with this app's address in it.

const KIND_LABELS: Record<BatchKind, string> = { mail: 'メール', line: '公式LINE' };
/** The names the script reads its keys by. */
const KEY_NAMES: Record<BatchKind, string> = { mail: 'IYAKUSAI_MAIL_KEY', line: 'IYAKUSAI_LINE_KEY' };
const MODE_HINTS: Record<GasMode, string> = {
  confirm: '届いた依頼は「連携からの送信待ち」に入り、人が内容を確認して送信します。',
  automatic: '届いた依頼を、確認なしですぐに送信します。',
};
const PATH = '/api/connect/integrations';
const valueOf = (a: { kind: BatchKind; id: string }) => `${a.kind}:${a.id}`;

type Step = 'rotate' | 'delete' | 'takeover';
const STEPS: Record<Step, { open: string; yes: string; busy: string; ask: (c: GasConnection) => string; affects: (c: GasConnection) => string; undo: string; done: (c: GasConnection) => string }> = {
  rotate: {
    open: 'キーを再発行…',
    yes: '再発行する',
    busy: '再発行中…',
    ask: (c) => `「${c.name}」のキーを再発行しますか？`,
    affects: () => 'いまのキーはすぐに使えなくなります。GAS のキーを入れ替えるまで、この連携から送信を依頼できません。',
    undo: '前のキーには戻せません。',
    done: (c) => `「${c.name}」のキーを再発行しました。`,
  },
  delete: {
    open: '連携を削除…',
    yes: '削除する',
    busy: '削除中…',
    ask: (c) => `「${c.name}」を削除しますか？`,
    affects: (c) => `キーはすぐに使えなくなり、GAS から送信を依頼できなくなります。${c.waiting > 0 ? `送信待ちの ${n(c.waiting)} 件は残り、送信や破棄ができます。` : ''}`,
    undo: '元に戻せません。必要になったら、もう一度作成します。',
    done: (c) => `「${c.name}」を削除しました。`,
  },
  takeover: {
    open: '担当を引き継ぐ…',
    yes: '引き継ぐ',
    busy: '引き継ぎ中…',
    ask: (c) => `「${c.name}」の担当を ${c.ownerName} さんから引き継ぎますか？`,
    affects: () => 'これから届く依頼は、あなたの権限で送信されます。新しいキーが発行され、前のキーは使えなくなります。',
    undo: '前の担当者には戻せません。',
    done: (c) => `「${c.name}」の担当を引き継ぎました。`,
  },
};

function ModeSelect({ id, value, automatic, disabled, onChange }: { id: string; value: GasMode; automatic: boolean; disabled: boolean; onChange: (mode: GasMode) => void }) {
  return (
    <>
      <select id={id} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value as GasMode)} aria-describedby={`${id}-hint`} data-testid="gas-mode">
        <option value="confirm">{GAS_MODE_LABELS.confirm}</option>
        <option value="automatic" disabled={!automatic}>
          {GAS_MODE_LABELS.automatic}
        </option>
      </select>
      <p className="field-hint" id={`${id}-hint`}>
        {MODE_HINTS[value]}
        {!automatic && 'あなたのメールには承認が必要なため、「自動で送信」は選べません。'}
      </p>
    </>
  );
}

/** The key just made, and where it goes. Gone once this is closed or the page is loaded again. */
function NewKey({ connection, value, onClose }: { connection: GasConnection; value: string; onClose: () => void }) {
  return (
    <section className="status info gas-key" aria-label={`「${connection.name}」のキー`} ref={intoView} tabIndex={-1} data-testid="gas-key" data-live-private="連携のキー">
      <p>
        <strong>「{connection.name}」のキー</strong>：この画面に 1 回だけ表示します。
      </p>
      <div className="gas-copy">
        <code data-testid="gas-key-value">{value}</code>
        <CopyButton text={value} failed="コピーできませんでした。キーを選んでコピーしてください。" testid="gas-key-copy" />
      </div>
      <p>
        Apps Script の「プロジェクトの設定 › スクリプト プロパティ」に、<code>{KEY_NAMES[connection.kind]}</code> という名前で保存します。このキーを知っている人は、委員会の名前で送信を依頼できます。コードやシートには書かないでください。
      </p>
      <p className="hint">なくしたときは、「キーを再発行」で新しいキーを発行します。</p>
      <button type="button" className="secondary" onClick={onClose}>
        閉じる
      </button>
    </section>
  );
}

function ScriptHelp() {
  const code = useMemo(() => SCRIPT.replace('https://app.example.org', window.location.origin), []);
  return (
    <details className="gas-script" data-testid="gas-script">
      <summary>GAS に貼り付けるコード</summary>
      <ol>
        <li>Google スプレッドシートの「拡張機能 › Apps Script」を開き、次のコードを貼り付けます。フォームの受付に使うときは、回答が入るスプレッドシートに貼り付けます。</li>
        <li>連携を作成して、出てきたキーをスクリプト プロパティに保存します。</li>
        <li>
          <code>checkConnection</code> を実行すると、何も送信せずに接続を確認できます。
        </li>
        <li>
          自分のコードから <code>{"sendMail({ to: '…', subject: '…', body: '…' })"}</code> か <code>{"sendLine({ name: '…', body: '…' })"}</code> を呼びます。フォームの受付メールの例（<code>sendFormReceipt</code>）も入っています。
        </li>
      </ol>
      <div className="gas-copy">
        <CopyButton text={code} label="コードをコピー" failed="コピーできませんでした。下のコードを選んでコピーしてください。" testid="gas-script-copy" />
      </div>
      <pre tabIndex={0} aria-label="GAS に貼り付けるコード">
        {code}
      </pre>
    </details>
  );
}

function Connection({ item, busy, onMode, onStep }: { item: GasConnection; busy: boolean; onMode: (mode: GasMode) => void; onStep: (step: Step) => Promise<string | null> }) {
  const id = useId();
  const [asking, setAsking] = useState<Step | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const step = asking && STEPS[asking];
  const choice = (s: Step, className = 'secondary') => (
    <button
      key={s}
      type="button"
      className={className}
      disabled={busy}
      onClick={() => {
        setFailure(null);
        setAsking(s);
      }}
      data-testid={`gas-${s}`}
    >
      {STEPS[s].open}
    </button>
  );
  const facts: [string, ReactNode][] = [
    ['送信元', `${KIND_LABELS[item.kind]} › ${item.accountName}`],
    ['担当', item.mine ? `${item.ownerName}（自分）` : item.ownerName],
    ['作成', fmtDate(item.createdAt)],
    ...(item.waiting > 0 ? ([['送信待ち', <a key="waiting" href={item.kind === 'mail' ? '#/all?approval=list' : `#/line/${encodeURIComponent(item.accountId)}?broadcast=1`}>{n(item.waiting)} 件</a>]] as [string, ReactNode][]) : []),
  ];
  return (
    <li data-testid="gas-connection">
      <h5>
        {item.name} {!item.active && <span className="chip gas-stopped">停止中</span>}
      </h5>
      <dl className="facts">
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {item.reason && <p className="status warning">{item.reason}</p>}
      {!item.mine && !item.mayTakeOver && <p className="hint">この送信元から承認なしで送信できる人が、担当を引き継げます。いないときは、送信の権限を付与してください。</p>}
      {item.mine && item.active && (
        <div className="gas-mode">
          <label htmlFor={`${id}-mode`}>依頼が届いたとき</label>
          <ModeSelect id={`${id}-mode`} value={item.mode} automatic={item.mayAutomatic} disabled={busy} onChange={onMode} />
        </div>
      )}
      {item.recent.length > 0 ? (
        <details className="line-to-list">
          <summary>最近の依頼（{n(item.recent.length)} 件）</summary>
          <ul className="gas-recent">
            {item.recent.map((r, i) => (
              <li key={i}>
                <span className="hint">{fmtDate(r.at)}</span> <strong>{r.to}</strong>：{GAS_STATUS_LABELS[r.status]}
                {r.reason && <span className="hint">（{r.reason}）</span>}
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <p className="hint">まだ依頼は届いていません。</p>
      )}
      {asking && step ? (
        <div className="gas-ask" role="group" aria-label={step.ask(item)}>
          <p>{step.ask(item)}</p>
          <ImpactNote affects={step.affects(item)} undo={step.undo} />
          {failure && (
            <p className="status error" role="alert">
              {failure}
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              className={asking === 'delete' ? 'danger' : undefined}
              disabled={busy}
              onClick={() =>
                void onStep(asking).then((error) => {
                  setFailure(error);
                  if (!error) setAsking(null);
                })
              }
              data-testid="gas-step-yes"
            >
              {busy ? step.busy : step.yes}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setAsking(null)}>
              キャンセル
            </button>
          </div>
        </div>
      ) : (
        <div className="actions">
          {item.mine && item.active && choice('rotate')}
          {item.mine && choice('delete')}
          {item.mayTakeOver && choice('takeover')}
        </div>
      )}
    </li>
  );
}

export function GasSettingsPanel({ onAvailable }: { onAvailable?: (ok: boolean) => void }) {
  const id = useId();
  const load = useCallback((signal: AbortSignal) => api<GasSettings>('GET', PATH, undefined, signal), []);
  const loader = useLoader(load);
  const { data, error } = loader;
  const [chosen, setChosen] = useState('');
  const [name, setName] = useState('');
  const [mode, setMode] = useState<GasMode>('confirm');
  const [errors, setErrors] = useState<{ name?: string; account?: string }>({});
  const [failure, setFailure] = useState<string | null>(null);
  /** What is being asked of the server: 'create', or a connection's ID. */
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [issued, setIssued] = useState<{ connection: GasConnection; key: string } | null>(null);

  useEffect(() => {
    if (data) onAvailable?.(data.accounts.length > 0 || data.connections.length > 0);
    // Locked with the mail (after some hours unused): a link to this part opens it all the same, and says so.
    else if (error && [401, 403, 404].includes(error.status) && error.body?.error !== REAUTH_REQUIRED) onAvailable?.(false);
  }, [data, error, onAvailable]);

  const accounts = data?.accounts ?? [];
  // With one account there is nothing to choose.
  const account = accounts.length === 1 ? accounts[0]! : accounts.find((a) => valueOf(a) === chosen);
  const automatic = account?.automatic !== false;

  async function ask(on: string, path: string, body: object): Promise<GasSaved | string> {
    setBusy(on);
    setMessage(null);
    try {
      const saved = await api<GasSaved>('POST', path, body);
      if (saved.key && saved.connection) setIssued({ connection: saved.connection, key: saved.key });
      return saved;
    } catch (err) {
      return toFailure(err).message;
    } finally {
      setBusy(null);
      loader.retry();
    }
  }
  async function create(event: FormEvent) {
    event.preventDefault();
    const next = { ...(!name.trim() ? { name: '名前を入力してください。' } : name.trim().length > 120 ? { name: `名前は 120 文字以内にしてください（いま ${n(name.trim().length)} 文字）。` } : {}), ...(account ? {} : { account: '送信元を選んでください。' }) };
    setErrors(next);
    setFailure(null);
    if (!account || Object.keys(next).length > 0) return;
    const saved = await ask('create', PATH, { kind: account.kind, accountId: account.id, name: name.trim(), mode: account.automatic ? mode : 'confirm' });
    if (typeof saved === 'string') setFailure(saved);
    else {
      setName('');
      setMode('confirm');
    }
  }
  async function change(item: GasConnection, body: { action: 'mode'; mode: GasMode } | { action: Step }): Promise<string | null> {
    const saved = await ask(item.id, `${PATH}/${item.id}`, body);
    if (typeof saved === 'string') return saved;
    if (body.action === 'delete' && issued?.connection.id === item.id) setIssued(null);
    setMessage({ kind: 'ok', text: body.action === 'mode' ? `「${item.name}」を「${GAS_MODE_LABELS[body.mode]}」に変更しました。` : STEPS[body.action].done(item) });
    return null;
  }

  return (
    <section className="gas-settings" aria-labelledby={`${id}-title`} data-testid="gas-settings">
      <h3 id={`${id}-title`}>外部との連携</h3>
      <p>Google Apps Script（GAS）から、委員会のメールと公式LINE の送信を依頼できるようにします。フォームの受付メールや、シートからの連絡に使えます。送信は、連携の担当者の権限で行います。</p>
      <LoadStatus loader={loader} what="外部との連携" />
      {issued && <NewKey key={issued.key} connection={issued.connection} value={issued.key} onClose={() => setIssued(null)} />}
      {message && (
        <p className={`status ${message.kind}`} role={message.kind === 'ok' ? 'status' : 'alert'} data-testid="gas-message">
          {message.text}
        </p>
      )}
      {data && (
        <>
          <h4>連携</h4>
          {data.connections.length === 0 ? (
            <p className="hint">連携はまだありません。</p>
          ) : (
            <ul className="gas-connections">
              {data.connections.map((item) => (
                <Connection
                  key={item.id}
                  item={item}
                  busy={busy !== null}
                  onMode={(next) => void change(item, { action: 'mode', mode: next }).then((text) => text && setMessage({ kind: 'error', text }))}
                  onStep={(action) => change(item, { action })}
                />
              ))}
            </ul>
          )}
          {accounts.length > 0 && (
            <>
              <h4>連携を作成</h4>
              <form className="compose-form" noValidate onSubmit={(event) => void create(event)} data-testid="gas-create">
                <label htmlFor={`${id}-name`}>名前</label>
                <input id={`${id}-name`} type="text" autoComplete="off" value={name} onChange={(e) => setName(e.target.value)} aria-invalid={errors.name ? true : undefined} aria-describedby={`${id}-name-hint`} data-testid="gas-name" />
                {errors.name && <p className="field-error">{errors.name}</p>}
                <p className="field-hint" id={`${id}-name-hint`}>
                  何に使うかが分かる名前（出展申込の受付メール など）。送信箱と知らせに出ます。相手には見えません。
                </p>
                <label htmlFor={`${id}-account`}>送信元</label>
                {accounts.length === 1 ? (
                  <p className="compose-static" id={`${id}-account`}>
                    {KIND_LABELS[account!.kind]} › {account!.name}
                  </p>
                ) : (
                  <select id={`${id}-account`} value={chosen} onChange={(e) => setChosen(e.target.value)} aria-invalid={errors.account ? true : undefined} data-testid="gas-account">
                    <option value="">（送信元を選んでください）</option>
                    {accounts.map((a) => (
                      <option key={valueOf(a)} value={valueOf(a)}>
                        {KIND_LABELS[a.kind]} › {a.name}
                      </option>
                    ))}
                  </select>
                )}
                {errors.account && <p className="field-error">{errors.account}</p>}
                <label htmlFor={`${id}-mode`}>依頼が届いたとき</label>
                <ModeSelect id={`${id}-mode`} value={automatic ? mode : 'confirm'} automatic={automatic} disabled={busy !== null} onChange={setMode} />
                {failure && (
                  <p className="status error" role="alert">
                    {failure}
                  </p>
                )}
                <div className="actions">
                  <button type="submit" disabled={busy !== null} data-testid="gas-create-yes">
                    {busy === 'create' ? '作成中…' : '連携を作成'}
                  </button>
                </div>
              </form>
            </>
          )}
          <ScriptHelp />
        </>
      )}
    </section>
  );
}
