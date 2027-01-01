import { useCallback, useRef, useState } from 'react';
import type { BatchSummary } from '../../shared/connect';
import {
  MAIL_APPROVAL_COMMENT_MAX,
  MAIL_APPROVAL_FIELD_LABELS,
  MAIL_APPROVAL_STATE_LABELS,
  MAIL_APPROVALS_DONE_STEP,
  MAIL_ATTACHMENTS_MAX,
  MAIL_BODY_MAX,
  MAIL_SUBJECT_MAX,
  MANY_RECIPIENTS,
  parseRecipient,
  SEND_UNKNOWN,
  splitRecipients,
  tooManyRecipients,
  toMissing,
  toOrSender,
  type MailApprovalAction,
  type MailApprovalDetail,
  type MailApprovalEditRequest,
  type MailApprovalMessage,
  type MailApprovalsResponse,
  type MailApprovalSummary,
  type MailSendOptions,
} from '../../shared/mailbox';
import { isDueDate, japaneseDay, jstDay } from '../../shared/mailDue';
import { sendAtFromLocal, sendAtLabel, sendAtToLocal } from '../../shared/mailSchedule';
import { screenMail, screenPrivateMail } from '../../shared/mailScreen';
import { api, apiForm, fmtDate, fmtListDate, toFailure } from '../api';
import { mailApprovalHref } from '../appLink';
import { useLoader } from '../useLoader';
import { BatchRow, MoreBatches, useBatches } from './connect/BatchList';
import { GasQueue } from './connect/GasQueue';
import { CopyLinkButton } from './CopyLinkButton';
import { LoadStatus } from './LoadStatus';
import { RecipientInput } from './RecipientInput';
import { hasPassed, rememberSendTime, sendTimeProblem, SendTimeInput } from './SendTime';

// Approval before sending (2026-11-11): the list of mail that waits (for this person's approval, or their own
// requests) and one request with what a reviewer or its author can do. The list is in the mailbox's list column
// and the request in its detail column, as a thread is. Since 2026-12-31 a mail is approved for now or for a time, with
// words to its author, and mail that waits for its time (予約済み) is here too, with what can still be done to it.
// A mail in 個人情報送信モード (2026-12-31, docs/mail-private.md) is only sent at once, and its text and files are gone from here
// once it is sent, withdrawn, or nobody knows whether it went out.

// 設定 › みんなの画面 (2027-01-01) leaves out of another person's screen what such a mail does not leave in the committee's records either.
const unseen = (privately: boolean) => (privately ? '個人情報送信モードのメールの中身' : undefined);

const fmtSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

/** Why the words of a return or an approval are too long to keep; null when they fit. */
const commentProblem = (text: string) => {
  const length = text.trim().length;
  return length > MAIL_APPROVAL_COMMENT_MAX ? `${MAIL_APPROVAL_COMMENT_MAX.toLocaleString('ja-JP')} 文字以内にしてください（いま ${length.toLocaleString('ja-JP')} 文字）。` : null;
};

const ACTION_LABELS: Record<MailApprovalAction, string> = {
  submitted: '承認を依頼',
  resubmitted: '修正して再依頼',
  edited: '校閲者が修正',
  returned: '差し戻し',
  approved: '承認',
  scheduled: '送信を予約',
  rescheduled: '送信日時を変更',
  unscheduled: '予約を取り消し',
  sent: '送信',
  sent_on_time: '予約の日時に送信',
  send_failed: '送信できませんでした',
  send_unknown: '送信できたか確認できず',
  withdrawn: '取り下げ',
};

function StateChip({ state }: { state: MailApprovalSummary['state'] }) {
  return <span className={`chip approval-state approval-${state}`}>{MAIL_APPROVAL_STATE_LABELS[state]}</span>;
}

// ---- the list

function Row({ item, selectedId, onSelect, showAuthor }: { item: MailApprovalSummary; selectedId: string | null; onSelect: (id: string) => void; showAuthor: boolean }) {
  const selected = selectedId === item.id;
  return (
    <li className={`row ${selected ? 'selected' : ''}`}>
      <button type="button" className={`row-open thread ${selected ? 'selected' : ''}`} aria-current={selected ? 'true' : undefined} onClick={() => onSelect(item.id)} data-testid="approval-row">
        <span className="row-line">
          <span className="subject">{item.subject || '（件名なし）'}</span>
          <StateChip state={item.state} />
          <span className="date">{fmtListDate(item.updatedAt)}</span>
        </span>
        <span className="row-meta">
          <span className="mailbox-badge">{item.mailbox.name}</span>
          {item.privateSend && <span className="chip private-send">個人情報送信</span>}
          {showAuthor && <span>書いた人：{item.authorName}</span>}
          <span>宛先：{item.to.join('、')}</span>
        </span>
        {item.sendAt && (
          <span className="row-meta">
            <span className={item.state === 'scheduled' ? 'approval-row-time' : undefined}>
              {item.state === 'scheduled' ? '送信予定' : item.direct ? '予約していた日時' : '希望日時'}：{sendAtLabel(item.sendAt)}
            </span>
            {item.delayed && <span className="approval-row-delayed">送信できず、自動で再試行中</span>}
          </span>
        )}
      </button>
    </li>
  );
}

export function MailApprovalList({
  refresh,
  selectedId,
  onSelect,
  onBack,
  onChanged,
  mock = false,
  batches: withBatches = false,
}: {
  refresh: number;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onBack: () => void;
  /** Something of 「連携からの送信待ち」 was sent or discarded. */
  onChanged: () => void;
  /** The demo's sending (2026-12-16): an approved mail is only recorded (模擬送信). */
  mock?: boolean;
  /** The server has 差し込み送信 (2026-12-31): its batches are listed here too, and what the connections asked for (2027-01-01). */
  batches?: boolean;
}) {
  const [doneCount, setDoneCount] = useState(MAIL_APPROVALS_DONE_STEP);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<MailApprovalsResponse>('GET', `/api/mail/approvals?done=${doneCount}`, undefined, signal);
    },
    [refresh, doneCount],
  );
  const list = useLoader(load);
  const data = list.data;
  const scheduled = data?.scheduled ?? [];
  const batchLoader = useBatches('mail', withBatches, refresh);
  const batches = batchLoader.data;
  const waiting = batches ? [...batches.review, ...batches.open] : [];
  const merges = waiting.filter((b) => !b.asked);
  const asked = waiting.filter((b) => b.asked);
  const batchSection = (id: string, title: string, items: BatchSummary[], hint?: string) => (
    <section className="approval-section" aria-labelledby={`approval-${id}-title`} data-testid={`approval-${id}`}>
      <h3 className="section-label" id={`approval-${id}-title`}>
        {title}
        <span className="hint">
          {items.length} 件{hint ? `・${hint}` : ''}
        </span>
      </h3>
      <ul className="rows-list">
        {items.map((b) => (
          <BatchRow key={b.id} item={b} selected={selectedId === b.id} onSelect={onSelect} showAuthor={!b.mine} />
        ))}
      </ul>
    </section>
  );
  const section = (id: string, title: string, items: MailApprovalSummary[], showAuthor: boolean, hint?: string) => (
    <section className="approval-section" aria-labelledby={`approval-${id}-title`} data-testid={`approval-${id}`}>
      <h3 className="section-label" id={`approval-${id}-title`}>
        {title}
        <span className="hint">
          {items.length} 件{hint ? `・${hint}` : ''}
        </span>
      </h3>
      <ul className="rows-list">
        {items.map((item) => (
          <Row key={item.id} item={item} selectedId={selectedId} onSelect={onSelect} showAuthor={showAuthor} />
        ))}
      </ul>
    </section>
  );
  return (
    <div className="approval-list" data-testid="approval-list">
      <button type="button" className="quiet approval-back" onClick={onBack}>
        ← 受信箱の一覧へ
      </button>
      <h2>{withBatches ? '承認待ち・予約・差し込みのメール' : '承認待ち・予約のメール'}</h2>
      <p className="hint">
        {mock ? '校閲者が承認すると模擬送信されるメールと、送信の日時を待っているメールです。デモなので、相手には届きません。' : '校閲者が承認すると送信されるメールと、送信の日時を待っているメールです。送信されるまで、相手には届きません。'}
        {withBatches && '差し込み送信は、進み具合もここに出ます。'}
      </p>
      <LoadStatus loader={list} what="承認待ちのメール" compact />
      {/* Looked at again every few seconds while one is being sent: only a failure is said. */}
      {batchLoader.error && <LoadStatus loader={batchLoader} what="差し込み送信" compact />}
      {withBatches && <GasQueue kind="mail" refresh={refresh} onChanged={onChanged} mock={mock} />}
      {asked.length > 0 && batchSection('asked', '連携からの送信（承認待ち）', asked)}
      {merges.length > 0 && batchSection('batches', '差し込み送信', merges)}
      {data && (
        <>
          {data.reviewer && data.review.length === 0 && (batches?.review.length ?? 0) === 0 && <p className="empty">あなたの承認を待っているメールはありません。</p>}
          {data.review.length > 0 && section('review', '承認する', data.review, true, '古い順')}
          {scheduled.length > 0 && section('scheduled', '予約済み', scheduled, true, '送信が早い順')}
          {data.mine.length > 0 && section('mine', '自分の依頼', data.mine, false)}
          {!data.reviewer && scheduled.length === 0 && data.mine.length === 0 && data.done.length === 0 && waiting.length === 0 && (batches?.done.length ?? 0) === 0 && (
            <p className="empty">依頼・予約したメールはまだありません。</p>
          )}
          {data.done.length > 0 && section('done', '済んだもの', data.done, true, data.doneMore ? '新しい順・続きがあります' : '新しい順')}
          {data.doneMore && (
            <div className="actions">
              <button type="button" className="secondary" disabled={list.loading} onClick={() => setDoneCount((n) => n + MAIL_APPROVALS_DONE_STEP)} data-testid="approval-done-more">
                {list.loading ? '読み込み中…' : '続きを読む'}
              </button>
            </div>
          )}
        </>
      )}
      {batches && batches.done.length > 0 && batchSection('batches-done', '済んだ差し込み送信', batches.done, batches.doneMore ? '新しい順・続きがあります' : '新しい順')}
      <MoreBatches of={batchLoader} />
    </div>
  );
}

// ---- one request

const FIELDS = ['to', 'cc', 'bcc'] as const;
type EditErrors = Partial<Record<'to' | 'cc' | 'bcc' | 'replyTo' | 'subject' | 'body' | 'replyDue' | 'attachments', string>>;

/** A reviewer's change of the mail, before approving. */
function EditForm({
  detail,
  options,
  onSaved,
  onCancel,
  onConflict,
}: {
  detail: MailApprovalDetail;
  options: MailSendOptions | null;
  onSaved: (next: MailApprovalDetail) => void;
  onCancel: () => void;
  onConflict: (text: string) => void;
}) {
  const m = detail.message;
  const [draft, setDraft] = useState({ to: m.to.join(', '), cc: m.cc.join(', '), bcc: m.bcc.join(', '), subject: m.subject, body: m.body, replyTo: m.replyTo ?? '', replyDue: m.replyDue ?? '' });
  // The files of the request that stay (all of them to start with), and those the reviewer adds.
  const [kept, setKept] = useState(detail.attachments);
  const [files, setFiles] = useState<File[]>([]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [errors, setErrors] = useState<EditErrors>({});
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const today = jstDay(new Date());
  const set = <K extends keyof typeof draft>(key: K, value: string) => setDraft((d) => ({ ...d, [key]: value }));
  const size = kept.reduce((n, a) => n + a.size, 0) + files.reduce((n, f) => n + f.size, 0);
  const fileCount = kept.length + files.length;

  async function save() {
    const next: EditErrors = {};
    const lists = { to: splitRecipients(draft.to), cc: splitRecipients(draft.cc), bcc: splitRecipients(draft.bcc) };
    for (const f of FIELDS) {
      const bad = lists[f].find((v) => !parseRecipient(v));
      if (bad) next[f] = `「${bad.slice(0, 60)}」はメールアドレスとして読めません。「名前 <アドレス>」かアドレスだけで書き、複数はカンマか改行で区切ります。`;
    }
    const to = toOrSender(lists.to, lists.bcc, detail.mailbox.address, !!m.privateSend);
    if (to.length === 0 && !next.to) next.to = toMissing(!!m.privateSend);
    const count = new Set([...to, ...lists.cc, ...lists.bcc].map((v) => parseRecipient(v)?.address.toLowerCase())).size;
    if (options && count > options.maxRecipients) next.to = tooManyRecipients(count, options.maxRecipients);
    const replyTo = draft.replyTo.trim();
    if (replyTo && (splitRecipients(replyTo).length !== 1 || !parseRecipient(replyTo))) next.replyTo = '返信先は、アドレス 1 件で書きます。';
    if (!draft.subject.trim()) next.subject = '件名を入力してください。';
    else if (draft.subject.length > MAIL_SUBJECT_MAX) next.subject = `件名は ${MAIL_SUBJECT_MAX} 文字以内にしてください（いま ${draft.subject.length} 文字）。`;
    if (draft.body.length > MAIL_BODY_MAX) next.body = `本文は ${MAIL_BODY_MAX.toLocaleString('ja-JP')} 文字以内にしてください（いま ${draft.body.length.toLocaleString('ja-JP')} 文字）。`;
    if (fileCount > MAIL_ATTACHMENTS_MAX) next.attachments = `添付ファイルは ${MAIL_ATTACHMENTS_MAX} 個までです。`;
    else if (options && size > options.maxAttachmentBytes) next.attachments = `添付ファイルは合わせて ${fmtSize(options.maxAttachmentBytes)} までです（いま ${fmtSize(size)}）。`;
    if (draft.replyDue && !isDueDate(draft.replyDue)) next.replyDue = '回答期限は、実在する日付で入力してください。';
    else if (draft.replyDue && draft.replyDue !== m.replyDue && draft.replyDue < today) next.replyDue = '回答期限は今日以降の日付にしてください。';
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    setBusy(true);
    setFailure(null);
    const body: MailApprovalEditRequest = { expectedVersion: detail.version, ...lists, subject: draft.subject, body: draft.body, replyTo: replyTo || null, replyDue: draft.replyDue || null, keepAttachments: kept.map((a) => a.idx) };
    const url = `/api/mail/approvals/${detail.id}`;
    try {
      if (files.length === 0) onSaved(await api<MailApprovalDetail>('PATCH', url, body));
      else {
        const form = new FormData();
        form.append('message', JSON.stringify(body));
        for (const f of files) form.append('attachments', f, f.name);
        onSaved(await apiForm<MailApprovalDetail>(url, form, 'PATCH'));
      }
    } catch (err) {
      const f = toFailure(err);
      if (f.status === 409) onConflict(f.message);
      else setFailure(f.message);
    } finally {
      setBusy(false);
    }
  }

  const field = (name: keyof EditErrors) => (errors[name] ? { 'aria-invalid': true as const, 'aria-describedby': `approval-edit-${name}-error` } : {});
  const errorOf = (name: keyof EditErrors) =>
    errors[name] ? (
      <p className="field-error" id={`approval-edit-${name}-error`}>
        {errors[name]}
      </p>
    ) : null;
  return (
    <form
      className="compose-form approval-edit"
      data-live-private={unseen(!!m.privateSend)}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="approval-edit"
    >
      <p className="hint">修正した項目は書いた人にも表示されます。</p>
      <label htmlFor="approval-edit-to">宛先</label>
      <RecipientInput id="approval-edit-to" rows={1} value={draft.to} onValueChange={(v) => set('to', v)} {...field('to')} />
      {errorOf('to')}
      <label htmlFor="approval-edit-cc">CC</label>
      <RecipientInput id="approval-edit-cc" rows={1} value={draft.cc} onValueChange={(v) => set('cc', v)} {...field('cc')} />
      {errorOf('cc')}
      <label htmlFor="approval-edit-bcc">BCC</label>
      <RecipientInput id="approval-edit-bcc" rows={1} value={draft.bcc} onValueChange={(v) => set('bcc', v)} {...field('bcc')} />
      {errorOf('bcc')}
      <label htmlFor="approval-edit-reply-to">返信先（任意）</label>
      <input id="approval-edit-reply-to" type="text" autoComplete="off" value={draft.replyTo} onChange={(e) => set('replyTo', e.target.value)} {...field('replyTo')} />
      {errorOf('replyTo')}
      <label htmlFor="approval-edit-subject">件名</label>
      <input id="approval-edit-subject" type="text" value={draft.subject} onChange={(e) => set('subject', e.target.value)} {...field('subject')} data-testid="approval-edit-subject" />
      {errorOf('subject')}
      <label htmlFor="approval-edit-body">本文</label>
      <textarea id="approval-edit-body" rows={14} value={draft.body} onChange={(e) => set('body', e.target.value)} {...field('body')} data-testid="approval-edit-body" />
      {errorOf('body')}
      <div className="compose-files" data-testid="approval-edit-files">
        <span className="compose-files-label">添付ファイル</span>
        {fileCount > 0 && (
          <ul>
            {kept.map((a) => (
              <li key={`kept-${a.idx}`}>
                <span className="compose-file-name">{a.filename}</span> <span className="hint">{fmtSize(a.size)}</span>
                <button type="button" className="quiet" aria-label={`${a.filename} を削除`} disabled={busy} onClick={() => setKept((all) => all.filter((k) => k.idx !== a.idx))}>
                  削除
                </button>
              </li>
            ))}
            {files.map((f, i) => (
              <li key={`${f.name}-${i}`}>
                <span className="compose-file-name">{f.name}</span> <span className="hint">{fmtSize(f.size)}・追加</span>
                <button type="button" className="quiet" aria-label={`${f.name} を削除`} disabled={busy} onClick={() => setFiles((all) => all.filter((_, j) => j !== i))}>
                  削除
                </button>
              </li>
            ))}
          </ul>
        )}
        <label className="button secondary compose-file-button">
          ファイルを選ぶ
          <input
            ref={fileInput}
            type="file"
            multiple
            className="sr-only"
            disabled={busy}
            onChange={(e) => {
              // Copied first: clearing the input below empties the live FileList.
              const picked = Array.from(e.target.files ?? []);
              setFiles((all) => [...all, ...picked]);
              if (fileInput.current) fileInput.current.value = '';
            }}
            data-testid="approval-edit-file-input"
          />
        </label>
        {errorOf('attachments')}
      </div>
      {(detail.canSetDue || m.replyDue) && (
        <>
          <label htmlFor="approval-edit-due">回答期限（任意）</label>
          <input id="approval-edit-due" type="date" value={draft.replyDue} onChange={(e) => set('replyDue', e.target.value)} {...field('replyDue')} />
          {errorOf('replyDue')}
          <p className="field-hint">期限を変えても、本文の中の期限の文は変わりません。本文も合わせて修正してください。</p>
        </>
      )}
      {failure && (
        <p className="status error" role="alert">
          {failure}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="approval-edit-save">
          {busy ? '保存中…' : '修正を保存'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

/** The parts of the mail a reviewer changed, as the author asked for them. */
function Submitted({ detail }: { detail: MailApprovalDetail }) {
  const before = detail.submitted;
  if (!before) return null;
  const text = (field: (typeof detail.changedFields)[number], m: MailApprovalMessage) => {
    if (field === 'attachments') return (m.attachments ?? []).map((a) => `${a.filename}（${fmtSize(a.size)}）`).join('、') || '（なし）';
    const value = m[field];
    return Array.isArray(value) ? value.join('、') || '（なし）' : value || '（なし）';
  };
  return (
    <section className="approval-changed" aria-label="校閲者が修正した項目" data-testid="approval-changed">
      <p className="status info">
        校閲者が修正した項目：<strong>{detail.changedFields.map((f) => MAIL_APPROVAL_FIELD_LABELS[f]).join('・')}</strong>
      </p>
      <details>
        <summary>依頼したときの内容を見る</summary>
        <dl data-live-private={unseen(!!before.privateSend)}>
          {detail.changedFields.map((f) => (
            <div key={f}>
              <dt>{MAIL_APPROVAL_FIELD_LABELS[f]}（依頼時）</dt>
              <dd className={f === 'body' ? 'mail-text' : undefined}>{text(f, before)}</dd>
            </div>
          ))}
        </dl>
      </details>
    </section>
  );
}

export function MailApprovalDetailView({
  id,
  refresh,
  options,
  onChanged,
  onResubmit,
  onOpenThread,
  mock: mockProp = false,
}: {
  id: string;
  refresh: number;
  /** For the checks before sending (the From name); null when the options are not loaded. */
  options: MailSendOptions | null;
  onChanged: () => void;
  /** The author changes a returned mail in the compose form. */
  onResubmit: (detail: MailApprovalDetail) => void;
  onOpenThread: (threadId: string) => void;
  /** The demo's sending (2026-12-16), known before the send options load. */
  mock?: boolean;
}) {
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<MailApprovalDetail>('GET', `/api/mail/approvals/${id}`, undefined, signal);
    },
    [id, refresh],
  );
  const loader = useLoader(load);
  // The answer of the last action here: newer than what was loaded.
  const [acted, setActed] = useState<MailApprovalDetail | null>(null);
  const detail = acted && (!loader.data || acted.version >= loader.data.version) ? acted : loader.data;
  const [mode, setMode] = useState<'view' | 'edit' | 'return' | 'withdraw' | 'reschedule' | 'sendnow' | 'unschedule'>('view');
  const [confirmed, setConfirmed] = useState(false);
  const [comment, setComment] = useState('');
  // Approving (2026-12-31): when to send it (null: not chosen here, so the author's wish or now) and the words to the author.
  const [choice, setChoice] = useState<{ at: boolean; local: string } | null>(null);
  const [handover, setHandover] = useState('');
  // Another time for a scheduled mail.
  const [newTime, setNewTime] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warning'; text: string } | null>(null);
  const notFound = loader.error?.status === 404;
  const today = jstDay(new Date());
  // The demo's sending (2026-12-16): an approved mail is only recorded (模擬送信), and it does not open as a thread.
  const mock = mockProp || options?.mock === true;

  const done = (next: MailApprovalDetail, text: string) => {
    setActed(next);
    setMode('view');
    setConfirmed(false);
    setComment('');
    setChoice(null);
    setHandover('');
    setMessage({ kind: 'ok', text });
    onChanged();
  };
  const conflict = (text: string) => {
    setMode('view');
    setConfirmed(false);
    setChoice(null);
    setActed(null);
    setMessage({ kind: 'warning', text });
    loader.retry();
    onChanged();
  };

  async function act(what: 'approve' | 'return' | 'withdraw' | 'schedule' | 'unschedule', body: Record<string, unknown>, text: string) {
    if (!detail || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      done(await api<MailApprovalDetail>('POST', `/api/mail/approvals/${detail.id}/${what}`, { expectedVersion: detail.version, ...body }), text);
    } catch (err) {
      const f = toFailure(err);
      if (f.status === 409) conflict(f.message);
      else {
        // After a send that did not go out, or may have: the request's state changed on the server.
        setActed(null);
        setConfirmed(false);
        setMessage({ kind: f.body?.error === SEND_UNKNOWN ? 'warning' : 'error', text: f.message });
        loader.retry();
        onChanged();
      }
    } finally {
      setBusy(false);
    }
  }

  if (notFound) {
    return (
      <p className="status error" role="alert" data-testid="approval-not-found">
        この依頼は見つからないか、閲覧する権限がありません。
      </p>
    );
  }
  if (!detail) return <LoadStatus loader={loader} what="依頼の内容" />;

  const m = detail.message;
  // 個人情報送信モード: its text and files are kept until it is finished, and not after.
  const privately = m.privateSend ?? null;
  const wiped = !!privately && (detail.state === 'sent' || detail.state === 'withdrawn' || detail.state === 'unknown');
  const parsed = (values: string[]) => values.flatMap((v) => parseRecipient(v) ?? []);
  const findings = detail.canReview
    ? [
        ...screenMail({ subject: m.subject, body: m.body, to: parsed(m.to), cc: parsed(m.cc), replyTo: m.replyTo ? parseRecipient(m.replyTo) : null, fromAddress: detail.mailbox.address, fromName: options?.fromName ?? '', attachments: detail.attachments.length }),
        ...(privately ? screenPrivateMail(parsed([...m.to, ...m.cc, ...m.bcc]), options?.privateSend?.committeeDomains ?? []) : []),
      ]
    : [];
  const warnings = findings.filter((f) => f.level === 'warning').length;
  const recipientCount = m.to.length + m.cc.length + m.bcc.length;
  const commentTooLong = commentProblem(comment);
  const handoverTooLong = commentProblem(handover);
  const waitingMine = detail.mine && detail.state === 'pending';
  // Mail that is back with its author: returned, or its scheduled send was cancelled or failed.
  const redoMine = detail.mine && (detail.state === 'returned' || detail.state === 'stopped');
  const direct = detail.direct === true;
  const verb = mock ? '模擬送信' : '送信';
  // The time to approve for: what was chosen here, else the author's wish, else now.
  const wish = m.sendAt ? sendAtToLocal(m.sendAt) : '';
  const when = choice ?? { at: wish !== '', local: wish };
  const whenIso = when.at && when.local && !sendTimeProblem(when.local) ? sendAtFromLocal(when.local) : null;
  const whenProblem = when.at && when.local ? sendTimeProblem(when.local) : null;
  const choose = (next: { at: boolean; local: string }) => {
    setChoice(next);
    // What was ticked names the time (a tick is asked for only when the check found something).
    setConfirmed(false);
  };
  const scheduledLabel = detail.state === 'scheduled' && detail.sendAt ? sendAtLabel(detail.sendAt) : null;
  const overdue = !!scheduledLabel && hasPassed(detail.sendAt!);
  const newTimeProblem = newTime ? sendTimeProblem(newTime) : null;
  const willGo = `この宛先と内容で、${whenIso ? `${sendAtLabel(whenIso)} に` : privately ? '個人情報送信モードで' : ''}${mock ? '模擬送信します（外部には送られません）' : '委員会のアドレスから送信します'}`;

  return (
    <div className="thread-detail approval-detail" data-testid="approval-detail">
      <LoadStatus loader={loader} what="依頼の内容" />
      <header className="detail-head">
        <h2 className="thread-title">{m.subject || '（件名なし）'}</h2>
        <p className="facts-line">
          <StateChip state={detail.state} />
          {privately && <span className="chip private-send">個人情報送信</span>}
          <span className="mailbox-badge">{detail.mailbox.name}</span>
          <span>書いた人：{detail.authorName}</span>
          <span>依頼 {fmtDate(detail.createdAt)}</span>
        </p>
        <div className="actions">
          <CopyLinkButton href={mailApprovalHref(detail.id)} />
        </div>
      </header>

      {message && (
        <p className={`status ${message.kind}`} role={message.kind === 'ok' ? 'status' : 'alert'} data-testid="approval-message">
          {message.text}
        </p>
      )}
      {detail.state === 'returned' && !detail.returnComment && (
        <p className="status warning" role="status" data-testid="approval-return-plain">
          {detail.decidedByName ?? '校閲者'} が差し戻しました{detail.decidedAt ? `（${fmtDate(detail.decidedAt)}）` : ''}。理由は書かれていません。
        </p>
      )}
      {detail.state === 'returned' && detail.returnComment && (
        <p className="status warning approval-return" role="status" data-testid="approval-return-comment">
          <strong>
            差し戻しの理由（{detail.decidedByName ?? '校閲者'}
            {detail.decidedAt ? `・${fmtDate(detail.decidedAt)}` : ''}）
          </strong>
          <span className="approval-comment">{detail.returnComment}</span>
        </p>
      )}
      {detail.sendError && (
        <p className="status warning" role="alert" data-testid="approval-send-error">
          <span>
            {detail.state === 'scheduled' ? 'まだ送信できていません：' : '予約した日時に送信できませんでした：'}
            {detail.sendError}
            {detail.state === 'scheduled' ? ' 自動でもう一度送信します。' : detail.state === 'stopped' ? ' 修正して送り直すか、取り下げてください。' : detail.canReview ? ' 内容を確認して、もう一度承認するか差し戻してください。' : ' 承認待ちに戻っています。'}
          </span>
        </p>
      )}
      {scheduledLabel && (
        <p className="status info" role="status" data-testid="approval-scheduled">
          <span>
            <strong>
              {scheduledLabel} に{verb}します
            </strong>
            {detail.decidedByName ? `（承認：${detail.decidedByName}${detail.decidedAt ? `・${fmtDate(detail.decidedAt)}` : ''}）` : ''}。
            {overdue && !detail.sendError && '日時になったので、順番に送信しています。'}
          </span>
        </p>
      )}
      {detail.state === 'stopped' && !detail.sendError && <p className="status info">{detail.mine ? `このままでは送信されません。${direct ? `修正して${verb}するか` : '修正して再提出するか'}、取り下げてください。` : '書いた人が予約を取り消しました。送信されません。'}</p>}
      {waitingMine && <p className="status info">{mock ? '校閲者の承認を待っています。承認されると模擬送信されます（外部には送られません）。' : '校閲者の承認を待っています。承認されると、委員会のアドレスから送信されます。'}</p>}
      {detail.state === 'pending' && !detail.mine && !detail.canReview && <p className="status info">この受信箱の校閲権限が無いため、承認・差し戻しはできません。</p>}
      {detail.state === 'sending' && <p className="status info">承認され、いま送信しています。少し待ってから開き直してください。</p>}
      {detail.state === 'sent' && (
        <p className="status ok" role="status">
          {mock ? '模擬送信済みです' : '送信済みです'}
          {!direct && `（承認：${detail.decidedByName ?? '校閲者'}${detail.decidedAt ? `・${fmtDate(detail.decidedAt)}` : ''}）`}。
          {mock && '相手には届いていません。送信箱に記録しました。'}
          {wiped && '本文と添付はこのシステムから消しました。記録は送信箱で見られます。'}
          {detail.sentThreadId && !mock && (
            <button type="button" className="secondary" onClick={() => onOpenThread(detail.sentThreadId!)} data-testid="approval-open-sent">
              {privately ? '返信先のスレッドを開く' : '送信したメールを開く'}
            </button>
          )}
        </p>
      )}
      {detail.state === 'unknown' && (
        <p className="status warning" role="alert">
          {privately
            ? '送信できたか確認できませんでした。届いている可能性があるため、再送信せず相手に確認し、届いていなければ新しく作成してください。本文と添付はこのシステムから消しました。'
            : '送信できたか確認できませんでした。届いている可能性があるため、再送信せず委員会の Gmail の送信済みか相手に確認し、届いていなければ新しく作成してください。'}
        </p>
      )}
      {detail.state === 'withdrawn' && <p className="status info">書いた人が取り下げました。送信されていません。{wiped && '本文と添付はこのシステムから消しました。'}</p>}
      {privately && !wiped && (
        <p className="status info" role="note" data-testid="approval-private">
          個人情報送信モードのメールです。本文と添付は委員会側に残さず、{verb}したときか取り下げたときにこのシステムから消します。宛先・件名・添付の個数・用件のメモは記録に残り、委員は送信箱で見られます。
        </p>
      )}

      {detail.approvalComment && (
        <section className="approval-note-box" aria-label="書いた人への申し送り" data-testid="approval-handover">
          <h3 className="section-label">書いた人への申し送り（{detail.decidedByName ?? '校閲者'}）</h3>
          <p className="mail-text">{detail.approvalComment}</p>
        </section>
      )}
      {detail.note && (
        <section className="approval-note-box" aria-label="校閲者への申し送り" data-testid="approval-request-note">
          <h3 className="section-label">校閲者への申し送り（{detail.authorName}）</h3>
          <p className="mail-text">{detail.note}</p>
        </section>
      )}
      <Submitted detail={detail} />

      {mode === 'edit' ? (
        <EditForm detail={detail} options={options} onSaved={(next) => done(next, '修正を保存しました。')} onCancel={() => setMode('view')} onConflict={conflict} />
      ) : (
        <div className="compose-preview approval-mail">
          <dl>
            <dt>差出人</dt>
            <dd>
              {options?.fromName ? `${options.fromName} ` : ''}&lt;{detail.mailbox.address}&gt;
            </dd>
            {m.replyTo && (
              <>
                <dt>返信先</dt>
                <dd>{m.replyTo}</dd>
              </>
            )}
            <dt>宛先</dt>
            <dd data-testid="approval-to">{m.to.join('、')}</dd>
            {m.cc.length > 0 && (
              <>
                <dt>CC</dt>
                <dd>{m.cc.join('、')}</dd>
              </>
            )}
            {m.bcc.length > 0 && (
              <>
                <dt>BCC</dt>
                <dd>{m.bcc.join('、')}</dd>
              </>
            )}
            {detail.attachments.length > 0 && (
              <>
                <dt>添付</dt>
                <dd>
                  <ul className="approval-files" data-live-private={unseen(!!privately)}>
                    {detail.attachments.map((a) => (
                      <li key={a.idx}>
                        <a href={`/api/mail/approvals/${detail.id}/attachments/${a.idx}`} download={a.filename}>
                          {a.filename}
                        </a>{' '}
                        <span className="hint">{fmtSize(a.size)}</span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </>
            )}
            {m.replyDue && (
              <>
                <dt>回答期限</dt>
                <dd>{japaneseDay(m.replyDue, today)}まで（送信したあと「返事待ち」になります）</dd>
              </>
            )}
            {m.sendAt && !direct && (
              <>
                <dt>希望日時</dt>
                <dd data-testid="approval-wish">{sendAtLabel(m.sendAt)}</dd>
              </>
            )}
            {privately && (
              <>
                <dt>用件</dt>
                <dd data-testid="approval-private-memo">{privately.memo ? <span className="private-memo-text">{privately.memo}</span> : <span className="hint">（メモなし）</span>}</dd>
              </>
            )}
            {m.replyToReceiptId && (
              <>
                <dt>返信元</dt>
                <dd>
                  {detail.replyThread ? (
                    <button type="button" className="quiet approval-thread-link" onClick={() => onOpenThread(detail.replyThread!.threadId)}>
                      {detail.replyThread.subject || '（件名なし）'} を開く
                    </button>
                  ) : (
                    '（元のメールを開けません）'
                  )}
                  {m.markThreadDone && <span className="hint approval-done-note">送信したら、このスレッドを「完了」にします</span>}
                </dd>
              </>
            )}
          </dl>
          {wiped ? (
            <p className="hint" data-testid="approval-wiped">
              本文と添付は残していません。
            </p>
          ) : (
            <pre className="mail-text compose-preview-body" data-testid="approval-body" data-live-private={unseen(!!privately)}>
              {m.body}
            </pre>
          )}
        </div>
      )}

      {detail.canReview && mode !== 'edit' && (
        <section className="approval-actions" aria-labelledby="approval-actions-title" data-testid="approval-review">
          <h3 className="section-label" id="approval-actions-title">
            校閲
          </h3>
          <section className="compose-screen" aria-labelledby="approval-screen-title" data-live-private={unseen(!!privately)}>
            <h5 id="approval-screen-title">送信前のチェック</h5>
            {findings.length === 0 ? (
              <p className="status ok">署名・宛名・書きかけ・添付・日付と曜日・宛先で、気になる点は見つかりませんでした。</p>
            ) : (
              <ul>
                {findings.map((f) => (
                  <li key={f.text} className={`screen-${f.level}`}>
                    <strong>{f.level === 'warning' ? '注意' : '参考'}</strong> {f.text}
                  </li>
                ))}
              </ul>
            )}
          </section>
          {recipientCount > MANY_RECIPIENTS && (
            <p className="status warning" role="status" data-testid="approval-many">
              宛先・CC・BCC を合わせて {recipientCount} 件に送信します。宛先に間違いがないか確認してください。
            </p>
          )}
          {mode === 'return' ? (
            <form
              className="compose-form"
              onSubmit={(e) => {
                e.preventDefault();
                void act('return', { comment }, '差し戻しました。');
              }}
            >
              <label htmlFor="approval-return-comment">差し戻す理由（任意・書いた人に見えます）</label>
              <textarea
                id="approval-return-comment"
                rows={3}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                {...(commentTooLong ? { 'aria-invalid': true, 'aria-describedby': 'approval-return-comment-error' } : {})}
                data-testid="approval-return-text"
              />
              {commentTooLong && (
                <p className="field-error" id="approval-return-comment-error">
                  差し戻す理由は {commentTooLong}
                </p>
              )}
              <p className="field-hint">どこをどう修正してほしいかを書くと、書いた人が直しやすくなります。</p>
              <div className="actions">
                <button type="submit" disabled={busy || !!commentTooLong} data-testid="approval-return-send">
                  {busy ? '差し戻し中…' : '差し戻す'}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>
                  キャンセル
                </button>
              </div>
            </form>
          ) : (
            <>
              {!privately && (
                <fieldset className="approval-when">
                  <legend>送信する日時</legend>
                  <label>
                    <input type="radio" name="approval-when" checked={!when.at} disabled={busy} onChange={() => choose({ at: false, local: when.local })} data-testid="approval-when-now" />
                    承認したらすぐ
                  </label>
                  <label>
                    <input type="radio" name="approval-when" checked={when.at} disabled={busy} onChange={() => choose({ at: true, local: when.local || wish })} data-testid="approval-when-at" />
                    日時を指定
                  </label>
                  {when.at && (
                    <>
                      <label htmlFor="approval-send-at" className="sr-only">
                        送信する日時
                      </label>
                      <SendTimeInput
                        id="approval-send-at"
                        value={when.local}
                        onChange={(local) => choose({ at: true, local })}
                        error={whenProblem && when.local === wish ? `書いた人が希望した日時（${sendAtLabel(m.sendAt!)}）を過ぎています。「承認したらすぐ」か、今より後の日時を選んでください。` : whenProblem}
                        {...(when.local ? {} : { hint: '日付と時刻の両方を入力すると、承認できます。' })}
                        disabled={busy}
                        testId="approval-send-at"
                      />
                    </>
                  )}
                  {wish && when.local !== wish && (
                    <button type="button" className="quiet approval-wish-back" disabled={busy} onClick={() => choose({ at: true, local: wish })}>
                      書いた人の希望（{sendAtLabel(m.sendAt!)}）に戻す
                    </button>
                  )}
                </fieldset>
              )}
              <div className="approval-handover">
                <label htmlFor="approval-handover-text">書いた人への申し送り（任意）</label>
                <textarea id="approval-handover-text" rows={2} value={handover} disabled={busy} onChange={(e) => setHandover(e.target.value)} aria-invalid={handoverTooLong ? true : undefined} aria-describedby={handoverTooLong ? 'approval-handover-error' : 'approval-handover-hint'} data-testid="approval-handover-text" />
                {handoverTooLong && (
                  <p className="field-error" id="approval-handover-error">
                    書いた人への申し送りは {handoverTooLong}
                  </p>
                )}
                <p className="field-hint" id="approval-handover-hint">
                  書いた人に伝えたいことがあれば書きます。書いた人とこの受信箱の校閲者に見えます。相手には送信されません。
                </p>
              </div>
              {warnings > 0 ? (
                <label className="confirm-check">
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={busy || (when.at && !whenIso)} data-testid="approval-confirm" />
                  注意 {warnings} 件を確認したうえで、{willGo}
                </label>
              ) : (
                (!when.at || whenIso) && <p className="hint">{willGo}。</p>
              )}
              <div className="actions">
                <button
                  type="button"
                  disabled={(warnings > 0 && !confirmed) || busy || !!handoverTooLong || (when.at && !whenIso)}
                  onClick={() => {
                    if (whenIso) rememberSendTime(when.local);
                    void act(
                      'approve',
                      { sendAt: whenIso, comment: handover },
                      whenIso ? `承認しました。${sendAtLabel(whenIso)} に${verb}します。` : mock ? '承認して模擬送信しました（相手には届いていません）。送信箱に記録しました。' : '承認して送信しました。',
                    );
                  }}
                  data-testid="approval-approve"
                >
                  {busy ? (when.at ? '予約中…' : '送信中…') : whenIso ? `承認して ${sendAtLabel(whenIso)} に${verb}` : when.at ? `承認して${verb}を予約` : `承認して${verb}`}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode('edit')} data-testid="approval-edit-open">
                  編集
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode('return')} data-testid="approval-return-open">
                  差し戻す…
                </button>
              </div>
            </>
          )}
        </section>
      )}

      {detail.canReschedule && scheduledLabel && (
        <section className="approval-actions" aria-label="この予約の操作" data-testid="approval-schedule-actions">
          {mode === 'reschedule' ? (
            <form
              className="compose-form"
              onSubmit={(e) => {
                e.preventDefault();
                const iso = newTimeProblem ? null : sendAtFromLocal(newTime);
                if (!iso) return;
                rememberSendTime(newTime);
                void act('schedule', { sendAt: iso }, `送信する日時を ${sendAtLabel(iso)} に変更しました。`);
              }}
            >
              <label htmlFor="approval-new-time">新しい送信日時</label>
              <SendTimeInput id="approval-new-time" value={newTime} onChange={setNewTime} error={newTimeProblem} disabled={busy} testId="approval-new-time" />
              <div className="actions">
                <button type="submit" disabled={busy || !newTime || !!newTimeProblem} data-testid="approval-new-time-save">
                  {busy ? '変更中…' : '日時を変更'}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>
                  キャンセル
                </button>
              </div>
            </form>
          ) : mode === 'sendnow' ? (
            <div className="actions">
              <span className="approval-ask">
                {scheduledLabel} を待たずに、今すぐ{mock ? '模擬送信' : '委員会のアドレスから送信'}しますか？
              </span>
              <button type="button" disabled={busy} onClick={() => void act('schedule', { sendAt: null }, `${verb}しました。`)} data-testid="approval-send-now-yes">
                {busy ? '送信中…' : `今すぐ${verb}`}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>
                戻る
              </button>
            </div>
          ) : mode === 'unschedule' ? (
            <div className="actions">
              <span className="approval-ask">
                {detail.mine ? `予約を取り消しますか？送信されなくなります。内容と添付ファイルは残り、修正して出し直せます${direct ? '' : '（もう一度承認が必要です）'}。` : '予約を取り消して、承認待ちに戻しますか？'}
              </span>
              <button type="button" className="danger" disabled={busy} onClick={() => void act('unschedule', {}, detail.mine ? '予約を取り消しました。' : '予約を取り消して、承認待ちに戻しました。')} data-testid="approval-unschedule-yes">
                {busy ? '取り消しています…' : '予約を取り消す'}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>
                戻る
              </button>
            </div>
          ) : (
            <div className="actions">
              <button
                type="button"
                className="secondary"
                disabled={busy}
                onClick={() => {
                  setNewTime(sendAtToLocal(detail.sendAt!));
                  setMode('reschedule');
                }}
                data-testid="approval-reschedule"
              >
                日時を変更…
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setMode('sendnow')} data-testid="approval-send-now">
                今すぐ{verb}…
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setMode('unschedule')} data-testid="approval-unschedule">
                予約を取り消す…
              </button>
            </div>
          )}
        </section>
      )}

      {(waitingMine || redoMine) && (
        <section className="approval-actions" aria-label="この依頼の操作">
          {mode === 'withdraw' ? (
            <div className="actions">
              <span className="approval-ask">取り下げると、添付ファイルごと消えて元に戻せません。取り下げますか？</span>
              <button type="button" className="danger" disabled={busy} onClick={() => void act('withdraw', {}, '取り下げました。このメールは送信されません。')} data-testid="approval-withdraw-yes">
                {busy ? '取り下げています…' : '取り下げる'}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>
                戻る
              </button>
            </div>
          ) : (
            <div className="actions">
              {redoMine && (
                <button type="button" onClick={() => onResubmit(detail)} data-testid="approval-resubmit">
                  {direct ? `修正して${verb}` : '修正して再提出'}
                </button>
              )}
              <button type="button" className="secondary" disabled={busy} onClick={() => setMode('withdraw')} data-testid="approval-withdraw">
                取り下げる…
              </button>
            </div>
          )}
          {waitingMine && <p className="hint">修正したいときは、いったん取り下げて書き直すか、校閲者に差し戻してもらいます。</p>}
        </section>
      )}

      <details className="history" open={detail.history.length <= 4}>
        <summary>履歴（{detail.history.length} 件）</summary>
        <ul>
          {detail.history.map((h, i) => (
            <li key={i}>
              <span>
                {h.action === 'rescheduled' && !h.detail ? '日時を待たずに送信' : ACTION_LABELS[h.action]}
                {h.action === 'edited' && h.detail ? `（${h.detail}）` : ''}
                {(h.action === 'scheduled' || h.action === 'rescheduled') && h.detail ? `（${sendAtLabel(h.detail)}）` : ''}
              </span>
              {['submitted', 'resubmitted', 'returned', 'approved', 'send_failed'].includes(h.action) && h.detail && <span className="approval-comment">{h.detail}</span>}
              <span className="history-meta">
                {h.actorName}・{fmtDate(h.at)}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
