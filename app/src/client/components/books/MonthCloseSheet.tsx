import { useCallback } from 'react';
import { createPortal } from 'react-dom';
import type { MonthCloseSheet } from '../../../shared/books-month-close';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { money, Num } from './ledger/ReportParts';

// The sheet of a month for the 役員会 (月の締め, 担当 D, 2026-12-12): 口座の残高・その月の収支・予算の残り・実査の
// 結果 on one page, as the server counts them (GET /api/books/ledger/month-close/sheet). 印刷する prints the sheet alone
// (a copy under <body>, shown only when printing: month-close.css), as 出納帳 does; the browser's 「PDF に保存」 makes
// the PDF. On a phone the tables become lists.

const signed = (n: number) => (n > 0 ? `＋${money(n)}` : money(n));

function Body({ s, print }: { s: MonthCloseSheet; print: boolean }) {
  const H = print ? 'h1' : 'h4';
  const Sub = print ? 'h2' : 'h5';
  const sum = (k: 'openingYen' | 'inYen' | 'outYen' | 'closingYen') => s.money.reduce((n, r) => n + r[k], 0);
  const income = s.categories.filter((c) => c.kind === 'income');
  const expense = s.categories.filter((c) => c.kind === 'expense');
  const tid = (id: string) => (print ? undefined : id);
  return (
    <>
      <H className="books-close-sheet-title">{`${s.label} 会計の報告（${s.provisional ? '締める前の途中の数字' : '月の締め'}）`}</H>
      {s.provisional && (
        <p className="books-close-sheet-draft" data-testid={tid('books-close-sheet-draft')}>
          {`この月はまだ締めていません。${fmtDate(s.madeAt)} の時点の途中の数字で、このあと変わることがあります。`}
          {!s.ended && 'まだ終わっていない月なので、これからの日付で登録した取引も入っています。'}
        </p>
      )}
      <p className="books-close-sheet-meta" data-testid={tid('books-close-sheet-meta')}>
        {`${s.from} 〜 ${s.to}${s.closedThrough ? `・締めの日 ${s.closedThrough}` : ''}`}
        {s.closedAt && s.closedByName && `・締めた人 ${s.closedByName}（${fmtDate(s.closedAt)}）`}
      </p>
      {s.reason && <p className="books-close-sheet-meta">{`締めの記録：${s.reason}`}</p>}

      <section aria-label="口座の残高">
        <Sub>口座の残高（日付で数えた、その月の出入り）</Sub>
        <table className={print ? undefined : 'books-table books-close-stack books-close-cols-4'} data-testid={tid('books-close-sheet-money')}>
          <thead>
            <tr>
              <th scope="col">口座</th>
              <th scope="col" className="num">
                前の月末
              </th>
              <th scope="col" className="num">
                入金
              </th>
              <th scope="col" className="num">
                出金
              </th>
              <th scope="col" className="num">
                月末の残高
              </th>
            </tr>
          </thead>
          <tbody>
            {s.money.map((r) => (
              <tr key={r.accountId}>
                <th scope="row">{r.title}</th>
                <Num label="前の月末">{money(r.openingYen)}</Num>
                <Num label="入金">{money(r.inYen)}</Num>
                <Num label="出金">{money(r.outYen)}</Num>
                <Num label="月末の残高">
                  <strong>{money(r.closingYen)}</strong>
                </Num>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">合計</th>
              <Num label="前の月末">{money(sum('openingYen'))}</Num>
              <Num label="入金">{money(sum('inYen'))}</Num>
              <Num label="出金">{money(sum('outYen'))}</Num>
              <Num label="月末の残高">
                <strong data-testid={tid('books-close-sheet-closing')}>{money(sum('closingYen'))}</strong>
              </Num>
            </tr>
          </tfoot>
        </table>
        <p className="books-close-sheet-note">口座どうしの移動は、両方の口座の入金・出金に入ります。</p>
      </section>

      <section aria-label="その月の収支">
        <Sub>その月の収支（発生日で数えたもの）</Sub>
        <dl className="books-close-sheet-figures" data-testid={tid('books-close-sheet-surplus')}>
          <div>
            <dt>収入</dt>
            <dd>{money(s.incomeYen)}</dd>
          </div>
          <div>
            <dt>支出</dt>
            <dd>{money(s.expenseYen)}</dd>
          </div>
          <div>
            <dt>差引</dt>
            <dd>{signed(s.incomeYen - s.expenseYen)}</dd>
          </div>
        </dl>
        {s.categories.length === 0 ? (
          <p className="books-close-sheet-note">この月に発生した収入・支出はありません。</p>
        ) : (
          <table className={print ? undefined : 'books-table books-close-stack books-close-cols-2'}>
            <thead>
              <tr>
                <th scope="col">科目</th>
                <th scope="col" className="num">
                  収入
                </th>
                <th scope="col" className="num">
                  支出
                </th>
              </tr>
            </thead>
            <tbody>
              {[...income, ...expense].map((c) => (
                <tr key={`${c.kind}:${c.title}`}>
                  <th scope="row">{c.title}</th>
                  <Num label="収入">{c.kind === 'income' ? money(c.actualYen) : ''}</Num>
                  <Num label="支出">{c.kind === 'expense' ? money(c.actualYen) : ''}</Num>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section aria-label="予算の残り">
        <Sub>{`予算の残り（${s.fiscalYear}年度の予算と、${s.to} までの実績）`}</Sub>
        {s.budget.length === 0 ? (
          <p className="books-close-sheet-note">この年度の予算はまだ入力されていません。</p>
        ) : (
          <table className={print ? undefined : 'books-table books-close-stack books-close-cols-3'} data-testid={tid('books-close-sheet-budget')}>
            <thead>
              <tr>
                <th scope="col">科目</th>
                <th scope="col" className="num">
                  予算
                </th>
                <th scope="col" className="num">
                  実績
                </th>
                <th scope="col" className="num">
                  残り
                </th>
              </tr>
            </thead>
            <tbody>
              {s.budget.map((b) => (
                <tr key={`${b.kind}:${b.accountName}`}>
                  <th scope="row">{`${b.accountName}（${b.kind === 'income' ? '収入' : '支出'}）`}</th>
                  <Num label="予算">{money(b.budgetYen)}</Num>
                  <Num label="実績">{money(b.actualYen)}</Num>
                  <Num label="残り">{money(b.remainingYen)}</Num>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <p className="books-close-sheet-note">収入の「残り」は、予算までにまだ入っていない額です（マイナスは予算より多く入った分）。</p>
      </section>

      <section aria-label="実査の結果">
        <Sub>実査の結果</Sub>
        {s.cash === null ? (
          <p className="books-close-sheet-note">現金出納帳を使っていないため、実査の記録はありません。</p>
        ) : (
          <table className={print ? undefined : 'books-table books-close-stack books-close-cols-3'} data-testid={tid('books-close-sheet-cash')}>
            <thead>
              <tr>
                <th scope="col">口座・数えた日</th>
                <th scope="col" className="num">
                  数えた額
                </th>
                <th scope="col" className="num">
                  帳簿の残高
                </th>
                <th scope="col" className="num">
                  差
                </th>
              </tr>
            </thead>
            <tbody>
              {s.cash.map((c) => (
                <tr key={c.accountId}>
                  <th scope="row">
                    {c.title}
                    <span className="books-close-sheet-sub">
                      {c.countedOn === null
                        ? 'この月とそのあとの実査はありません'
                        : `${c.countedOn}${c.afterMonth ? '（月が明けてから）' : ''}・${c.countedByName}${c.witnessName ? `（立ち会い ${c.witnessName}）` : ''}${c.reason ? `・差の理由：${c.reason}` : ''}`}
                    </span>
                  </th>
                  <Num label="数えた額">{c.countedYen === null ? '' : money(c.countedYen)}</Num>
                  <Num label="帳簿の残高">{c.bookYen === null ? '' : money(c.bookYen)}</Num>
                  <Num label="差">{c.differenceYen === null ? '' : c.differenceYen === 0 ? '0円' : signed(c.differenceYen)}</Num>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {s.cash !== null && <p className="books-close-sheet-note">その月に数えた最後の記録です。その月に無いときは、月が明けてから最初に数えた記録を出します。</p>}
      </section>
      <p className="books-close-sheet-note">{`作成 ${fmtDate(s.madeAt)}・統合医薬祭システムの会計から`}</p>
    </>
  );
}

export function MonthCloseSheetView({ month, onClose }: { month: string; /** Without it the sheet stays (月次の報告). */ onClose?: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<MonthCloseSheet>('GET', `/api/books/ledger/month-close/sheet?month=${encodeURIComponent(month)}`, undefined, signal), [month]);
  const loader = useLoader(load);
  const s = loader.data;
  return (
    <section className="books-close-sheet" aria-label="役員会に出す 1 枚" data-testid="books-close-sheet">
      <div className="books-close-sheet-tools">
        <button type="button" className="secondary" onClick={() => window.print()} disabled={!s} data-testid="books-close-sheet-print">
          印刷する
        </button>
        {onClose && (
          <button type="button" className="secondary" onClick={onClose}>
            閉じる
          </button>
        )}
        <span className="hint">印刷の画面で「PDF に保存」を選ぶと PDF になります。</span>
      </div>
      <LoadStatus loader={loader} what="月の報告" />
      {s && (
        <>
          <Body s={s} print={false} />
          {createPortal(
            <div className="books-close-print" data-testid="books-close-print">
              <Body s={s} print />
            </div>,
            document.body,
          )}
        </>
      )}
    </section>
  );
}
