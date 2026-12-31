import { MAIL_SENT_STATE_LABELS, type MailSentItem } from '../../shared/mailbox';
import { fmtListDate } from '../api';

// 個人情報送信モード (2026-12-31, docs/mail-private.md): the switch in the compose form with what it does, and the record
// of a mail sent with it, which is all that is left on the committee's side (送信箱, and the thread it answered).

/** What is written while the mode is on; the memo stays in the form when the mode is turned off and on again. */
export function PrivateModeField({
  id,
  on,
  memo,
  onToggle,
  onMemo,
  needsApproval,
  unavailable,
  disabled,
}: {
  id: string;
  on: boolean;
  memo: string;
  onToggle: (on: boolean) => void;
  onMemo: (memo: string) => void;
  needsApproval: boolean;
  /** Why it cannot be turned on for what is being written now (差し込み送信). */
  unavailable?: string;
  disabled: boolean;
}) {
  return (
    <div className={`private-mode ${on ? 'is-on' : ''}`} data-testid="compose-private">
      <label className="confirm-check">
        <input type="checkbox" checked={on} onChange={(e) => onToggle(e.target.checked)} disabled={disabled || !!unavailable} aria-describedby={`${id}-hint`} data-testid="compose-private-toggle" />
        個人情報送信モード
      </label>
      <p className="field-hint private-mode-hint" id={`${id}-hint`}>
        {unavailable ?? '免許証などを送るときに。本文と添付は残さず、送った記録だけを残します。'}
      </p>
      {on && (
        <>
          {needsApproval && (
            <p className="field-hint private-mode-hint">
              承認待ちの間は校閲者が本文と添付を閲覧できます。この間に取ったバックアップには残ることがあります。
            </p>
          )}
          <details className="private-mode-details">
            <summary>保存される内容と注意</summary>
            <dl className="private-mode-facts" data-testid="compose-private-facts">
              <dt>送信箱</dt>
              <dd>日時、送信者、差出人、宛先（CC・BCC も）、件名、添付の個数、用件のメモ{needsApproval ? '、校閲者への申し送り' : ''}を委員が閲覧できます。本文と添付は保存しません。記録用アドレスへの自動送信も省きます。</dd>
              <dt>相手側</dt>
              <dd>相手の手元には残ります。委員会のアドレスを宛先に入れた場合や、相手から本文を引用した返信が届いた場合は、メール側にも残ることがあります。</dd>
              <dt>使えない機能</dt>
              <dd>下書きの保存（閉じると、書いた内容は消えます）、送信日時の指定、回答期限、Bot の草案と校閲。</dd>
              {needsApproval && (
                <>
                  <dt>承認まで</dt>
                  <dd>メールが送信されるか取り下げられるまでは本文と添付を保存し、校閲者が読みます。</dd>
                </>
              )}
            </dl>
          </details>
          <label htmlFor={`${id}-memo`}>用件のメモ（任意）</label>
          <textarea id={`${id}-memo`} rows={2} value={memo} disabled={disabled} onChange={(e) => onMemo(e.target.value)} aria-describedby={`${id}-memo-hint`} data-testid="compose-private-memo" />
          <p className="field-hint" id={`${id}-memo-hint`}>
            何のために送ったかを、あとで分かるように書けます。記録に残り、委員全員に見えます。相手には送信されません。
          </p>
        </>
      )}
    </div>
  );
}

const NOTES: Record<MailSentItem['state'], string> = {
  sent: '本文と添付は残していません。',
  sending: 'いま送信中です。少し待ってから再読み込みしてください。',
  unknown: '届いている可能性があります。もう一度は送信せず、相手に確認してください。本文と添付は残していません。',
  failed: '',
};

/** The record of one mail sent in 個人情報送信モード: every recipient and the memo in full, and nothing to open. */
export function PrivateSentRow({ item, showMailbox = true, onOpenReply }: { item: MailSentItem; showMailbox?: boolean; onOpenReply?: (threadId: string) => void }) {
  const kept = item.privateSend;
  if (!kept) return null;
  const people: [string, string[]][] = [
    ['宛先', kept.to],
    ['CC', kept.cc],
    ['BCC', kept.bcc],
  ];
  return (
    <li className={`row thread-row sent-unkept sent-private sent-${item.state}`} data-sent-id={item.id} data-testid="sent-private">
      <div className="row-open thread">
        <span className="row-line">
          <span className="subject" title={item.subject ?? ''}>
            {item.subject || '（件名なし）'}
          </span>
          <span className="date">{fmtListDate(item.at)}</span>
        </span>
        <span className="row-meta private-people">
          {people.map(
            ([label, list]) =>
              list.length > 0 && (
                <span key={label}>
                  {label}: {list.join('、')}
                </span>
              ),
          )}
        </span>
        <span className="row-meta">
          {showMailbox && item.mailbox && <span className="mailbox-names">{item.mailbox.name}</span>}
          <span className="sent-by">送信者: {item.senderName}</span>
          <span>添付 {item.attachments ?? 0}</span>
        </span>
        {kept.memo && <span className="private-memo">用件: {kept.memo}</span>}
      </div>
      <div className="row-foot sent-foot">
        <span className="chips">
          <span className="chip private-send">個人情報送信</span>
          {item.state !== 'sent' && <span className={`chip sent-state-${item.state}`}>{MAIL_SENT_STATE_LABELS[item.state]}</span>}
        </span>
        <span className="sent-note">{item.state === 'failed' ? `${item.reason ?? 'メールサーバーが受け付けませんでした'}。相手には届いていません。` : NOTES[item.state]}</span>
        {item.replyTo && onOpenReply && (
          <button type="button" className="quiet sent-reply-open" onClick={() => onOpenReply(item.replyTo!.threadId)}>
            返信先のスレッドを開く
          </button>
        )}
      </div>
    </li>
  );
}
