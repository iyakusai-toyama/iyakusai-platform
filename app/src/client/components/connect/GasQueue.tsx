import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { lineMatcher, type BatchKind } from '../../../shared/connect';
import type { GasAnswer, GasManyResponse, GasMessage, GasQueueResponse, GasWaiting } from '../../../shared/gasConnect';
import { LINE_LIMITS, type BroadcastRecipientView } from '../../../shared/line';
import { MAIL_BODY_MAX, MAIL_SUBJECT_MAX, parseRecipient, splitRecipients } from '../../../shared/mailbox';
import { api, fmtDate, toFailure } from '../../api';
import { dropHeld, heldValues, useHeldEntries, useHeldForm } from '../../heldForms';
import { useLoader } from '../../useLoader';
import { HeldLine } from '../HeldForms';
import { ImpactNote } from '../ImpactNote';
import { LoadStatus } from '../LoadStatus';
import { RecipientInput } from '../RecipientInput';
import { n } from './count';

// 「連携からの送信待ち」 (2027-01-01, ../../../../docs/connect.md): what a program (Google Apps Script) asked the app to
// send and what did not go out by itself, by connection, each with the reason. A person corrects, sends or discards one,
// or all of a connection. In 「承認待ち・予約」 of the mail, and above the form of the official LINE.

const LOOK_AGAIN_MS = 3_000;
/** A program asks at any time: while nothing moves, the list looks for new ones at this pace. */
const LOOK_FOR_NEW_MS = 30_000;
const SHOWN = 50;
const NO_RECIPIENTS: BroadcastRecipientView[] = [];

type Told = { kind: 'ok' | 'warning' | 'error'; text: string; /** What was being written, when its message is gone. */ written?: string };
/** `null`: nothing to say above the list (it is said where it happened); the list is read again. */
type OnDone = (told: Told | null) => void;

const heldKey = (kind: BatchKind, id: string) => `gas-${kind}:${id}`;
const keyOf = (entry: GasWaiting) => heldKey('to' in entry.message ? 'mail' : 'line', entry.id);
const titleOf = (m: GasMessage) => ('to' in m ? m.subject : m.name);
const verbOf = (entry: GasWaiting, mock: boolean) => (entry.needsApproval ? '承認を依頼' : mock ? '模擬送信' : '送信');

/** The fields of the form. `to`: the addresses as text, or the conversation chosen for the name. */
interface Fields {
  /** The version it was opened with: another one is what someone else changed meanwhile. 0: it waits as it is here. */
  version: number;
  to: string;
  subject: string;
  body: string;
}
const sameFields = (a: Fields, b: Fields) => a.to === b.to && a.subject === b.subject && a.body === b.body;

function WaitingForm({ entry, mock, recipients, onReset, onHandedOn, onDone }: { entry: GasWaiting; mock: boolean; recipients: BroadcastRecipientView[]; onReset: () => void; /** It is on its way: should it come back, it is read anew. */ onHandedOn: () => void; onDone: OnDone }) {
  const id = useId();
  const { message } = entry;
  const mail = 'to' in message;
  const people = useMemo(() => ('to' in message ? { exact: [], near: [] } : lineMatcher(recipients)(message.name)), [message, recipients]);
  const known = (conversationId: string | undefined) => (conversationId && recipients.some((r) => r.conversationId === conversationId) ? conversationId : null);
  const asked: Fields = {
    version: entry.version,
    to: 'to' in message ? message.to.join(', ') : (known(message.conversationId) ?? (people.exact.length === 1 ? people.exact[0]! : '')),
    subject: 'to' in message ? message.subject : '',
    body: message.body,
  };
  // Null until something is typed: until then the form shows what waits now.
  const [typed, setTyped] = useState<Fields | null>(() => heldValues<Fields>(keyOf(entry)));
  const fields = typed ?? asked;
  // What the reader opened: when it changes under them, they are told.
  const [opened] = useState(asked);
  const written = typed !== null && !sameFields(typed, asked);
  const held = useHeldForm(keyOf(entry), fields, { what: '連携の送信内容', label: titleOf(message).slice(0, 40), written });
  const [errors, setErrors] = useState<Partial<Record<'to' | 'subject' | 'body', string>>>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [discarding, setDiscarding] = useState(false);
  const verb = verbOf(entry, mock);
  const set = (key: 'to' | 'subject' | 'body', value: string) => {
    setTyped({ ...fields, version: fields.version || entry.version, [key]: value });
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  function check(): boolean {
    const next: typeof errors = {};
    if (mail) {
      const to = splitRecipients(fields.to);
      const bad = to.find((v) => !parseRecipient(v));
      if (bad) next.to = `「${bad.slice(0, 60)}」はメールアドレスとして読めません。「名前 <アドレス>」かアドレスだけで書き、複数はカンマか改行で区切ります。`;
      else if (to.length === 0) next.to = '宛先を入力してください。';
      if (!fields.subject.trim()) next.subject = '件名を入力してください。';
      else if (fields.subject.length > MAIL_SUBJECT_MAX) next.subject = `件名は ${n(MAIL_SUBJECT_MAX)} 文字以内にしてください（いま ${n(fields.subject.length)} 文字）。`;
    } else if (!known(fields.to)) next.to = '相手を選んでください。';
    const max = mail ? MAIL_BODY_MAX : LINE_LIMITS.replyMaxLength;
    if (!fields.body.trim()) next.body = '本文を入力してください。';
    else if (fields.body.length > max) next.body = `本文は ${n(max)} 文字以内にしてください（いま ${n(fields.body.length)} 文字）。`;
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function act(what: 'send' | 'discard') {
    if (busy || (what === 'send' && !check())) return;
    setBusy(true);
    setFailure(null);
    try {
      if (what === 'discard') {
        const { done } = await api<GasManyResponse>('POST', '/api/connect/waiting', { action: 'discard', items: [{ id: entry.id, version: entry.version }] });
        if (done === 0) {
          setDiscarding(false);
          setFailure('ほかの人が先に操作したため、破棄していません。いまの内容を確認してください。');
          return onDone(null);
        }
        held.finish();
        onHandedOn();
        return onDone({ kind: 'ok', text: `「${titleOf(message)}」の依頼を破棄しました。` });
      }
      const sent = mail ? { to: splitRecipients(fields.to), subject: fields.subject, body: fields.body } : { conversationId: fields.to, body: fields.body };
      const answer = await api<GasAnswer>('POST', `/api/connect/waiting/${entry.id}`, { version: entry.version, message: sent });
      if (answer.status === 'waiting') {
        // It waits again, as it was corrected here.
        setTyped({ ...fields, version: 0, to: mail ? splitRecipients(fields.to).join(', ') : fields.to, subject: fields.subject.trim() });
        setFailure(`送信できませんでした。${answer.reason ?? ''}`);
        return onDone(null);
      }
      held.finish();
      onHandedOn();
      onDone(
        answer.status === 'unknown'
          ? { kind: 'warning', text: `「${titleOf(message)}」は、送信できたか確認できませんでした。` }
          : { kind: 'ok', text: answer.status === 'approval' ? '承認を依頼しました。' : answer.status === 'sent' ? `${mock ? '模擬送信' : '送信'}しました。` : `${mock ? '模擬送信' : '送信'}を始めました。` },
      );
    } catch (err) {
      const f = toFailure(err);
      setFailure(f.message);
      if (f.status === 404 || f.status === 409) onDone(null);
    } finally {
      setBusy(false);
    }
  }

  const invalid = (key: keyof typeof errors) => (errors[key] ? { 'aria-invalid': true as const, 'aria-describedby': `${id}-${key}-error` } : {});
  const errorOf = (key: keyof typeof errors) =>
    errors[key] && (
      <p className="field-error" id={`${id}-${key}-error`}>
        {errors[key]}
      </p>
    );
  const option = (conversationId: string) => {
    const r = recipients.find((x) => x.conversationId === conversationId)!;
    return (
      <option key={conversationId} value={conversationId}>
        {r.title}（ID {r.maskedId}）{r.friend ? '' : '・友だち未確認'}
      </option>
    );
  };
  const close = [...people.exact, ...people.near];

  return (
    <form
      className="compose-form gas-form"
      noValidate
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void act('send');
      }}
      data-testid="gas-form"
    >
      <HeldLine form={held} disabled={busy} onReset={onReset} />
      {written && typed.version !== 0 && typed.version !== entry.version && (
        <p className="status warning" role="alert" data-testid="gas-changed">
          <span>編集しているあいだに、ほかの人がこの内容を変更しました。{verb}すると、下の欄の内容になります。</span>
          <button
            type="button"
            className="secondary"
            disabled={busy}
            onClick={() => {
              held.discard();
              onReset();
            }}
          >
            変更後の内容を表示
          </button>
        </p>
      )}
      {typed === null && !sameFields(asked, opened) && (
        <p className="status info" role="alert" data-testid="gas-new-text">
          ほかの人がこの内容を変更しました。変更後の内容を表示しています。
        </p>
      )}
      <label htmlFor={`${id}-to`}>{mail ? '宛先' : '相手'}</label>
      {mail ? (
        <RecipientInput id={`${id}-to`} rows={1} value={fields.to} onValueChange={(v) => set('to', v)} disabled={busy} {...invalid('to')} data-testid="gas-to" />
      ) : (
        <>
          <select id={`${id}-to`} value={known(fields.to) ?? ''} onChange={(e) => set('to', e.target.value)} disabled={busy} {...invalid('to')} data-testid="gas-to">
            <option value="">（会話を選んでください）</option>
            {close.length > 0 && <optgroup label={people.exact.length > 0 ? '同じ名前・ラベル' : '似た名前'}>{close.map(option)}</optgroup>}
            <optgroup label={close.length > 0 ? 'ほかの送信できる相手' : '送信できる相手'}>{recipients.filter((r) => !close.includes(r.conversationId)).map((r) => option(r.conversationId))}</optgroup>
          </select>
          <p className="field-hint">依頼された名前：{'name' in message ? message.name : ''}</p>
        </>
      )}
      {errorOf('to')}
      {mail && (
        <>
          <label htmlFor={`${id}-subject`}>件名</label>
          <input id={`${id}-subject`} type="text" value={fields.subject} onChange={(e) => set('subject', e.target.value)} disabled={busy} {...invalid('subject')} data-testid="gas-subject" />
          {errorOf('subject')}
        </>
      )}
      <label htmlFor={`${id}-body`}>本文</label>
      <textarea id={`${id}-body`} className="compose-body" rows={mail ? 12 : 7} value={fields.body} onChange={(e) => set('body', e.target.value)} disabled={busy} {...invalid('body')} data-testid="gas-body" />
      {errorOf('body')}
      {failure && (
        <p className="status error" role="alert" data-testid="gas-failure">
          {failure}
        </p>
      )}
      {discarding ? (
        <div className="actions">
          <span className="approval-ask">破棄すると、この内容は送信されず、元に戻せません。破棄しますか？</span>
          <button type="button" className="danger" disabled={busy} onClick={() => void act('discard')} data-testid="gas-discard-yes">
            {busy ? '破棄中…' : '破棄する'}
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setDiscarding(false)}>
            戻る
          </button>
        </div>
      ) : (
        <div className="actions">
          <button type="submit" disabled={busy} data-testid="gas-send">
            {busy ? `${verb}中…` : entry.needsApproval ? '承認を依頼する' : `${verb}する`}
          </button>
          {written && (
            <button
              type="button"
              className="secondary"
              disabled={busy}
              onClick={() => {
                held.discard();
                onReset();
              }}
            >
              編集前に戻す
            </button>
          )}
          <button type="button" className="secondary" disabled={busy} onClick={() => setDiscarding(true)} data-testid="gas-discard">
            破棄する…
          </button>
        </div>
      )}
    </form>
  );
}

function Waiting({ entry, mock, editing, recipients, onDone }: { entry: GasWaiting; mock: boolean; editing: boolean; recipients: BroadcastRecipientView[]; onDone: OnDone }) {
  const [open, setOpen] = useState(false);
  const [again, setAgain] = useState(0);
  const { message } = entry;
  const title = titleOf(message);
  return (
    <li className="batch-item" data-testid="gas-waiting">
      <div className="batch-item-head">
        <span className="batch-item-name">
          <strong>{title}</strong>
          <span className="hint">
            {'to' in message ? `宛先：${message.to.join('、')}・` : ''}
            {fmtDate(entry.receivedAt)}
          </span>
        </span>
        {editing && !open ? <span className="chip batch-item-waiting">書きかけ</span> : <span />}
        <button type="button" className="quiet" aria-expanded={open} aria-label={`「${title}」の内容を${open ? '閉じる' : '表示'}`} onClick={() => setOpen(!open)} data-testid="gas-show">
          {open ? '閉じる' : '内容'}
        </button>
      </div>
      {entry.reason && <p className="field-hint caution">{entry.reason}</p>}
      {open && <WaitingForm key={again} entry={entry} mock={mock} recipients={recipients} onReset={() => setAgain((v) => v + 1)} onHandedOn={() => setOpen(false)} onDone={onDone} />}
    </li>
  );
}

/** What waits from one connection, and what is done with all of it. */
function Connection({ items, mock, recipients, onDone, level: Level }: { items: GasWaiting[]; mock: boolean; recipients: BroadcastRecipientView[]; onDone: OnDone; level: 'h4' | 'h5' }) {
  const id = useId();
  const first = items[0]!;
  const editing = new Set(useHeldEntries().map((e) => e.key));
  const isEdited = (entry: GasWaiting) => editing.has(keyOf(entry));
  // What stood there when the question was asked: what comes meanwhile is not part of the answer.
  const [ask, setAsk] = useState<{ action: 'send' | 'discard'; items: GasWaiting[]; edited: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [shown, setShown] = useState(SHOWN);
  const verb = verbOf(first, mock);

  const open = (action: 'send' | 'discard') => {
    const ready = items.filter((i) => !isEdited(i));
    setFailure(null);
    setAsk({ action, items: ready, edited: items.length - ready.length });
  };
  async function act() {
    if (!ask) return;
    setBusy(true);
    try {
      const { done } = await api<GasManyResponse>('POST', '/api/connect/waiting', { action: ask.action, items: ask.items.map(({ id: item, version }) => ({ id: item, version })) });
      const left = ask.items.length - done;
      const what = ask.action === 'discard' ? `${n(done)} 件の依頼を破棄しました。` : first.needsApproval ? `${n(done)} 件の承認を依頼しています。` : `${n(done)} 件の${verb}を始めました。`;
      setAsk(null);
      onDone({ kind: left > 0 ? 'warning' : 'ok', text: `${what}${left > 0 ? `ほかの人が先に操作した ${n(left)} 件は、そのままにしました。` : ''}` });
    } catch (err) {
      setFailure(toFailure(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="gas-connection" aria-labelledby={`${id}-name`} data-testid="gas-queue-connection">
      <div className="gas-connection-head">
        <Level id={`${id}-name`}>
          {first.connectionName}
          <span className="hint">
            {first.accountName}・{n(items.length)} 件
          </span>
        </Level>
        {items.length > 1 && !ask && (
          <div className="actions">
            <button type="button" className="secondary" onClick={() => open('send')} data-testid="gas-send-all">
              {first.needsApproval ? 'すべて承認を依頼…' : `すべて${verb}…`}
            </button>
            <button type="button" className="secondary" onClick={() => open('discard')} data-testid="gas-discard-all">
              すべて破棄…
            </button>
          </div>
        )}
      </div>
      {ask && (
        <div className="gas-ask" role="group" aria-label={ask.action === 'send' ? `すべて${verb}` : 'すべて破棄'} data-testid="gas-ask">
          <p>
            {ask.action === 'discard' ? `${n(ask.items.length)} 件の依頼を破棄しますか？` : first.needsApproval ? `${n(ask.items.length)} 件を、いまの内容のまま承認に出しますか？` : `${n(ask.items.length)} 件を、いまの内容のまま${verb}しますか？`}
            {ask.edited > 0 && `書きかけのある ${n(ask.edited)} 件は含みません。`}
          </p>
          {ask.action === 'discard' ? (
            <ImpactNote affects={`「${first.connectionName}」から届いた ${n(ask.items.length)} 件。相手には送信されません。`} undo="破棄した内容は元に戻せません。" />
          ) : first.needsApproval ? (
            <ImpactNote affects={`「${first.accountName}」の校閲者に、${n(ask.items.length)} 件の承認の依頼が届きます。`} undo="承認される前なら、1 件ずつ取り下げられます。" />
          ) : (
            <ImpactNote affects={mock ? `${n(ask.items.length)} 件を模擬送信します。相手には届きません。` : `${n(ask.items.length)} 件の相手に、「${first.accountName}」から届きます。`} undo="送信したものは取り消せません。" />
          )}
          {failure && (
            <p className="status error" role="alert">
              {failure}
            </p>
          )}
          <div className="actions">
            <button type="button" className={ask.action === 'discard' ? 'danger' : undefined} disabled={busy || ask.items.length === 0} onClick={() => void act()} data-testid="gas-ask-yes">
              {ask.action === 'discard' ? (busy ? '破棄中…' : `${n(ask.items.length)} 件を破棄する`) : busy ? `${verb}中…` : first.needsApproval ? `${n(ask.items.length)} 件の承認を依頼する` : `${n(ask.items.length)} 件を${verb}する`}
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setAsk(null)}>
              キャンセル
            </button>
          </div>
        </div>
      )}
      <ul className="batch-item-list">
        {items.slice(0, shown).map((entry) => (
          <Waiting key={entry.id} entry={entry} mock={mock} editing={isEdited(entry)} recipients={recipients} onDone={onDone} />
        ))}
        {items.length > shown && (
          <li>
            <button type="button" className="quiet" onClick={() => setShown((v) => v + SHOWN)}>
              続きを表示（残り {n(items.length - shown)} 件）
            </button>
          </li>
        )}
      </ul>
    </section>
  );
}

/** In the order they first asked. */
function byConnection(waiting: readonly GasWaiting[]): GasWaiting[][] {
  const out = new Map<string, GasWaiting[]>();
  for (const w of waiting) {
    const known = out.get(w.connectionId);
    if (known) known.push(w);
    else out.set(w.connectionId, [w]);
  }
  return [...out.values()];
}

export function GasQueue({
  kind,
  refresh,
  onChanged,
  mock = false,
  accountId,
  recipients = NO_RECIPIENTS,
  level = 'h3',
}: {
  kind: BatchKind;
  refresh: number;
  /** Something was sent or discarded: the counts of the screen. */
  onChanged: () => void;
  /** The demo's sending: nothing goes out. */
  mock?: boolean;
  /** Of this official LINE account alone, and whom it can send to. */
  accountId?: string;
  recipients?: BroadcastRecipientView[];
  level?: 'h3' | 'h4';
}) {
  const id = useId();
  const [tick, setTick] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void tick;
      return api<GasQueueResponse>('GET', `/api/connect/waiting?kind=${kind}`, undefined, signal);
    },
    [kind, refresh, tick],
  );
  const loader = useLoader(load);
  const { data, loading } = loader;
  const [told, setTold] = useState<Told | null>(null);
  const here = (x: { accountId: string }) => accountId === undefined || x.accountId === accountId;
  const waiting = data?.waiting.filter(here) ?? [];
  const sending = data?.sending.filter(here) ?? [];
  const unknown = data?.unknown.filter(here) ?? [];
  const moving = sending.length > 0;
  const refused = loader.error !== null && [401, 403, 404].includes(loader.error.status);
  useEffect(() => {
    if (loading || refused) return;
    const t = window.setTimeout(() => setTick((v) => v + 1), moving ? LOOK_AGAIN_MS : LOOK_FOR_NEW_MS);
    return () => window.clearTimeout(t);
  }, [loading, refused, moving, tick]);

  const done: OnDone = (next) => {
    if (next) setTold(next);
    setTick((v) => v + 1);
    onChanged();
  };

  // What someone was correcting here and someone else sent or discarded meanwhile: the words are shown, not dropped.
  const held = useHeldEntries();
  const lost = data && !loading ? held.find((e) => e.key.startsWith(heldKey(kind, '')) && !data.waiting.some((w) => keyOf(w) === e.key)) : undefined;
  if (lost && told?.written !== (lost.values as Fields).body) {
    setTold({ kind: 'warning', text: `書きかけのあった「${lost.label}」は、ほかの人が先に送信か破棄をしました。書いた内容は送信していません。`, written: (lost.values as Fields).body });
  }
  const lostKey = lost?.key;
  useEffect(() => {
    if (lostKey) dropHeld(lostKey);
  }, [lostKey]);

  const [seeing, setSeeing] = useState<string | null>(null);
  async function seen(item: { id: string; version: number }) {
    setSeeing(item.id);
    try {
      await api<GasManyResponse>('POST', '/api/connect/waiting', { action: 'seen', items: [{ id: item.id, version: item.version }] });
      done(null);
    } catch (err) {
      setTold({ kind: 'error', text: toFailure(err).message });
    } finally {
      setSeeing(null);
    }
  }
  if (refused || (waiting.length === 0 && unknown.length === 0 && !moving && !told && !loader.error)) return null;
  const Level = level;
  return (
    <section className="approval-section gas-queue" aria-labelledby={`${id}-title`} data-testid="gas-queue">
      <Level className="section-label" id={`${id}-title`}>
        連携からの送信待ち
        <span className="hint">{n(waiting.length)} 件</span>
      </Level>
      {/* Looked at again by itself: only a failure is said. */}
      {loader.error && <LoadStatus loader={loader} what="連携からの送信待ち" compact />}
      {told && (
        <p className={`status ${told.kind}`} role={told.kind === 'ok' ? 'status' : 'alert'} data-testid="gas-told">
          {told.text}
        </p>
      )}
      {told?.written !== undefined && (
        <details className="line-to-list">
          <summary>書いていた内容</summary>
          <pre className="mail-text compose-preview-body" data-testid="gas-lost-text">
            {told.written}
          </pre>
        </details>
      )}
      {unknown.length > 0 && (
        <section className="gas-unknown" aria-labelledby={`${id}-unknown`} data-testid="gas-unknown">
          <p className="status warning" id={`${id}-unknown`}>
            送信できたか確認できないものが {n(unknown.length)} 件あります。届いている可能性があるため、自動では送信し直しません。{kind === 'mail' ? '委員会の Gmail の送信済みか、相手に確認してください。' : 'LINE の管理画面か、相手に確認してください。'}
          </p>
          <ul className="batch-item-list">
            {unknown.map((u) => (
              <li key={u.id} className="batch-item">
                <div className="batch-item-head">
                  <span className="batch-item-name">
                    <strong>{u.title || u.to}</strong>
                    <span className="hint">
                      {u.title ? `宛先：${u.to}・` : ''}
                      {u.connectionName}・{fmtDate(u.at)}
                    </span>
                  </span>
                  <span className="chip batch-item-unknown">結果不明</span>
                  <button type="button" className="secondary" disabled={seeing !== null} aria-label={`「${u.title || u.to}」を確認済みにする`} onClick={() => void seen(u)} data-testid="gas-seen">
                    {seeing === u.id ? '保存中…' : '確認済みにする'}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
      {moving && (
        <ul className="gas-sending" aria-label="送信中" data-testid="gas-sending">
          {sending.slice(0, SHOWN).map((s) => (
            <li key={s.id}>
              <span className="chip batch-item-sending">{mock ? '模擬送信中' : '送信中'}</span> {s.to}
              <span className="hint">
                {s.connectionName}
                {s.reason && `・${s.reason}自動で送信し直します。`}
              </span>
            </li>
          ))}
          {sending.length > SHOWN && <li className="hint">ほか {n(sending.length - SHOWN)} 件</li>}
        </ul>
      )}
      {byConnection(waiting).map((items) => (
        <Connection key={items[0]!.connectionId} items={items} mock={mock} recipients={recipients} onDone={done} level={level === 'h3' ? 'h4' : 'h5'} />
      ))}
    </section>
  );
}
