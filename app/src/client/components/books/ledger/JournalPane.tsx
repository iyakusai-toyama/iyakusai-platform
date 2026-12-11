import { useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import type { JournalLine, LedgerJournal } from '../../../../shared/books-double-entry';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { fileName, journalCsv } from './bookCsv';
import { money, Num, periodIn, ReportDayField } from './ReportParts';
import { saveText } from './txCsv';

// 仕訳帳 (版 '2', 2026-12-12): the book's transactions and what is left of its 未収・未払 as debit and credit, by day,
// for whoever asks for the committee's books (監査・決算). The server makes the journals from the book each time
// (ledger/double-entry.ts); nothing is counted here. The days are of the fiscal year shown (the whole year first).
// 印刷する prints the same rows on paper and nothing else of the app (a sheet under <body>, as the 出納帳 does); CSV に
// 書き出す saves them as a file. This screen and 総勘定元帳 are the only ones of 会計 that say 借方・貸方.

/** What a row is, under its day: the transaction's number, and 発生・決済・未収・未払. */
const rowMark = (r: JournalLine) => [r.number, r.pieceLabel].filter(Boolean).join('・');
const rowWords = (r: JournalLine) => [r.counterparty, r.memo].filter(Boolean).join('　');

export function JournalPane({ year }: { year: number }) {
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (range) {
        p.set('from', range.from);
        p.set('to', range.to);
      }
      return api<LedgerJournal>('GET', `/api/books/ledger/journal?${p.toString()}`, undefined, signal);
    },
    [year, range],
  );
  const loader = useLoader(load);
  const j = loader.data;

  return (
    <section className="books-report" aria-labelledby="rep-journal-head" data-testid="ledger-rep-journal">
      <h3 id="rep-journal-head" className="sr-only">
        仕訳帳
      </h3>
      {j && (
        <div className="ledger-rep-tools">
          <ReportDayField label="始めの日" value={j.from} min={j.yearFrom} max={j.yearTo} onChange={(from) => setRange(periodIn(j, { from, to: j.to }, 'from'))} testId="ledger-rep-journal-from" />
          <ReportDayField label="終わりの日" value={j.to} min={j.yearFrom} max={j.yearTo} onChange={(to) => setRange(periodIn(j, { from: j.from, to }, 'to'))} testId="ledger-rep-journal-to" />
          <button type="button" className="secondary" onClick={() => window.print()} disabled={j.rows.length === 0} data-testid="ledger-rep-journal-print">
            印刷する
          </button>
          <button type="button" className="secondary" onClick={() => saveText(fileName('仕訳帳', `${j.fiscalYear}年度`, j.from, j.to), journalCsv(j))} disabled={j.rows.length === 0} data-testid="ledger-rep-journal-csv">
            CSV に書き出す
          </button>
        </div>
      )}
      <LoadStatus loader={loader} what="仕訳帳" />
      {j && (
        <>
          {j.rows.length === 0 ? (
            <p className="hint">この期間の仕訳はありません。</p>
          ) : (
            <table className="books-table ledger-rep-stack ledger-rep-wide ledger-rep-journal" data-testid="ledger-rep-journal-table">
              <caption className="sr-only">{`仕訳帳（${j.from}〜${j.to}）`}</caption>
              <thead>
                <tr>
                  <th scope="col">日付</th>
                  <th scope="col">借方</th>
                  <th scope="col">貸方</th>
                  <th scope="col" className="num">
                    金額
                  </th>
                  <th scope="col">相手先・摘要</th>
                </tr>
              </thead>
              <tbody>
                {j.rows.map((r) => (
                  <tr key={r.key} data-testid="ledger-rep-journal-row">
                    <td className="jr-date">
                      {r.date}
                      <span className="ledger-rep-sub">{rowMark(r)}</span>
                    </td>
                    <td data-label="借方">{r.debit.title}</td>
                    <td data-label="貸方">{r.credit.title}</td>
                    <Num label="金額">{money(r.amountYen)}</Num>
                    <td className="jr-what">
                      {rowWords(r)}
                      <span className="ledger-rep-sub">{[r.department, r.sourceLabel].filter(Boolean).join('・')}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr>
                  <th scope="row" colSpan={3}>
                    {`合計（${j.rows.length} 行）・借方と貸方は同じ額`}
                  </th>
                  <Num label="金額">
                    <strong data-testid="ledger-rep-journal-total">{money(j.totalYen)}</strong>
                  </Num>
                  <td />
                </tr>
              </tfoot>
            </table>
          )}
          <p className="ledger-rep-note">帳簿の取引と、残っている未収・未払を、借方・貸方の仕訳にしたものです。日付と発生日が違う取引は「発生」と「決済」の 2 行に分かれ、あいだを未払金・未収入金・前払金・前受金・立替金でつなぎます。</p>
          <p className="ledger-rep-note">開くたびに今の帳簿から作ります。取り消した取引は出しません。弥生会計の伝票とは、番号と分け方が違うことがあります。</p>
          {createPortal(<JournalPrint journal={j} />, document.body)}
        </>
      )}
    </section>
  );
}

/** The paper 仕訳帳: shown only when printing (report-screens.css), the debit and the credit each with its amount. */
function JournalPrint({ journal }: { journal: LedgerJournal }) {
  return (
    <div className="ledger-rep-print" data-testid="ledger-rep-print">
      <h1>仕訳帳</h1>
      <p>{[`${journal.fiscalYear}年度`, `${journal.from} 〜 ${journal.to}`].join('　')}</p>
      <table>
        <thead>
          <tr>
            <th scope="col">日付</th>
            <th scope="col">番号</th>
            <th scope="col">借方科目</th>
            <th scope="col" className="num">
              借方金額
            </th>
            <th scope="col">貸方科目</th>
            <th scope="col" className="num">
              貸方金額
            </th>
            <th scope="col">摘要</th>
          </tr>
        </thead>
        <tbody>
          {journal.rows.map((r) => (
            <tr key={r.key}>
              <td>{r.date}</td>
              <td>{rowMark(r)}</td>
              <td>{r.debit.title}</td>
              <td className="num">{money(r.amountYen)}</td>
              <td>{r.credit.title}</td>
              <td className="num">{money(r.amountYen)}</td>
              <td>{rowWords(r)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <td colSpan={3}>{`合計（${journal.rows.length} 行）`}</td>
            <td className="num">{money(journal.totalYen)}</td>
            <td />
            <td className="num">{money(journal.totalYen)}</td>
            <td />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
