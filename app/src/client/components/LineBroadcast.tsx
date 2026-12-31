import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { mergedColumns, mergeText, type AlreadyMadeDetails, type BatchDetail, type LineBatchRequest, type LineUsageResponse } from '../../shared/connect';
import { LINE_ATTACH_LIMITS, LINE_LIMITS, type BroadcastOptionsResponse, type BroadcastRecipientView, type BroadcastPreviewResponse, type BroadcastSendResponse, type LinePublicDays } from '../../shared/line';
import { composeLineReviewRequest } from '../../shared/lineReview';
import { screenLine } from '../../shared/lineScreen';
import { rowsFindings } from '../../shared/mergeChecks';
import { lineOwnText } from '../../shared/signature';
import { api, fmtDate, toFailure } from '../api';
import { useLoader } from '../useLoader';
import { BotReview } from './BotReview';
import { BatchRow, MoreBatches, useBatches } from './connect/BatchList';
import { GasQueue } from './connect/GasQueue';
import { n } from './connect/count';
import { insertAt } from './connect/insertAt';
import { intoView } from './connect/intoView';
import { LineSheetPicker, sameLineTable, useLineSheetPick, type LineTable } from './connect/LineSheetPicker';
import { MergeChecks, MergeColumns, MergePreview, showMessage } from './connect/MergeParts';
import { leftRows, mergeRows, sentOf, type MergeRow } from './connect/mergeRows';
import { LineAttachPicker, PreviewAttachments, PreviewBody, type PickedFile } from './LineAttachPicker';
import type { PickedImage } from './LineImagePicker';
import { LineRecipientField } from './LineRecipientField';
import { LineScreenChecks } from './LineScreenChecks';
import { LoadStatus } from './LoadStatus';
import { useLineSignature } from './useLineSignature';

const NO_RECIPIENTS: BroadcastRecipientView[] = [];
/** As a ref: the form opens far from the button that opened it, behind the whole list of conversations. */
const opened = (el: HTMLElement | null) => el?.focus({ preventScroll: true });
const newToken = () => crypto.randomUUID().replace(/-/g, '');

/**
 * Sending from the official account (broadcast 2026-11-02; the form shaped like the mail one 2026-11-09): the same
 * text (and one image) to the 1:1 conversations picked in 宛先, or to everyone it can be sent to. Write → check
 * what will be sent (the server confirms the exact list, this month's count and LINE's own count; the fixed checks
 * run on that text, and only a warning asks for a tick) → send once. The Bot can proofread it below. Each
 * conversation shows its own record.
 * With the rows of a table in place of the 宛先 (差し込み送信, 2026-12-31, connect/), each person gets the text with
 * their row's cells in it; the whole of it is one request, and the server sends it on.
 */
export function LineBroadcast({ accountId, refresh, onSent, onClose, onOpenBatch }: { accountId: string; refresh: number; onSent: () => void; onClose: () => void; onOpenBatch: (id: string) => void }) {
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<BroadcastOptionsResponse>('GET', `/api/line/accounts/${encodeURIComponent(accountId)}/broadcast`, undefined, signal);
    },
    [accountId, refresh],
  );
  const options = useLoader(load);
  const [all, setAll] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [body, setBody] = useState('');
  const [images, setImages] = useState<PickedImage[]>([]);
  const [files, setFiles] = useState<PickedFile[]>([]);
  const [publicDays, setPublicDays] = useState<LinePublicDays>(LINE_ATTACH_LIMITS.defaultPublicDays);
  const [preview, setPreview] = useState<BroadcastPreviewResponse | null>(null);
  const [operationId, setOperationId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<'to' | 'body', string>>>({});
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'warning'; text: string; batchId?: string } | null>(null);
  const sending = useRef(false);
  // The committee's short signature at the end (2026-11-10): put in once it is known, unless typing came first.
  const signature = useLineSignature();
  const [signed, setSigned] = useState(false);
  if (signature && !signed) {
    setSigned(true);
    if (body === '') setBody(`\n\n${signature}`);
  }

  const o = options.data;
  const connect = o?.connect ?? null;
  const batches = useBatches('line', !!connect, refresh);
  const held = useLineSheetPick(connect?.sheetAccount ?? null, o?.recipients ?? NO_RECIPIENTS);
  // 差し込み送信: the rows in place of the 宛先, what the person decided for single rows, and the one shown.
  const [table, setTable] = useState<LineTable | null>(null);
  const [rowChoice, setRowChoice] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [rowAt, setRowAt] = useState(0);
  /** Set while the messages are shown before sending: LINE's own count read just before. */
  const [mergeCheck, setMergeCheck] = useState<{ usage: LineUsageResponse } | null>(null);
  // One token until the server answers, whatever is changed meanwhile: what was asked for twice goes out once.
  const batchToken = useRef(newToken());
  const shownMessage = useRef<HTMLElement>(null);
  // Left while the server was answering: it is not brought back.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  // While it is a 差し込み送信, the rows ticked under 「シートから選ぶ」 are its rows at once.
  const [taken, setTaken] = useState<LineTable | null>(null);
  if (table && held.table && held.table !== taken) {
    setTaken(held.table);
    if (!sameLineTable(table, held.table)) {
      setTable(held.table);
      setRowAt(0);
      if (held.table.columns !== table.columns) setRowChoice(new Map());
      if (mergeCheck) setMessage({ kind: 'warning', text: '送信できる相手が変わったため、宛先を更新しました。もう一度、送信内容を確認してください。' });
      setMergeCheck(null);
      setConfirmed(false);
    }
  }
  const bodyInput = useRef<HTMLTextAreaElement>(null);
  const bodyUsed = useRef(false);
  const tableLine = useRef<HTMLDivElement>(null);
  const count = all ? (o?.recipients.length ?? 0) : selected.length;
  const length = body.trim().length;
  // A body with the signature alone counts as empty (it can go with an image or a file).
  const own = lineOwnText(body, signature);
  const friendOf = new Map((o?.recipients ?? []).map((r) => [r.conversationId, r.friend]));

  const mergeRowList = useMemo<MergeRow[]>(() => {
    const names = new Map((o?.recipients ?? []).map((r) => [r.conversationId, r.title]));
    return (table?.rows ?? []).map((r) => ({ key: `${r.line}:${r.conversationId}`, line: r.line, title: r.title, to: names.get(r.conversationId) ?? '（会話が見つかりません）', cells: r.cells }));
  }, [table, o?.recipients]);
  const attached = images.length + files.length > 0;
  const merged = useMemo(
    () =>
      table && mergeCheck
        ? mergeRows(mergeRowList, table.columns, { subject: '', body: body.trim() }, rowChoice, (_row, _subject, text) => (text.trim() === '' && !attached ? '本文が空になります' : text.length > LINE_LIMITS.replyMaxLength ? `本文が ${n(LINE_LIMITS.replyMaxLength)} 文字を超えます` : null))
        : [],
    [table, mergeCheck, mergeRowList, body, rowChoice, attached],
  );
  const mergedCount = sentOf(merged);
  const conversationOf = new Map((table?.rows ?? []).map((r) => [`${r.line}:${r.conversationId}`, r.conversationId]));

  /** From now on each of these rows gets its own text, or these rows instead of the ones before. */
  function mergeTo(next: LineTable) {
    setTable(next);
    setTaken(next);
    setRowChoice(new Map());
    setRowAt(0);
    changed();
    setErrors((e) => ({ ...e, to: undefined }));
    held.pick.setOpen(false);
    requestAnimationFrame(() => tableLine.current?.focus());
  }

  function changeRows() {
    held.pick.setOpen(true);
    requestAnimationFrame(() => document.getElementById('line-sheet-open')?.focus());
  }

  function stopMerging() {
    setTable(null);
    setRowChoice(new Map());
    changed();
    requestAnimationFrame(() => document.getElementById('line-send-to')?.focus());
  }

  /** {列名} into the text, where the cursor was. */
  function insertColumn(name: string) {
    const el = bodyInput.current;
    if (!el) return;
    const { text, caret } = insertAt(el, `{${name}}`, bodyUsed.current);
    bodyUsed.current = true;
    // As in the mail form: in the field before the next letter is typed.
    flushSync(() => {
      setBody(text);
      changed();
    });
    el.focus();
    el.setSelectionRange(caret, caret);
  }

  function changed() {
    setPreview(null);
    setMergeCheck(null);
    setOperationId(null);
    setConfirmed(false);
  }

  function check(): boolean {
    const next: typeof errors = {};
    const unknown = table ? mergeText(body, table.columns, []).unknown : [];
    if (!table && count === 0) next.to = '宛先を選んでください。';
    if (table?.rows.length === 0) next.to = '送信する行を 1 行以上選択してください。';
    if (own.length === 0 && images.length + files.length === 0) next.body = '本文を入力するか、画像かファイルを付けてください。';
    else if (unknown.length > 0) next.body = `${unknown.join('、')} という列は、読み込んだ表にありません。列の名前を修正してください。この文字のまま送信したいときは、全角の｛ ｝で書いてください。`;
    else if (length > LINE_LIMITS.replyMaxLength) next.body = `本文は ${LINE_LIMITS.replyMaxLength.toLocaleString('ja-JP')} 文字以内にしてください（いま ${length.toLocaleString('ja-JP')} 文字）。`;
    setErrors(next);
    return Object.keys(next).length === 0;
  }

  async function prepare() {
    if (!check()) return;
    setBusy(true);
    setMessage(null);
    if (table) {
      try {
        const usage = await api<LineUsageResponse>('GET', `/api/connect/line/${encodeURIComponent(accountId)}/usage`);
        setMergeCheck({ usage });
        setConfirmed(false);
      } catch (err) {
        setMessage({ kind: 'error', text: toFailure(err).message });
      } finally {
        setBusy(false);
      }
      return;
    }
    try {
      const p = await api<BroadcastPreviewResponse>('POST', `/api/line/accounts/${encodeURIComponent(accountId)}/broadcast/preview`, {
        recipients: all ? 'all' : selected,
        body,
        imageIds: images.map((i) => i.id),
        fileIds: files.map((f) => f.id),
        publicDays,
      });
      setPreview(p);
      setOperationId(crypto.randomUUID());
      setConfirmed(false);
    } catch (err) {
      setMessage({ kind: 'error', text: toFailure(err).message });
    } finally {
      setBusy(false);
    }
  }

  /** What was written is on its way: the form as it was at first. */
  function empty() {
    changed();
    setBody(signature ? `\n\n${signature}` : '');
    setImages([]);
    setFiles([]);
    setSelected([]);
    setAll(false);
    setTable(null);
    setRowChoice(new Map());
    held.pick.clear();
  }

  async function send() {
    if (!preview || !operationId || unchecked || sending.current) return;
    sending.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const res = await api<BroadcastSendResponse>('POST', '/api/line/broadcast/send', { consentId: preview.consentId, operationId, body: preview.body });
      empty();
      setMessage({ kind: 'ok', text: res.message });
      onSent();
    } catch (err) {
      const failure = toFailure(err);
      if (failure.status !== 0 && failure.status < 500) changed();
      setMessage({ kind: 'error', text: failure.message });
      onSent();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  /** The whole 差し込み送信 as one request: only the columns the text uses go with it. */
  async function sendBatch() {
    if (!table || !mergeCheck || (mergeWarnings > 0 && !confirmed) || mergedCount === 0 || sending.current) return;
    sending.current = true;
    setBusy(true);
    setMessage(null);
    const used = mergedColumns([body], table.columns);
    const request: LineBatchRequest = {
      clientToken: batchToken.current,
      accountId,
      source: table.source,
      columns: used.map((i) => table.columns[i]!),
      rows: merged.filter((r) => r.send).map((r) => ({ line: r.line, title: r.title, conversationId: conversationOf.get(r.key)!, cells: used.map((i) => r.cells[i] ?? '') })),
      skipped: [...table.skipped, ...leftRows(merged)].sort((a, b) => a.line - b.line),
      body,
      imageIds: images.map((i) => i.id),
      fileIds: files.map((f) => f.id),
      publicDays,
    };
    try {
      const made = await api<BatchDetail>('POST', '/api/connect/batches/line', request);
      onSent();
      if (!here.current) return;
      batchToken.current = newToken();
      empty();
      onOpenBatch(made.id);
    } catch (err) {
      const failure = toFailure(err);
      const unsure = failure.status === 0 || failure.status >= 500;
      const { batchId } = (failure.body?.details ?? {}) as Partial<AlreadyMadeDetails>;
      if (!unsure) changed();
      if (batchId) {
        // Known now: what is sent from here on is another one, and the person was told so.
        batchToken.current = newToken();
        setMessage({ kind: 'warning', batchId, text: `${failure.message}もう一度送信すると、新しい差し込み送信として、同じ相手にも届きます。` });
      } else {
        setMessage({ kind: 'error', text: unsure ? `${failure.message} 始まったかどうかは、もう一度押すと確認できます（二重には送信されません）。` : failure.message });
      }
      // It may have started all the same: the list says so.
      onSent();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const mergedFindings = rowsFindings(
    merged.filter((r) => r.send),
    (r) => screenLine({ body: r.body, recipients: [{ title: r.to, friend: friendOf.get(conversationOf.get(r.key)!) }], attached }),
  );
  const showRow = (key: string) => {
    setRowAt(merged.findIndex((r) => r.key === key));
    showMessage(shownMessage);
  };
  const mergeWarnings = mergedFindings.filter((f) => f.level === 'warning').length;
  const openBatches = batches.data?.open ?? [];
  const doneBatches = batches.data?.done ?? [];

  const findings = preview ? screenLine({ body: preview.body, recipients: preview.recipients.map((r) => ({ title: r.title, friend: friendOf.get(r.conversationId) })), attached: (preview.images?.length ?? 0) + (preview.files?.length ?? 0) > 0 }) : [];
  const warnings = findings.filter((f) => f.level === 'warning').length;
  const unchecked = warnings > 0 && !confirmed;
  const field = (name: keyof typeof errors) => (errors[name] ? { 'aria-invalid': true as const, 'aria-describedby': `line-send-${name}-error` } : {});
  const errorOf = (name: keyof typeof errors) =>
    errors[name] ? (
      <p className="field-error" id={`line-send-${name}-error`}>
        {errors[name]}
      </p>
    ) : null;

  return (
    <section className="mail-compose line-compose" aria-labelledby="line-send-title" data-testid="line-broadcast">
      <div className="compose-head">
        <div>
          <h3 id="line-send-title" ref={opened} tabIndex={-1}>
            公式LINEを送信 <span className="source-badge source-line">LINE</span>
          </h3>
          <p className="hint compose-sub">選んだ相手に 1 人ずつ送信します。送信記録はそれぞれの会話に残ります。</p>
        </div>
        <button type="button" className="quiet" onClick={onClose} disabled={busy}>
          閉じる
        </button>
      </div>
      <LoadStatus loader={options} what="公式LINE の宛先" />
      {o?.mock && <p className="status info">模擬モードです。実際の LINE には送信されません。</p>}
      {connect && (
        <div hidden={!!preview || !!mergeCheck}>
          <GasQueue kind="line" refresh={refresh} onChanged={onSent} accountId={accountId} recipients={o!.recipients} mock={o!.mock} level="h4" />
        </div>
      )}
      {!preview && !mergeCheck && openBatches.length > 0 && (
        <section className="approval-section" aria-labelledby="line-batches-title" data-testid="line-batches">
          <h4 className="section-label" id="line-batches-title">
            送信中の差し込み送信
          </h4>
          <ul className="rows-list">
            {openBatches.map((b) => (
              <BatchRow key={b.id} item={b} selected={false} onSelect={onOpenBatch} showAuthor={!b.mine} />
            ))}
          </ul>
        </section>
      )}
      {o &&
        (!preview && !(table && mergeCheck) ? (
          <form
            className="compose-form"
            noValidate
            onSubmit={(e) => {
              e.preventDefault();
              void prepare();
            }}
          >
            <span className="compose-label">送信元</span>
            <p className="compose-static" data-testid="line-send-account">
              {o.account.name}
            </p>
            {table ? (
              <>
                <span className="compose-label">宛先</span>
                <div className="merge-to" ref={tableLine} tabIndex={-1} data-testid="merge-table">
                  {table.count > 0 ? (
                    <p>
                      <strong>
                        「{table.source}」の {n(table.count)} 行に、1 人ずつ{o.mock ? '模擬送信' : '送信'}します
                      </strong>
                      （差し込み送信{table.rows.length !== table.count ? `・${n(table.rows.length)} 人` : ''}）
                    </p>
                  ) : (
                    <p>「{table.source}」の行を選択していません（差し込み送信）</p>
                  )}
                  {count > 0 && <p className="field-hint">選んであった宛先には送信しません。差し込み送信を解除すると元に戻ります。</p>}
                  <div className="merge-to-actions">
                    {held.pick.loaded && (
                      <button type="button" className="quiet" onClick={changeRows} disabled={busy} data-testid="merge-rows-change">
                        行を変更
                      </button>
                    )}
                    <button type="button" className="quiet" onClick={stopMerging} disabled={busy} data-testid="merge-stop">
                      差し込み送信を解除
                    </button>
                  </div>
                  {errorOf('to')}
                </div>
              </>
            ) : (
              <>
                <label htmlFor="line-send-to">宛先</label>
                <LineRecipientField
                  id="line-send-to"
                  recipients={o.recipients}
                  unsendable={o.unsendable ?? []}
                  selected={selected}
                  onSelected={(ids) => {
                    setSelected(ids);
                    changed();
                  }}
                  all={all}
                  onAll={(next) => {
                    setAll(next);
                    changed();
                  }}
                  disabled={busy}
                  invalid={!!errors.to}
                  describedBy={errors.to ? 'line-send-to-error' : 'line-send-to-hint'}
                  below={
                    <>
                      <p className="field-hint" id="line-send-to-hint">
                        宛先にできるのは、友だち解除・ブロックされていない 1:1 の相手です。
                      </p>
                      {errorOf('to')}
                    </>
                  }
                />
              </>
            )}
            {connect && (
              <LineSheetPicker
                view={connect}
                held={held}
                recipients={o.recipients}
                selected={selected}
                onSelected={(ids) => {
                  setSelected(ids);
                  setAll(false);
                  changed();
                }}
                onMerge={mergeTo}
                merging={!!table}
                disabled={busy}
              />
            )}
            {table && <MergeColumns columns={table.columns} where="本文" onInsert={insertColumn} disabled={busy} />}
            <label htmlFor="line-send-body">本文</label>
            <textarea
              id="line-send-body"
              ref={bodyInput}
              rows={10}
              value={body}
              onChange={(e) => {
                setBody(e.target.value);
                changed();
              }}
              onFocus={() => {
                bodyUsed.current = true;
              }}
              disabled={busy}
              {...field('body')}
              data-testid="line-send-body"
            />
            <span className={`counter ${length > LINE_LIMITS.replyMaxLength ? 'over' : ''}`}>
              {length} / {LINE_LIMITS.replyMaxLength}
            </span>
            {errorOf('body')}
            <LineAttachPicker
              accountId={o.account.id}
              images={images}
              onImages={(next) => {
                setImages(next);
                changed();
              }}
              files={files}
              onFiles={(next) => {
                setFiles(next);
                changed();
              }}
              publicDays={publicDays}
              onPublicDays={(next) => {
                setPublicDays(next);
                changed();
              }}
              imagesEnabled={o.imagesEnabled}
              filesEnabled={o.filesEnabled === true}
              disabled={busy}
            />
            <p className="hint">
              月の通数は 1 人 1 通ずつ数えます（今月このアプリから {o.monthUsed} 通{o.monthlyLimit !== null ? `／上限 ${o.monthlyLimit} 通` : ''}）。
            </p>
            <div className="actions">
              <button type="submit" disabled={busy} data-testid="broadcast-prepare">
                {busy ? '確認中…' : '送信内容を確認'}
              </button>
              <button type="button" className="secondary" onClick={onClose} disabled={busy}>
                キャンセル
              </button>
            </div>
          </form>
        ) : table && mergeCheck ? (
          <div className="compose-preview" data-testid="line-merge-preview">
            <h4 ref={intoView} tabIndex={-1}>送信内容の確認</h4>
            <dl>
              <dt>送信元</dt>
              <dd>{o.account.name}</dd>
              <dt>宛先</dt>
              <dd data-testid="broadcast-count">
                「{table.source}」の {n(mergedCount)} 人に 1 人ずつ（通数として {n(mergedCount)} 通）
              </dd>
              <dt>今月</dt>
              <dd data-testid="broadcast-month">
                このアプリから {n(o.monthUsed)} 通{o.monthlyLimit !== null ? `／上限 ${n(o.monthlyLimit)} 通` : ''}（送信すると {n(o.monthUsed + mergedCount)} 通）
              </dd>
              <dt>LINE 側</dt>
              <dd data-testid="broadcast-line">
                {mergeCheck.usage.used === null ? '読み取れませんでした' : `${n(mergeCheck.usage.used)} 通${mergeCheck.usage.limit !== null ? `／上限 ${n(mergeCheck.usage.limit)} 通` : ''}`}
              </dd>
              <PreviewAttachments images={images} files={files} publicUntil={null} />
              {attached && (
                <>
                  <dt>公開</dt>
                  <dd>送信を始めてから {publicDays} 日間、開けます</dd>
                </>
              )}
            </dl>
            <MergePreview
              rows={merged}
              onSend={(key, send) => {
                setRowChoice((m) => new Map(m).set(key, send));
                setConfirmed(false);
              }}
              at={rowAt}
              onAt={setRowAt}
              message={shownMessage}
              unit="人"
              busy={busy}
            />
            <MergeChecks findings={mergedFindings} clean="書きかけ・日付と曜日・画像で、気になる点は見つかりませんでした。" onShow={showRow} testId="line-screen" />
            <p className="status warning">送信したものは、相手の LINE に届き、取り消せません。途中で一時停止はできます。</p>
            {mergeWarnings > 0 && (
              <label className="confirm-check">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={busy || mergedCount === 0} data-testid="broadcast-confirm" />
                注意 {mergeWarnings} 件を確認したうえで、この内容で、{n(mergedCount)} 人に 1 人ずつ送信します
              </label>
            )}
            <div className="actions">
              <button type="button" onClick={() => void sendBatch()} disabled={(mergeWarnings > 0 && !confirmed) || busy || mergedCount === 0} data-testid="broadcast-send">
                {busy ? '送信開始中…' : o.mock ? `${n(mergedCount)} 人に模擬送信する` : `${n(mergedCount)} 人に LINE で送信する`}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={changed}>
                編集に戻る
              </button>
            </div>
          </div>
        ) : preview ? (
          <div className="compose-preview" data-testid="broadcast-preview">
            <h4 ref={intoView} tabIndex={-1}>送信内容の確認</h4>
            <dl>
              <dt>送信元</dt>
              <dd>{preview.account.name}</dd>
              <dt>宛先</dt>
              <dd data-testid="broadcast-count">
                {preview.count} 人（通数として {preview.count} 通）
                {preview.count <= 5 && <span className="hint">：{preview.recipients.map((r) => r.title).join('、')}</span>}
              </dd>
              <dt>今月</dt>
              <dd data-testid="broadcast-month">
                このアプリから {preview.monthUsed} 通{preview.monthlyLimit !== null ? `／上限 ${preview.monthlyLimit} 通` : ''}（送信すると {preview.monthUsed + preview.count} 通）
              </dd>
              <dt>LINE 側</dt>
              <dd data-testid="broadcast-line">
                {preview.lineUsage === null ? '読み取れませんでした' : `${preview.lineUsage} 通${preview.lineLimit !== null ? `／上限 ${preview.lineLimit} 通` : ''}`}
              </dd>
              <PreviewAttachments images={preview.images ?? (preview.image ? [preview.image] : [])} files={preview.files ?? []} publicUntil={preview.publicUntil ?? null} />
              <dt>期限</dt>
              <dd>この確認は {fmtDate(preview.expiresAt)} まで有効です</dd>
            </dl>
            {preview.count > 5 && (
              <details open={preview.count <= 20}>
                <summary>宛先の一覧（{preview.count} 人）</summary>
                <ul className="broadcast-list" data-testid="broadcast-recipients">
                  {preview.recipients.map((r) => (
                    <li key={r.conversationId}>
                      {r.title} <span className="hint">{r.lineName ? `LINE の名前 ${r.lineName} ・ ` : ''}ID {r.maskedId}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <PreviewBody body={preview.body} testId="broadcast-body" />
            <LineScreenChecks findings={findings} />
            {preview.notices.length > 0 && (
              <ul className="notices">
                {preview.notices.map((n) => (
                  <li key={n}>{n}</li>
                ))}
              </ul>
            )}
            <p className="status warning">送信するとすぐ相手の LINE に届き、取り消せません。</p>
            {warnings > 0 && (
              <label className="confirm-check">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} disabled={busy} data-testid="broadcast-confirm" />
                注意 {warnings} 件を確認したうえで、上記の {preview.count} 人に、この内容で送信します
              </label>
            )}
            <div className="actions">
              <button type="button" onClick={() => void send()} disabled={unchecked || busy} data-testid="broadcast-send">
                {busy ? '送信中…' : preview.mock ? `${preview.count} 人に模擬送信する` : `${preview.count} 人に LINE で送信する`}
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={changed}>
                編集に戻る
              </button>
            </div>
          </div>
        ) : null)}
      {message && (
        <p className={`status ${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'} data-testid="broadcast-message">
          <span>{message.text}</span>
          {message.batchId && (
            <button type="button" className="secondary" onClick={() => onOpenBatch(message.batchId!)} data-testid="broadcast-made-open">
              進み具合を見る
            </button>
          )}
        </p>
      )}
      {o && (
        <BotReview
          request={composeLineReviewRequest({ accountName: o.account.name, audience: table ? `1:1 の相手 ${table.rows.length} 人（1 人ずつ、{ } の所が変わる文を送信する）` : audienceOf(count), body })}
          empty={own.length === 0}
          intro="誤字・敬語、資料との食い違い、LINE での読みやすさを Bot（AI）が確認します。送信元の名前・相手の人数・本文が Bot に渡り、相手の名前と LINE の ID は渡しません。"
          changedWhat="本文か宛先の人数"
          testId="line-review"
        />
      )}
      {doneBatches.length > 0 && !preview && !mergeCheck && (
        <details className="line-to-list" data-testid="line-batches-done">
          <summary>済んだ差し込み送信（{doneBatches.length} 件{batches.more ? '・続きがあります' : ''}）</summary>
          <ul className="rows-list">
            {doneBatches.map((b) => (
              <BatchRow key={b.id} item={b} selected={false} onSelect={onOpenBatch} showAuthor={!b.mine} />
            ))}
          </ul>
          <MoreBatches of={batches} />
        </details>
      )}
    </section>
  );
}

/** Whom it goes to, without names (for the Bot). */
function audienceOf(count: number): string {
  if (count === 0) return '未定（1:1 の相手に 1 人ずつ送信する）';
  return count === 1 ? '1:1 の相手 1 人' : `1:1 の相手 ${count} 人（同じ文を 1 人ずつ送信する）`;
}
