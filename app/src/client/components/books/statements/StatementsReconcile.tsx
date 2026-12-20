import { useState } from 'react';
import { yen } from '../../../../shared/books';
import { differenceText, diffWords, reconcileParts, signedYen, STATEMENT_RECONCILE_STATE_LABELS, type StatementReconcileResponse, type StatementReconcileRun, type StatementReconcileState } from '../../../../shared/books-statements';

// 残高照合 (A-4a, 2026-12-12; 要件 v5 C): at the top of a bank account's statement, one line saying whether the
// statement's balance and the book's agree day by day, and, opened, the days that differ — consecutive days of the same
// difference as one row (a difference stays from the day it arose), newest first, with its parts (未処理の明細, 対象外の明細,
// 明細と結び付いていない帳簿の取引, 説明のつかない差) and how much the unexplained part moved that day. A row's day opens
// that day's lines below and the book's 出納帳 of the day (StatementsPanel). Read only: shown on a phone too.
// What it compares and what to do next (2026-12-13, 委員長「何と何を照合するのか、ユーザーが何をするのかが分からない」):
// one line under the heading says the two balances it compares; the summary ends with the next step for its state.
// The difference is said with the books as the subject (diffWords, 2026-12-20), as on 口座's bar.

const BADGE: Record<StatementReconcileState, string> = { ok: 'paid', explained: 'partial', unexplained: 'short', unknown: '' };
const REASONS = { no_balance: '明細に残高が無い日', order: 'その日の行の並びが残高とつながらない日' } as const;
const md = (day: string) => day.slice(5).replace('-', '/');

/** A row's days in words: 2026-08-12, or 2026-08-12〜08-14（3 日）. */
const daysText = (r: StatementReconcileRun) => (r.days > 1 ? `${r.from}〜${r.to.slice(r.from.slice(0, 4) === r.to.slice(0, 4) ? 5 : 0)}（${r.days} 日）` : r.from);

/** The rows of 残高照合's list: the days that differ or cannot be compared, newest first. */
export const reconcileRows = (data: StatementReconcileResponse) => data.runs.filter((r) => r.state !== 'ok').reverse();

/** The 未処理 lines up to the last day compared whose money the books lack (statementActions.ts linesNotInBooks). */
export interface NotInBooks {
  count: number;
  inCount: number;
  inYen: number;
  outCount: number;
  outYen: number;
  unsure: number;
}

/** 入金 2 行 12,000円・出金 1 行 440円: the way of the money said in words (not by a sign). */
export const notInBooksWords = (m: NotInBooks) =>
  [m.inCount > 0 ? `入金 ${m.inCount} 行 ${yen(m.inYen)}` : '', m.outCount > 0 ? `出金 ${m.outCount} 行 ${yen(m.outYen)}` : ''].filter(Boolean).join('・');

/**
 * The difference said by its cause (N2): the lines the books lack, and what the difference becomes once they are in
 * the books (the statement − the book, less their money in − out). Only when that leaves nothing are they called the
 * cause; else the rest is said to be elsewhere (明細と結び付いていない帳簿の取引, 説明のつかない差).
 */
export function missingWords(day: string, diffYen: number, m: NotInBooks): string {
  const after = diffYen - (m.inYen - m.outYen);
  if (after === 0) return `${day} は${diffWords(diffYen)}。この差は、帳簿に入っていない明細の行 ${m.count} 行（${notInBooksWords(m)}）のぶんです。この行を帳簿の記録と結び付けるか登録すると、差はなくなります。`;
  return `帳簿に入っていない明細の行が、${day} までにあと ${m.count} 行あります（${notInBooksWords(m)}）。この行を帳簿の記録と結び付けるか登録すると、${day} の差は「${diffWords(after)}」になります（残りは、帳簿に入れない明細・明細と結び付いていない帳簿の取引・説明のつかない差のどれかです）。`;
}

export function StatementsReconcile({
  data,
  day,
  onDay,
  notInBooks,
  showingNotInBooks = false,
  onShowNotInBooks,
}: {
  data: StatementReconcileResponse;
  day: string | null;
  onDay: (day: string) => void;
  /** N2 (2026-12-20): the difference said by its cause — the lines the books lack — and a press that shows only them. */
  notInBooks?: NotInBooks | null;
  showingNotInBooks?: boolean;
  onShowNotInBooks?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rows = reconcileRows(data);
  const c = data.counts;
  const compared = c.ok + c.explained + c.unexplained;
  const last = data.last;
  const missing = last && last.diffYen !== 0 && notInBooks && notInBooks.count > 0 ? notInBooks : null;
  // The last day's difference in the card's words, unless the lines the books lack say it already (missingWords).
  const lastWords = last && last.diffYen !== 0 && !(missing && last.diffYen === missing.inYen - missing.outYen) ? `${md(last.date)} は${diffWords(last.diffYen)}。` : '';

  // The summary, and what to do next (none when every day agrees).
  let summary: { cls: string; text: string; next?: string } | null = null;
  if (!data.from) {
    if (data.beforeBook > 0) summary = { cls: 'info', text: '明細の日付が帳簿の始まり（期首の前の日）より前なので、帳簿の残高と照らせません。' };
  } else if (compared === 0) summary = { cls: 'info', text: '明細に残高が無いため、帳簿の残高と照らせません。', next: '残高の列がある CSV を取り込むと、日ごとに比べられます。' };
  else if (c.unexplained > 0)
    summary = {
      cls: 'warning',
      text: `照らした ${compared} 日のうち、説明のつかない差のある日が ${c.unexplained} 日あります。${last ? `${md(last.date)} は${diffWords(last.diffYen)}。内訳：${reconcileParts(last).join('・')}。` : ''}`,
      next: '「差のある日を見る」で「説明のつかない差」のいちばん古い日を開き、その日の明細と帳簿（出納帳）を見比べて、帳簿の入れ忘れや金額の違いを探してください。',
    };
  else if (c.explained > 0)
    summary = {
      cls: 'info',
      text: `照らした ${compared} 日のうち ${c.explained} 日に差があります。${lastWords}どれも、未処理・帳簿に入れない明細と、明細と結び付いていない帳簿の取引で説明がつきます（内訳は一覧で見られます）。`,
      next: missing
        ? '「その行だけを表示」で行を出し、帳簿の記録と結び付けるか登録してください。帳簿に入れないお金（利息の端数など）なら「帳簿に入れない」にします。'
        : last && last.open > 0
          ? '下の「未処理」の行を片付けると（帳簿の記録と結び付ける・登録する）、この差は小さくなります。'
          : undefined,
    };
  else summary = { cls: 'ok', text: `照らした ${compared} 日（${data.from}〜${data.to}）は、毎日、明細の残高と帳簿の残高が一致しています。` };
  if (!summary) return null;
  const notes = [c.unknown > 0 ? `比べられない日が ${c.unknown} 日あります（明細に残高が無い、またはその日の行の並びが残高とつながらない）。` : '', data.beforeBook > 0 && data.from ? `帳簿の始まりより前の明細 ${data.beforeBook} 日は照らしていません。` : ''].filter(Boolean);

  return (
    <section className="stmt-rec" aria-labelledby="stmt-rec-head" data-testid="stmt-rec">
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
      <p className={`status ${summary.cls}`} data-testid="stmt-rec-summary">
        {summary.text}
        {missing && last && (
          <span className="stmt-rec-cause" data-testid="stmt-rec-missing">
            <span>
              {missingWords(md(last.date), last.diffYen, missing)}
              {missing.unsure > 0 ? `うち ${missing.unsure} 行は、候補をまだ調べていない行です。` : ''}
            </span>
            {onShowNotInBooks && (
              <button type="button" className="secondary" aria-pressed={showingNotInBooks} onClick={onShowNotInBooks} data-testid="stmt-rec-show-missing">
                {showingNotInBooks ? 'すべての行を表示' : `その ${missing.count} 行だけを表示`}
              </button>
            )}
          </span>
        )}
        {summary.next && (
          <span className="stmt-rec-next" data-testid="stmt-rec-next">
            <strong>次に：</strong>
            {summary.next}
          </span>
        )}
      </p>
      {notes.length > 0 && <p className="hint">{notes.join('')}</p>}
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
