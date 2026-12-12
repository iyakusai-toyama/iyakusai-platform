import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { yen, type AccountView, type BooksMe } from '../../../../shared/books';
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
import { bulkMatchItems, bulkMatchOf, candidateText, excludeLines, matchBulk, register, registeredText, registerText, rowAction, runRowAction } from './statementActions';
import { StatementLinePane, type PaneOutcome } from './StatementLinePane';
import { StatementsImport } from './StatementsImport';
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

type Tab = StatementLineState | 'all';

/** What the row's buttons do, and the candidates' tags (folded), above the 未処理 lines. */
const BUTTONS: readonly [name: string, what: string][] = [
  ['照合', '帳簿にもうある取引・請求・立替と結び付けます（新しく記帳しません）'],
  ['登録', 'この行から帳簿に新しく記帳します（科目は前例・ルールのとおり）'],
  ['開く', '右に開いて、候補を選ぶか、フォームで記帳します'],
  ['対象外', '帳簿に入れない行にします（「対象外」から未処理に戻せます）'],
];
const TAGS: readonly [source: keyof typeof STATEMENT_CANDIDATE_SOURCE_LABELS, what: string][] = [
  ['match', '帳簿にある同じお金の取引、確定した請求の入金、立替の返金、口座の移動の相手側'],
  ['filebox', '金額と日付の近い、未処理の証憑（領収書・請求書）'],
  ['precedent', '前に同じ摘要の行を登録したときの科目・相手先・部局'],
  ['rule', '設定の「明細のルール」で決めた科目'],
  ['notice', '「入金から記帳」で記帳済みかもしれない行。行のボタンが「記帳済みにする」なら、新しく記帳せずに片付けます（二重に記帳しないため）'],
];

function StatementsLegend({ canEdit }: { canEdit: boolean }) {
  if (!canEdit) return <p className="hint stmt-legend-view">未処理の行は、「会計の確定」の人がパソコンの画面で 1 行ずつ帳簿と結び付けます。</p>;
  return (
    <div className="stmt-legend" data-testid="stmt-legend">
      <p className="hint stmt-phone-note">未処理の行は、パソコンの画面で 1 行ずつ帳簿と結び付けます。</p>
      <div className="stmt-pc-only">
        <p className="stmt-legend-lead">
          <strong>未処理の行を 1 行ずつ片付けます。</strong>行のボタンは次のとおりです。
        </p>
        <dl className="stmt-legend-list">
          {BUTTONS.map(([name, what]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{what}</dd>
            </div>
          ))}
        </dl>
        <details className="stmt-legend-tags">
          <summary>「候補」の札の意味</summary>
          <dl className="stmt-legend-list">
            {TAGS.map(([source, what]) => (
              <div key={source}>
                <dt>
                  <span className={`pay-badge stmt-tag stmt-tag-${source}`}>{STATEMENT_CANDIDATE_SOURCE_LABELS[source]}</span>
                </dt>
                <dd>{what}</dd>
              </div>
            ))}
          </dl>
        </details>
      </div>
    </div>
  );
}
type Pane = { kind: 'none' } | { kind: 'line'; id: string } | { kind: 'import' };

export function StatementsPanel({
  account,
  accounts,
  imports,
  me,
  closedThrough,
  onChanged,
  onCashbook,
}: {
  account: StatementAccountView;
  accounts: AccountView[];
  imports: StatementImportView[];
  me: BooksMe;
  closedThrough: string | null;
  /** After a write: the cards, the counts and the summary are read again. */
  onChanged: () => void;
  /** Opens レポート › 出納帳 of this account at a day (残高照合). */
  onCashbook?: (day: string) => void;
}) {
  const [tab, setTab] = useState<Tab>('open');
  const [pane, setPane] = useState<Pane>({ kind: 'none' });
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState<{ text: string; error: string | null } | null>(null);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  /** A day chosen in 残高照合: only its lines are shown. */
  const [day, setDay] = useState<string | null>(null);
  const fileboxOn = (me.features as Record<string, boolean> | undefined)?.filebox === true;
  const detailRef = useRef<HTMLDivElement>(null);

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
  const byLine = useMemo(() => new Map((data?.cands.lines ?? []).map((c) => [c.lineId, c])), [data]);
  const lines = useMemo(() => data?.lines.lines ?? [], [data]);
  const shown = lines.filter((l) => (tab === 'all' || l.state === tab) && (day === null || l.date === day));
  const counts = data?.lines.counts ?? { open: 0, booked: 0, excluded: 0 };
  const opened = pane.kind === 'line' ? (lines.find((l) => l.id === pane.id) ?? null) : null;
  const titleOf = (id: string | null) => accounts.find((a) => a.id === id)?.title ?? '';
  const isClosed = (l: StatementLineView) => closedThrough !== null && l.date <= closedThrough;

  // Another account starts again at its 未処理 lines: 口座 keys the panel by the account.
  // A line opened from the list: its pane comes into view (on a phone it replaces the list).
  useEffect(() => {
    if (pane.kind !== 'none') detailRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [pane]);

  const reload = () => {
    setRefresh((n) => n + 1);
    setChecked(new Set());
    onChanged();
  };
  /** A line dealt with: said at the top; the next 未処理 line (after this one) opens when asked. */
  const done = (o: PaneOutcome, fromId: string | null) => {
    setNotice({ text: o.text, error: o.error ?? null });
    if (o.next && fromId) {
      const open = lines.filter((l) => l.state === 'open' && l.id !== fromId && !l.conflict);
      const at = lines.findIndex((l) => l.id === fromId);
      const next = open.find((l) => lines.indexOf(l) > at) ?? open[0];
      setPane(next ? { kind: 'line', id: next.id } : { kind: 'none' });
    } else if (!o.next) {
      // Stays on the line (解除・未処理に戻す): it is shown in its new state.
    }
    reload();
  };
  const conflict = (message: string) => {
    setNotice({ text: '', error: `${message}（最新の内容を読み込みました）` });
    reload();
  };
  const rowRun = async (l: StatementLineView, fn: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    try {
      done({ text: await fn(), next: false }, l.id);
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
      const why = [matches > 0 ? `${matches} 件は照合の候補がある行です（行の「照合」で結んでください）` : '', unknown > 0 ? `${unknown} 件は科目が決まっていない行です（開いて登録してください）` : ''].filter(Boolean).join('。');
      setNotice({ text: '', error: `まとめて登録できるのは、行のボタンが「登録」の行だけです。選んだ行のうち ${why}。何も登録していません。` });
      return;
    }
    setBusy(true);
    try {
      const r = await register(ready.flatMap(({ line, action }) => (action?.kind === 'register' ? [{ line, draft: action.c.draft, filebox: action.filebox }] : [])));
      setNotice({ text: registeredText(r), error: null });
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
      setNotice({ text: '', error: '選んだ行に、まとめて照合できる行がありません（照合の候補が 1 つだけで、日付と金額が同じ取引の行だけを、まとめて照合します）。' });
      return;
    }
    setBusy(true);
    try {
      const r = await matchBulk(sent);
      setNotice({ text: `${r.matched} 件を照合しました。${later > 0 ? `まだ ${later} 件あります。もう一度選んで押してください。` : ''}${left > 0 ? `残りの ${left} 件は、照合の候補が 1 つで日付と金額が同じ行ではない（または同じ取引をほかの行と取り合う）ので、そのままです（1 行ずつ確かめてください）。` : ''}`, error: null });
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
      setNotice({ text: `${r.excluded} 件を対象外にしました。「対象外」から未処理に戻せます。`, error: null });
      reload();
    } catch (err) {
      const f = failureOf(err);
      if (f.conflict) conflict(f.message);
      else setNotice({ text: '', error: f.message });
    } finally {
      setBusy(false);
    }
  };

  const checkable = me.canEdit && tab === 'open';
  const allChecked = checkable && shown.length > 0 && shown.every((l) => checked.has(l.id));
  const toggle = (id: string) => setChecked((s) => (s.has(id) ? new Set([...s].filter((x) => x !== id)) : new Set([...s, id])));

  return (
    <section className="stmt" aria-labelledby="stmt-head" data-testid="stmt">
      <div className="stmt-head">
        <h3 id="stmt-head">{`${account.name}の明細`}</h3>
        {me.canEdit && (
          <button type="button" className="secondary stmt-pc-only" onClick={() => setPane({ kind: 'import' })} data-testid="stmt-import-open">
            明細を取り込む
          </button>
        )}
      </div>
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
            setTab('all');
            setChecked(new Set());
            if (pane.kind === 'line') setPane({ kind: 'none' });
          }}
        />
      )}

      <div className="pay-tabs filter-chips" role="group" aria-label="明細の状態">
        {(['open', 'booked', 'excluded', 'all'] as const).map((t) => (
          <button
            key={t}
            type="button"
            className="filter-chip"
            aria-pressed={tab === t}
            onClick={() => {
              setTab(t);
              setChecked(new Set());
              if (pane.kind === 'line') setPane({ kind: 'none' });
            }}
            data-testid={`stmt-tab-${t}`}
          >
            {t === 'all' ? 'すべて' : STATEMENT_LINE_STATE_LABELS[t]} <span className="option-count">{data ? (t === 'all' ? counts.open + counts.booked + counts.excluded : counts[t]) : '…'}</span>
          </button>
        ))}
      </div>
      <LoadStatus loader={loader} what="明細" />
      {data && tab === 'open' && counts.open > 0 && <StatementsLegend canEdit={me.canEdit} />}

      <div className={`pay-body ledger-tx-tabled ${pane.kind !== 'none' ? 'has-detail ledger-tx-forming' : ''}`}>
        <div className="pay-list">
          {day && (
            <div className="stmt-day" role="group" aria-label="残高照合で選んだ日" data-testid="stmt-day">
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
              {me.canEdit ? 'まだ明細がありません。ネットバンキングで入出金明細を CSV で保存して、「明細を取り込む」から取り込んでください。' : 'まだ明細がありません。'}
            </p>
          )}
          {data && lines.length > 0 && tab === 'open' && counts.open === 0 && (
            <p className="status ok" data-testid="stmt-all-done">
              {`この口座は ${account.lastDate ?? ''} まで片付いています。`}
            </p>
          )}
          {data && !day && shown.length === 0 && lines.length > 0 && tab !== 'open' && <p className="hint">{`${tab === 'all' ? '' : STATEMENT_LINE_STATE_LABELS[tab]}の行はありません。`}</p>}
          {checkable && checkedLines.length > 0 && (
            <div className="stmt-bulk stmt-pc-only" role="group" aria-label="選んだ行" data-testid="stmt-bulk">
              <span>{`${checkedLines.length} 件を選択中`}</span>
              <button type="button" disabled={busy} onClick={() => void bulkMatch()} data-testid="stmt-bulk-match">
                {`まとめて照合（${bulkMatchItems(checkedLines, (l) => (!l.conflict && !isClosed(l) ? bulkMatchOf(byLine.get(l.id)) : null)).length} 件）`}
              </button>
              <button type="button" disabled={busy} onClick={() => void bulkRegister()} data-testid="stmt-bulk-register">
                まとめて登録
              </button>
              <button type="button" className="secondary" disabled={busy} onClick={() => void bulkExclude()} data-testid="stmt-bulk-exclude">
                まとめて対象外
              </button>
              <button type="button" className="secondary" onClick={() => setChecked(new Set())}>
                選択を解除
              </button>
            </div>
          )}
          {shown.length > 0 && (
            <div className="ledger-tx-scroll">
              <table className={`books-table stmt-table ${pane.kind !== 'none' ? 'is-compact' : ''}`} data-testid="stmt-table">
                <caption className="sr-only">{`${account.name}の明細（${STATEMENT_LINE_STATE_LABELS[tab as StatementLineState] ?? 'すべて'}）。行を選ぶと右に開きます。`}</caption>
                <thead>
                  <tr>
                    {checkable && (
                      <th scope="col" className="stmt-check stmt-pc-only">
                        <input type="checkbox" aria-label="表示中の行をすべて選ぶ" checked={allChecked} onChange={() => setChecked(allChecked ? new Set() : new Set(shown.map((l) => l.id)))} data-testid="stmt-check-all" />
                      </th>
                    )}
                    <th scope="col">日付</th>
                    <th scope="col">摘要</th>
                    <th scope="col" className="num">
                      入金
                    </th>
                    <th scope="col" className="num">
                      出金
                    </th>
                    <th scope="col" className="num stmt-wide-only">
                      残高
                    </th>
                    <th scope="col" className="stmt-wide-only">
                      {tab === 'open' ? '候補' : '状態'}
                    </th>
                    {me.canEdit && (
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
                    return (
                      <tr key={l.id} className={pane.kind === 'line' && pane.id === l.id ? 'is-open' : ''} onClick={() => setPane({ kind: 'line', id: l.id })} data-testid="stmt-row" data-state={l.state}>
                        {checkable && (
                          <td className="stmt-check stmt-pc-only" onClick={(e) => e.stopPropagation()}>
                            <input type="checkbox" aria-label={`${l.date} ${l.description} を選ぶ`} checked={checked.has(l.id)} onChange={() => toggle(l.id)} data-testid="stmt-check" />
                          </td>
                        )}
                        <td className="ledger-tx-date">
                          <button type="button" className="ledger-tx-rowbtn" aria-current={pane.kind === 'line' && pane.id === l.id ? 'true' : undefined} aria-label={`${l.date}・${l.description} を開く`}>
                            {l.date}
                          </button>
                        </td>
                        <td className="stmt-desc">{l.description}</td>
                        <td className="num">{l.direction === 'in' ? yen(l.amountYen) : ''}</td>
                        <td className="num">{l.direction === 'out' ? yen(l.amountYen) : ''}</td>
                        <td className="num stmt-wide-only">{l.balanceYen !== null ? yen(l.balanceYen) : ''}</td>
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
                          {l.state === 'open' && !l.conflict && !isClosed(l) && !top && <span className="hint">候補なし</span>}
                          {l.state !== 'open' && <span className={`pay-badge ${l.state === 'booked' ? 'paid' : ''}`}>{STATEMENT_LINE_STATE_LABELS[l.state]}</span>}
                          {l.state === 'booked' && l.booked && <span className="stmt-cand-text">{l.booked.txs.length > 0 ? l.booked.txs.map((t) => t.number).join('・') : l.booked.note}</span>}
                          {l.state === 'excluded' && l.excluded?.note && <span className="stmt-cand-text">{l.excluded.note}</span>}
                        </td>
                        {me.canEdit && (
                          <td className="stmt-row-act stmt-pc-only" onClick={(e) => e.stopPropagation()}>
                            {action && (
                              <button type="button" disabled={busy} onClick={() => void rowRun(l, () => runRowAction(l, action))} data-testid={`stmt-row-${action.kind === 'register' ? 'register' : 'match'}`}>
                                {action.label}
                              </button>
                            )}
                            {l.state === 'open' && !action && (
                              <button type="button" className="secondary" onClick={() => setPane({ kind: 'line', id: l.id })} data-testid="stmt-row-open">
                                開く
                              </button>
                            )}
                            {l.state === 'open' && (
                              <button type="button" className="secondary" disabled={busy} onClick={() => void rowRun(l, async () => (await excludeLines([l], ''), `${l.date} ${yen(l.amountYen)} の行を対象外にしました。「対象外」から未処理に戻せます。`))} data-testid="stmt-row-exclude">
                                対象外
                              </button>
                            )}
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
          {data?.lines.truncated && <p className="hint">古い行は省いています（新しい 2,000 行まで）。</p>}
        </div>
        {pane.kind !== 'none' && (
          <div className="pay-detail" ref={detailRef} aria-label={pane.kind === 'import' ? '明細の取り込み' : '明細の行'}>
            {pane.kind === 'import' && (
              <StatementsImport
                accountId={account.accountId}
                accountName={account.name}
                imports={imports}
                onCancel={() => setPane({ kind: 'none' })}
                onDone={(text) => {
                  setPane({ kind: 'none' });
                  setTab('open');
                  done({ text, next: false }, null);
                }}
                onRemoved={(text) => done({ text, next: false }, null)}
              />
            )}
            {pane.kind === 'line' && opened && (
              <StatementLinePane
                key={`${opened.id}:${opened.version}`}
                line={opened}
                cands={byLine.get(opened.id)}
                accounts={accounts}
                me={me}
                closedThrough={closedThrough}
                fileboxOn={fileboxOn}
                onDone={(o) => done(o, opened.id)}
                onConflict={conflict}
                onClose={() => setPane({ kind: 'none' })}
              />
            )}
            {pane.kind === 'line' && !opened && data && <p className="hint">この行は一覧にありません（取り込みが取り消されたなど）。</p>}
          </div>
        )}
      </div>
    </section>
  );
}
