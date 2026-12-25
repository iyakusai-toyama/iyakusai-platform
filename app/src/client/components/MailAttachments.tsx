import { useCallback, useState } from 'react';
import type { AttachmentView, ReceiptView } from '../../shared/api';
import { BOOKS_LIMITS } from '../../shared/books';
import { mayBeReceipt, type MailFileboxSent, type MailFileboxSentResponse, type MailFileboxView } from '../../shared/books-filebox';
import { api, ApiFailure, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { LoadStatus } from './LoadStatus';

function fmtKB(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * The attachments of one mail: each saved to the device, and a photo or a PDF handed to 会計 (証憑) in one press by those
 * who may put files in there (2026-12-26). Handed over once: everyone who reads the mail sees it was, and by whom.
 */
export function MailAttachments({ receipt }: { receipt: ReceiptView }) {
  const { receiptId, attachments } = receipt;
  const some = attachments.some(mayBeReceipt);
  const load = useCallback(
    async (signal: AbortSignal): Promise<MailFileboxView | null> => {
      if (!some) return null;
      try {
        return await api<MailFileboxView>('GET', `/api/receipts/${receiptId}/filebox`, undefined, signal);
      } catch (err) {
        // No 証憑 on this server or switched off (404), or the mail closed meanwhile (401: the mail screen asks again).
        if (err instanceof ApiFailure && [401, 403, 404].includes(err.status)) return null;
        throw err;
      }
    },
    [receiptId, some],
  );
  const box = useLoader(load);
  // What was handed over here, before the next reading says so too.
  const [made, setMade] = useState<Record<string, MailFileboxSentResponse>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);

  const send = async (a: AttachmentView) => {
    setBusy(a.id);
    setFailed(null);
    try {
      const res = await api<MailFileboxSentResponse>('POST', `/api/receipts/${receiptId}/filebox`, { attachmentId: a.id });
      setMade((m) => ({ ...m, [a.id]: res }));
    } catch (err) {
      setFailed({ id: a.id, message: toFailure(err).message });
    } finally {
      setBusy(null);
    }
  };

  const canSend = box.data?.canSend === true;
  const tooLarge = (a: AttachmentView) => a.size > BOOKS_LIMITS.receiptBytes;
  const sentOf = (a: AttachmentView) => made[a.id]?.sent ?? box.data?.sent.find((s) => s.attachmentId === a.id);
  return (
    <div className="attachments">
      <h4>
        添付ファイル（{attachments.length}）<span className="hint">ダウンロードだけ。画面内では開きません</span>
      </h4>
      <ul>
        {attachments.map((a) => {
          const sent = sentOf(a);
          return (
            <li key={a.id}>
              <a href={`/api/receipts/${receiptId}/attachments/${a.id}`} download={a.filename}>
                {a.filename}
              </a>{' '}
              <span className="hint">
                {fmtKB(a.size)}・{a.contentType}
              </span>
              {!sent && canSend && mayBeReceipt(a) && !tooLarge(a) && (
                <button type="button" className="secondary attachment-send" onClick={() => void send(a)} disabled={busy !== null} aria-label={`${a.filename} を会計に渡す`} data-testid="attachment-to-books">
                  {busy === a.id ? '渡しています…' : '会計に渡す'}
                </button>
              )}
              {!sent && canSend && mayBeReceipt(a) && tooLarge(a) && <span className="hint">（会計に渡せるのは {BOOKS_LIMITS.receiptBytes / 1024 / 1024} MB まで）</span>}
              {sent && <Sent sent={sent} now={made[a.id]} />}
              {failed?.id === a.id && (
                <p className="status error compact" role="alert">
                  会計に渡せませんでした：{failed.message}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {canSend && attachments.some((a) => mayBeReceipt(a) && !tooLarge(a) && !sentOf(a)) && (
        <p className="hint attachment-send-hint">「会計に渡す」を押すと、会計の「領収書・証憑」に入ります。件名と差出人の名前がメモに入ります。</p>
      )}
      {box.error && <LoadStatus loader={box} what="会計に渡したかどうか" compact />}
    </div>
  );
}

function Sent({ sent, now }: { sent: MailFileboxSent; now: MailFileboxSentResponse | undefined }) {
  const no = `証憑 No.${sent.no}`;
  return (
    <span className="attachment-sent" role={now ? 'status' : undefined} data-testid="attachment-sent">
      {now && !now.already ? `会計に渡しました（${no}）` : `会計に渡し済み（${no}・${sent.byName}・${fmtDate(sent.at)}）`}
      {sent.canOpen && <a href="#/books/filebox">証憑を開く</a>}
    </span>
  );
}
