import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import SCRIPT from '../../../../deploy/unified/gas/iyakusai_receive.gs?raw';
import { GAS_DETAIL_LABELS, GAS_EVENT_KINDS, GAS_EVENT_LABELS, GAS_EVENT_STATE_LABELS, GAS_LISTENER_NAME_MAX, isMailEvent, webAppProblem, type GasEventDetail, type GasListener, type GasListenerEvent, type GasListenerInput, type GasListenerSaved, type GasListenersResponse } from '../../../shared/gasEvents';
import { REAUTH_REQUIRED } from '../../../shared/mailbox';
import { api, fmtDate, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { n } from './count';
import { Facts, NewKey, PasteScript, WeightySteps, type WeightyStep } from './GasParts';

// 設定 › 外部との連携 › GAS に知らせる (2027-01-01, ../../../../docs/connect.md): the web apps of Google Apps Script the
// app tells of mail and official LINE messages. Each belongs to a member and is told what that member may read.

const PATH = '/api/connect/listeners';

type Step = 'rotate' | 'delete' | 'takeover' | 'drop';
const STEPS: Record<Step, WeightyStep<GasListener>> = {
  drop: {
    open: '知らせない…',
    yes: '知らせない',
    busy: '処理中…',
    ask: (l) => `届かなかった ${n(l.failedCount)} 件を、知らせないままにしますか？`,
    affects: (l) => `この ${n(l.failedCount)} 件は GAS に知らせません。メールと公式LINE の画面には残ります。新しく届く分は、これまでどおり知らせます。`,
    undo: '元に戻せません。',
    done: (l) => `「${l.name}」に届かなかった分は、知らせないことにしました。`,
  },
  rotate: {
    open: 'キーを再発行…',
    yes: '再発行する',
    busy: '再発行中…',
    ask: (l) => `「${l.name}」のキーを再発行しますか？`,
    affects: () => 'GAS のキーを入れ替えるまで、知らせは止まります。その間の分は、入れ替えたあとに知らせます。',
    undo: '前のキーには戻せません。',
    done: (l) => `「${l.name}」のキーを再発行しました。`,
  },
  delete: {
    open: '知らせ先を削除…',
    yes: '削除する',
    busy: '削除中…',
    danger: true,
    ask: (l) => `「${l.name}」を削除しますか？`,
    affects: (l) => `この GAS には知らせなくなります。${l.waiting + l.failedCount > 0 ? `まだ知らせていない ${n(l.waiting + l.failedCount)} 件も知らせません。` : ''}`,
    undo: '元に戻せません。必要になったら、もう一度作成します。',
    done: (l) => `「${l.name}」を削除しました。`,
  },
  takeover: {
    open: '担当を引き継ぐ…',
    yes: '引き継ぐ',
    busy: '引き継ぎ中…',
    ask: (l) => `「${l.name}」の担当を ${l.ownerName} さんから引き継ぎますか？`,
    affects: () => '新しいキーが発行され、GAS のキーを入れ替えると、止まっていた間の分から知らせを再開します。入れ替えるまで、中身は GAS に送りません。GAS の URL は、引き継いだあとに出ます。',
    undo: '前の担当者には戻せません。',
    done: (l) => `「${l.name}」の担当を引き継ぎました。`,
  },
};

const EMPTY: GasListenerInput = { name: '', url: '', events: [], mailboxId: null, detail: 'headers' };
type Errors = Partial<Record<'name' | 'url' | 'events', string>>;

function problems(input: GasListenerInput): Errors {
  const name = input.name.trim();
  const url = webAppProblem(input.url.trim());
  return {
    ...(!name ? { name: '名前を入力してください。' } : name.length > GAS_LISTENER_NAME_MAX ? { name: `名前は ${GAS_LISTENER_NAME_MAX} 文字以内にしてください（いま ${n(name.length)} 文字）。` } : {}),
    ...(url ? { url } : {}),
    ...(input.events.length === 0 ? { events: '知らせるものを 1 つ以上選んでください。' } : {}),
  };
}

function ListenerForm({ settings, start, busy, submit, onSubmit, onCancel, testid }: { settings: GasListenersResponse; start: GasListenerInput; busy: boolean; submit: ReactNode; onSubmit: (input: GasListenerInput) => Promise<string | null>; onCancel?: () => void; testid: string }) {
  const id = useId();
  const [input, setInput] = useState(start);
  const [errors, setErrors] = useState<Errors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const change = (next: Partial<GasListenerInput>) => setInput((now) => ({ ...now, ...next }));
  const error = (key: keyof Errors) =>
    errors[key] && (
      <p className="field-error" id={`${id}-${key}-error`}>
        {errors[key]}
      </p>
    );
  const described = (key: keyof Errors) => `${id}-${key}-hint${errors[key] ? ` ${id}-${key}-error` : ''}`;
  async function save(event: FormEvent) {
    event.preventDefault();
    const found = problems(input);
    setErrors(found);
    setFailure(null);
    if (Object.keys(found).length > 0) return;
    const failed = await onSubmit({ ...input, name: input.name.trim(), url: input.url.trim(), mailboxId: input.events.some(isMailEvent) ? input.mailboxId : null });
    setFailure(failed);
    if (!failed && !onCancel) setInput(start);
  }
  return (
    <form className="compose-form" noValidate onSubmit={(event) => void save(event)} data-testid={testid}>
      <label htmlFor={`${id}-name`}>名前</label>
      <input id={`${id}-name`} type="text" autoComplete="off" value={input.name} onChange={(e) => change({ name: e.target.value })} aria-invalid={errors.name ? true : undefined} aria-describedby={described('name')} data-testid="listener-name" />
      {error('name')}
      <p className="field-hint" id={`${id}-name-hint`}>
        何に使うかが分かる名前（問い合わせの記録 など）。
      </p>
      <label htmlFor={`${id}-url`}>ウェブアプリの URL</label>
      <input id={`${id}-url`} type="url" inputMode="url" autoComplete="off" placeholder="https://script.google.com/macros/s/…/exec" value={input.url} onChange={(e) => change({ url: e.target.value })} aria-invalid={errors.url ? true : undefined} aria-describedby={described('url')} data-testid="listener-url" />
      {error('url')}
      <p className="field-hint" id={`${id}-url-hint`}>
        Apps Script でデプロイすると出てくる URL です。
      </p>
      <fieldset className="gas-events" aria-describedby={described('events')}>
        <legend>知らせるとき</legend>
        {GAS_EVENT_KINDS.filter((k) => settings.events.includes(k) || start.events.includes(k)).map((kind) => (
          <label className="checkbox" key={kind}>
            <input type="checkbox" checked={input.events.includes(kind)} onChange={(e) => change({ events: e.target.checked ? [...input.events, kind] : input.events.filter((k) => k !== kind) })} data-testid={`listener-event-${kind}`} />
            {GAS_EVENT_LABELS[kind]}
            {!settings.events.includes(kind) && '（いまは知らせられません）'}
          </label>
        ))}
        {error('events')}
        <p className="field-hint" id={`${id}-events-hint`}>
          Gmail から送信したメールも、受信箱に取り込まれたときに知らせます。個人情報送信モードで送信したメールと、ログインの確認などのメールは知らせません。
        </p>
      </fieldset>
      {input.events.some(isMailEvent) && (
        <>
          <label htmlFor={`${id}-mailbox`}>受信箱</label>
          <select id={`${id}-mailbox`} value={input.mailboxId ?? ''} onChange={(e) => change({ mailboxId: e.target.value || null })} data-testid="listener-mailbox">
            <option value="">すべて</option>
            {input.mailboxId !== null && !settings.mailboxes.some((m) => m.id === input.mailboxId) && <option value={input.mailboxId}>（今は使えない受信箱）</option>}
            {settings.mailboxes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </>
      )}
      <label htmlFor={`${id}-detail`}>知らせる内容</label>
      <select id={`${id}-detail`} value={input.detail} onChange={(e) => change({ detail: e.target.value as GasEventDetail })} aria-describedby={`${id}-detail-hint`} data-testid="listener-detail">
        {(Object.keys(GAS_DETAIL_LABELS) as GasEventDetail[]).map((d) => (
          <option key={d} value={d}>
            {GAS_DETAIL_LABELS[d]}
          </option>
        ))}
      </select>
      <p className="field-hint" id={`${id}-detail-hint`}>
        {input.detail === 'body' ? '本文と添付の名前も GAS に渡します。GAS が書き込んだシートを見られる人は、だれでも読めるようになります。添付の中身は渡しません。' : '件名、差出人と宛先（公式LINE は会話の名前）、アプリで開くアドレスを渡します。'}
      </p>
      {failure && (
        <p className="status error" role="alert">
          {failure}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid={`${testid}-yes`}>
          {submit}
        </button>
        {onCancel && (
          <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
            キャンセル
          </button>
        )}
      </div>
    </form>
  );
}

function Events({ items, state = true }: { items: GasListenerEvent[]; state?: boolean }) {
  return (
    <ul className="gas-recent">
      {items.map((e) => (
        <li key={e.id}>
          <span className="hint">{fmtDate(e.at)}</span> <strong>{e.title}</strong>
          {state && `：${GAS_EVENT_STATE_LABELS[e.state]}`}
          {e.reason && <span className="hint">（{e.reason}）</span>}
        </li>
      ))}
    </ul>
  );
}

interface ListenerProps {
  item: GasListener;
  settings: GasListenersResponse;
  /** Something is being asked of the server; 'test' while this one is tried. */
  busy: boolean;
  testing: boolean;
  onAct: (action: 'test' | 'resend') => void;
  onStep: (step: Step) => Promise<string | null>;
  onChange: (input: GasListenerInput) => Promise<string | null>;
}

function Listener({ item, settings, busy, testing, onAct, onStep, onChange }: ListenerProps) {
  const [editing, setEditing] = useState(false);
  const mine = item.mine && item.active;
  const mailbox = item.events.some(isMailEvent) ? ([['受信箱', item.mailboxName ?? 'すべて']] as [string, ReactNode][]) : [];
  return (
    <li data-testid="listener">
      <h6>
        {item.name} {!item.active && <span className="chip gas-stopped">停止中</span>}
      </h6>
      <Facts
        rows={[
          ['知らせるとき', item.events.map((k) => GAS_EVENT_LABELS[k]).join('、')],
          ...mailbox,
          ['内容', GAS_DETAIL_LABELS[item.detail]],
          ...(item.url ? ([['URL', <code key="url">{item.url}</code>]] as [string, ReactNode][]) : []),
          ['担当', item.mine ? `${item.ownerName}（自分）` : item.ownerName],
          ['作成', fmtDate(item.createdAt)],
        ]}
      />
      {!item.active && (
        <p className="status warning">
          担当者が、知らせるメールか公式LINE を見られなくなったため、知らせを止めています。
          {item.mayTakeOver ? '担当を引き継ぐと、止まっていた間の分から再開します。' : item.mine ? '［変更］で「いまは知らせられません」のチェックを外すと、残りの知らせを再開します。見られる人が、担当を引き継ぐこともできます。' : '見られる人が、担当を引き継げます。'}
        </p>
      )}
      {item.active && item.unavailable.length > 0 && (
        <p className="status warning" data-testid="listener-unavailable">
          アプリの公式LINE の機能が止まっているため、公式LINE の知らせを待っています。{item.events.length > item.unavailable.length && 'メールの知らせは続けています。'}
        </p>
      )}
      {item.trouble && (
        <p className="status warning" data-testid="listener-trouble">
          知らせが届いていません（{fmtDate(item.trouble.at)}）。{item.trouble.reason}
          <br />
          {n(item.waiting)} 件が待っています。次は {fmtDate(item.trouble.nextAt)} ごろに送り直します。
        </p>
      )}
      {item.failedCount > 0 && (
        <div className="status error" data-testid="listener-failed">
          <p>2 日ほど送り直しても届かなかった知らせが {n(item.failedCount)} 件あります。原因を直してから、もう一度知らせてください。</p>
          {item.failed.length > 0 && <Events items={item.failed} state={false} />}
          {item.failedCount > item.failed.length && item.failed.length > 0 && <p className="hint">ほか {n(item.failedCount - item.failed.length)} 件</p>}
        </div>
      )}
      {!item.trouble && item.active && item.waiting > 0 && <p className="hint">{n(item.waiting)} 件を、これから知らせます。</p>}
      {item.recent.length > 0 && (
        <details className="line-to-list">
          <summary>最近の知らせ（{n(item.recent.length)} 件）</summary>
          <Events items={item.recent} />
        </details>
      )}
      {editing ? (
        <ListenerForm
          settings={settings}
          start={{ name: item.name, url: item.url, events: item.events, mailboxId: item.mailboxId, detail: item.detail }}
          busy={busy}
          submit={busy ? '保存中…' : '保存'}
          onSubmit={async (input) => {
            const failure = await onChange(input);
            if (!failure) setEditing(false);
            return failure;
          }}
          onCancel={() => setEditing(false)}
          testid="listener-edit"
        />
      ) : (
        <WeightySteps
          item={item}
          steps={STEPS}
          open={[...(mine && item.failedCount > 0 ? (['drop'] as const) : []), ...(mine ? (['rotate'] as const) : []), ...(item.mayDelete ? (['delete'] as const) : []), ...(item.mayTakeOver ? (['takeover'] as const) : [])]}
          busy={busy}
          onStep={onStep}
          prefix="listener"
        >
          {item.mine && (
            <>
              {mine && item.failedCount > 0 && (
                <button type="button" disabled={busy} onClick={() => onAct('resend')} data-testid="listener-resend">
                  もう一度知らせる
                </button>
              )}
              {mine && (
                <button type="button" className="secondary" disabled={busy} onClick={() => onAct('test')} data-testid="listener-test">
                  {testing ? '確認中…' : '試しに知らせる'}
                </button>
              )}
              <button type="button" className="secondary" disabled={busy} onClick={() => setEditing(true)} data-testid="listener-change">
                変更
              </button>
            </>
          )}
        </WeightySteps>
      )}
    </li>
  );
}

export function GasListeners({ onAvailable }: { onAvailable: (ok: boolean) => void }) {
  const id = useId();
  const load = useCallback((signal: AbortSignal) => api<GasListenersResponse>('GET', PATH, undefined, signal), []);
  const loader = useLoader(load);
  const { data, error } = loader;
  /** What is being asked of the server: 'create', or a listener's ID and what. */
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [issued, setIssued] = useState<{ listener: GasListener; key: string } | null>(null);

  useEffect(() => {
    if (data) onAvailable(data.events.length > 0 || data.listeners.length > 0);
    else if (error && [401, 403, 404].includes(error.status) && error.body?.error !== REAUTH_REQUIRED) onAvailable(false);
  }, [data, error, onAvailable]);

  async function ask(on: string, path: string, body: object): Promise<GasListenerSaved | string> {
    setBusy(on);
    setMessage(null);
    try {
      const saved = await api<GasListenerSaved>('POST', path, body);
      if (saved.key && saved.listener) setIssued({ listener: saved.listener, key: saved.key });
      return saved;
    } catch (err) {
      return toFailure(err).message;
    } finally {
      setBusy(null);
      loader.retry();
    }
  }
  const act = (item: GasListener, action: Step | 'test' | 'resend' | 'update', more: object = {}) => ask(`${item.id} ${action}`, `${PATH}/${item.id}`, { action, ...more });
  async function step(item: GasListener, action: Step): Promise<string | null> {
    const saved = await act(item, action);
    if (typeof saved === 'string') return saved;
    if (action === 'delete' && issued?.listener.id === item.id) setIssued(null);
    setMessage({ kind: 'ok', text: STEPS[action].done(item) });
    return null;
  }
  async function press(item: GasListener, action: 'test' | 'resend') {
    const saved = await act(item, action);
    if (typeof saved === 'string') setMessage({ kind: 'error', text: saved });
    else if (action === 'resend') setMessage({ kind: 'ok', text: `「${item.name}」に、もう一度知らせます。` });
    else setMessage(saved.problem ? { kind: 'error', text: `「${item.name}」に届きませんでした。${saved.problem}` } : { kind: 'ok', text: `「${item.name}」に届きました。` });
  }
  async function change(item: GasListener, input: GasListenerInput): Promise<string | null> {
    const saved = await act(item, 'update', input);
    if (typeof saved === 'string') return saved;
    setMessage({ kind: 'ok', text: `「${input.name}」を変更しました。` });
    return null;
  }
  async function create(input: GasListenerInput): Promise<string | null> {
    const saved = await ask('create', PATH, input);
    return typeof saved === 'string' ? saved : null;
  }

  // Nobody who has nothing to be told of is offered this.
  if (data && data.events.length === 0 && data.listeners.length === 0) return null;
  return (
    <section className="gas-listeners" aria-labelledby={`${id}-title`} data-testid="listeners">
      <h4 id={`${id}-title`}>GAS に知らせる</h4>
      <p>メールや公式LINE を受信・送信したときに、GAS のウェブアプリに知らせます。シートへの記録や、GAS からの通知に使えます。知らせる内容は、担当者が見られるものだけです。</p>
      <LoadStatus loader={loader} what="GAS への知らせ" />
      {issued && (
        <NewKey
          key={issued.key}
          name={issued.listener.name}
          property="IYAKUSAI_EVENT_KEY"
          value={issued.key}
          warning="GAS は、このキーでアプリからの知らせかどうかを確かめます。保存したら、［試しに知らせる］で確認してください。"
          onClose={() => setIssued(null)}
          testid="listener-key"
        />
      )}
      {message && (
        <p className={`status ${message.kind}`} role={message.kind === 'ok' ? 'status' : 'alert'} data-testid="listener-message">
          {message.text}
        </p>
      )}
      {data && (
        <>
          <h5>知らせ先</h5>
          {data.listeners.length === 0 ? (
            <p className="hint">知らせ先はまだありません。</p>
          ) : (
            <ul className="gas-connections">
              {data.listeners.map((item) => (
                <Listener
                  key={item.id}
                  item={item}
                  settings={data}
                  busy={busy !== null}
                  testing={busy === `${item.id} test`}
                  onAct={(action) => void press(item, action)}
                  onStep={(action) => step(item, action)}
                  onChange={(input) => change(item, input)}
                />
              ))}
            </ul>
          )}
          {data.events.length > 0 && (
            <>
              <h5>知らせ先を作成</h5>
              <ListenerForm settings={data} start={EMPTY} busy={busy !== null} submit={busy === 'create' ? '作成中…' : '知らせ先を作成'} onSubmit={create} testid="listener-create" />
            </>
          )}
          <PasteScript title="GAS に貼り付けるコード（知らせを受け取る）" code={SCRIPT} testid="listener-script">
            <li>Google スプレッドシートの「拡張機能 › Apps Script」を開き、次のコードを貼り付けます。知らせが届いたときにすることは、いちばん上の <code>onIyakusaiEvent</code> に書きます。はじめは、シートに 1 行ずつ書き足す例が入っています。</li>
            <li>
              <code>prepareSheet</code> を 1 回実行します。書き足すシートが用意されます（Google の許可の画面が出たら、内容を確認して許可します）。
            </li>
            <li>「デプロイ › 新しいデプロイ › ウェブアプリ」で、「次のユーザーとして実行」を「自分」、「アクセスできるユーザー」を「全員」にしてデプロイします。</li>
            <li>出てきた URL で知らせ先を作成し、出てきたキーをスクリプト プロパティに保存します。</li>
            <li>［試しに知らせる］で確認します。コードを直したときは、「デプロイを管理」から新しいバージョンでデプロイし直します。</li>
          </PasteScript>
        </>
      )}
    </section>
  );
}

