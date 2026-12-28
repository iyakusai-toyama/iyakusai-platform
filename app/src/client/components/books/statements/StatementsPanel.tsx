import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { yen, type AccountView, type BooksMe } from '../../../../shared/books';
import { monthLabel } from '../../../../shared/books-month-close';
import {
  STATEMENT_CANDIDATE_LIMITS,
  STATEMENT_CANDIDATE_SOURCE_LABELS,
  STATEMENT_LINE_STATE_LABELS,
  type StatementAccountView,
  type StatementCandidatesResponse,
  type StatementImportView,
  type StatementLinesResponse,
  type StatementLineState,
  type StatementLineView,
  type StatementReconcileResponse,
} from '../../../../shared/books-statements';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import {
  bulkMatchItems,
  bulkMatchOf,
  candidateText,
  excludeLines,
  inJapan,
  lineWords,
  linesNotInBooks,
  matchBulk,
  nextOpenLine,
  register,
  registeredText,
  registerText,
  rowAction,
  rowNeedsConfirm,
  runRowAction,
} from './statementActions';
import { countsByState, inLinesView, lastImportOf, monthsOfLines, type LinesView } from './linesView';
import { StatementLinePane, type PaneOutcome } from './StatementLinePane';
import { StatementsImport } from './StatementsImport';
import { notInBooksWords, txsWaiting } from './reconcileWords';
import { reconcileDayText, StatementsReconcile } from './StatementsReconcile';
import './statements.css';

// 口座 › a bank account's statement (A-3, 2026-12-12, 見直し_v1 §5.3 (a)・docs/ui-guidelines.md §11): the lines by
// state (未処理・登録済み・対象外・すべて, with counts), one row a line — 日付・摘要・入金・出金・明細の残高 and, while
// 未処理, its strongest candidate with its tag (照合・証憑・前例・ルール) and one button (照合 when a candidate ties it
// in one press, 登録 when the 前例 or a rule gives the 科目, else 開く), and 対象外. Checked rows are registered or set
// aside together. A row opens at the right: the line, every candidate and 帳簿's entry form (StatementLinePane). After
// a line is dealt with, the next 未処理 one opens. On a phone the list is read only (the lines are dealt with on a PC).
// Above the lines, 残高照合 (A-4a, StatementsReconcile): a day of it shows that day's lines only, with the balances and
// a link to the book's 出納帳 of the day.
// Above the 未処理 lines (2026-12-13, 委員長「ユーザーが何をするのかぱっと見でわかりづらい」): what each of the row's
// buttons does (StatementsLegend), and, folded, what the candidates' tags mean. The words stay as decided (照合・登録・対象外,
// 見直し_v1 §10); what they do is said beside them.
// 記帳テストの指摘 (2026-12-20):
// - N2: 残高照合 says the difference by its cause (the lines the books lack) and shows only those lines on a press.
// - N3: a line dealt with stays in its place for a moment with what was done (a 照合 from the row looked like the row
//   just vanishing), and the next line opened is the next 未処理 one after it, else the one before it (never the top).
// - H2: while a line is open at the right, the list keeps 日付・摘要・金額・状態 only (it ran off the side), and the
//   open line has a 閉じる of its own (the list's checks and buttons come back with the whole list).
// 記帳テストの再試験 (2026-12-20, A の 1 位の声): 「表示する行」 narrows the list to one month or to the lines the last import
// added (right after an import, to that import: AI の判断); the tabs then count inside it, a line says so with the whole
// account's counts, and 絞り込みを解除 shows every month again. 残高照合's day and ［その n 行だけを表示］ are narrowings
// of their own: choosing one lifts the view, and choosing a view lifts them.

type Tab = StatementLineState | 'all';

/** The lines of a state in words: 未処理の行, 帳簿に入れない行 (the state's name is a verb phrase, not a noun to put の after). */
const linesOfState = (state: StatementLineState) => (state === 'excluded' ? `${STATEMENT_LINE_STATE_LABELS[state]}行` : `${STATEMENT_LINE_STATE_LABELS[state]}の行`);
type Pane = { kind: 'none' } | { kind: 'line'; id: string } | { kind: 'import' };

export function StatementsPanel({
  account,
  accounts,
  imports,
  me,
  closedThrough,
  onChanged,
  onCashbook,
  onTx,
  askParts = 0,
  cashAccountId = null,
}: {
  account: StatementAccountView;
  accounts: AccountView[];
  imports: StatementImportView[];
  me: BooksMe;
  closedThrough: string | null;
  /** The one cash account in use: the other side of a move registered from a line (StatementLinePane). */
  cashAccountId?: string | null;
  /** After a write: the cards, the counts and the summary are read again. */
  onChanged: () => void;
  /** Opens レポート › 出納帳 of this account at a day (残高照合). */
  onCashbook?: (day: string) => void;
  /** Opens a transaction in 帳簿 (残高照合's 明細と結び付いていない帳簿の取引). */
  onTx?: (txId: string) => void;
  /** Grows with each press on the parts of the difference on the bar above (StatementsReconcile's `ask`). */
  askParts?: number;
}) {
  const [tab, setTab] = useState<Tab>('open');
  const [pane, setPane] = useState<Pane>({ kind: 'none' });
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState<{ text: string; error: string | null } | null>(null);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  /** A day chosen in 残高照合: only its lines are shown. */
  const [day, setDay] = useState<string | null>(null);
  /** N2: only the 未処理 lines the books lack (the cause of 残高照合's difference). */
  const [onlyMissing, setOnlyMissing] = useState(false);
  /** N3: the line just dealt with, kept in its place with what was done until the next action. */
  const [lastDone, setLastDone] = useState<{ lineId: string; text: string } | null>(null);
  /** 表示する行: every month, the last import's lines, or one month. */
  const [view, setView] = useState<LinesView>('all');
  /** The import just made on this screen (its lines are the last import's before the overview is read again). */
  const [justImported, setJustImported] = useState<string | null>(null);
  const fileboxOn = (me.features as Record<string, boolean> | undefined)?.filebox === true;
  const detailRef = useRef<HTMLDivElement>(null);
  /** After an import, the head of the statement (its notice, the tabs and 表示する行) is brought back into view: the page stayed where the import's pane ended. */
  const headRef = useRef<HTMLElement>(null);
  const [toHead, setToHead] = useState(0);
  useEffect(() => {
    const el = headRef.current;
    if (toHead > 0 && el && el.getBoundingClientRect().top < 0) el.scrollIntoView?.({ block: 'start' });
  }, [toHead]);

  const load = useCallback(
    async (signal: AbortSignal) => {
      void refresh;
      const id = encodeURIComponent(account.accountId);
      const [lines, cands, reconcile] = await Promise.all([
        api<StatementLinesResponse>('GET', `/api/books/ledger/statements/lines?accountId=${id}&state=all`, undefined, signal),
        api<StatementCandidatesResponse>('GET', `/api/books/ledger/statements/candidates?accountId=${id}`, undefined, signal),
        api<StatementReconcileResponse>('GET', `/api/books/ledger/statements/reconcile?accountId=${id}`, undefined, signal),
      ]);
      return { lines, cands, reconcile };
    },
    [account.accountId, refresh],
  );
  const loader = useLoader(load);
  const data = loader.data;
  /**
   * What was read before the line just registered, while it is read again: the next line waits for its own candidates
   * (its 前例 is very often the line just registered, 2026-12-28), a moment, and opens with the old ones if that fails.
   */
  const [stale, setStale] = useState<typeof data>(null);
  const rereading = stale !== null && stale === data && loader.loading;
  const byLine = useMemo(() => new Map((data?.cands.lines ?? []).map((c) => [c.lineId, c])), [data]);
  const lines = useMemo(() => data?.lines.lines ?? [], [data]);
  const waiting = useMemo(() => txsWaiting(byLine), [byLine]);
  const isClosed = (l: StatementLineView) => closedThrough !== null && l.date <= closedThrough;
  // N2: the 未処理 lines up to 残高照合's last day whose money the books lack.
  const missing = useMemo(() => {
    const last = data?.reconcile.last;
    if (!last) return null;
    const m = linesNotInBooks(lines, byLine, { after: data.reconcile.bookStart, upTo: last.date });
    return { ...m, ids: new Set(m.lines.map((l) => l.id)), count: m.lines.length };
  }, [data, lines, byLine]);
  // 表示する行: a month no line is in any more, or the last import gone, shows every month.
  const months = useMemo(() => monthsOfLines(lines), [lines]);
  const lastImport = useMemo(() => lastImportOf(imports, account.accountId, lines, justImported), [imports, account.accountId, lines, justImported]);
  const shownView: LinesView = view === 'last' ? (lastImport ? 'last' : 'all') : view !== 'all' && !months.some((m) => m.month === view) ? 'all' : view;
  const narrowed = shownView !== 'all';
  const inView = (l: StatementLineView) => inLinesView(shownView, l, lastImport);
  const viewWords = shownView === 'last' ? '最後に取り込んだ分' : narrowed ? monthLabel(shownView) : '';
  const filterOf = (l: StatementLineView) => (onlyMissing ? (missing?.ids.has(l.id) ?? false) : (tab === 'all' || l.state === tab) && (day === null || l.date === day) && inView(l));
  // The line just dealt with stays where it was (N3), with what was done, while its new state is not the tab's.
  const shown = lines.filter((l) => filterOf(l) || l.id === lastDone?.lineId);
  const counts = data?.lines.counts ?? { open: 0, booked: 0, excluded: 0 };
  // The tabs count inside the view while it narrows the list (the lines the list has: the newest STATEMENT_LIMITS.shown).
  const tabCounts = narrowed ? countsByState(lines.filter(inView)) : counts;
  const opened = pane.kind === 'line' ? (lines.find((l) => l.id === pane.id) ?? null) : null;
  const titleOf = (id: string | null) => accounts.find((a) => a.id === id)?.title ?? '';
  const compact = pane.kind !== 'none';

  // Another account starts again at its 未処理 lines: 口座 keys the panel by the account.
  // A line opened from the list: its pane comes into view (on a phone it replaces the list). When its top is above what is
  // seen — the next line opened by registering one, from the foot of its form — it is brought to its top (2026-12-28: the
  // screen stayed at the foot, where neither the line nor its 区分 is seen, and the next one was nearly registered as it was).
  useEffect(() => {
    const el = detailRef.current;
    if (pane.kind === 'none' || !el) return;
    const tabs = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--tabs-h')) || 0;
    el.scrollIntoView?.({ block: el.getBoundingClientRect().top < tabs ? 'start' : 'nearest' });
  }, [pane, rereading]);

  const reload = () => {
    setRefresh((n) => n + 1);
    setChecked(new Set());
    onChanged();
  };
  /**
   * A line dealt with: said at the top and in its row (N3). From the open line (`o.next`) the next 未処理 line in the
   * order shown opens: after this one, else the nearest before it. From the row's own button the list stays as it is.
   */
  const done = (o: PaneOutcome, fromId: string | null, kept = o.next) => {
    setNotice({ text: o.text, error: o.error ?? null });
    setLastDone(fromId && kept && o.text ? { lineId: fromId, text: o.text } : null);
    if (o.next && fromId) {
      const next = nextOpenLine(shown, fromId, (l) => l.state === 'open' && !l.conflict && !isClosed(l) && l.id !== fromId);
      setPane(next ? { kind: 'line', id: next.id } : { kind: 'none' });
      setStale(data);
    }
    reload();
  };
  const conflict = (message: string) => {
    setNotice({ text: '', error: `${message}（最新の内容を読み込みました）` });
    setLastDone(null);
    reload();
  };
  const rowRun = async (l: StatementLineView, fn: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    try {
      done({ text: await fn(), next: false }, l.id, true);
    } catch (err) {
      const f = failureOf(err);
      if (f.conflict) conflict(f.message);
      else setNotice({ text: '', error: f.message });
    } finally {
      setBusy(false);
    }
  };

  const checkedLines = shown.filter((l) => checked.has(l.id));
  const bulkRegister = async () => {
    if (busy || checkedLines.length === 0) return;
    // Only lines whose own button is 登録 (the 科目 known, no 照合 ahead of it): one other stops them all, nothing sent.
    const ready = checkedLines.map((l) => ({ line: l, action: !l.conflict && !isClosed(l) ? rowAction(byLine.get(l.id)) : null }));
    const matches = ready.filter((r) => r.action && r.action.kind !== 'register').length;
    const unknown = ready.filter((r) => !r.action).length;
    if (matches + unknown > 0) {
      const why = [matches > 0 ? `${matches} 件は結び付ける帳簿の記録の候補がある行です（行の「結び付ける」で結び付けてください）` : '', unknown > 0 ? `${unknown} 件は科目が決まっていない行です（開いて登録してください）` : ''].filter(Boolean).join('。');
      setNotice({ text: '', error: `まとめて登録できるのは、行のボタンが「登録」の行だけです。選んだ行のうち ${why}。何も登録していません。` });
      return;
    }
    setBusy(true);
    try {
      const r = await register(ready.flatMap(({ line, action }) => (action?.kind === 'register' ? [{ line, draft: action.c.draft, filebox: action.filebox }] : [])));
      setNotice({ text: registeredText(r), error: null });
      setLastDone(null);
      reload();
    } catch (err) {
      const f = failureOf(err);
      if (f.conflict) conflict(f.message);
      else setNotice({ text: '', error: f.message });
    } finally {
      setBusy(false);
    }
  };
  /**
   * まとめて照合 (A-2b): the checked rows whose only 照合 is one transaction of the same day and amount are tied at once;
   * the other checked rows are left as they are, and said so.
   */
  const bulkMatch = async () => {
    if (busy || checkedLines.length === 0) return;
    const items = bulkMatchItems(checkedLines, (l) => (!l.conflict && !isClosed(l) ? bulkMatchOf(byLine.get(l.id)) : null));
    // One request takes STATEMENT_CANDIDATE_LIMITS.matchBulk lines; the rest stay checked for the next press.
    const sent = items.slice(0, STATEMENT_CANDIDATE_LIMITS.matchBulk);
    const later = items.length - sent.length;
    const left = checkedLines.length - items.length;
    if (items.length === 0) {
      setNotice({ text: '', error: '選んだ行に、まとめて結び付けられる行がありません（結び付ける候補が帳簿の取引 1 つだけで、日付と金額がその取引と同じ行だけを、まとめて結び付けます）。' });
      return;
    }
    setBusy(true);
    try {
      const r = await matchBulk(sent);
      setNotice({ text: `${r.matched} 件を帳簿の取引と結び付けました。${later > 0 ? `まだ ${later} 件あります。もう一度選んで押してください。` : ''}${left > 0 ? `残りの ${left} 件は、結び付ける候補が日付と金額の同じ帳簿の取引 1 つだけ、という行ではない（または同じ取引をほかの行と取り合う）ので、そのままです（1 行ずつ確かめてください）。` : ''}`, error: null });
      setLastDone(null);
      reload();
    } catch (err) {
      const f = failureOf(err);
      if (f.conflict) conflict(f.message);
      else setNotice({ text: '', error: f.message });
    } finally {
      setBusy(false);
    }
  };
  const bulkExclude = async () => {
    if (busy || checkedLines.length === 0) return;
    setBusy(true);
    try {
      const r = await excludeLines(checkedLines, '');
      setNotice({ text: `${r.excluded} 件を帳簿に入れない行にしました。「帳簿に入れない」のタブから未処理に戻せます。`, error: null });
      setLastDone(null);
      reload();
    } catch (err) {
      const f = failureOf(err);
      if (f.conflict) conflict(f.message);
      else setNotice({ text: '', error: f.message });
    } finally {
      setBusy(false);
    }
  };

  const checkable = me.canEdit && (tab === 'open' || onlyMissing) && !compact;
  const checkableShown = shown.filter((l) => l.id !== lastDone?.lineId || l.state === 'open');
  const allChecked = checkable && checkableShown.length > 0 && checkableShown.every((l) => checked.has(l.id));
  const toggle = (id: string) => setChecked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));
  const closePane = () => setPane({ kind: 'none' });
  const showAll = () => {
    setOnlyMissing(false);
    setLastDone(null);
  };
  /** 表示する行 chosen: 残高照合's day and its lines the books lack give way to it. */
  const chooseView = (v: LinesView) => {
    setView(v);
    setDay(null);
    setOnlyMissing(false);
    setLastDone(null);
    setChecked(new Set());
    if (pane.kind === 'line') setPane({ kind: 'none' });
  };
  const lastImportWords = lastImport ? `最後に取り込んだ分（${lastImport.at ? `${inJapan(lastImport.at).slice(5).replace('-', '/')}・` : ''}${lastImport.lines} 行）` : '';
  // The columns of a row (H2): the whole list, or 日付・摘要・金額・状態 while a line is open at the right.
  const actionCol = me.canEdit && !compact;
  const amountWords = (l: StatementLineView) => `${l.direction === 'in' ? '入金' : '出金'} ${yen(l.amountYen)}`;

  return (
    <section className="stmt" aria-labelledby="stmt-head" data-testid="stmt" ref={headRef}>
      {/* The account is named by the bar above (H1, 2026-12-19): the heading is for screen readers, the import sits by the tabs. */}
      <h3 id="stmt-head" className="sr-only">{`${account.name}の明細`}</h3>
      {notice?.error && (
        <p className="status error" role="alert" data-testid="stmt-error">
          {notice.error}
        </p>
      )}
      {notice?.text && (
        <p className="status ok" role="status" data-testid="stmt-notice">
          {notice.text}
        </p>
      )}

      {data && (
        <StatementsReconcile
          data={data.reconcile}
          day={day}
          onDay={(d) => {
            setDay(d);
            setView('all');
            setTab('all');
            setOnlyMissing(false);
            setLastDone(null);
            setChecked(new Set());
            if (pane.kind === 'line') setPane({ kind: 'none' });
          }}
          notInBooks={missing}
          waiting={waiting}
          onTx={onTx}
          ask={askParts}
          showingNotInBooks={onlyMissing}
          onShowNotInBooks={() => {
            if (onlyMissing) {
              showAll();
              return;
            }
            setOnlyMissing(true);
            setView('all');
            setTab('open');
            setDay(null);
            setLastDone(null);
            setChecked(new Set());
          }}
        />
      )}

      <div className="stmt-tabs-row">
        <div className="books-v2-utabs" role="tablist" aria-label="明細の状態">
          {(['open', 'booked', 'excluded', 'all'] as const).map((t) => (
            <button
              key={t}
              type="button"
              role="tab"
              className="books-v2-utab"
              aria-selected={tab === t && !onlyMissing}
              aria-pressed={tab === t && !onlyMissing}
              onClick={() => {
                setTab(t);
                setOnlyMissing(false);
                setLastDone(null);
                setChecked(new Set());
                if (pane.kind === 'line') setPane({ kind: 'none' });
              }}
              data-testid={`stmt-tab-${t}`}
            >
              {t === 'all' ? 'すべて' : STATEMENT_LINE_STATE_LABELS[t]}{' '}
              <span className="books-v2-utab-count">{data ? (t === 'all' ? tabCounts.open + tabCounts.booked + tabCounts.excluded : tabCounts[t]) : '…'}</span>
            </button>
          ))}
        </div>
        {data && lines.length > 0 && (
          <div className="stmt-filter" role="group" aria-label="表示する明細の行">
            <label className="books-inline-field">
              表示する行
              <select value={shownView} onChange={(e) => chooseView(e.target.value)} data-testid="stmt-filter">
                <option value="all">すべての月</option>
                {lastImport && <option value="last">{lastImportWords}</option>}
                <optgroup label="月">
                  {months.map((m) => (
                    <option key={m.month} value={m.month}>
                      {`${monthLabel(m.month)}${m.open > 0 ? `（未処理 ${m.open}）` : ''}`}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
          </div>
        )}
        {me.canEdit && (
          <button type="button" className="stmt-pc-only" onClick={() => setPane({ kind: 'import' })} data-testid="stmt-import-open">
            ＋ 明細を取り込む
          </button>
        )}
      </div>
      {narrowed && (
        <div className="stmt-filter-note">
          <p className="hint" data-testid="stmt-filter-note">
            {`${viewWords}の行だけを表示しています。タブの件数も、この中の件数です（口座全体では 未処理 ${counts.open}・登録済み ${counts.booked}・帳簿に入れない ${counts.excluded}）。銀行と帳簿の残高の比較は、口座全体で行っています。`}
          </p>
          <button type="button" className="secondary" onClick={() => chooseView('all')} data-testid="stmt-filter-clear">
            絞り込みを解除
          </button>
        </div>
      )}
      <LoadStatus loader={loader} what="明細" />

      <div className={`pay-body ledger-tx-tabled ${pane.kind !== 'none' ? 'has-detail ledger-tx-forming' : ''}`}>
        <div className="pay-list">
          {onlyMissing && missing && (
            <div className="stmt-day" role="group" aria-label="帳簿に入っていない明細の行" data-testid="stmt-missing">
              <p>
                <strong>{`帳簿に入っていない明細の行（${missing.count} 行）`}</strong>
                <span>{missing.count > 0 ? `：${notInBooksWords(missing)}。銀行と帳簿の残高の差の原因です。帳簿の記録と結び付けるか登録するか、帳簿に入れないお金なら「帳簿に入れない」にします。` : '：もうありません。'}</span>
              </p>
              <div className="actions">
                <button type="button" className="secondary" onClick={showAll} data-testid="stmt-missing-clear">
                  すべての行を表示
                </button>
              </div>
            </div>
          )}
          {day && (
            <div className="stmt-day" role="group" aria-label="銀行と帳簿の残高の比較で選んだ日" data-testid="stmt-day">
              <p>
                <strong>{`${day} の明細`}</strong>
                {reconcileDayText(data?.reconcile, day) && <span>{`：${reconcileDayText(data?.reconcile, day)}`}</span>}
              </p>
              <div className="actions">
                {onCashbook && (
                  <a
                    href="#/books/reports"
                    onClick={(e) => {
                      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
                      e.preventDefault();
                      onCashbook(day);
                    }}
                    data-testid="stmt-day-cashbook"
                  >
                    この日の出納帳を見る ›
                  </a>
                )}
                <button type="button" className="secondary" onClick={() => setDay(null)} data-testid="stmt-day-clear">
                  すべての日を表示
                </button>
              </div>
              {data && shown.length === 0 && <p className="hint">この日の明細の行はありません（帳簿だけが動いた日、または前の日の残高のまま）。</p>}
            </div>
          )}
          {data && lines.length === 0 && (
            <p className="hint" data-testid="stmt-empty">
              {me.canEdit ? 'まだ明細がありません。「＋ 明細を取り込む」から、銀行の連携（API）か、ネットバンキングで保存した CSV で取り込んでください。' : 'まだ明細がありません。'}
            </p>
          )}
          {data && lines.length > 0 && tab === 'open' && !onlyMissing && counts.open === 0 && (
            <p className="status ok" data-testid="stmt-all-done">
              {`この口座は ${account.lastDate ?? ''} まで片付いています。`}
            </p>
          )}
          {data && !narrowed && !day && !onlyMissing && shown.length === 0 && lines.length > 0 && tab !== 'open' && <p className="hint">{`${tab === 'all' ? '行' : linesOfState(tab)}はありません。`}</p>}
          {data && narrowed && !day && !onlyMissing && shown.length === 0 && !(tab === 'open' && counts.open === 0) && (
            <p className="hint" data-testid="stmt-filter-empty">
              {`${tab === 'all' ? `${viewWords}の行` : `${viewWords}に${linesOfState(tab)}`}はありません。${tab === 'open' ? `口座全体では未処理の行が ${counts.open} 行あります。` : ''}「絞り込みを解除」で、すべての月を表示します。`}
            </p>
          )}
          {checkable && checkedLines.length > 0 && (
            <div className="stmt-bulk stmt-pc-only" role="group" aria-label="選んだ行" data-testid="stmt-bulk">
              <span>{`${checkedLines.length} 件を選択中`}</span>
              <button type="button" disabled={busy} onClick={() => void bulkMatch()} data-testid="stmt-bulk-match">
                {`まとめて結び付ける（${bulkMatchItems(checkedLines, (l) => (!l.conflict && !isClosed(l) ? bulkMatchOf(byLine.get(l.id)) : null)).length} 件）`}
              </button>
              <button type="button" disabled={busy} onClick={() => void bulkRegister()} data-testid="stmt-bulk-register">
                まとめて登録
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => void bulkExclude()} data-testid="stmt-bulk-exclude">
                まとめて帳簿に入れない
              </button>
              <button type="button" className="secondary" onClick={() => setChecked(new Set())}>
                選択を解除
              </button>
            </div>
          )}
          {shown.length > 0 && (
            <div className="ledger-tx-scroll">
              <table className={`books-table stmt-table ${compact ? 'is-compact' : ''}`} data-testid="stmt-table">
                <caption className="sr-only">{`${account.name}の明細（${onlyMissing ? '帳簿に入っていない行' : (STATEMENT_LINE_STATE_LABELS[tab as StatementLineState] ?? 'すべて')}${narrowed ? `・${viewWords}` : ''}）。行を選ぶと右に開きます。`}</caption>
                <thead>
                  <tr>
                    {checkable && (
                      <th scope="col" className="stmt-check stmt-pc-only">
                        <input type="checkbox" aria-label="表示中の行をすべて選ぶ" checked={allChecked} onChange={() => setChecked(allChecked ? new Set() : new Set(checkableShown.map((l) => l.id)))} data-testid="stmt-check-all" />
                      </th>
                    )}
                    <th scope="col">日付</th>
                    <th scope="col">摘要</th>
                    {compact ? (
                      <th scope="col" className="num">
                        金額
                      </th>
                    ) : (
                      <>
                        <th scope="col" className="num">
                          入金
                        </th>
                        <th scope="col" className="num">
                          出金
                        </th>
                        <th scope="col" className="num stmt-wide-only">
                          残高
                        </th>
                      </>
                    )}
                    <th scope="col" className={compact ? '' : 'stmt-wide-only'}>
                      {tab === 'open' && !compact ? '候補' : '状態'}
                    </th>
                    {actionCol && (
                      <th scope="col" className="stmt-pc-only">
                        <span className="sr-only">操作</span>
                      </th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {shown.map((l) => {
                    const c = byLine.get(l.id);
                    const top = c?.candidates[0];
                    const action = l.state === 'open' && !l.conflict && !isClosed(l) ? rowAction(c) : null;
                    const isOpen = pane.kind === 'line' && pane.id === l.id;
                    const rowButton = (
                      <button type="button" className="ledger-tx-rowbtn" aria-current={isOpen ? 'true' : undefined} aria-label={`${l.date}・${l.description} を開く`}>
                        {l.date}
                      </button>
                    );
                    // N3: the line just dealt with, in its place, with what was done.
                    if (lastDone?.lineId === l.id && l.state !== 'open') {
                      return (
                        <tr key={l.id} className={`stmt-row-done ${isOpen ? 'is-open' : ''}`} onClick={() => setPane({ kind: 'line', id: l.id })} data-testid="stmt-row-done" data-state={l.state}>
                          {checkable && <td className="stmt-check stmt-pc-only" />}
                          <td className="ledger-tx-date">{rowButton}</td>
                          <td className="stmt-desc">{l.description}</td>
                          {compact ? (
                            <td className="num">{amountWords(l)}</td>
                          ) : (
                            <>
                              <td className="num">{l.direction === 'in' ? yen(l.amountYen) : ''}</td>
                              <td className="num">{l.direction === 'out' ? yen(l.amountYen) : ''}</td>
                              <td className="num stmt-wide-only">{l.balanceYen !== null ? yen(l.balanceYen) : ''}</td>
                            </>
                          )}
                          {compact ? (
                            // Narrow while a line is open: the state and the transactions; the whole answer is at the top.
                            <td className="stmt-state stmt-done-text" title={lastDone.text}>
                              <span className={`pay-badge ${l.state === 'booked' ? 'paid' : ''}`}>{STATEMENT_LINE_STATE_LABELS[l.state]}</span>
                              {l.booked && <span className="stmt-cand-text">{l.booked.txs.length > 0 ? l.booked.txs.map((t) => t.number).join('・') : l.booked.note}</span>}
                            </td>
                          ) : (
                            <td className="stmt-what stmt-done-text stmt-wide-only" colSpan={actionCol ? 2 : 1}>
                              <span className={`pay-badge ${l.state === 'booked' ? 'paid' : ''}`}>{STATEMENT_LINE_STATE_LABELS[l.state]}</span>
                              <span className="stmt-cand-text">{lastDone.text}</span>
                            </td>
                          )}
                        </tr>
                      );
                    }
                    return (
                      <tr key={l.id} className={isOpen ? 'is-open' : ''} onClick={() => setPane({ kind: 'line', id: l.id })} data-testid="stmt-row" data-state={l.state}>
                        {checkable && (
                          <td className="stmt-check stmt-pc-only" onClick={(e) => e.stopPropagation()}>
                            <input type="checkbox" aria-label={`${l.date} ${l.description} を選ぶ`} checked={checked.has(l.id)} onChange={() => toggle(l.id)} data-testid="stmt-check" />
                          </td>
                        )}
                        <td className="ledger-tx-date">{rowButton}</td>
                        <td className="stmt-desc">{l.description}</td>
                        {compact ? (
                          <td className="num">{amountWords(l)}</td>
                        ) : (
                          <>
                            <td className="num">{l.direction === 'in' ? yen(l.amountYen) : ''}</td>
                            <td className="num">{l.direction === 'out' ? yen(l.amountYen) : ''}</td>
                            <td className="num stmt-wide-only">{l.balanceYen !== null ? yen(l.balanceYen) : ''}</td>
                          </>
                        )}
                        {compact ? (
                          // H2: the state only, and the strongest candidate's tag while 未処理.
                          <td className="stmt-state">
                            <span className={`pay-badge ${l.state === 'booked' ? 'paid' : l.state === 'open' ? 'partial' : ''}`}>{STATEMENT_LINE_STATE_LABELS[l.state]}</span>
                            {l.state === 'open' && top && <span className={`pay-badge stmt-tag stmt-tag-${top.source}`}>{STATEMENT_CANDIDATE_SOURCE_LABELS[top.source]}</span>}
                          </td>
                        ) : (
                          <td className="stmt-wide-only stmt-what">
                            {l.state === 'open' && l.conflict && <span className="pay-badge short">{`${l.conflict.accountName}の行と同じ`}</span>}
                            {l.state === 'open' && !l.conflict && isClosed(l) && <span className="hint">締めた期間の行</span>}
                            {l.state === 'open' && !l.conflict && !isClosed(l) && top && action?.kind !== 'register' && (
                              <>
                                <span className={`pay-badge stmt-tag stmt-tag-${top.source}`}>{STATEMENT_CANDIDATE_SOURCE_LABELS[top.source]}</span>
                                <span className="stmt-cand-text">{candidateText(top, titleOf)}</span>
                                {c!.candidates.length > 1 && <span className="hint">{` ほか ${c!.candidates.length - 1} 件`}</span>}
                              </>
                            )}
                            {action?.kind === 'register' && (
                              // What 登録 writes, before it is pressed (Q4): the 科目 from the 前例 or a rule, the 相手先, the 部局, the 証憑.
                              <>
                                <span className={`pay-badge stmt-tag stmt-tag-${c!.candidates.some((x) => x.kind === 'precedent') ? 'precedent' : 'rule'}`}>{c!.candidates.some((x) => x.kind === 'precedent') ? '前例' : 'ルール'}</span>
                                <span className="stmt-cand-text" data-testid="stmt-row-register-what">{`登録：${registerText(action.c, titleOf, action.filebox)}`}</span>
                              </>
                            )}
                            {l.state === 'open' && !l.conflict && !isClosed(l) && !top && (
                              <span className="hint" data-testid="stmt-row-none">
                                {c?.draft.move ? '前回の同じ摘要は口座の「移動」（開いて登録）' : c?.pickInvoice ? '同じ金額の候補なし（開くと、請求を選ぶか新しく登録できます）' : '結び付ける候補なし（開いて登録）'}
                              </span>
                            )}
                            {l.state !== 'open' && <span className={`pay-badge ${l.state === 'booked' ? 'paid' : ''}`}>{STATEMENT_LINE_STATE_LABELS[l.state]}</span>}
                            {l.state === 'booked' && l.booked && <span className="stmt-cand-text">{l.booked.txs.length > 0 ? l.booked.txs.map((t) => t.number).join('・') : l.booked.note}</span>}
                            {l.state === 'excluded' && l.excluded?.note && <span className="stmt-cand-text">{l.excluded.note}</span>}
                          </td>
                        )}
                        {actionCol && (
                          <td className="stmt-row-act stmt-pc-only" onClick={(e) => e.stopPropagation()}>
                            {action && (
                              <button type="button" disabled={busy} onClick={() => void rowRun(l, () => runRowAction(l, action))} data-testid={`stmt-row-${action.kind === 'register' ? 'register' : 'match'}`}>
                                {action.label}
                              </button>
                            )}
                            {l.state === 'open' && !action && (
                              <button type="button" className="secondary" onClick={() => setPane({ kind: 'line', id: l.id })} data-testid="stmt-row-open">
                                {rowNeedsConfirm(c) ? '開いて結び付ける' : top?.kind === 'notice' || (!top && c?.pickInvoice && !c.draft.move) ? '開いて確かめる' : '開いて登録'}
                              </button>
                            )}
                            {l.state === 'open' && (
                              <button type="button" className="secondary" disabled={busy} onClick={() => void rowRun(l, async () => (await excludeLines([l], ''), `${lineWords(l)} の行を帳簿に入れない行にしました。「帳簿に入れない」のタブから未処理に戻せます。`))} data-testid="stmt-row-exclude">
                                帳簿に入れない
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {compact && <p className="hint stmt-compact-note">右に行を開いている間は、一覧を日付・摘要・金額・状態だけにしています。行を選んでまとめて処理するときは、右の［閉じる］で一覧に戻ります。</p>}
            </div>
          )}
          {data?.lines.truncated && <p className="hint">古い行は省いています（新しい 2,000 行まで）。</p>}
        </div>
        {pane.kind !== 'none' && (
          <div className="pay-detail" ref={detailRef} aria-label={pane.kind === 'import' ? '明細の取り込み' : '明細の行'}>
            {pane.kind === 'import' && (
              <StatementsImport
                key={account.accountId}
                accountId={account.accountId}
                accountName={account.name}
                imports={imports}
                onCancel={closePane}
                onDone={(text, importId) => {
                  setPane({ kind: 'none' });
                  setTab('open');
                  setOnlyMissing(false);
                  setDay(null);
                  // AI の判断 (2026-12-20): the lines just imported are the ones to deal with; every month is one press away.
                  if (importId) {
                    setJustImported(importId);
                    setView('last');
                  }
                  setToHead((n) => n + 1);
                  done({ text, next: false }, null);
                }}
                onRemoved={(text, importId) => {
                  if (justImported === importId || lastImport?.id === importId) {
                    setJustImported(null);
                    if (view === 'last') setView('all');
                  }
                  done({ text, next: false }, null);
                }}
              />
            )}
            {pane.kind === 'line' && rereading && (
              <p className="hint" role="status">
                次の行を読み込んでいます…
              </p>
            )}
            {pane.kind === 'line' && opened && !rereading && (
              <StatementLinePane
                key={`${opened.id}:${opened.version}`}
                line={opened}
                cands={byLine.get(opened.id)}
                accounts={accounts}
                me={me}
                closedThrough={closedThrough}
                fileboxOn={fileboxOn}
                cashAccountId={cashAccountId}
                onTx={onTx}
                onDone={(o) => done(o, opened.id)}
                onConflict={conflict}
                onClose={closePane}
              />
            )}
            {pane.kind === 'line' && !opened && data && !rereading && <p className="hint">この行は一覧にありません（取り込みが取り消されたなど）。</p>}
          </div>
        )}
      </div>
    </section>
  );
}
