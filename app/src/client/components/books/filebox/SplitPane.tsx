import { useEffect, useState } from 'react';
import { pagesLabel, type FileboxItemView, type FileboxSplitPart, type FileboxSplitResponse } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { failureOf } from '../common';
import { fileUrl } from './parts';
import { pdfPagePictures } from './pdfThumb';

// ページで分ける (2026-12-14): a PDF of several papers (a scan of a stack of receipts, a receipt a page) cut into files
// of its own, so each can be attached to its own journal or transaction. Every page is shown small; each page after
// the first starts a file of its own unless it is told to go with the page before (a receipt and its card slip, the
// back of a bill). The server cuts it (POST …/split); the PDF itself is set aside and kept as it was.

/** The parts that `joined` makes: page n goes with page n−1 when joined[n] (pages from 1; joined[1] is unused). */
export function partsOf(pages: number, joined: boolean[]): FileboxSplitPart[] {
  const parts: FileboxSplitPart[] = [];
  for (let n = 1; n <= pages; n += 1) {
    const last = parts[parts.length - 1];
    if (last && joined[n]) last.last = n;
    else parts.push({ first: n, last: n });
  }
  return parts;
}

/** Pictures of the pages, drawn on this device as the file arrives (null while drawing; false: could not be drawn). */
function usePagePictures(src: string): { pictures: (string | null)[]; failed: boolean } {
  const [pictures, setPictures] = useState<(string | null)[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    void (async () => {
      try {
        const res = await fetch(src, { credentials: 'same-origin', signal: stop.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ok = await pdfPagePictures(
          await res.arrayBuffer(),
          (n, url) =>
            setPictures((p) => {
              const next = [...p];
              next[n - 1] = url;
              return next;
            }),
          stop.signal,
        );
        if (!ok && !stop.signal.aborted) setFailed(true);
      } catch {
        if (!stop.signal.aborted) setFailed(true);
      }
    })();
    return () => stop.abort();
  }, [src]);
  return { pictures, failed };
}

export function SplitPane({ item, onCancel, onDone }: { item: FileboxItemView; onCancel: () => void; onDone: (res: FileboxSplitResponse) => void }) {
  const pages = item.pages ?? 0;
  // By default every page is a file of its own: a scan of a stack of receipts, the common case (2026-12-14).
  const [joined, setJoined] = useState<boolean[]>(() => Array.from({ length: pages + 1 }, () => false));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { pictures, failed } = usePagePictures(fileUrl(item));
  const parts = partsOf(pages, joined);
  const partOfPage = (n: number) => parts.findIndex((p) => p.first <= n && n <= p.last) + 1;

  const split = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await api<FileboxSplitResponse>('POST', `/api/books/filebox/${encodeURIComponent(item.id)}/split`, { expectedVersion: item.version, parts }));
    } catch (err) {
      setError(failureOf(err).message);
      setBusy(false);
    }
  };

  return (
    <div className="filebox-split" data-testid="filebox-split">
      <h3>ページで分ける</h3>
      <p className="hint">
        {pages} ページを、ページごとに別の証憑にします。1 枚の書類が 2 ページ以上にわたるとき（カードの控え・裏面など）は、2 ページ目以降の「前のページの続き」に印を付けてください。
      </p>
      {failed && <p className="hint">ページの絵をこの端末で描けませんでした。左の PDF でページを確かめてください。</p>}
      <ol className="filebox-split-pages" aria-label="PDF のページ">
        {Array.from({ length: pages }, (_, i) => {
          const n = i + 1;
          const picture = pictures[i];
          return (
            <li key={n} className={joined[n] ? 'joined' : ''} data-testid="filebox-split-page">
              <span className="filebox-split-picture">
                {picture ? <img src={picture} alt={`${n} ページ目`} /> : <span className="hint">{failed || picture === null ? `${n} ページ` : '描いています…'}</span>}
              </span>
              <span className="filebox-split-caption">
                <strong>{n} ページ</strong>
                <span className="filebox-split-part">{partOfPage(n)} 件目</span>
              </span>
              {n > 1 && (
                <label className="filebox-split-join">
                  <input
                    type="checkbox"
                    checked={joined[n] ?? false}
                    disabled={busy}
                    onChange={(e) =>
                      setJoined((j) => {
                        const next = [...j];
                        next[n] = e.target.checked;
                        return next;
                      })
                    }
                    data-testid={`filebox-split-join-${n}`}
                  />
                  前のページの続き
                </label>
              )}
            </li>
          );
        })}
      </ol>
      <p className="filebox-split-summary" aria-live="polite" data-testid="filebox-split-summary">
        {parts.length >= 2 ? `${parts.length} 件の証憑に分けます：${parts.map((p) => `${pagesLabel(p)} ページ`).join('／')}` : '全部のページが 1 件のままです。分けるページの印を外してください。'}
      </p>
      <p className="hint">元の PDF は消さずに「帳簿に付けない」の一覧に残します。分けたあとは、1 ページ目の証憑から順に開きます（日付・金額・取引先はそれぞれに入力します）。</p>
      <p className="hint">分け方を間違えたとき：まとめすぎた証憑は、開いてもう一度ページで分けられます。分けすぎた証憑は、両方を同じ仕訳・取引に添付してください。</p>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="button" disabled={busy || parts.length < 2} onClick={() => void split()} data-testid="filebox-split-submit">
          {busy ? '分けています…' : parts.length >= 2 ? `${parts.length} 件に分ける` : '分ける'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </div>
  );
}
