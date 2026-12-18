import { useCallback, useState, type MouseEvent } from 'react';
import type { BooksMe } from '../../../shared/books';
import { CLOSE_STATE_LABELS, type CloseCheck, type CloseCheckState, type MonthCloseView } from '../../../shared/books-month-close';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import type { BooksSection, BooksSectionDef } from './BooksView';
import { failureOf, type Failure } from './common';
import { MonthCloseSheetView } from './MonthCloseSheet';
import './month-close.css';

// 今月の締め on やること (月の締め, 第 3 弾 R8, 担当 D, 2026-12-12; 見直し_v1.md §5.3 (e)). Shown while the switch
// 'month-close' is on, after the switch to the single-entry book. The next month to close with its checks (counted by
// the server: GET /api/books/ledger/month-close), the button that closes it (会計の確定; only when the month is over
// and nothing is left), the last close with its 解除 (a reason), and the sheet for the 役員会 of a closed month.
// Which checks stop the close (AI の案): those with something left; 対象外 and 手で確認 do not (the screen says so).

const BADGE: Record<CloseCheckState, string> = { ok: 'paid', open: 'partial', off: '', unknown: 'books-close-unknown' };

function CheckRow({ c, sections, onSection }: { c: CloseCheck; sections: readonly BooksSectionDef[]; onSection: (s: BooksSection) => void }) {
  const sectionKey = c.key === 'cash' && sections.some((s) => s.key === 'cash') ? 'cash' : c.section;
  const target = sectionKey ? sections.find((s) => s.key === sectionKey) : undefined;
  const go = (e: MouseEvent<HTMLAnchorElement>) => {
    if (!target || e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    onSection(target.key);
  };
  return (
    <li className="books-close-item" data-testid={`books-close-${c.key}`} data-state={c.state}>
      <span className={`pay-badge ${BADGE[c.state]}`}>{CLOSE_STATE_LABELS[c.state]}</span>
      <div className="books-close-body">
        <strong>{c.label}</strong>
        <span className="books-close-text">{c.text}</span>
        {c.parts.length > 0 && (
          <ul className="books-close-parts">
            {c.parts.map((p) => (
              <li key={p.name} data-state={p.state}>
                <span className="books-close-part-name">{p.name}</span>
                <span>{p.text}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      {target && (c.state === 'open' || c.state === 'unknown') && (
        <a className="books-close-go" href={`#/books/${target.key}`} onClick={go}>
          {target.label}を開く<span aria-hidden="true"> ›</span>
        </a>
      )}
    </li>
  );
}

export function MonthCloseBlock({ me, sections, onSection, onChanged }: { me: BooksMe; sections: readonly BooksSectionDef[]; onSection: (s: BooksSection) => void; onChanged: () => void }) {
  const [refresh, setRefresh] = useState(0);
  const [data, setData] = useState<MonthCloseView | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<MonthCloseView>('GET', '/api/books/ledger/month-close', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const v = data ?? loader.data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [reopening, setReopening] = useState(false);
  const [reason, setReason] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [sheet, setSheet] = useState<string | null>(null);

  const reload = () => {
    setData(null);
    setError(null);
    setRefresh((n) => n + 1);
  };

  const send = async (path: string, body: unknown, done: (next: MonthCloseView) => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api<MonthCloseView>('POST', path, body);
      setData(next);
      done(next);
      onChanged();
    } catch (err) {
      setError(failureOf(err));
    } finally {
      setBusy(false);
    }
  };

  const close = () => {
    if (!v) return;
    const t = v.target;
    void send('/api/books/ledger/month-close', { month: t.month, expected: v.closedThrough }, () => {
      setNotice(`${t.label}を締めました。役員会に出す 1 枚を下に出しています。`);
      setPicked(t.month);
      setSheet(t.month);
    });
  };

  const reopen = () => {
    if (!v?.last) return;
    if (reason.trim() === '') {
      setError({ message: '解除する理由を書いてください（締めの日の変更の記録に残ります）。', field: 'reason', conflict: false, status: 0, details: null });
      return;
    }
    const last = v.last;
    void send('/api/books/ledger/month-close/reopen', { month: last.month, expected: v.closedThrough, reason }, () => {
      setNotice(`${last.label}の締めを解除しました。`);
      setReopening(false);
      setReason('');
      if (sheet === last.month) setSheet(null);
      setPicked(null);
    });
  };

  const t = v?.target;
  const left = t ? t.checks.filter((c) => c.state === 'open').length : 0;
  const shownMonth = picked ?? v?.closedMonths[0]?.month ?? '';

  return (
    <section className="books-todo-block books-close" aria-labelledby="todo-close" data-testid="books-close">
      <h3 id="todo-close">
        今月の締め
        {t && (
          <span className="books-close-month" data-testid="books-close-month">
            {t.label}
          </span>
        )}
      </h3>
      <LoadStatus loader={loader} what="月の締め" />
      {notice && (
        <p className="status ok" role="status" data-testid="books-close-notice">
          {notice}
        </p>
      )}
      {v && t && (
        <>
          {t.first && (
            <p className="books-close-note">
              {`はじめての締めです。帳簿の始まりの月（${t.label}）から 1 か月ずつ順に締めます。それより前の日付のものも一緒に締まります。何か月かをまとめて締めるときは、「設定 › 期首と締め」で締めの日を入力してください（そのあとは、ここで 1 か月ずつ締めます）。`}
            </p>
          )}
          <ul className="books-close-list" data-testid="books-close-list">
            {t.checks.map((c) => (
              <CheckRow key={c.key} c={c} sections={sections} onSection={onSection} />
            ))}
          </ul>
          <p className="books-close-note">「残りあり」の項目がある間は締められません。「対象外」（使っていない機能）と「手で確認」（アプリではまだ確かめられないもの・弥生への未反映・明細との残高の差）は締めを止めません。「手で確認」は手で確かめてから締めてください。締めの日の変更の記録に、手で確認の項目として残ります。</p>
          <div className="books-close-act">
            {!t.ended ? (
              <p className="books-close-wait" data-testid="books-close-wait">{`${t.shortLabel}が終わってから締められます（${t.closableFrom} から）。`}</p>
            ) : left > 0 ? (
              <p className="books-close-wait" data-testid="books-close-wait">{`「残りあり」の ${left} 項目が済むと、${t.shortLabel}を締められます。`}</p>
            ) : null}
            {me.canEdit && v.canEdit ? (
              <div className="actions">
                <button type="button" onClick={close} disabled={!t.ready || busy} data-testid="books-close-submit">
                  {busy && !reopening ? '処理中…' : `${t.shortLabel}を締める`}
                </button>
              </div>
            ) : (
              <p className="hint">締めるのは「会計の確定」の権限がある人です。</p>
            )}
            <p className="books-close-note">{`締めると、${t.to} までの日付か発生日を持つ取引・未収・未払と期首は、作成・修正・取り消しができなくなります。締めは解除できます（理由が要ります）。`}</p>
          </div>
          {error && (
            <div className="status error" role="alert" data-testid="books-close-error">
              {error.message}
              {error.conflict && (
                <button type="button" className="secondary" onClick={reload}>
                  再読み込み
                </button>
              )}
            </div>
          )}

          {(v.last || v.closedMonths.length > 0 || v.closedThrough) && (
            <div className="books-close-done" data-testid="books-close-done">
              <h4>締めた月</h4>
              {v.last ? (
                <p data-testid="books-close-last">
                  <strong>{`${v.last.label}まで締めています。`}</strong>
                  {v.last.closedAt && v.last.closedByName && <span className="books-close-who">{`（${fmtDate(v.last.closedAt)}・${v.last.closedByName}）`}</span>}
                </p>
              ) : (
                v.closedThrough && <p data-testid="books-close-last">{`締めの日は ${v.closedThrough} です（月の途中）。変更は「設定 › 期首と締め」でします。`}</p>
              )}
              {v.closedMonths.length > 0 && (
                <div className="books-close-sheet-pick">
                  <label className="books-inline-field">
                    役員会に出す 1 枚
                    <select value={shownMonth} onChange={(e) => setPicked(e.target.value)} data-testid="books-close-sheet-month">
                      {v.closedMonths.map((m) => (
                        <option key={m.month} value={m.month}>
                          {m.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button type="button" className="secondary" onClick={() => setSheet(shownMonth)} disabled={!shownMonth} data-testid="books-close-sheet-open">
                    報告を開く
                  </button>
                  {me.canEdit && v.canEdit && v.last && !reopening && (
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => {
                        setNotice(null);
                        setError(null);
                        setReopening(true);
                      }}
                      data-testid="books-close-reopen"
                    >
                      {`${v.last.shortLabel}の締めを解除`}
                    </button>
                  )}
                </div>
              )}
              {reopening && v.last && (
                <form
                  className="pay-form books-close-reopen"
                  onSubmit={(e) => {
                    e.preventDefault();
                    reopen();
                  }}
                  data-testid="books-close-reopen-form"
                >
                  <label>
                    解除する理由（必須）
                    <input type="text" autoComplete="off" value={reason} maxLength={150} onChange={(e) => setReason(e.target.value)} placeholder="例：11月の領収書の入れ忘れを登録するため" data-testid="books-close-reopen-reason" />
                    <span className="hint">{`解除すると、締めの日は ${v.last.label}を締める前に戻ります。修正したら、もう一度ここで締めます。`}</span>
                  </label>
                  <div className="actions">
                    <button type="submit" disabled={busy} data-testid="books-close-reopen-submit">
                      {busy ? '処理中…' : `${v.last.shortLabel}の締めを解除`}
                    </button>
                    <button
                      type="button"
                      className="secondary"
                      disabled={busy}
                      onClick={() => {
                        setReopening(false);
                        setError(null);
                      }}
                    >
                      キャンセル
                    </button>
                  </div>
                </form>
              )}
            </div>
          )}
          {sheet && <MonthCloseSheetView key={sheet} month={sheet} onClose={() => setSheet(null)} />}
        </>
      )}
    </section>
  );
}
