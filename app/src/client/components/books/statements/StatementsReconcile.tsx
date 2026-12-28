import { useEffect, useRef, useState } from 'react';
import { yen } from '../../../../shared/books';
import { differenceText, diffWords, reconcileParts, signedYen, STATEMENT_RECONCILE_STATE_LABELS, type StatementReconcileResponse, type StatementReconcileRun, type StatementReconcileState } from '../../../../shared/books-statements';
import { md, missingWords, reconcileLead, type NotInBooks, type OnlyInBooks } from './reconcileWords';

// 残高照合 (A-4a, 2026-12-12; 要件 v5 C): at the top of a bank account's statement, one line saying whether the
// statement's balance and the book's agree day by day, and, opened, the days that differ — consecutive days of the same
// difference as one row (a difference stays from the day it arose), newest first, with its parts (未処理の明細, 対象外の明細,
// 明細と結び付いていない帳簿の取引, 説明のつかない差) and how much the unexplained part moved that day. A row's day opens
// that day's lines below and the book's 出納帳 of the day (StatementsPanel). Read only: shown on a phone too.
// What it compares and what to do next (2026-12-13, 委員長「何と何を照合するのか、ユーザーが何をするのかが分からない」):
// one line under the heading says the two balances it compares; the summary ends with the next step for its state.
// The difference is said with the books as the subject (diffWords, 2026-12-20), as on 口座's bar.
// Its words took 214px above the lines, and the first line was under the end of a laptop's window (2026-12-26): one line
// says the state and what to do (reconcileWords.ts), the rest opens with 説明を見る.
// 明細と結び付いていない帳簿の取引 are listed, each opened in 帳簿 by its number (2026-12-28, 練習場の試し): one entered
// twice was only counted (「1 件」), and nothing on the way led to it. The parts on the bar above open the list too (`ask`).

const BADGE: Record<StatementReconcileState, string> = { ok: 'paid', explained: 'partial', unexplained: 'short', unknown: '' };
const REASONS = { no_balance: '明細に残高が無い日', order: 'その日の行の並びが残高とつながらない日' } as const;

/** A row's days in words: 2026-08-12, or 2026-08-12〜08-14（3 日）. */
const daysText = (r: StatementReconcileRun) => (r.days > 1 ? `${r.from}〜${r.to.slice(r.from.slice(0, 4) === r.to.slice(0, 4) ? 5 : 0)}（${r.days} 日）` : r.from);

/** The rows of 残高照合's list: the days that differ or cannot be compared, newest first. */
export const reconcileRows = (data: StatementReconcileResponse) => data.runs.filter((r) => r.state !== 'ok').reverse();

export function StatementsReconcile({
  data,
  day,
  onDay,
  notInBooks,
  showingNotInBooks = false,
  onShowNotInBooks,
  waiting,
  onTx,
  ask = 0,
}: {
  data: StatementReconcileResponse;
  day: string | null;
  onDay: (day: string) => void;
  /** N2 (2026-12-20): the difference said by its cause — the lines the books lack — and a press that shows only them. */
  notInBooks?: NotInBooks | null;
  showingNotInBooks?: boolean;
  onShowNotInBooks?: () => void;
  /** The transactions a 未処理 line has as its candidate (reconcileWords.ts txsWaiting): said so in the list. */
  waiting?: ReadonlySet<string>;
  /** Opens a transaction in 帳簿. */
  onTx?: (txId: string) => void;
  /** Grows each time the parts of the difference are pressed on the bar above: they are shown here. */
  ask?: number;
}) {
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false);
  const [showTxs, setShowTxs] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const [asked, setAsked] = useState(ask);
  if (ask !== asked) {
    setAsked(ask);
    if (data.bookOnly.length > 0) setShowTxs(true);
    else setFull(true);
  }
  const first = useRef(ask);
  useEffect(() => {
    if (ask !== first.current) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [ask]);
  const rows = reconcileRows(data);
  const c = data.counts;
  const compared = c.ok + c.explained + c.unexplained;
  const last = data.last;
  const missing = last && last.diffYen !== 0 && notInBooks && notInBooks.count > 0 ? notInBooks : null;
  // The last day's difference in the card's words, unless the lines the books lack say it already (missingWords).
  const lastWords = last && last.diffYen !== 0 && !(missing && last.diffYen === missing.inYen - missing.outYen) ? `${md(last.date)} は${diffWords(last.diffYen)}。` : '';

  const only = data.bookOnly.filter((t) => !waiting?.has(t.id));
  const onlyInBooks: OnlyInBooks = { count: only.length, yen: only.reduce((s, t) => s - t.flowYen, 0) };
  // Those to look at first, then those a 未処理 line waits to be tied to.
  const txs = [...only, ...data.bookOnly.filter((t) => waiting?.has(t.id))];
  const lead = reconcileLead(data, missing, onlyInBooks);
  if (!lead) return null;
  // What 説明を見る opens: how many days were compared, the parts of the difference, and the next step in full.
  let more: { text: string; next?: string } | null = null;
  if (c.unexplained > 0)
    more = {
      text: `照らした ${compared} 日のうち、説明のつかない差のある日が ${c.unexplained} 日あります。${last ? `${md(last.date)} は${diffWords(last.diffYen)}。内訳：${reconcileParts(last).join('・')}。` : ''}`,
      next: '「差のある日を見る」で「説明のつかない差」のいちばん古い日を開き、その日の明細と帳簿（出納帳）を見比べて、帳簿の入れ忘れや金額の違いを探してください。',
    };
  else if (c.explained > 0)
    more = {
      text: `照らした ${compared} 日のうち ${c.explained} 日に差があります。${lastWords}差は、未処理の明細・帳簿に入れない明細・明細と結び付いていない帳簿の取引のぶんです（内訳は一覧で見られます）。`,
      next: missing
        ? '「その行だけを表示」で行を出し、帳簿の記録と結び付けるか登録してください。帳簿に入れないお金（利息の端数など）なら「帳簿に入れない」にします。'
        : last && last.diffYen !== 0 && only.length > 0
          ? '明細と結び付いていない取引を開き、二重に記帳していたら片方を取り消します。日付・金額・口座が違っていたら直します。銀行にあとから出る取引なら、その明細を取り込んで結び付けると差はなくなります。'
          : last && last.open > 0
            ? '下の「未処理」の行を片付けると（帳簿の記録と結び付ける・登録する）、この差は小さくなります。'
            : undefined,
    };
  const notes = [c.unknown > 0 ? `比べられない日が ${c.unknown} 日あります（明細に残高が無い、またはその日の行の並びが残高とつながらない）。` : '', data.beforeBook > 0 && data.from ? `帳簿の始まりより前の明細 ${data.beforeBook} 日は照らしていません。` : ''].filter(Boolean);

  return (
    <section className="stmt-rec" aria-labelledby="stmt-rec-head" data-testid="stmt-rec" ref={ref}>
      <div className="stmt-rec-head">
        <div>
          <h4 id="stmt-rec-head">銀行と帳簿の残高の比較</h4>
          <p className="stmt-rec-what" data-testid="stmt-rec-what">
            銀行の明細の残高と、帳簿の残高を日ごとに比べます。
          </p>
        </div>
        {rows.length > 0 && (
          <button type="button" className="secondary" aria-expanded={open} aria-controls="stmt-rec-list" onClick={() => setOpen((o) => !o)} data-testid="stmt-rec-toggle">
            {open ? '差のある日を閉じる' : `差のある日を見る（${rows.length}）`}
          </button>
        )}
      </div>
      <div className={`status ${lead.cls} stmt-rec-line`}>
        <p data-testid="stmt-rec-summary">{lead.text}</p>
        {missing && onShowNotInBooks && (
          <button type="button" className="secondary" aria-pressed={showingNotInBooks} onClick={onShowNotInBooks} data-testid="stmt-rec-show-missing">
            {showingNotInBooks ? 'すべての行を表示' : `その ${missing.count} 行だけを表示`}
          </button>
        )}
        {(showTxs || (last !== null && last.diffYen !== 0 && only.length > 0)) && txs.length > 0 && (
          <button type="button" className="secondary" aria-expanded={showTxs} aria-controls="stmt-rec-txs" onClick={() => setShowTxs((s) => !s)} data-testid="stmt-rec-txs-toggle">
            {showTxs ? '取引の一覧を閉じる' : `結び付いていない取引を表示（${only.length > 0 ? only.length : txs.length} 件）`}
          </button>
        )}
        {(more || notes.length > 0) && (
          <button type="button" className="link-button" aria-expanded={full} aria-controls="stmt-rec-more" onClick={() => setFull((f) => !f)} data-testid="stmt-rec-more-toggle">
            {full ? '説明を閉じる' : '説明を見る'}
          </button>
        )}
      </div>
      {showTxs && txs.length > 0 && (
        <div className="stmt-rec-more" id="stmt-rec-txs" data-testid="stmt-rec-txs">
          <p>
            <strong>{`明細と結び付いていない帳簿の取引（${txs.length} 件）`}</strong>
            {onTx && '：番号を押すと、帳簿でその取引を開きます。'}
          </p>
          <ul className="stmt-rec-txlist">
            {txs.map((t) => (
              <li key={t.id} data-testid="stmt-rec-tx">
                <span className="stmt-rec-txdate">{t.date}</span>
                {onTx ? (
                  <button type="button" className="ledger-tx-rowbtn" onClick={() => onTx(t.id)} aria-label={`${t.number} を帳簿で開く`} data-testid="stmt-rec-tx-open">
                    {t.number}
                  </button>
                ) : (
                  <span>{t.number}</span>
                )}
                <span className="num">{`${t.flowYen > 0 ? '入金' : '出金'} ${yen(Math.abs(t.flowYen))}`}</span>
                <span className="stmt-rec-txwhat">
                  {[t.title, t.counterparty, t.memo].filter(Boolean).join('・')}
                  {waiting?.has(t.id) && <span className="hint stmt-rec-note">下の「未処理」の行の候補です。結び付けると、この一覧から消えます。</span>}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {full && (more || notes.length > 0) && (
        <div className="stmt-rec-more" id="stmt-rec-more" data-testid="stmt-rec-more">
          {more && <p>{more.text}</p>}
          {missing && last && (
            <p data-testid="stmt-rec-missing">
              {missingWords(md(last.date), last.diffYen, missing)}
              {missing.unsure > 0 ? `うち ${missing.unsure} 行は、候補をまだ調べていない行です。` : ''}
            </p>
          )}
          {more?.next && (
            <p data-testid="stmt-rec-next">
              <strong>次に：</strong>
              {more.next}
            </p>
          )}
          {notes.length > 0 && <p>{notes.join('')}</p>}
        </div>
      )}
      {open && rows.length > 0 && (
        <div className="stmt-rec-scroll" id="stmt-rec-list">
          <table className="books-table stmt-rec-table" data-testid="stmt-rec-table">
            <caption className="sr-only">差のある日（新しい順）。日付を押すと、その日の明細を下に出します。</caption>
            <thead>
              <tr>
                <th scope="col">日付</th>
                <th scope="col" className="num">
                  差
                </th>
                <th scope="col" className="num stmt-wide-only">
                  未処理の明細
                </th>
                <th scope="col" className="num stmt-wide-only">
                  帳簿に入れない明細
                </th>
                <th scope="col" className="num stmt-wide-only">
                  明細と結び付いていない帳簿の取引
                </th>
                <th scope="col" className="num">
                  説明のつかない差
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const f = r.first;
                return (
                  <tr key={r.from} className={day === r.from ? 'is-open' : ''} data-testid="stmt-rec-row" data-state={r.state}>
                    <td>
                      <button type="button" className="ledger-tx-rowbtn stmt-rec-day" aria-current={day === r.from ? 'true' : undefined} onClick={() => onDay(r.from)} data-testid="stmt-rec-day">
                        {daysText(r)}
                      </button>
                      <span className={`pay-badge ${BADGE[r.state]}`}>{STATEMENT_RECONCILE_STATE_LABELS[r.state]}</span>
                      {!r.hasLines && r.state !== 'unknown' && <span className="hint stmt-rec-note">明細の行の無い日</span>}
                    </td>
                    {f ? (
                      <>
                        <td className="num">{signedYen(f.diffYen)}</td>
                        <td className="num stmt-wide-only">{f.openYen !== 0 ? `${signedYen(f.openYen)}（${f.open} 件）` : '—'}</td>
                        <td className="num stmt-wide-only">{f.excludedYen !== 0 ? `${signedYen(f.excludedYen)}（${f.excluded} 件）` : '—'}</td>
                        <td className="num stmt-wide-only">{f.bookOnlyYen !== 0 ? `${signedYen(f.bookOnlyYen)}（${f.bookOnly} 件）` : '—'}</td>
                        <td className={`num ${f.unexplainedYen !== 0 ? 'stmt-diff' : ''}`}>
                          {f.unexplainedYen !== 0 ? signedYen(f.unexplainedYen) : '—'}
                          {r.changeYen !== 0 && <span className="hint stmt-rec-note">{`この日に ${signedYen(r.changeYen)}`}</span>}
                        </td>
                      </>
                    ) : (
                      <td colSpan={5} className="hint">
                        {r.reason ? REASONS[r.reason] : ''}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** The day chosen in 残高照合, in words, above its lines. */
export function reconcileDayText(data: StatementReconcileResponse | undefined, day: string): string {
  const f = data?.runs.find((r) => r.from === day)?.first;
  return f ? `銀行の明細の残高 ${yen(f.statementYen)}・帳簿の残高 ${yen(f.bookYen)}。${diffWords(f.diffYen)}。${differenceText(f)}` : '';
}
