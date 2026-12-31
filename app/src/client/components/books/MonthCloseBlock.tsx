import { useCallback, useRef, useState, type MouseEvent } from 'react';
import type { BooksMe } from '../../../shared/books';
import { CLOSE_STATE_LABELS, monthLabel, monthOf, monthRange, type CloseCheck, type CloseCheckState, type MonthCloseView } from '../../../shared/books-month-close';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { ImpactNote } from '../ImpactNote';
import { LoadStatus } from '../LoadStatus';
import type { BooksSection, BooksSectionDef } from './BooksView';
import { failureOf, type Failure } from './common';
import { MonthCloseSheetView } from './MonthCloseSheet';
import './month-close.css';

// 月の締め (第 3 弾 R8, 担当 D, 2026-12-12; 見直し_v1.md §5.3 (e)), on the 月次締め screen. Shown while the switch
// 'month-close' is on, after the switch to the single-entry book. The close with its checks (counted by the server: GET
// /api/books/ledger/month-close?month=), the button that closes it (会計の確定; only when the month is over), the last
// close with its 解除, and the sheet for the 役員会 of any month of the book.
// What is left does not stop the close (2026-12-31): the screen says what is left and what cannot be done after the
// close, and the close's record keeps it.
// K3 (2026-12-20): up to which month is chosen here (the months up to it close at once; the first close offers the month
// before today's), a line says why the screen starts at that month, and after a close a button opens the 1 枚.
// 記帳テストの再試験 (2026-12-20): 「1月〜11月を一度に締めるのは頼まれた 11 月分より広い」: by the choice of the month, a line
// says that the close goes in order from its first month up to the one chosen (one month in between cannot be closed).
// 月次の報告 (`report`, 2026-12-28, 練習場の試し): the 1 枚 of the latest month closed is open first, the checks of the next
// close under it (they came first, and the report was behind a button at the foot of them).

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

/** Why the months before the one chosen close with it: the close goes in order, from its first month. */
function orderLine(v: MonthCloseView): string {
  const first = monthLabel(v.target.firstMonth);
  const from = v.closedThrough === null ? `帳簿の始まりの月（${first}）` : `まだ締めていない最初の月（${first}）`;
  return `締めは${from}から順に、選んだ月までをまとめて締めます（途中の 1 か月だけは締められません）。`;
}

/** Why the close starts at its first month: nothing closed yet, the last close, or a 締めの日 set by hand. */
function whyLine(v: MonthCloseView): string {
  const t = v.target;
  const pick = v.choices.length > 1 ? 'どの月まで締めるかは、下で選べます。' : '';
  const first = monthLabel(t.firstMonth);
  if (v.closedThrough === null) return `まだ一度も締めていないので、帳簿の始まりの月（${first}）から出しています。${pick ? `${pick}はじめは前の月を選んでいます。` : ''}`;
  const through = v.closedThrough;
  if (monthRange(monthOf(through)).to === through) return `${monthLabel(monthOf(through))}まで締めてあるので、次の${first}から出しています。${pick}`;
  return `締めの日が ${through}（「会計設定 › 期首残高と締め」で入力した日）なので、その続きの${first}から出しています。${pick}`;
}

export function MonthCloseBlock({
  me,
  sections,
  onSection,
  onChanged,
  report = false,
}: {
  me: BooksMe;
  sections: readonly BooksSectionDef[];
  onSection: (s: BooksSection) => void;
  onChanged: () => void;
  /** 月次の報告: the sheet first, without 締める・解除. */
  report?: boolean;
}) {
  const [refresh, setRefresh] = useState(0);
  // The month the person chose to close up to (null: the one the server offers).
  const [asked, setAsked] = useState<string | null>(null);
  const [data, setData] = useState<MonthCloseView | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<MonthCloseView>('GET', `/api/books/ledger/month-close${asked ? `?month=${encodeURIComponent(asked)}` : ''}`, undefined, signal);
    },
    [refresh, asked],
  );
  const loader = useLoader(load);
  const v = data ?? loader.data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // After a close: the month whose 1 枚 the notice's button opens.
  const [closedNow, setClosedNow] = useState<string | null>(null);
  const [reopening, setReopening] = useState(false);
  const [reason, setReason] = useState('');
  const [picked, setPicked] = useState<string | null>(null);
  const [sheet, setSheet] = useState<string | null>(null);

  const reload = () => {
    setData(null);
    setError(null);
    setRefresh((n) => n + 1);
  };

  const choose = (m: string) => {
    setNotice(null);
    setClosedNow(null);
    setError(null);
    setData(null);
    setAsked(m);
  };

  const send = async (path: string, body: unknown, done: (next: MonthCloseView) => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setClosedNow(null);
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
      setNotice(`${t.rangeLabel}を締めました。`);
      setClosedNow(t.month);
      setPicked(t.month);
      // The next close starts from the month the server offers.
      setAsked(null);
    });
  };

  const reopen = () => {
    if (!v?.last) return;
    const last = v.last;
    void send('/api/books/ledger/month-close/reopen', { month: last.month, expected: v.closedThrough, reason }, () => {
      setNotice(`${last.rangeLabel}の締めを解除しました。`);
      setReopening(false);
      setReason('');
      if (sheet !== null && sheet <= last.month) setSheet(null);
      setPicked(null);
      // The close is shown again from the month the server offers.
      setAsked(null);
    });
  };

  const openSheet = (m: string) => {
    setPicked(m);
    setSheet(m);
  };

  const t = v?.target;
  const left = t ? t.checks.filter((c) => c.state === 'open').length : 0;
  // The latest month closed; before the first close, the month about to be closed.
  const offered = v ? (v.sheetMonths.find((m) => m.closed) ?? v.sheetMonths.find((m) => m.month === v.target.month) ?? v.sheetMonths[0]) : undefined;
  const shownMonth = picked ?? offered?.month ?? '';
  // A close or a 解除 changes what the sheet says of itself: it is read again.
  const sheetKey = (m: string) => `${m}:${v?.closedThrough ?? ''}`;
  const loadingOther = !data && !loader.dataIsCurrent;
  const headRef = useRef<HTMLHeadingElement>(null);
  const lastLine = v?.last ? (
    <p data-testid="books-close-last">
      <strong>{`${v.last.label}まで締めています。`}</strong>
      {v.last.closedAt && v.last.closedByName && <span className="books-close-who">{`（${fmtDate(v.last.closedAt)}・${v.last.closedByName}）`}</span>}
    </p>
  ) : (
    v?.closedThrough && <p data-testid="books-close-last">{`締めの日は ${v.closedThrough} です（月の途中）。変更は「会計設定 › 期首残高と締め」でします。`}</p>
  );
  const sheetMonth = v && v.sheetMonths.length > 0 && (
    <label className="books-inline-field">
      役員会に出す 1 枚
      <select value={shownMonth} onChange={(e) => setPicked(e.target.value)} data-testid="books-close-sheet-month">
        {v.sheetMonths.map((m) => (
          <option key={m.month} value={m.month}>
            {m.closed ? m.label : `${m.label}（締める前）`}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section className={`books-todo-block books-close${report ? ' is-report' : ''}`} aria-labelledby="todo-close" data-testid="books-close">
      {report && v && t && (
        <div className="books-close-done" data-testid="books-close-report">
          {lastLine}
          {v.sheetMonths.length === 0 ? (
            <p>帳簿にまだ取引が無いので、報告はありません。</p>
          ) : (
            !v.sheetMonths.some((m) => m.closed) && <p>締めた月はまだありません。下の 1 枚は、締める前の途中の数字です。</p>
          )}
          {sheetMonth && (
            <div className="books-close-sheet-pick">
              {sheetMonth}
              <p className="books-close-next">
                <span>{`次に締めるのは${t.rangeLabel}です（${left > 0 ? `残りあり ${left} 項目` : '残りの項目なし'}）。`}</span>
                <button
                  type="button"
                  className="link-button"
                  onClick={() => {
                    headRef.current?.scrollIntoView?.({ block: 'start' });
                    headRef.current?.focus({ preventScroll: true });
                  }}
                  data-testid="books-close-to-progress"
                >
                  締めの進み具合を見る
                </button>
              </p>
            </div>
          )}
          {shownMonth && <MonthCloseSheetView key={sheetKey(shownMonth)} month={shownMonth} />}
        </div>
      )}
      <h3 id="todo-close" ref={headRef} tabIndex={-1}>
        {report ? '締めの進み具合' : '締める月'}
        {t && (
          <span className="books-close-month" data-testid="books-close-month">
            {t.rangeLabel}
          </span>
        )}
      </h3>
      {v && (
        <p className="books-close-why" data-testid="books-close-why">
          {whyLine(v)}
        </p>
      )}
      <LoadStatus loader={loader} what="月の締め" />
      {notice && (
        <div className="status ok books-close-notice" role="status" data-testid="books-close-notice">
          <span>{notice}</span>
          {closedNow && (
            <button type="button" className="secondary" onClick={() => openSheet(closedNow)} data-testid="books-close-sheet-open-after">
              {`役員会に出す 1 枚（${monthLabel(closedNow)}）を開く`}
            </button>
          )}
        </div>
      )}
      {v && t && (
        <>
          {v.choices.length > 1 && (
            <div className="books-close-pick">
              <label className="books-inline-field">
                どの月まで締めるか
                <select value={t.month} onChange={(e) => choose(e.target.value)} disabled={busy || loadingOther} data-testid="books-close-pick">
                  {v.choices.map((c) => (
                    <option key={c.month} value={c.month}>
                      {`${c.label}まで`}
                    </option>
                  ))}
                </select>
              </label>
              <span className="books-close-order" data-testid="books-close-order">
                {orderLine(v)}
              </span>
              <span className="books-close-note">{`選んだ月の末日（${t.to}）までを一度に締めます。下の項目は、その日までの日付で残っているものを全部数えています。`}</span>
            </div>
          )}
          <ul className="books-close-list" data-testid="books-close-list">
            {t.checks.map((c) => (
              <CheckRow key={c.key} c={c} sections={sections} onSection={onSection} />
            ))}
          </ul>
          <p className="books-close-note">「残りあり」の項目があっても締められます。「手で確認」は、アプリではまだ確かめられないもの・弥生への未反映・明細との残高の差です。どちらも、締めたときに何が残っていたかを締めの日の変更の記録に残します。</p>
          <div className="books-close-act">
            {!t.ended ? (
              <p className="books-close-wait" data-testid="books-close-wait">{`${t.shortLabel}が終わってから締められます（${t.closableFrom} から）。`}</p>
            ) : left > 0 ? (
              <p className="books-close-wait" data-testid="books-close-left">{`「残りあり」が ${left} 項目あります。残ったまま締めることもできます。`}</p>
            ) : null}
            {me.canEdit && v.canEdit ? (
              <div className="actions">
                <button type="button" onClick={close} disabled={!t.ended || busy || loadingOther} data-testid="books-close-submit">
                  {busy && !reopening ? '処理中…' : `${t.rangeShortLabel}を締める`}
                </button>
              </div>
            ) : (
              <p className="hint">締めるのは「会計の確定」の権限がある人です。</p>
            )}
            <p className="books-close-note">{`締めると、${t.to} までの日付か発生日を持つ取引・未収・未払と期首は、作成・修正・取り消しができなくなります。その日までの明細の行の登録と、その日までに払った立替の承認もできなくなります。必要になったら、締めを解除できます。`}</p>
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

          {!report && (v.sheetMonths.length > 0 || v.closedThrough) && (
            <div className="books-close-done" data-testid="books-close-done">
              <h4>{v.closedThrough ? '締めた月' : '月の報告'}</h4>
              {lastLine}
              {sheetMonth && (
                <div className="books-close-sheet-pick">
                  {sheetMonth}
                  <button type="button" className="secondary" onClick={() => setSheet(shownMonth)} disabled={!shownMonth} data-testid="books-close-sheet-open">
                    報告を開く
                  </button>
                  {me.canEdit && v.canEdit && v.last && !reopening && (
                    <button
                      type="button"
                      className="secondary major"
                      onClick={() => {
                        setNotice(null);
                        setClosedNow(null);
                        setError(null);
                        setReopening(true);
                      }}
                      data-testid="books-close-reopen"
                    >
                      {`${v.last.rangeShortLabel}の締めを解除`}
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
                  <ImpactNote
                    affects={`${v.last.rangeLabel}の取引・未収・未払と期首（「会計の確定」の権限がある人が、作成・修正・取り消しできるようになります）`}
                    undo="修正したあとで、もう一度ここで締めます。"
                  />
                  <label>
                    解除する理由（任意）
                    <input type="text" autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="例：11月の領収書の入れ忘れを登録するため" data-testid="books-close-reopen-reason" />
                    <span className="hint" data-testid="books-close-reopen-hint">
                      {`${v.last.reopensTo === null ? '解除すると、締めていない状態に戻ります' : `解除すると、締めの日は ${v.last.reopensTo} に戻ります`}${v.last.rangeLabel !== v.last.label ? `（${v.last.rangeLabel}をまとめて締めたので、まとめて外れます）` : ''}。`}
                    </span>
                  </label>
                  <div className="actions">
                    <button type="submit" disabled={busy} data-testid="books-close-reopen-submit">
                      {busy ? '処理中…' : `${v.last.rangeShortLabel}の締めを解除`}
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
          {sheet && <MonthCloseSheetView key={sheetKey(sheet)} month={sheet} onClose={() => setSheet(null)} />}
        </>
      )}
    </section>
  );
}
