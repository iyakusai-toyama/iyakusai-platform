import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react';
import { BOOKS_LIMITS, yen, type BooksMe, type BooksHistoryView, type ClaimView } from '../../../../shared/books';
import {
  FILEBOX_KIND_LABELS,
  FILEBOX_LIMITS,
  FILEBOX_KINDS,
  FILEBOX_STATE_LABELS,
  FILEBOX_STATES,
  pagesLabel,
  type FileboxCandidates,
  type FileboxFields,
  type FileboxFilter,
  type FileboxItemView,
  type FileboxList,
  type FileboxState,
  type FileboxTarget,
} from '../../../../shared/books-filebox';
import { claimHref } from '../../../../shared/books-claims';
import { api, apiForm } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { ClaimOnBehalfForm } from '../claims/ClaimOnBehalfForm';
import { failureOf, History, parseYen } from '../common';
import { canShowPdfInPage, PdfPreview } from './PdfPreview';
import { pdfThumbnail } from './pdfThumb';
import { bundleFields, fileUrl, isPdf, shownOf, summaryOf, Thumb } from './parts';
import { Candidates } from './Candidates';
import { FileboxBundle, type BundleHow } from './FileboxBundle';
import { NewEntryFromFiles } from './NewEntryFromFiles';
import { SplitPane } from './SplitPane';
import { YenInput } from '../YenInput';
import { yenProblem } from '../yenText';

// 証憑 (2026-12-04, freee会計 の「ファイルボックス」に寄せる). The list: the states as tabs with their counts, the files as
// a grid of pictures (No., the state, the day, amount and partner). A file opened: its picture on the left, what it is
// and what to do with it on the right (記帳して添付 / 既存の仕訳に添付 for 会計の確定), ‹ and › to the next file. On a
// phone the two parts are one column, the picture first. docs/ui-guidelines.md §11.

const ACCEPT = 'image/jpeg,image/png,image/webp,application/pdf';
const FILTERS: FileboxFilter[] = [...FILEBOX_STATES, 'all'];
const FILTER_LABELS: Record<FileboxFilter, string> = { ...FILEBOX_STATE_LABELS, all: 'すべて' };
const STATE_CLASS: Record<FileboxState, string> = { open: 'partial', attached: 'paid', ignored: '' };

function StateBadge({ item }: { item: FileboxItemView }) {
  const label = item.removedFromBooks ? '帳簿から削除された' : FILEBOX_STATE_LABELS[item.state];
  return <span className={`pay-badge ${STATE_CLASS[item.state]}`}>{label}</span>;
}

/** A PDF that is not shown in the page: its mark, and why (the link to open it follows). */
function PdfMark({ item, reason }: { item: FileboxItemView; reason: string }) {
  return (
    <>
      <Thumb item={item} large />
      <p className="hint" data-testid="filebox-pdf-fallback">
        {reason}
      </p>
    </>
  );
}

/**
 * A small JPEG for the list (about 480px), made on this device: a phone's photo is a few MB, and the list of them was
 * slow on a phone's line; a PDF's first page (2026-12-05, pdfThumb.ts). Null when it cannot be made (a picture the
 * browser cannot read, a PDF that cannot be drawn): the list then shows a photo itself, or the PDF mark.
 */
async function thumbnailOf(file: File): Promise<Blob | null> {
  if (file.type === 'application/pdf') return pdfThumbnail(await file.arrayBuffer());
  if (!file.type.startsWith('image/') || typeof createImageBitmap !== 'function') return null;
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, FILEBOX_LIMITS.thumbPx / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const g = canvas.getContext('2d');
    if (!g) return null;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.8));
    return blob && blob.size <= FILEBOX_LIMITS.thumbBytes ? blob : null;
  } catch {
    return null;
  }
}

function dataUrlOf(blob: Blob): Promise<string> {
  return new Promise((done, fail) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result));
    reader.onerror = () => fail(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** The PDFs tried on this screen (drawn or not): one try each, so a PDF that cannot be drawn is not fetched again. */
const thumbTried = new Set<string>();

/**
 * The first pages of the listed PDFs that have no small picture yet (put in before the screens drew them, or by the
 * import API), drawn here one at a time and filled in on the server, for those who may (canFillThumb). Shown at once
 * from this screen; leaving the list stops it (the rest are drawn the next time).
 */
function useDrawnThumbs(items: FileboxItemView[] | undefined): Record<string, string> {
  const [drawn, setDrawn] = useState<Record<string, string>>({});
  useEffect(() => {
    const todo = (items ?? []).filter((i) => i.canFillThumb && !i.thumbUrl && isPdf(i) && !thumbTried.has(i.id));
    if (todo.length === 0) return;
    const abort = new AbortController();
    void (async () => {
      for (const item of todo) {
        if (abort.signal.aborted) return;
        if (thumbTried.has(item.id)) continue;
        try {
          const res = await fetch(fileUrl(item), { credentials: 'same-origin', signal: abort.signal });
          const blob = res.ok ? await pdfThumbnail(await res.arrayBuffer()) : null;
          if (abort.signal.aborted) return;
          thumbTried.add(item.id);
          if (!blob) continue;
          const form = new FormData();
          form.append('thumb', blob, 'thumb.jpg');
          // Kept for the next time and for everyone; when that fails, it is still shown here.
          await apiForm(`/api/books/filebox/${encodeURIComponent(item.id)}/thumb`, form, 'PUT').catch(() => undefined);
          // Shown from a data: address (about 30 KB): the app's CSP allows images from data: and this origin, not blob:.
          const url = await dataUrlOf(blob);
          if (abort.signal.aborted) return;
          setDrawn((d) => ({ ...d, [item.id]: url }));
        } catch {
          if (abort.signal.aborted) return;
          thumbTried.add(item.id);
        }
      }
    })();
    return () => abort.abort();
  }, [items]);
  return drawn;
}

/**
 * Puts the chosen or dropped files in, one request each, and says how it went per file; a PDF of several pages is named
 * (2026-12-14), as it may hold several receipts to cut into files of their own (ページで分ける).
 */
function useUpload(onDone: (first: FileboxItemView | null) => void) {
  const [busy, setBusy] = useState<{ done: number; total: number } | null>(null);
  const [result, setResult] = useState<{ added: number; failed: { name: string; message: string }[]; manyPages: FileboxItemView[] } | null>(null);
  // Files dropped while others are going up are sent after them.
  const queue = useRef<File[]>([]);
  const running = useRef(false);
  const send = async (more: File[]) => {
    if (more.length === 0) return;
    queue.current.push(...more);
    if (running.current) return;
    running.current = true;
    const files = queue.current;
    const failed: { name: string; message: string }[] = [];
    const manyPages: FileboxItemView[] = [];
    let added = 0;
    let first: FileboxItemView | null = null;
    setResult(null);
    for (let i = 0; i < files.length; i += 1) {
      setBusy({ done: i, total: files.length });
      const f = files[i]!;
      if (!ACCEPT.split(',').includes(f.type)) {
        failed.push({ name: f.name, message: '写真（JPEG・PNG・WebP）か PDF ではありません。' });
        continue;
      }
      if (f.size > BOOKS_LIMITS.receiptBytes) {
        failed.push({ name: f.name, message: `大きすぎます（${BOOKS_LIMITS.receiptBytes / 1024 / 1024} MB まで）。` });
        continue;
      }
      try {
        const form = new FormData();
        form.append('file', f, f.name);
        const thumb = await thumbnailOf(f);
        if (thumb) form.append('thumb', thumb, 'thumb.jpg');
        const res = await apiForm<{ item: FileboxItemView }>('/api/books/filebox', form);
        first ??= res.item;
        added += 1;
        if (res.item.canSplit) manyPages.push(res.item);
      } catch (err) {
        failed.push({ name: f.name, message: failureOf(err).message });
      }
    }
    queue.current = [];
    running.current = false;
    setBusy(null);
    setResult({ added, failed, manyPages });
    onDone(first);
  };
  /** A PDF named as several pages, once it is opened from the message: it is being seen to, no longer listed there. */
  const seen = (id: string) => setResult((r) => (r ? { ...r, manyPages: r.manyPages.filter((i) => i.id !== id) } : r));
  return { busy, result, send, seen, clear: () => setResult(null) };
}

/** apply: 申請's 証憑を出す (2026-12-21) for 「証憑を入れる」 without 会計の確定: put files in for 会計課, see one's own. */
export function FileboxSection({ me, onChanged, apply = false }: { me: BooksMe; onChanged: () => void; apply?: boolean }) {
  const [filter, setFilter] = useState<FileboxFilter>('open');
  const [page, setPage] = useState(1);
  const [openId, setOpenId] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  // まとめて記帳 (2026-12-19): files of 未処理 chosen in the list, kept across its pages, then one entry or claim.
  const [picking, setPicking] = useState(false);
  const [chosen, setChosen] = useState<FileboxItemView[]>([]);
  const [bundle, setBundle] = useState<BundleHow | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const reload = useCallback(() => {
    setRefresh((n) => n + 1);
    onChanged();
  }, [onChanged]);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<FileboxList>('GET', `/api/books/filebox?state=${filter}&page=${page}`, undefined, signal);
    },
    [filter, page, refresh],
  );
  const list = useLoader(load);
  // Paused while a file is open (the list is left), and goes on when it is back.
  const drawn = useDrawnThumbs(openId ? undefined : list.data?.items);
  const upload = useUpload(() => {
    // A new file is 未処理: show that list from its first page, where it is.
    setFilter('open');
    setPage(1);
    reload();
  });

  const stopPicking = () => {
    setPicking(false);
    setChosen([]);
  };
  const choose = (f: FileboxFilter) => {
    setFilter(f);
    setPage(1);
    setNotice(null);
    if (f !== 'open') stopPicking();
  };
  const toggle = (item: FileboxItemView) =>
    setChosen((now) => (now.some((c) => c.id === item.id) ? now.filter((c) => c.id !== item.id) : now.length >= BOOKS_LIMITS.receipts ? now : [...now, item]));
  const canUpload = me.canFilebox === true;
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setDragging(false);
    if (canUpload) void upload.send([...e.dataTransfer.files]);
  };

  if (bundle && chosen.length > 0) {
    return (
      <FileboxBundle
        items={chosen}
        start={bundle}
        me={me}
        onBack={(files) => {
          // A file attached elsewhere or set aside meanwhile is no longer listed here: it leaves the choice.
          setChosen(files.filter((f) => f.state === 'open'));
          setBundle(null);
          reload();
        }}
        onDone={(message) => {
          setBundle(null);
          stopPicking();
          setNotice(message);
          reload();
        }}
      />
    );
  }

  if (openId) {
    return (
      <FileboxDetail
        key={openId}
        id={openId}
        filter={filter}
        me={me}
        notice={notice}
        onOpen={(next, message) => {
          setOpenId(next);
          setNotice(message ?? null);
        }}
        onClose={(message) => {
          setOpenId(null);
          setNotice(message ?? null);
          reload();
        }}
        onChanged={reload}
      />
    );
  }

  const data = list.data;
  const uploadButton = (
    <label className={`button filebox-upload-button ${upload.busy ? 'disabled' : ''}`}>
      {upload.busy ? `アップロード中…（${upload.busy.done + 1}/${upload.busy.total}）` : '写真・PDF をアップロード'}
      <input
        ref={input}
        type="file"
        accept={ACCEPT}
        multiple
        disabled={upload.busy !== null}
        className="sr-only"
        data-testid="filebox-input"
        onChange={(e) => {
          void upload.send([...(e.target.files ?? [])]);
          if (input.current) input.current.value = '';
        }}
      />
    </label>
  );

  return (
    <section
      className={`filebox ${dragging ? 'dragging' : ''}`}
      aria-labelledby="filebox-title"
      data-testid="filebox"
      onDragOver={(e) => {
        if (!canUpload) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={drop}
    >
      <div className="filebox-head">
        <div>
          <h2 id="filebox-title">{apply ? '証憑を出す' : '証憑'}</h2>
          {apply ? (
            <>
              <p className="hint">カードで払った領収書や、届いた請求書の写真・PDF をアップロードして、会計課に渡します。帳簿に付けるのは会計課です。</p>
              <p className="hint" data-testid="filebox-to-claims">
                自分で立て替えたお金は、ここではなく<a href={claimHref(null)}>立替の申請</a>から申請してください。
              </p>
            </>
          ) : (
            <p className="hint">領収書・請求書の写真や PDF を先にアップロードし、あとで帳簿に添付します。</p>
          )}
          {data?.onlyOwn && <p className="hint">ご自身がアップロードした証憑だけが出ます。</p>}
        </div>
        {canUpload ? (
          <div className="filebox-head-actions">
            {uploadButton}
            <span className="hint filebox-drop-hint">ここにドロップしてもアップロードできます</span>
          </div>
        ) : (
          <p className="hint filebox-no-upload">証憑をアップロードするには「証憑を入れる」の権限が要ります。権限管理者に依頼してください。</p>
        )}
      </div>
      {upload.result && (
        <div className={`status ${upload.result.failed.length > 0 ? 'warning' : 'ok'}`} role="status">
          {upload.result.added > 0 && <p>{upload.result.added} 件をアップロードしました。</p>}
          {upload.result.failed.length > 0 && (
            <>
              <p>アップロードできなかったファイル：</p>
              <ul>
                {upload.result.failed.map((f, i) => (
                  <li key={`${f.name}:${i}`}>
                    {f.name}：{f.message}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {upload.result && upload.result.manyPages.length > 0 && (
        <div className="status filebox-many-pages" role="status" data-testid="filebox-many-pages">
          <p>複数ページの PDF があります。別々のレシートが 1 ページずつ入っているなら、開いて「ページで分ける」を押してください。</p>
          <ul>
            {upload.result.manyPages.map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    upload.seen(item.id);
                    setOpenId(item.id);
                  }}
                >
                  No.{item.no}（{item.file.name}・{item.pages} ページ）を開く
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}
      <nav className="filebox-tabs" aria-label="証憑の状態">
        {FILTERS.map((f) => (
          <button key={f} type="button" aria-pressed={filter === f} onClick={() => choose(f)} data-testid={`filebox-filter-${f}`}>
            {FILTER_LABELS[f]}
            <span className="filebox-tab-count">（{data?.counts[f] ?? '…'}）</span>
          </button>
        ))}
      </nav>
      {filter === 'open' && me.canEdit && data && data.items.some((i) => i.canAttach) && (
        <div className="filebox-pick-head" data-testid="filebox-pick-head">
          {picking ? (
            <>
              <span className="hint" role="status">
                {chosen.length >= BOOKS_LIMITS.receipts ? `${chosen.length} 件選んでいます。1 件にまとめられるのは ${BOOKS_LIMITS.receipts} 件までです。` : 'まとめて 1 件にする証憑を選んでください（ページをまたいで選べます）。'}
              </span>
              <button type="button" className="secondary" onClick={stopPicking} data-testid="filebox-pick-stop">
                選ぶのをやめる
              </button>
            </>
          ) : (
            <>
              <button type="button" className="secondary" onClick={() => setPicking(true)} data-testid="filebox-pick-start">
                複数選んでまとめる
              </button>
              <span className="hint">何枚かのレシートを 1 件の取引・立替にまとめるとき</span>
            </>
          )}
        </div>
      )}
      {!data ? (
        <LoadStatus loader={list} what="証憑" />
      ) : data.items.length === 0 ? (
        <div className="filebox-empty">
          {data.counts.all === 0 ? (
            <>
              <p>まだ証憑がありません。</p>
            </>
          ) : (
            <>
              <p>{filter === 'ignored' ? `${FILTER_LABELS[filter]}証憑` : `${FILTER_LABELS[filter]}の証憑`}はありません。</p>
              {filter !== 'all' && (
                <button type="button" className="secondary" onClick={() => choose('all')}>
                  すべてを見る
                </button>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          <ul className="filebox-grid" data-testid="filebox-grid">
            {data.items.map((item) => {
              const shown = shownOf(item);
              if (picking) {
                const on = chosen.some((c) => c.id === item.id);
                const full = !on && chosen.length >= BOOKS_LIMITS.receipts;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      className={`filebox-card picking ${on ? 'chosen' : ''}`}
                      aria-pressed={on}
                      disabled={!item.canAttach || full}
                      onClick={() => toggle(item)}
                      data-testid="filebox-card"
                      aria-label={`No.${item.no} ${summaryOf(item)}${shown.memo ? ` ${shown.memo}` : ''}を${on ? '選択から外す' : '選ぶ'}`}
                    >
                      <span className="filebox-card-top">
                        <span className="filebox-no">
                          <span className="filebox-check" aria-hidden="true">
                            {on ? '✓' : ''}
                          </span>
                          No.{item.no}
                        </span>
                        <StateBadge item={item} />
                      </span>
                      <span className="filebox-thumb">
                        <Thumb item={item} drawn={drawn[item.id]} />
                      </span>
                      <span className="filebox-card-meta">
                        <span className="filebox-card-figure">
                          {shown.amountYen !== null ? <span className="filebox-card-amount">{yen(shown.amountYen)}</span> : <span className="hint">{shown.date ? '金額は未入力' : '日付・金額は未入力'}</span>}
                          {shown.date && <span className="filebox-card-date">{shown.date}</span>}
                        </span>
                        {shown.partner && <span className="filebox-card-partner">{shown.partner}</span>}
                        {shown.memo && <span className="filebox-card-memo">{shown.memo}</span>}
                        {!item.canAttach && <span className="hint">ページで分けた元の PDF は選べません</span>}
                      </span>
                    </button>
                  </li>
                );
              }
              return (
                <li key={item.id}>
                  <button type="button" className="filebox-card" onClick={() => setOpenId(item.id)} data-testid="filebox-card" aria-label={`No.${item.no} ${FILEBOX_STATE_LABELS[item.state]} ${summaryOf(item)}${shown.memo ? ` ${shown.memo}` : ''}${item.pages !== null && item.pages >= 2 ? ` ${item.pages} ページの PDF` : ''}を開く`}>
                    <span className="filebox-card-top">
                      <span className="filebox-no">No.{item.no}</span>
                      <StateBadge item={item} />
                    </span>
                    <span className="filebox-thumb">
                      <Thumb item={item} drawn={drawn[item.id]} />
                    </span>
                    {/* The amount first and large, then who it is from and the memo (up to two lines each), so a card is
                        told apart without opening it (2026-12-05). */}
                    <span className="filebox-card-meta">
                      <span className="filebox-card-figure">
                        {shown.amountYen !== null ? (
                          <span className="filebox-card-amount">{yen(shown.amountYen)}</span>
                        ) : (
                          <span className="hint">{shown.date ? '金額は未入力' : '日付・金額は未入力'}</span>
                        )}
                        {shown.date && <span className="filebox-card-date">{shown.date}</span>}
                      </span>
                      {shown.partner && (
                        <span className="filebox-card-partner" title={shown.partner}>
                          {shown.partner}
                        </span>
                      )}
                      {shown.memo && (
                        <span className="filebox-card-memo" title={shown.memo}>
                          {shown.memo}
                        </span>
                      )}
                      {item.attached && <span className="hint">{item.attached.number} に添付</span>}
                      {item.splitFrom && (
                        <span className="hint">
                          No.{item.splitFrom.no} の {pagesLabel(item.splitFrom)} ページ
                        </span>
                      )}
                      {item.splitInto.length > 0 && <span className="hint">ページで {item.splitInto.length} 件に分けた元の PDF</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
          {data.total > data.pageSize && (
            <div className="filebox-pager">
              <button type="button" className="secondary" disabled={data.page <= 1} onClick={() => setPage(data.page - 1)}>
                前の {data.pageSize} 件
              </button>
              <span>
                {(data.page - 1) * data.pageSize + 1}〜{Math.min(data.total, data.page * data.pageSize)} 件目 / {data.total} 件
              </span>
              <button type="button" className="secondary" disabled={data.page * data.pageSize >= data.total} onClick={() => setPage(data.page + 1)}>
                次の {data.pageSize} 件
              </button>
            </div>
          )}
        </>
      )}
      {picking && (
        <PickBar
          chosen={chosen}
          ledger={me.bookMode === 'ledger'}
          onBundle={(how) => {
            // The chosen files as this page was last read (a file changed since it was chosen goes with its new version).
            const fresh = new Map((data?.items ?? []).map((i) => [i.id, i]));
            setChosen((now) => now.map((c) => fresh.get(c.id) ?? c));
            setBundle(how);
          }}
          onClear={() => setChosen([])}
        />
      )}
    </section>
  );
}

/** The bar under the list while choosing: how many, their sum, and what to make of them. */
function PickBar({ chosen, ledger, onBundle, onClear }: { chosen: FileboxItemView[]; ledger: boolean; onBundle: (how: BundleHow) => void; onClear: () => void }) {
  const b = bundleFields(chosen);
  const few = chosen.length < 2;
  return (
    <div className="filebox-pick-bar" role="region" aria-label="選んだ証憑" data-testid="filebox-pick-bar">
      <p className="filebox-pick-count" aria-live="polite">
        <strong>{chosen.length} 件</strong>を選んでいます
        {chosen.length > 0 && (
          <>
            ・合計 <strong className="num">{b.amountYen !== null ? yen(b.amountYen) : '—'}</strong>
            {b.missing > 0 && <span className="hint">（金額が未入力の {b.missing} 件を除く）</span>}
          </>
        )}
        {chosen.length > 0 && (
          <button type="button" className="link-button filebox-pick-clear" onClick={onClear}>
            選択をすべて外す
          </button>
        )}
      </p>
      <div className="filebox-pick-actions">
        {few && <span className="hint">2 件以上選んでください</span>}
        <button type="button" disabled={few} onClick={() => onBundle('new')} data-testid="filebox-bundle-new">
          まとめて記帳（{ledger ? '取引' : '仕訳'} 1 件）
        </button>
        <button type="button" className="secondary" disabled={few} onClick={() => onBundle('claim')} data-testid="filebox-bundle-claim">
          まとめて立替として登録
        </button>
        <button type="button" className="secondary" disabled={few} onClick={() => onBundle('existing')} data-testid="filebox-bundle-existing">
          既存にまとめて添付
        </button>
      </div>
    </div>
  );
}

interface Detail {
  item: FileboxItemView;
  previous: string | null;
  next: string | null;
  history: BooksHistoryView[];
}

function FileboxDetail({
  id,
  filter,
  me,
  notice: arrived,
  onOpen,
  onClose,
  onChanged,
}: {
  id: string;
  filter: FileboxFilter;
  me: BooksMe;
  /** What was done to the file before this one (添付しました), shown when the next one opens. */
  notice: string | null;
  onOpen: (id: string, message?: string) => void;
  onClose: (message?: string) => void;
  onChanged: () => void;
}) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<Detail>('GET', `/api/books/filebox/${encodeURIComponent(id)}?state=${filter}`, undefined, signal);
    },
    [id, filter, refresh],
  );
  const detail = useLoader(load);
  const [pane, setPane] = useState<'attach' | 'fields'>('attach');
  const [error, setError] = useState<string | null>(null);
  // What was just done, kept here: the panel below is drawn afresh with the saved version.
  const [notice, setNotice] = useState<string | null>(arrived);
  const [busy, setBusy] = useState(false);
  // ページで分ける: choosing how to cut this PDF, in place of what is done with it.
  const [splitting, setSplitting] = useState(false);
  const d = detail.data;

  const run = async (fn: () => Promise<{ item: FileboxItemView }>, after?: (item: FileboxItemView) => void) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fn();
      onChanged();
      if (after) after(res.item);
      else setRefresh((n) => n + 1);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  /** After a file leaves 未処理: the next one in the list, or back to the list when it was the last. */
  const moveOn = (message: string) => {
    if (!d) return;
    const next = d.next ?? d.previous;
    if (filter === 'open' && next) {
      onOpen(next, message);
      return;
    }
    if (filter === 'open') onClose(message);
    else setRefresh((n) => n + 1);
  };

  const attach = (target: FileboxTarget, number: string) =>
    run(
      () => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/attach`, { expectedVersion: d!.item.version, target }),
      () => moveOn(`No.${d!.item.no} を ${number} に添付しました。`),
    );

  if (!d) {
    return (
      <section className="filebox-detail" aria-label="証憑">
        <button type="button" className="secondary" onClick={() => onClose()}>
          ← 一覧
        </button>
        <LoadStatus loader={detail} what="証憑" />
      </section>
    );
  }
  const item = d.item;
  // Only 会計の確定 attaches; anyone else sees what the file is.
  const shown = item.canAttach ? pane : 'fields';

  return (
    <section className="filebox-detail" aria-labelledby="filebox-detail-title" data-testid="filebox-detail">
      <div className="filebox-detail-bar">
        <button type="button" className="secondary" onClick={() => onClose()} data-testid="filebox-back">
          ← 一覧
        </button>
        <h2 id="filebox-detail-title">
          No.{item.no} <StateBadge item={item} />
        </h2>
        <span className="filebox-detail-nav">
          <button type="button" className="secondary" disabled={!d.previous} onClick={() => d.previous && onOpen(d.previous)} aria-label="前の証憑">
            ‹ 前
          </button>
          <button type="button" className="secondary" disabled={!d.next} onClick={() => d.next && onOpen(d.next)} aria-label="次の証憑" data-testid="filebox-next">
            次 ›
          </button>
        </span>
      </div>
      <div className="filebox-detail-body">
        <div className="filebox-preview">
          {!item.canOpenFile ? (
            <>
              {item.thumbUrl && <img src={item.thumbUrl} alt={`${item.file.name}（${isPdf(item) ? '証憑の PDF の 1 ページ目' : '証憑の写真'}の縮小）`} />}
              <p className="hint">帳簿に添付したファイルは「会計を見る」の権限がある人が開けます。</p>
            </>
          ) : isPdf(item) ? (
            canShowPdfInPage() ? (
              <PdfPreview key={item.file.id} src={fileUrl(item)} name={item.file.name} fallback={(reason) => <PdfMark item={item} reason={reason} />} />
            ) : (
              <PdfMark item={item} reason="この端末ではここに PDF を表示できません。下のリンクから開いてください。" />
            )
          ) : (
            <img src={fileUrl(item)} alt={`${item.file.name}（証憑の写真）`} />
          )}
          {item.canOpenFile && (
            <a href={fileUrl(item)} target="_blank" rel="noopener noreferrer" className="filebox-open">
              {item.file.name} を新しいタブで開く
            </a>
          )}
          <p className="hint">
            {item.uploadedByName}さんが {item.uploadedAt.slice(0, 16).replace('T', ' ')} にアップロードしました
          </p>
        </div>
        <div className="filebox-panel">
          {notice && (
            <p className="status ok" role="status">
              {notice}
            </p>
          )}
          {error && (
            <p className="status error" role="alert">
              {error}
            </p>
          )}
          {item.state === 'attached' && item.attached && (
            <div className="filebox-attached" data-testid="filebox-attached">
              <p>
                <strong>{item.attached.number}</strong> に添付しています
              </p>
              <p className="hint">
                {item.attached.date}・{yen(item.attached.amountYen)}
                {item.attached.counterparty ? `・${item.attached.counterparty}` : ''}
                {item.attached.memo ? `・${item.attached.memo}` : ''}
              </p>
              {me.canEdit && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/detach`, { expectedVersion: item.version }))}>
                  添付を解除して未処理に戻す
                </button>
              )}
            </div>
          )}
          {item.splitFrom && (
            <div className="filebox-attached" data-testid="filebox-split-from">
              <p>
                No.{item.splitFrom.no} の PDF の {pagesLabel(item.splitFrom)} ページから作った証憑です。
              </p>
              <button type="button" className="secondary" onClick={() => onOpen(item.splitFrom!.id)}>
                元の PDF（No.{item.splitFrom.no}）を開く
              </button>
            </div>
          )}
          {item.splitInto.length > 0 && (
            <div className="filebox-attached" data-testid="filebox-split-into">
              <p>
                {item.state === 'ignored'
                  ? `${item.ignoredByName ?? ''}さんがページで ${item.splitInto.length} 件に分けたため、この PDF は帳簿に付けない証憑にしています。分けてできた証憑を帳簿に付けてください。`
                  : `この PDF はページで ${item.splitInto.length} 件に分けてあります。同じページが帳簿に 2 回付かないよう、この PDF は「帳簿に付けない」を押してください。`}
              </p>
              <ul className="filebox-split-links">
                {item.splitInto.map((part) => (
                  <li key={part.id}>
                    <button type="button" className="secondary" onClick={() => onOpen(part.id)}>
                      No.{part.no}（{pagesLabel(part)} ページ）
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {item.state === 'ignored' && item.splitInto.length === 0 && (
            <div className="filebox-attached">
              <p>{item.removedFromBooks ? '帳簿の画面で削除されたため、帳簿に付けない証憑になっています。' : `${item.ignoredByName ?? ''}さんが帳簿に付けない証憑にしました。`}</p>
              {item.canIgnore && (
                <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/restore`, { expectedVersion: item.version }))} data-testid="filebox-restore">
                  未処理に戻す
                </button>
              )}
            </div>
          )}
          {splitting && item.canSplit ? (
            <SplitPane
              item={item}
              onCancel={() => setSplitting(false)}
              onDone={(res) => {
                onChanged();
                const nos = res.parts.map((p) => p.no);
                onOpen(res.parts[0]!.id, `No.${item.no} を ${res.parts.length} 件に分けました（No.${Math.min(...nos)}〜No.${Math.max(...nos)}）。1 ページ目から順に開きます。`);
              }}
            />
          ) : (
            <>
              {isPdf(item) && item.pages === 0 && item.state === 'open' && item.canEdit && (
                <p className="hint" data-testid="filebox-split-unreadable">
                  この PDF はページを読み取れないため、ページで分けられません（パスワードや編集の制限が付いた PDF など）。分けるときは、制限を解除して保存し直した PDF をアップロードしてください。
                </p>
              )}
              {isPdf(item) && (item.pages ?? 0) > FILEBOX_LIMITS.splitPages && item.state === 'open' && item.canEdit && (
                <p className="hint" data-testid="filebox-split-too-long">
                  {item.pages} ページの PDF です。ここでページごとに分けられるのは {FILEBOX_LIMITS.splitPages} ページまでです。分けるときは、PDF をいくつかに分けてアップロードしてください。
                </p>
              )}
              {item.canSplit && (
                <div className="filebox-split-offer" data-testid="filebox-split-offer">
                  <p>
                    <strong>{item.pages} ページの PDF です。</strong>別々のレシート・請求書が 1 ページずつ入っているなら、ページで分けると 1 件ずつ帳簿に付けられます。
                  </p>
                  <button type="button" className="secondary" disabled={busy} onClick={() => setSplitting(true)} data-testid="filebox-split-open">
                    ページで分ける
                  </button>
                </div>
              )}
              {item.canAttach && (
                <div className="filebox-panel-tabs" role="group" aria-label="この証憑でする操作">
                  <button type="button" aria-pressed={shown === 'attach'} onClick={() => setPane('attach')} data-testid="filebox-pane-attach">
                    帳簿に付ける
                  </button>
                  <button type="button" aria-pressed={shown === 'fields'} onClick={() => setPane('fields')} data-testid="filebox-pane-fields">
                    内容
                  </button>
                </div>
              )}
              {shown === 'attach' ? (
                <AttachPane
                  key={item.id}
                  item={item}
                  busy={busy}
                  onAttach={attach}
                  onMade={(number) => {
                    // Made with the file on it (one request, 2026-12-19).
                    onChanged();
                    moveOn(`No.${item.no} を ${number} として記帳し、添付しました。`);
                  }}
                  ledger={me.bookMode === 'ledger'}
                  onRecorded={(claim, problem) => {
                    onChanged();
                    if (problem) {
                      setError(problem);
                      setRefresh((n) => n + 1);
                    } else
                      moveOn(
                        claim.paidOnTheSpot
                          ? `No.${item.no} を ${claim.claimantName}さんの立替 ${claim.number} として登録し、返金済みにしました。承認は、あとでほかの「会計の確定」の人がします。`
                          : `No.${item.no} を ${claim.claimantName}さんの立替 ${claim.number} として登録しました。承認はほかの「会計の確定」の人がします。`,
                      );
                  }}
                />
              ) : (
                <FieldsForm
                  key={item.version}
                  item={item}
                  onSaved={() => {
                    setNotice('保存しました。');
                    setRefresh((n) => n + 1);
                  }}
                  onChanged={onChanged}
                />
              )}
            </>
          )}
          {!splitting && item.state === 'open' && item.canIgnore && (
            <div className="filebox-aside">
              <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => api('POST', `/api/books/filebox/${encodeURIComponent(id)}/ignore`, { expectedVersion: item.version }), () => moveOn(`No.${item.no} を帳簿に付けない証憑にしました。`))} data-testid="filebox-ignore">
                帳簿に付けない
              </button>
              <span className="hint">重複・控えなど、帳簿に付けない書類に使います。消えずに「帳簿に付けない」の一覧に残ります。</span>
            </div>
          )}
          {d.history.length > 0 && (
            <details className="books-more">
              <summary>記録</summary>
              <History items={d.history} />
            </details>
          )}
        </div>
      </div>
    </section>
  );
}

/**
 * 記帳して添付, 立替として登録 or 既存の仕訳（取引）・立替に添付. 立替として登録 (2026-12-19): a receipt handed over by a member
 * who spent for the committee, recorded as their claim (claims/ClaimOnBehalfForm.tsx); a claim filed without its
 * receipt is among the candidates of 既存に添付.
 * Which one is shown first (2026-12-28, 練習場の試し): a file whose amount a record without a receipt has already (the
 * bank's line registered before the receipt came) starts at 既存に添付, else at 記帳して添付 as before; a record of the
 * same amount is said on the other two as well. 記帳して添付 first made the same spending twice. Every way stays open.
 */
function AttachPane({
  item,
  busy,
  onAttach,
  onMade,
  ledger,
  onRecorded,
}: {
  item: FileboxItemView;
  busy: boolean;
  onAttach: (target: FileboxTarget, number: string) => void;
  /** 記帳して添付: the journal or transaction made with the file on it. */
  onMade: (number: string) => void;
  ledger: boolean;
  onRecorded: (claim: ClaimView, problem: string | null) => void;
}) {
  const [chosen, setHow] = useState<'new' | 'claim' | 'existing' | null>(null);
  const thing = ledger ? '取引' : '仕訳';
  const base = `/api/books/filebox/${encodeURIComponent(item.id)}/candidates`;
  const hasAmount = item.amountYen !== null;
  const load = useCallback((signal: AbortSignal) => (hasAmount ? api<FileboxCandidates>('GET', `${base}?same=1`, undefined, signal) : Promise.resolve(null)), [base, hasAmount]);
  const found = useLoader(load);
  const same = found.data?.candidates ?? [];
  const bare = same.filter((c) => c.receipts === 0);
  const how = chosen ?? (found.loading ? null : bare.length > 0 ? 'existing' : 'new');
  const named = (list: typeof same) => `${list.slice(0, 3).map((c) => `${c.number}（${c.date}）`).join('・')}${list.length > 3 ? `・ほか ${list.length - 3} 件` : ''}`;
  return (
    <div className="filebox-attach" data-testid="filebox-attach">
      <div className="filebox-segment" role="group" aria-label="付け方">
        <button type="button" aria-pressed={how === 'new'} onClick={() => setHow('new')} data-testid="filebox-how-new">
          記帳して添付
        </button>
        <button type="button" aria-pressed={how === 'claim'} onClick={() => setHow('claim')} data-testid="filebox-how-claim">
          立替として登録
        </button>
        <button type="button" aria-pressed={how === 'existing'} onClick={() => setHow('existing')} data-testid="filebox-how-existing">
          既存の{thing}・立替に添付
        </button>
      </div>
      {how === 'existing' && chosen === null && (
        <p className="status info" role="status" data-testid="filebox-same">
          {`同じ金額で、まだ領収書の付いていない記録が帳簿にあります：${named(bare)}。この証憑のものなら、下の［添付］で付けます。別の買い物なら「記帳して添付」を選びます。`}
        </p>
      )}
      {(how === 'new' || how === 'claim') && same.length > 0 && (
        <p className="status warning" role="status" data-testid="filebox-same">
          {`同じ金額の記録が帳簿にあります：${named(bare.length > 0 ? bare : same)}${bare.length > 0 ? '' : '（領収書は付いています）'}。同じ買い物なら、二重になるので登録しません${bare.length > 0 ? `（「既存の${thing}・立替に添付」で付けます）` : ''}。`}
        </p>
      )}
      {how === null ? (
        <p className="hint" role="status">
          帳簿に同じ金額の記録がないか調べています…
        </p>
      ) : how === 'new' ? (
        <NewEntryFromFiles items={[item]} ledger={ledger} onSaved={onMade} />
      ) : how === 'claim' ? (
        <ClaimOnBehalfForm files={[item]} withFilebox={false} onSaved={onRecorded} />
      ) : (
        <Candidates base={base} amountYen={item.amountYen} busy={busy} onAttach={onAttach} thing={`${thing}・立替精算`} />
      )}
    </div>
  );
}

function FieldsForm({ item, onSaved, onChanged }: { item: FileboxItemView; onSaved: () => void; onChanged: () => void }) {
  const [kind, setKind] = useState(item.kind ?? '');
  const [docDate, setDocDate] = useState(item.docDate ?? '');
  const [amount, setAmount] = useState(item.amountYen !== null ? String(item.amountYen) : '');
  const [partner, setPartner] = useState(item.partner);
  const [memo, setMemo] = useState(item.memo);
  const [error, setError] = useState<{ message: string; field: string | null } | null>(null);
  const [busy, setBusy] = useState(false);

  if (!item.canEdit) {
    return (
      <dl className="pay-facts filebox-facts">
        <dt>種類</dt>
        <dd>{item.kind ? FILEBOX_KIND_LABELS[item.kind] : '—'}</dd>
        <dt>日付</dt>
        <dd>{item.docDate ?? '—'}</dd>
        <dt>金額</dt>
        <dd>{item.amountYen !== null ? yen(item.amountYen) : '—'}</dd>
        <dt>取引先</dt>
        <dd>{item.partner || '—'}</dd>
        <dt>メモ</dt>
        <dd>{item.memo || '—'}</dd>
      </dl>
    );
  }

  const save = async () => {
    const amountYen = amount.trim() === '' ? null : parseYen(amount);
    if (amount.trim() !== '' && amountYen === null) {
      setError({ message: yenProblem(amount, '3300'), field: 'amountYen' });
      return;
    }
    const fields: FileboxFields = { kind: (kind || null) as FileboxFields['kind'], docDate: docDate || null, amountYen, partner, memo };
    setBusy(true);
    setError(null);
    try {
      await api('PUT', `/api/books/filebox/${encodeURIComponent(item.id)}`, { expectedVersion: item.version, fields });
      onChanged();
      onSaved();
    } catch (err) {
      const f = failureOf(err);
      setError({ message: f.conflict ? `${f.message}（入力した内容は残っています）` : f.message, field: f.field });
    } finally {
      setBusy(false);
    }
  };
  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;

  return (
    <form
      className="pay-form filebox-fields"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      data-testid="filebox-fields"
    >
      <p className="hint">わかる範囲で書いてください。記帳するときに、日付・金額・取引先・メモがそのまま入ります。</p>
      <div className="filebox-field-row">
        <label>
          種類
          <select value={kind} onChange={(e) => setKind(e.target.value)} aria-invalid={error?.field === 'kind'}>
            <option value="">選んでください</option>
            {FILEBOX_KINDS.map((k) => (
              <option key={k} value={k}>
                {FILEBOX_KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          日付
          <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} aria-invalid={error?.field === 'docDate'} />
        </label>
        <label>
          金額（円）
          <YenInput value={amount} onValue={setAmount} aria-invalid={error?.field === 'amountYen'} data-testid="filebox-amount" />
        </label>
      </div>
      {fieldError('kind')}
      {fieldError('docDate')}
      {fieldError('amountYen')}
      <label>
        取引先
        <input type="text" value={partner} onChange={(e) => setPartner(e.target.value)} aria-invalid={error?.field === 'partner'} />
      </label>
      {fieldError('partner')}
      <label>
        メモ
        <input type="text" value={memo} onChange={(e) => setMemo(e.target.value)} aria-invalid={error?.field === 'memo'} data-testid="filebox-memo" />
      </label>
      {fieldError('memo')}
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="filebox-save">
          {busy ? '保存中…' : '保存'}
        </button>
      </div>
    </form>
  );
}
