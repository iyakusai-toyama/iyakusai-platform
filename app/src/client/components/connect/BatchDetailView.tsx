import { useCallback, useEffect, useMemo, useState } from 'react';
import { BATCH_ITEM_LABELS, batchLeft, type BatchChecksResponse, type BatchDetail, type BatchItemStatus, type BatchItemView, type BatchKind, type BatchMessage } from '../../../shared/connect';
import { MAIL_APPROVAL_COMMENT_MAX } from '../../../shared/mailbox';
import { japaneseDay, jstDay } from '../../../shared/mailDue';
import { ApiFailure, api, fmtDate, toFailure } from '../../api';
import { lineBatchHref, mailApprovalHref } from '../../appLink';
import { overLimit } from '../../textLimit';
import { useLoader } from '../../useLoader';
import { CopyLinkButton } from '../CopyLinkButton';
import { LoadStatus } from '../LoadStatus';
import { BATCH_ACTION_LABELS, batchProgress, unitOf } from './batchText';
import { BatchStateChip } from './BatchList';
import { n } from './count';
import { intoView } from './intoView';
import { MergeChecks } from './MergeParts';

// One 差し込み送信 (2026-12-31): how far it is, what can be done with it now, and every row with what it got. It goes out
// on the server; this screen looks again while it does. A reviewer approves or returns it here, as a whole.
// The one mail a connection asked for (2027-01-01, `asked`) is approved here too: it has no rows, and what is sent back
// or taken back waits in 「連携からの送信待ち」 again.

const fmtSize = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const LOOK_AGAIN_MS = 3_000;
/** A long one is a larger answer, and its count moves as well at this pace. */
const LONG_FROM = 300;
const LOOK_AGAIN_LONG_MS = 10_000;
const SHOWN = 200;

/** What needs a look first. */
const ORDER: Record<BatchItemStatus, number> = { failed: 0, unknown: 1, sending: 2, waiting: 2, sent: 2, canceled: 2 };

function Item({ batchId, item, single, onOpenThread, onOpenConversation }: { batchId: string; item: BatchItemView; /** Of no table: its row has no number. */ single: boolean; onOpenThread?: ((threadId: string) => void) | undefined; onOpenConversation?: ((conversationId: string) => void) | undefined }) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<BatchMessage | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  async function toggle() {
    setOpen(!open);
    if (open || message) return;
    setFailure(null);
    try {
      setMessage(await api<BatchMessage>('GET', `/api/connect/batches/${batchId}/items/${item.idx}`));
    } catch (err) {
      setFailure(toFailure(err).message);
    }
  }

  return (
    <li className="batch-item" data-testid="batch-item">
      <div className="batch-item-head">
        <span className="batch-item-name">
          <strong>{item.title}</strong>
          <span className="hint">
            {[...(single ? [] : [`${n(item.line)} 行目`]), ...(item.to && item.to !== item.title ? [item.to] : [])].join('・')}
          </span>
        </span>
        <span className={`chip batch-item-${item.status}`}>{BATCH_ITEM_LABELS[item.status]}</span>
        <button type="button" className="quiet" aria-expanded={open} onClick={() => void toggle()} aria-label={`${single ? '' : `${n(item.line)} 行目`}「${item.title}」の内容を${open ? '閉じる' : '表示'}`} data-testid="batch-item-show">
          {open ? '閉じる' : '内容'}
        </button>
      </div>
      {item.error && <p className="field-hint caution">{item.error}</p>}
      {open && (
        <div className="batch-item-message">
          {failure ? (
            <p className="field-error" role="alert">
              {failure}
            </p>
          ) : !message ? (
            <p className="hint" role="status">
              内容を読み込み中…
            </p>
          ) : (
            <>
              {message.subject !== null && (
                <p>
                  <span className="hint">件名：</span>
                  {message.subject}
                </p>
              )}
              <pre className="mail-text compose-preview-body" data-testid="batch-item-body">
                {message.body || '（本文なし）'}
              </pre>
            </>
          )}
          {item.sentAt && <p className="hint">送信 {fmtDate(item.sentAt)}</p>}
          {item.status === 'sent' && item.threadId && onOpenThread && (
            <button type="button" className="quiet" onClick={() => onOpenThread(item.threadId!)}>
              送信したメールを開く
            </button>
          )}
          {item.conversationId && onOpenConversation && (
            <button type="button" className="quiet" onClick={() => onOpenConversation(item.conversationId!)}>
              会話を開く
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function Items({ detail, onOpenThread, onOpenConversation }: { detail: BatchDetail; onOpenThread?: ((threadId: string) => void) | undefined; onOpenConversation?: ((conversationId: string) => void) | undefined }) {
  const [status, setStatus] = useState<BatchItemStatus | null>(null);
  const [shown, setShown] = useState(SHOWN);
  const kinds = (Object.keys(BATCH_ITEM_LABELS) as BatchItemStatus[]).filter((s) => detail.counts[s] > 0);
  // The status looked at has no row any more (all went out meanwhile): all of them again.
  const only = status && detail.counts[status] > 0 ? status : null;
  const rows = detail.items.filter((i) => only === null || i.status === only).sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.idx - b.idx);
  const unit = unitOf(detail.kind);
  return (
    <section className="batch-items" aria-labelledby="batch-items-title" data-testid="batch-items">
      <h3 className="section-label" id="batch-items-title">
        送信する相手（{n(detail.count)} {unit}）
      </h3>
      {kinds.length > 1 && (
        <div className="filter-chips" role="group" aria-label="状態で絞り込む">
          <button type="button" className="filter-chip" aria-pressed={only === null} onClick={() => setStatus(null)}>
            すべて <span className="option-count">{n(detail.count)}</span>
          </button>
          {kinds.map((s) => (
            <button key={s} type="button" className="filter-chip" aria-pressed={only === s} onClick={() => setStatus(s)} data-testid={`batch-only-${s}`}>
              {BATCH_ITEM_LABELS[s]} <span className="option-count">{n(detail.counts[s])}</span>
            </button>
          ))}
        </div>
      )}
      <ul className="batch-item-list">
        {rows.slice(0, shown).map((i) => (
          <Item key={i.idx} batchId={detail.id} item={i} single={detail.asked} onOpenThread={onOpenThread} onOpenConversation={onOpenConversation} />
        ))}
        {rows.length > shown && (
          <li>
            <button type="button" className="quiet" onClick={() => setShown((v) => v + SHOWN)}>
              続きを表示（残り {n(rows.length - shown)} {unit}）
            </button>
          </li>
        )}
      </ul>
      {detail.skipped.length > 0 && (
        <details className="line-to-list" data-testid="batch-skipped">
          <summary>送信しない行（{n(detail.skipped.length)} 行）</summary>
          <ul className="broadcast-list">
            {detail.skipped.map((s, i) => (
              <li key={i}>
                {n(s.line)} 行目「{s.title}」<span className="hint">：{s.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

export function BatchDetailView({
  id,
  kind,
  refresh,
  onChanged,
  onResubmit,
  onOpenThread,
  onOpenConversation,
  onClose,
  mock = false,
}: {
  id: string;
  kind: BatchKind;
  refresh: number;
  onChanged: () => void;
  /** The author changes a returned batch in the compose window. */
  onResubmit?: (detail: BatchDetail) => void;
  onOpenThread?: (threadId: string) => void;
  onOpenConversation?: (conversationId: string) => void;
  /** Back to the form it was made with (the official LINE; the mail has its list beside it). */
  onClose?: () => void;
  /** The demo's sending: nothing goes out. */
  mock?: boolean;
}) {
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<BatchDetail>('GET', `/api/connect/batches/${id}`, undefined, signal);
    },
    [id, refresh],
  );
  const loader = useLoader(load);
  // The newest of what was loaded, what the last step answered and what the watch below saw.
  const [detail, setDetail] = useState<BatchDetail | null>(null);
  const [seen, setSeen] = useState<BatchDetail | null>(null);
  if (loader.data && loader.data !== seen) {
    setSeen(loader.data);
    if (!detail || loader.data.version >= detail.version) setDetail(loader.data);
  }
  const [missed, setMissed] = useState(0);
  const [mode, setMode] = useState<'view' | 'return' | 'withdraw'>('view');
  // The version that was confirmed: what the author changed meanwhile is another one.
  const [confirmedVersion, setConfirmedVersion] = useState<number | null>(null);
  const confirmed = detail !== null && confirmedVersion === detail.version;
  const setConfirmed = (on: boolean) => setConfirmedVersion(on && detail ? detail.version : null);
  const [comment, setComment] = useState('');
  const [handover, setHandover] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warning'; text: string } | null>(null);
  const { retry } = loader;

  // While it goes out (also the last one after a pause): looked at again every few seconds (which does not count as
  // using the mail on this device).
  useEffect(() => {
    if (!detail || (detail.state !== 'sending' && detail.counts.sending === 0)) return;
    const controller = new AbortController();
    const t = window.setTimeout(
      () => {
        api<BatchDetail>('GET', `/api/connect/batches/${id}?watch=1`, undefined, controller.signal).then(
          (next) => {
            setDetail(next);
            if (next.state !== detail.state) onChanged();
          },
          (err: unknown) => {
            if (controller.signal.aborted) return;
            // Signed out, or no longer theirs to see: said by the ordinary load. Anything else: the next round.
            if (err instanceof ApiFailure && [401, 403, 404].includes(err.status)) retry();
            else setMissed((v) => v + 1);
          },
        );
      },
      detail.count > LONG_FROM ? LOOK_AGAIN_LONG_MS : LOOK_AGAIN_MS,
    );
    return () => {
      window.clearTimeout(t);
      controller.abort();
    };
  }, [detail, missed, id, onChanged, retry]);

  // The checks of the version on the screen: another one is checked anew.
  const reviewed = detail?.canReview === true ? detail.version : null;
  const reviewing = reviewed !== null;
  const loadChecks = useCallback((signal: AbortSignal) => (reviewed !== null ? api<BatchChecksResponse>('GET', `/api/connect/batches/${id}/checks`, undefined, signal).then((r) => ({ ...r, version: reviewed })) : Promise.resolve(null)), [id, reviewed]);
  const checks = useLoader(loadChecks);
  const checked = checks.data?.version === reviewed ? checks.data : null;
  const findings = useMemo(() => checked?.findings ?? [], [checked]);

  async function step(name: 'approve' | 'return' | 'withdraw' | 'pause' | 'resume' | 'stop' | 'retry', text: string, body: Record<string, unknown> = {}) {
    if (!detail || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      setDetail(await api<BatchDetail>('POST', `/api/connect/batches/${detail.id}/${name}`, { expectedVersion: detail.version, ...body }));
      setMode('view');
      setConfirmed(false);
      setComment('');
      setHandover('');
      setMessage({ kind: 'ok', text });
      onChanged();
    } catch (err) {
      const f = toFailure(err);
      setMessage({ kind: f.status === 409 ? 'warning' : 'error', text: f.message });
      if (f.status === 409) {
        setMode('view');
        setConfirmed(false);
        loader.retry();
        onChanged();
      }
    } finally {
      setBusy(false);
    }
  }

  if (loader.error?.status === 404 && !loader.loading) {
    return (
      <div className="thread-detail approval-detail">
        <p className="status error" role="alert" data-testid="batch-not-found">
          この送信は見つからないか、閲覧する権限がありません。
        </p>
        {onClose && (
          <button type="button" className="secondary" onClick={onClose}>
            送信画面に戻る
          </button>
        )}
      </div>
    );
  }
  if (!detail) return <LoadStatus loader={loader} what="差し込み送信" />;

  const unit = unitOf(kind);
  const { counts, count, state, asked } = detail;
  const verb = mock ? '模擬送信' : '送信';
  const tried = counts.sent + counts.failed + counts.unknown;
  const left = batchLeft(counts) + counts.canceled;
  const warnings = findings.filter((f) => f.level === 'warning').length;
  const willGo = `この内容${asked ? 'を、' : `の ${n(count)} 通を、1 通ずつ`}${mock ? '模擬送信します（外部には送られません）' : '委員会のアドレスから送信します'}`;
  const commentTooLong = overLimit('差し戻す理由', comment.trim(), MAIL_APPROVAL_COMMENT_MAX);
  const handoverTooLong = overLimit('書いた人への申し送り', handover.trim(), MAIL_APPROVAL_COMMENT_MAX);
  const today = jstDay(new Date());
  const canRetry = detail.canControl && counts.failed > 0 && (state === 'done' || state === 'paused' || state === 'stopped');
  const retryFailed = canRetry && (
    <button type="button" className={state === 'done' ? undefined : 'secondary'} disabled={busy} onClick={() => void step('retry', `送信できなかった ${n(counts.failed)} ${unit}に、もう一度${verb}しています。`)} data-testid="batch-retry">
      送信できなかった {n(counts.failed)} {unit}にもう一度{verb}
    </button>
  );
  const withdraw =
    mode === 'withdraw' ? (
      <div className="actions">
        <span className="approval-ask">{asked ? '取り下げると、この内容は「連携からの送信待ち」に戻ります。取り下げますか？' : '取り下げると、添付ファイルごと消えて元に戻せません。取り下げますか？'}</span>
        <button type="button" className="danger" disabled={busy} onClick={() => void step('withdraw', asked ? '取り下げました。「連携からの送信待ち」に戻りました。' : '取り下げました。このメールは送信されません。')} data-testid="batch-withdraw-yes">
          {busy ? '取り下げています…' : '取り下げる'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>
          戻る
        </button>
      </div>
    ) : (
      <div className="actions">
        {state === 'returned' && onResubmit && detail.form && (
          <button type="button" onClick={() => onResubmit(detail)} data-testid="batch-resubmit">
            修正して再提出
          </button>
        )}
        <button type="button" className="secondary" disabled={busy} onClick={() => setMode('withdraw')} data-testid="batch-withdraw">
          取り下げる…
        </button>
      </div>
    );

  return (
    <div className="thread-detail approval-detail batch-detail" data-testid="batch-detail">
      {(loader.error || loader.cancelled) && <LoadStatus loader={loader} what="差し込み送信" />}
      <header className="detail-head">
        <h2 className="thread-title">{kind === 'mail' ? detail.title || '（件名なし）' : '公式LINE の差し込み送信'}</h2>
        <p className="facts-line">
          <BatchStateChip state={state} />
          <span className="mailbox-badge">{detail.from.name}</span>
          <span>{asked ? detail.source : `差し込み送信・${n(count)} ${unit}`}</span>
          <span>
            {asked ? '依頼した人' : '書いた人'}：{detail.authorName}
          </span>
          <span>{fmtDate(detail.createdAt)}</span>
        </p>
        <div className="actions">
          <CopyLinkButton href={kind === 'mail' ? mailApprovalHref(detail.id) : lineBatchHref(detail.from.id, detail.id)} />
          {onClose && (
            <button type="button" className="quiet" onClick={onClose} data-testid="batch-close">
              送信画面に戻る
            </button>
          )}
        </div>
      </header>

      {message && (
        // The steps are at the end of a long page, what they did is said here above the progress.
        <p className={`status ${message.kind}`} role={message.kind === 'ok' ? 'status' : 'alert'} ref={intoView} tabIndex={-1} data-testid="batch-message">
          {message.text}
        </p>
      )}
      {state === 'returned' && !detail.returnComment && <p className="status warning" role="status">{detail.decidedByName ?? '校閲者'} が差し戻しました。理由は書かれていません。</p>}
      {detail.returnComment && (
        <p className="status warning approval-return" role="status" data-testid="batch-return-comment">
          <strong>差し戻しの理由（{detail.decidedByName ?? '校閲者'}）</strong>
          <span className="approval-comment">{detail.returnComment}</span>
        </p>
      )}
      {state === 'pending' && detail.mine && <p className="status info">校閲者の承認を待っています。承認されると、{asked ? '' : '1 通ずつ'}{verb}されます。</p>}
      {state === 'withdrawn' && <p className="status info">{asked ? '送信されていません。内容は「連携からの送信待ち」に戻りました。' : '書いた人が取り下げました。送信されていません。'}</p>}

      {!['pending', 'returned', 'withdrawn'].includes(state) && (
        <section className="batch-progress" aria-label="進み具合" data-testid="batch-progress">
          <div className="minutes-progress">
            <progress max={count} value={tried} aria-label={`${n(count)} ${unit}のうち ${n(tried)} ${unit}が終了`} />
            <p role="status" data-testid="batch-progress-text">
              {batchProgress(detail)}
            </p>
          </div>
          {state === 'sending' &&
            (detail.reason ? (
              <p className="status warning" role="alert" data-testid="batch-reason">
                {detail.reason}
                {detail.retryAt ? ` ${fmtDate(detail.retryAt)} ごろ、自動で続きを${verb}します。` : ''}
              </p>
            ) : (
              <p className="hint">{asked ? '' : `1 ${unit}ずつ`}{verb}しています。この画面を閉じても続きます。</p>
            ))}
          {state === 'paused' && (
            <p className="status warning" role="alert" data-testid="batch-reason">
              {detail.reason ?? `一時停止しています。残りの ${n(left)} ${unit}には、まだ${verb}していません。`}
            </p>
          )}
          {state === 'stopped' && left > 0 && <p className="status info">残りの {n(left)} {unit}には{verb}していません。</p>}
          {counts.unknown > 0 && (
            <p className="status warning">
              結果不明の {n(counts.unknown)} {unit}には、届いている可能性があるため、もう一度送信しません。{kind === 'mail' ? '委員会の Gmail の送信済みか、相手に確認してください。' : 'LINE の管理画面か、相手に確認してください。'}
            </p>
          )}
          {mock && counts.sent > 0 && <p className="hint">模擬送信のため、相手には届いていません。</p>}
          {detail.canControl && (
            <div className="actions">
              {state === 'sending' && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void step('pause', '一時停止しました。')} data-testid="batch-pause">
                  一時停止
                </button>
              )}
              {(state === 'paused' || (state === 'stopped' && left > 0)) && (
                <button type="button" className={state === 'paused' ? undefined : 'secondary'} disabled={busy} onClick={() => void step('resume', `続きを${verb}しています。`)} data-testid="batch-resume">
                  続きを{verb}（残り {n(left)} {unit}）
                </button>
              )}
              {retryFailed}
              {state === 'paused' && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void step('stop', '残りを送信しないで終了しました。')} data-testid="batch-stop">
                  残りを送信しない
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {detail.approvalComment && (
        <section className="approval-note-box" aria-label="書いた人への申し送り">
          <h3 className="section-label">書いた人への申し送り（{detail.decidedByName ?? '校閲者'}）</h3>
          <p className="mail-text">{detail.approvalComment}</p>
        </section>
      )}
      {detail.note && (
        <section className="approval-note-box" aria-label="校閲者への申し送り" data-testid="batch-note">
          <h3 className="section-label">校閲者への申し送り（{detail.authorName}）</h3>
          <p className="mail-text">{detail.note}</p>
        </section>
      )}
      {detail.mine && (state === 'pending' || state === 'returned') && (
        <section className="approval-actions" aria-label="この依頼の操作">
          {withdraw}
        </section>
      )}

      <section className="compose-preview approval-mail" aria-labelledby="batch-text-title">
        <h3 className="section-label" id="batch-text-title">
          {kind === 'mail' ? '書いた件名と本文' : '書いた本文'}
          {detail.columns.length > 0 && <span className="hint">{'{ } の所に、行ごとの内容が入ります'}</span>}
        </h3>
        <dl>
          <dt>送信元</dt>
          <dd>{detail.from.address ? `${detail.from.name} <${detail.from.address}>` : detail.from.name}</dd>
          <dt>宛先</dt>
          <dd data-testid="batch-source">
            {asked ? detail.items[0]?.to : `「${detail.source}」の ${n(count)} ${unit}`}
          </dd>
          {detail.cc.length > 0 && (
            <>
              <dt>CC</dt>
              <dd>
                {detail.cc.join('、')}
                <span className="hint">（1 通ごとに届きます）</span>
              </dd>
            </>
          )}
          {detail.bcc.length > 0 && (
            <>
              <dt>BCC</dt>
              <dd>
                {detail.bcc.join('、')}
                <span className="hint">（1 通ごとに届きます）</span>
              </dd>
            </>
          )}
          {detail.replyTo && (
            <>
              <dt>返信先</dt>
              <dd>{detail.replyTo}</dd>
            </>
          )}
          {detail.attachments.length > 0 && (
            <>
              <dt>添付</dt>
              <dd>
                <ul className="approval-files">
                  {detail.attachments.map((a) => (
                    <li key={a.idx}>
                      {/* Once every mail went out (or it was withdrawn) the file itself is no longer kept here. */}
                      {state === 'withdrawn' || (state === 'done' && counts.failed === 0) ? (
                        a.filename
                      ) : (
                        <a href={`/api/connect/batches/${detail.id}/files/${a.idx}`} download={a.filename}>
                          {a.filename}
                        </a>
                      )}{' '}
                      <span className="hint">{fmtSize(a.size)}</span>
                    </li>
                  ))}
                </ul>
              </dd>
            </>
          )}
          {detail.attached && detail.attached.images + detail.attached.files > 0 && (
            <>
              <dt>添付</dt>
              <dd>{[...(detail.attached.images > 0 ? [`画像 ${detail.attached.images} 枚`] : []), ...(detail.attached.files > 0 ? [`ファイル ${detail.attached.files} 個`] : [])].join('・')}</dd>
            </>
          )}
          {detail.replyDue && (
            <>
              <dt>回答期限</dt>
              <dd>{japaneseDay(detail.replyDue, today)}まで（送信したあと「返事待ち」になります）</dd>
            </>
          )}
          {kind === 'mail' && (
            <>
              <dt>件名</dt>
              <dd data-testid="batch-subject">{detail.subject}</dd>
            </>
          )}
        </dl>
        <pre className="mail-text compose-preview-body" data-testid="batch-body">
          {detail.body || '（本文なし）'}
        </pre>
      </section>

      <Items detail={detail} onOpenThread={mock ? undefined : onOpenThread} onOpenConversation={onOpenConversation} />

      {reviewing && (
        <section className="approval-actions" aria-labelledby="batch-review-title" data-testid="batch-review">
          <h3 className="section-label" id="batch-review-title">
            校閲
          </h3>
          {checked ? <MergeChecks findings={findings} clean="署名・宛名・書きかけ・添付・日付と曜日・宛先で、気になる点は見つかりませんでした。" testId="batch-checks" /> : <LoadStatus loader={checks} what="送信前のチェック" compact />}
          {mode === 'return' ? (
            <form
              className="compose-form"
              onSubmit={(e) => {
                e.preventDefault();
                void step('return', '差し戻しました。', { comment });
              }}
            >
              <label htmlFor="batch-return-comment">差し戻す理由（任意・書いた人に見えます）</label>
              <textarea id="batch-return-comment" rows={3} value={comment} onChange={(e) => setComment(e.target.value)} data-testid="batch-return-text" />
              {commentTooLong && <p className="field-error">{commentTooLong}</p>}
              <p className="field-hint">どこをどう修正してほしいかを書くと、書いた人が直しやすくなります。{!asked && '送信しないでほしい行があるときは、その行の名前も書いてください。'}</p>
              <div className="actions">
                <button type="submit" disabled={busy || !!commentTooLong} data-testid="batch-return-send">
                  {busy ? '差し戻し中…' : '差し戻す'}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode('view')}>
                  キャンセル
                </button>
              </div>
            </form>
          ) : (
            <>
              <div className="approval-handover">
                <label htmlFor="batch-handover">書いた人への申し送り（任意）</label>
                <textarea id="batch-handover" rows={2} value={handover} disabled={busy} onChange={(e) => setHandover(e.target.value)} aria-describedby="batch-handover-hint" />
                {handoverTooLong && <p className="field-error">{handoverTooLong}</p>}
                <p className="field-hint" id="batch-handover-hint">
                  書いた人に伝えたいことがあれば書きます。書いた人とこの受信箱の校閲者に見えます。相手には送信されません。
                </p>
              </div>
              {warnings > 0 ? (
                <label className="confirm-check">
                  <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={busy} data-testid="batch-confirm" />
                  注意 {warnings} 件を確認したうえで、{willGo}
                </label>
              ) : (
                checked && <p className="hint">{willGo}。</p>
              )}
              <div className="actions">
                <button type="button" disabled={!checked || (warnings > 0 && !confirmed) || busy || !!handoverTooLong} onClick={() => void step('approve', asked ? `承認しました。${verb}を始めました。` : `承認しました。${n(count)} 通の${verb}を始めました。`, { comment: handover })} data-testid="batch-approve">
                  {busy ? '承認中…' : asked ? `承認して${verb}` : `承認して ${n(count)} 通を${verb}`}
                </button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setMode('return')} data-testid="batch-return-open">
                  差し戻す…
                </button>
              </div>
            </>
          )}
        </section>
      )}

      <details className="history" open={detail.history.length <= 4}>
        <summary>履歴（{detail.history.length} 件）</summary>
        <ul>
          {detail.history.map((h, i) => (
            <li key={i}>
              <span>{BATCH_ACTION_LABELS[h.action]}</span>
              {h.detail && <span className="approval-comment">{h.detail}</span>}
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
