import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { cleanText, type AssistantJob, type AssistantMeta } from '../../shared/assistant';
import { composeMailRequest, MAIL_LIMITS, MAIL_RELATIONS, namesWithin, splitMailDraft, type MailRelation } from '../../shared/mailDraft';
import { addresseeName, type BotReplyRequest } from '../../shared/mailHandoff';
import { api, toFailure, type ApiFailure } from '../api';
import { overLimit } from '../textLimit';
import { BotText } from './bot/BotText';
import { ErrorLine, operationFor, settleOperation, type OperationSlots } from './bot/common';
import { JobPanel } from './bot/JobPanel';
import { useJobPoll } from './bot/useJobPoll';

const MODEL_FALLBACK = { id: 'auto', label: '自動' };
type Field = 'to' | 'purpose' | 'received';

/**
 * 相手 as first written (2026-12-07: filled whenever it is known): the names in 宛先 as 宛名 (a reply's 宛先 is whom it
 * answers, so a reply to the committee's own mail names its recipients), else the author of the message answered.
 * Never an address.
 */
function firstTo(reply: BotReplyRequest | null, toNames: string[]): string {
  const named = toNames.filter((n) => n !== '（名前なし）').map(addresseeName).filter(Boolean);
  if (named.length > 0) return namesWithin(named, MAIL_LIMITS.toMax);
  return reply && !reply.to.includes('@') ? reply.to : '';
}

/** What a reply asks for when 相手 or 要件 is left empty (2026-12-07): the message answered already says both. */
const REPLY_TO_AUTHOR = '届いたメールの差出人（宛名は届いたメールの署名・名乗りから）';
const REPLY_PURPOSE = '届いたメールに返信する。答えの中身の指定はないので、答えや予定が要る所は【 】にする。';

/**
 * The Bot's mail draft, asked for in the compose form (2026-12-03; before, on the Bot tab's メール screen).
 * 相手 and 要件 (and for a reply, the message answered) go to the Bot as the same /doc job as Discord's /mail
 * (shared/mailDraft.ts), so the Bot tab still lists every draft. A finished draft is put into 件名 and 本文 only
 * when the person presses the button (the form then says so above 件名, with 元に戻す). It sits above the compose
 * form and stays while what will be sent is checked; Enter in 相手 asks for the draft.
 */
export function MailDraftAsk({
  meta,
  metaLoading,
  reply,
  replying = !!reply,
  toNames,
  sender,
  startOpen,
  onUse,
  idPrefix = 'compose-bot',
}: {
  meta: AssistantMeta | null;
  metaLoading: boolean;
  /** A reply: the message answered (its text goes to the Bot with the request). */
  reply: BotReplyRequest | null;
  /** The mail is a reply (also one opened from a draft whose message could not be read again): its subject stays. */
  replying?: boolean;
  /** The names typed in 宛先, for 相手 when the panel is opened. */
  toNames: string[];
  /** For the Bot's 名乗り (the signature is the committee's anyway). */
  sender: string;
  /** Opened from 「Bot に返信の草案を頼む」: open, with the focus on 要件. */
  startOpen: boolean;
  onUse: (draft: { subject: string; body: string }) => void;
  /** The start of the panel's ids (the form's, then "-bot"). */
  idPrefix?: string;
}) {
  const [open, setOpen] = useState(startOpen);
  const [to, setTo] = useState(() => firstTo(reply, toNames));
  const [purpose, setPurpose] = useState('');
  const [received, setReceived] = useState(reply?.received ?? '');
  // A reply is to someone the committee already writes with.
  const [relation, setRelation] = useState<'' | MailRelation>(reply ? 'ongoing' : '');
  const [useSources, setUseSources] = useState(true);
  const [model, setModel] = useState('auto');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [formMessage, setFormMessage] = useState<{ field: Field; text: string } | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [asked, setAsked] = useState<string | null>(null);
  const slots = useRef<OperationSlots>({});
  const toField = useRef<HTMLInputElement>(null);
  const purposeField = useRef<HTMLTextAreaElement>(null);
  const receivedField = useRef<HTMLTextAreaElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const poll = useJobPoll(jobId);
  const titleId = useId();
  const enabled = !!meta?.features.doc;

  useEffect(() => {
    if (startOpen && enabled) purposeField.current?.focus();
  }, [startOpen, enabled]);

  if (!enabled) {
    // Asked for from the thread while the Bot cannot make documents: say so where the panel would be.
    if (!startOpen || metaLoading) return null;
    return (
      <p className="status warning" role="status" data-testid="compose-bot-off">
        今は草案を依頼できません。返信はこのまま作成して送信できます。
      </p>
    );
  }

  if (!open) {
    return (
      <button
        type="button"
        className="quiet compose-bot-toggle"
        aria-expanded={false}
        onClick={() => {
          const first = to || firstTo(reply, toNames);
          setOpen(true);
          setTo(first);
          requestAnimationFrame(() => (first || reply ? purposeField : toField).current?.focus());
        }}
        data-testid="compose-bot-open"
      >
        ＋ Bot に草案を依頼
      </button>
    );
  }

  // A reply may leave 相手 and 要件 empty while the message answered goes with it: that message says whom, and the draft
  // leaves the answers to fill in.
  const requestOf = (toText: string, purposeText: string, receivedText: string) => {
    const answering = !!reply && !!receivedText;
    return composeMailRequest({ to: toText || (answering ? REPLY_TO_AUTHOR : ''), purpose: purposeText || (answering ? REPLY_PURPOSE : ''), sender, relation: relation || null, received: receivedText });
  };
  const content = requestOf(cleanText(to), cleanText(purpose), cleanText(received));
  const share = meta?.shareChannel ? `Discord の #${meta.shareChannel.name} に投稿され、` : '';
  const docModels = meta?.models.filter((m) => m.doc) ?? [];

  function refuse(field: Field, text: string) {
    setFormMessage({ field, text });
    if (field === 'received' && details.current) details.current.open = true;
    ({ to: toField, purpose: purposeField, received: receivedField })[field].current?.focus();
  }

  async function ask() {
    if (busy) return;
    const toText = cleanText(to);
    const purposeText = cleanText(purpose);
    const receivedText = cleanText(received);
    const answering = !!reply && !!receivedText;
    if (!toText && !answering) return refuse('to', '相手を入力してください。');
    const toOver = overLimit('相手', toText, MAIL_LIMITS.toMax);
    if (toOver) return refuse('to', toOver);
    if (!purposeText && !answering) return refuse('purpose', '要件を入力してください。');
    if (purposeText.length > MAIL_LIMITS.purposeMax) return refuse('purpose', `要件は ${MAIL_LIMITS.purposeMax.toLocaleString('ja-JP')} 字までです（いま ${purposeText.length.toLocaleString('ja-JP')} 字）。短くしてから依頼してください。`);
    if (receivedText.length > MAIL_LIMITS.receivedMax) return refuse('received', `返信先のメール本文は ${MAIL_LIMITS.receivedMax.toLocaleString('ja-JP')} 字までです（いま ${receivedText.length.toLocaleString('ja-JP')} 字）。質問や依頼の部分だけを残してください。`);
    setFormMessage(null);
    setError(null);
    const request = requestOf(toText, purposeText, receivedText);
    const input = { docType: 'mail', content: request, format: 'txt', useSources, model };
    const clientOperationId = operationFor(slots.current, 'draft', JSON.stringify({ kind: 'doc', input }));
    setBusy(true);
    try {
      const answer = await api<{ job: AssistantJob }>('POST', '/api/assistant/jobs', { clientOperationId, kind: 'doc', input });
      slots.current.draft = null;
      setJobId(answer.job.id);
      setAsked(content);
    } catch (err) {
      settleOperation(slots.current, 'draft', err);
      setError(toFailure(err));
    } finally {
      setBusy(false);
    }
  }

  const enterAsks = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void ask();
  };
  const errorId = (field: Field) => `${idPrefix}-${field}-error`;
  const invalid = (field: Field) => (formMessage?.field === field ? { 'aria-invalid': true as const } : {});
  const describedBy = (field: Field, hint: string) => (formMessage?.field === field ? `${hint} ${errorId(field)}` : hint);
  const message = (field: Field) =>
    formMessage?.field === field ? (
      <p className="field-error" role="alert" id={errorId(field)}>
        {formMessage.text}
      </p>
    ) : null;

  return (
    <section className="compose-bot" aria-labelledby={titleId} data-testid="compose-bot">
      <div className="compose-bot-head">
        <h4 id={titleId}>Bot に草案を依頼</h4>
        <button type="button" className="quiet" onClick={() => setOpen(false)} aria-expanded={true}>
          たたむ
        </button>
      </div>
      <p className="field-hint">
        相手・要件・あなたの名前{reply ? '・返信先のメール本文' : ''}が Bot（AI）に渡り、アドレスは渡しません。依頼と草案は{share}Bot タブに残り、委員全員が閲覧できます。
      </p>
      {reply?.cut && (
        <p className="status info" role="status" data-testid="compose-bot-cut">
          届いたメールが長いので、最初の {MAIL_LIMITS.receivedMax.toLocaleString('ja-JP')} 字だけを渡します。質問や依頼の部分が入っているか、「詳細」で確認してください。
        </p>
      )}
      <label htmlFor={`${idPrefix}-to`}>相手</label>
      <p className="field-hint" id={`${idPrefix}-to-hint`}>
        {reply ? '宛名になります。空のままなら、届いたメールの署名から宛名を書きます。' : '宛名になります。例：〇〇レンタル ご担当者様／学務課 ご担当者様'}
      </p>
      <input
        id={`${idPrefix}-to`}
        ref={toField}
        type="text"
        value={to}
        onChange={(e) => setTo(e.target.value)}
        onKeyDown={enterAsks}
        aria-describedby={describedBy('to', `${idPrefix}-to-hint`)}
        {...invalid('to')}
        data-testid="compose-bot-to"
      />
      {message('to')}
      <label htmlFor={`${idPrefix}-purpose`}>{reply ? '要件（返したい答え・伝えたいこと）' : '要件（伝えたいこと・お願いしたいこと）'}</label>
      {reply && (
        <p className="field-hint" id={`${idPrefix}-purpose-hint`}>
          メモ書きでかまいません（例：OK、来週火曜に持っていく）。空のままでも、返信の形だけ作成し、答えの所を【 】で残します。
        </p>
      )}
      <textarea
        id={`${idPrefix}-purpose`}
        ref={purposeField}
        rows={4}
        value={purpose}
        onChange={(e) => setPurpose(e.target.value)}
        aria-describedby={describedBy('purpose', reply ? `${idPrefix}-purpose-hint ${idPrefix}-purpose-count` : `${idPrefix}-purpose-count`)}
        {...invalid('purpose')}
        data-testid="compose-bot-purpose"
      />
      <p id={`${idPrefix}-purpose-count`} className={`counter ${purpose.length > MAIL_LIMITS.purposeMax ? 'over' : ''}`}>
        {purpose.length.toLocaleString('ja-JP')}／{MAIL_LIMITS.purposeMax.toLocaleString('ja-JP')}字
      </p>
      {message('purpose')}
      <details className="bot-details" ref={details} data-testid="compose-bot-details">
        <summary>
          詳細（{reply ? '返信先のメール・' : ''}やりとり・資料・モデル）
          {reply && cleanText(received) && <span className="bot-tag bot-tag-info">返信先のメールあり</span>}
        </summary>
        {reply && (
          <>
            <label htmlFor={`${idPrefix}-received`}>返信先のメール本文</label>
            <p className="field-hint" id={`${idPrefix}-received-hint`}>
              Bot に渡す部分です。関係のない部分は削除できます。
            </p>
            <textarea
              id={`${idPrefix}-received`}
              ref={receivedField}
              rows={5}
              value={received}
              onChange={(e) => setReceived(e.target.value)}
              aria-describedby={describedBy('received', `${idPrefix}-received-hint ${idPrefix}-received-count`)}
              {...invalid('received')}
              data-testid="compose-bot-received"
            />
            <p id={`${idPrefix}-received-count`} className={`counter ${received.length > MAIL_LIMITS.receivedMax ? 'over' : ''}`}>
              {received.length.toLocaleString('ja-JP')}／{MAIL_LIMITS.receivedMax.toLocaleString('ja-JP')}字
            </p>
            {message('received')}
          </>
        )}
        <label htmlFor={`${idPrefix}-relation`}>相手とのこれまでのやりとり</label>
        <select id={`${idPrefix}-relation`} value={relation} onChange={(e) => setRelation(e.target.value as '' | MailRelation)}>
          <option value="">資料から判断する</option>
          {(Object.keys(MAIL_RELATIONS) as MailRelation[]).map((key) => (
            <option key={key} value={key}>
              {MAIL_RELATIONS[key]}
            </option>
          ))}
        </select>
        <label className="confirm-check plain">
          <input type="checkbox" checked={useSources} onChange={(e) => setUseSources(e.target.checked)} />
          委員会の資料を参照する
        </label>
        <label htmlFor={`${idPrefix}-model`}>モデル</label>
        <select id={`${idPrefix}-model`} value={model} onChange={(e) => setModel(e.target.value)}>
          {(docModels.length > 0 ? docModels : [MODEL_FALLBACK]).map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
      </details>
      <div className="actions">
        <button type="button" className="secondary" onClick={() => void ask()} disabled={busy} data-testid="compose-bot-ask">
          {busy ? '依頼中…' : jobId ? 'もう一度作成' : '草案を作成'}
        </button>
      </div>
      {error && <ErrorLine error={error} what="草案を依頼" />}
      {jobId && (
        <JobPanel
          job={poll.job}
          loading={poll.loading}
          error={poll.error}
          title="メールの草案"
          onRetry={poll.reload}
          showFiles={false}
          renderResult={(job) => <DraftResult key={job.id} text={job.result?.text ?? ''} reply={replying} onUse={onUse} />}
        />
      )}
      {asked !== null && asked !== content && <p className="hint">依頼したあとで相手か要件などが変わっています。変更した内容で作成するときは「もう一度作成」を押してください。</p>}
    </section>
  );
}

/** The finished draft and the button that puts it into the form. Null when the text has no 件名 line (shown as text). */
function DraftResult({ text, reply, onUse }: { text: string; reply: boolean; onUse: (draft: { subject: string; body: string }) => void }) {
  const draft = splitMailDraft(text);
  if (!draft) return null;
  return (
    <div className="mail-draft" data-testid="compose-bot-draft">
      {draft.notes && <BotText text={draft.notes} />}
      {/* A reply keeps its own subject (Re: and the subject answered): the Bot's is not shown. */}
      {!reply && (
        <div className="mail-part">
          <h3>件名</h3>
          <p className="mail-subject" data-testid="compose-bot-subject">
            {draft.subject}
          </p>
        </div>
      )}
      <div className="mail-part">
        <h3>本文</h3>
        <div className="mail-body" data-testid="compose-bot-body">
          {draft.body}
        </div>
      </div>
      <div className="mail-draft-send">
        <button type="button" onClick={() => onUse({ subject: draft.subject, body: draft.body })} data-testid="compose-bot-use">
          {reply ? '本文に挿入' : '件名と本文に挿入'}
        </button>
        <p className="hint">
          {reply
            ? 'いまの本文を、この草案に署名と返信先の引用を付けたものに置き換えます。元に戻せます。'
            : 'いまの件名と本文を、この草案に署名を付けたものに置き換えます。元に戻せます。'}
        </p>
      </div>
    </div>
  );
}
