import { Fragment, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { yen } from '../../../../shared/books';
import { LARGE_EXPENSE_YEN, type FinancialFigures, type FinancialStatementRow, type LedgerFinancialReport } from '../../../../shared/books-financial-report';
import type { SignatureView } from '../../../../shared/signature';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { fileName } from './bookCsv';
import { FinancialCharts } from './FinancialCharts';
import { CompareSection, DepartmentSection, DetailsSection, FinancialCover, FinancialToc, LargeSection, sectionId, UpcomingSection, type FinancialSectionKey } from './FinancialSections';
import { financialDetailCsv, financialSheetCsv, financialStatementCsv } from './financialCsv';
import { money, Num, ReportDayField } from './ReportParts';
import { saveText } from './txCsv';
import './financial-report.css';

// 財務レポート (版 '2', 2026-12-12, behind the switch 'financial-report'): a fiscal year from its first day to a day of
// it on one report, for the 役員会's monthly report and the year's statements — the figures, 収支計算書 against the
// budget, 正味財産 and the check, 貸借対照表 at the year's start and on the day, the months, each account's money in and
// out, and what is owed; after the figures, four charts (FinancialCharts.tsx, 2026-12-12: the months, the money and
// 正味財産 at each month's end, the budgets, where the spending went). 印刷する prints the report alone (a copy under
// <body>, shown only when printing, charts included; the months by 科目 on a page of their own, landscape), the
// browser's 「PDF に保存」 makes the PDF; two CSV files. Every figure comes from the server (ledger/financial.ts picks
// ledger/read.ts's); the screen sums nothing but the accounts' columns.

const signed = (n: number) => (n > 0 ? `＋${money(n)}` : money(n));
const budgetText = (n: number | null) => (n === null ? '予算なし' : yen(n));
const remainingText = (n: number | null) => (n === null ? '—' : money(n));

export function FinancialReportPane({ year }: { year: number }) {
  const [date, setDate] = useState<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (date) p.set('date', date);
      return api<LedgerFinancialReport>('GET', `/api/books/ledger/financial-report?${p.toString()}`, undefined, signal);
    },
    [year, date],
  );
  const loader = useLoader(load);
  const r = loader.data;
  const period = r ? [`${r.fiscalYear}年度`, `${r.date}まで`] : [];
  // 明細 on paper only when asked (a year is some hundreds of lines); the committee's name for the cover, when the
  // server has it (the mail's From name; nothing on the cover without it).
  const [withDetails, setWithDetails] = useState(false);
  const [organization, setOrganization] = useState<string | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    api<SignatureView>('GET', '/api/signature', undefined, ctrl.signal).then(
      (s) => setOrganization(s.organization || null),
      () => setOrganization(null),
    );
    return () => ctrl.abort();
  }, []);

  return (
    <div className="ledger-rep-fin" data-testid="ledger-rep-financial">
      <h3 className="sr-only">財務レポート</h3>
      {r && (
        <div className="ledger-rep-tools">
          <ReportDayField label="この日まで" value={r.date} min={r.yearFrom} max={r.yearTo} onChange={setDate} testId="ledger-rep-fin-date" />
          <button type="button" className="secondary" onClick={() => window.print()} data-testid="ledger-rep-fin-print">
            印刷する
          </button>
          <button type="button" className="secondary" onClick={() => saveText(fileName('財務レポート_収支計算書', ...period), financialStatementCsv(r))} data-testid="ledger-rep-fin-csv">
            収支計算書を CSV に書き出す
          </button>
          <button type="button" className="secondary" onClick={() => saveText(fileName('財務レポート_貸借対照表', ...period), financialSheetCsv(r))} data-testid="ledger-rep-fin-sheet-csv">
            貸借対照表を CSV に書き出す
          </button>
          <button type="button" className="secondary" onClick={() => saveText(fileName('財務レポート_明細', ...period), financialDetailCsv(r))} data-testid="ledger-rep-fin-detail-csv">
            明細を CSV に書き出す
          </button>
          <label className="fin-check">
            <input type="checkbox" checked={withDetails} onChange={(e) => setWithDetails(e.target.checked)} data-testid="ledger-rep-fin-with-details" />
            印刷に収入明細・支出明細を入れる
          </label>
        </div>
      )}
      {r && <p className="ledger-rep-note">印刷の画面で「PDF に保存」を選ぶと PDF になります（1 枚目は表紙・目次・確認欄）。月別の収支は、科目ごとの表を印刷と CSV に出します。</p>}
      {r && <FinancialToc />}
      <LoadStatus loader={loader} what="財務レポート" />
      {r && (
        <>
          <Body r={r} print={false} organization={organization} withDetails={withDetails} />
          {createPortal(
            <div className="ledger-rep-print fin-print" data-testid="ledger-rep-fin-paper">
              <Body r={r} print organization={organization} withDetails={withDetails} />
            </div>,
            document.body,
          )}
        </>
      )}
    </div>
  );
}

/** Whether the figures can still change: the days after the 締めの日 are open. */
function stateWords(r: LedgerFinancialReport): string {
  if (r.closedThrough && r.date <= r.closedThrough) return `締めた期間の数字です（締めの日 ${r.closedThrough}）。`;
  if (r.closedThrough) return `締めの日（${r.closedThrough}）より後の日を含むため、記帳が進むと数字が変わることがあります。`;
  return 'まだ締めていない期間の数字です。記帳が進むと数字が変わることがあります。';
}

/** The report: on screen (print false) and on paper (print true; plain tables, the months by 科目). */
function Body({ r, print, organization, withDetails }: { r: LedgerFinancialReport; print: boolean; organization: string | null; withDetails: boolean }) {
  const H = print ? 'h2' : 'h3';
  const sid = (key: FinancialSectionKey) => (print ? undefined : sectionId(key));
  const tid = (id: string) => (print ? undefined : id);
  const table = (cls: string) => (print ? undefined : `books-table ${cls}`);
  const sec = print ? undefined : 'books-report';
  const net = r.sheet.find((l) => l.key === 'net');
  const moneyLine = r.sheet.find((l) => l.key === 'money');
  return (
    <>
      {print && <FinancialCover r={r} organization={organization} withDetails={withDetails} />}
      <p className={print ? undefined : 'ledger-rep-note'} data-testid={tid('ledger-rep-fin-meta')}>
        {`${r.fiscalYear}年度・${r.yearFrom} 〜 ${r.date}（${r.date} の終わりまで）。${stateWords(r)}`}
      </p>

      <section className={sec} aria-label="要約" id={sid('summary')}>
        <H>要約</H>
        <dl className={print ? 'fin-print-figures' : 'ledger-rep-figures'} data-testid={tid('ledger-rep-fin-summary')}>
          <dt>収入</dt>
          <dd>{money(r.income.actualYen)}</dd>
          <dt>支出</dt>
          <dd>{money(r.expense.actualYen)}</dd>
          <dt>収支差額（収入 − 支出）</dt>
          <dd>
            <strong>{signed(r.surplus.actualYen)}</strong>
          </dd>
          <dt>{`口座の残高（${r.date} の終わり）`}</dt>
          <dd>{money(moneyLine?.endYen ?? 0)}</dd>
          <dt>{`正味財産（${r.date} の終わり）`}</dt>
          <dd>{money(net?.endYen ?? 0)}</dd>
        </dl>
      </section>

      <section className={sec} aria-label="今月と前の月" id={sid('compare')}>
        <H>今月と前の月</H>
        <CompareSection r={r} print={print} />
      </section>

      <section className={sec} aria-label="グラフ" id={sid('charts')} data-testid={tid('ledger-rep-fin-charts')}>
        <H>グラフ</H>
        <FinancialCharts r={r} print={print} />
        <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>
          グラフの数字は、この下の表（収支計算書・月別の収支・貸借対照表）と同じです。収入・支出は発生日、口座の残高はお金が動いた日で数えています。
        </p>
      </section>

      <section className={sec} aria-label="収支計算書" id={sid('statement')}>
        <H>収支計算書（予算と実績）</H>
        {!r.budgetSet && <p className={print ? undefined : 'hint'}>{`${r.fiscalYear}年度の予算はまだ入力されていません。実績だけを出しています。`}</p>}
        <table className={table('ledger-rep-stack ledger-rep-cols ledger-rep-wide')} data-testid={tid('ledger-rep-fin-statement')}>
          <caption className={print ? undefined : 'sr-only'}>{`収支計算書（${r.yearFrom} 〜 ${r.date}、発生日で数えたもの）`}</caption>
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
                残り（予算 − 実績）
              </th>
            </tr>
          </thead>
          <tbody>
            <StatementPart kind="income" r={r} print={print} />
            <StatementPart kind="expense" r={r} print={print} />
            <tr className="ledger-rep-group" data-testid={tid('ledger-rep-fin-surplus')}>
              <th scope="row">収支差額（収入 − 支出）</th>
              <Num label="予算">{r.surplus.budgetYen === null ? '' : money(r.surplus.budgetYen)}</Num>
              <Num label="実績">
                <strong>{signed(r.surplus.actualYen)}</strong>
              </Num>
              <td className="num" />
            </tr>
          </tbody>
        </table>
        <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>
          実績は発生日（収入・支出が生じた日）で数え、まだ入金・支払していない未収・未払も含みます。補助科目は科目ごとにまとめています。収入の「残り」は予算までにまだ入っていない額で、マイナスは予算より多く入った分です。合計の行の「残り」は予算の合計 − 実績の合計で、予算なしの科目の実績も引くため、上の行の残りを足した額とは合わないことがあります。
        </p>
      </section>

      <section className={sec} aria-label="正味財産の増減と検算" id={sid('net')}>
        <H>正味財産の増減（検算）</H>
        <dl className={print ? 'fin-print-figures' : 'ledger-rep-figures'} data-testid={tid('ledger-rep-fin-net')}>
          <dt>{`年度の初めの正味財産（${r.startDate} の終わり・前の年度からの繰越）`}</dt>
          <dd>{money(r.check.netStartYen)}</dd>
          <dt>この期間の収支差額</dt>
          <dd>{signed(r.check.surplusYen)}</dd>
          {r.check.openingsAddedYen !== 0 && (
            <>
              <dt>年度の途中に入力した期首</dt>
              <dd>{signed(r.check.openingsAddedYen)}</dd>
            </>
          )}
          <dt>{`${r.date} の終わりの正味財産`}</dt>
          <dd>
            <strong>{money(r.check.netEndYen)}</strong>
          </dd>
        </dl>
        {r.check.unexplainedYen === 0 ? (
          <p className={print ? undefined : 'ledger-rep-ok'} data-testid={tid('ledger-rep-fin-check')}>
            {`検算は合っています（年度の初めの正味財産 ＋ 収支差額${r.check.openingsAddedYen !== 0 ? ' ＋ 年度の途中の期首' : ''} ＝ この日の正味財産）。`}
          </p>
        ) : (
          <p className={print ? undefined : 'ledger-rep-bad'} role={print ? undefined : 'alert'} data-testid={tid('ledger-rep-fin-check')}>
            {`説明できない差が ${money(r.check.unexplainedYen)} あります。締めた期間の数字をあとで変えていないか、期首を変更していないかを確認し、システム課に知らせてください。`}
          </p>
        )}
        <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>正味財産は資産 − 負債です。前の年度からの繰越は収入に入れず、ここに分けて出しています。</p>
      </section>

      <section className={sec} aria-label="貸借対照表" id={sid('sheet')}>
        <H>貸借対照表（年度の初めとこの日）</H>
        <table className={table('ledger-rep-stack ledger-rep-cols ledger-rep-wide')} data-testid={tid('ledger-rep-fin-sheet')}>
          <caption className={print ? undefined : 'sr-only'}>{`${r.startDate} の終わりと ${r.date} の終わりの資産・負債・正味財産`}</caption>
          <thead>
            <tr>
              <th scope="col">項目</th>
              <th scope="col" className="num">
                {`年度の初め（${r.startDate} の終わり）`}
              </th>
              <th scope="col" className="num">
                {`${r.date} の終わり`}
              </th>
              <th scope="col" className="num">
                増減
              </th>
            </tr>
          </thead>
          <tbody>
            {r.sheet.map((l, i) => (
              <Fragment key={l.key}>
                {l.section !== 'net' && l.section !== r.sheet[i - 1]?.section && (
                  <tr className="ledger-rep-group">
                    <th scope="colgroup" colSpan={4}>
                      {l.section === 'assets' ? '資産' : '負債'}
                    </th>
                  </tr>
                )}
                <tr className={l.level === 0 ? 'fin-total' : undefined}>
                  <th scope="row" className={l.level === 2 ? 'ledger-rep-indent-2' : l.level === 1 ? 'ledger-rep-indent' : undefined}>
                    {l.level === 0 ? <strong>{l.title}</strong> : l.title}
                  </th>
                  <Num label="年度の初め">{money(l.startYen)}</Num>
                  <Num label="この日">{l.level === 0 ? <strong>{money(l.endYen)}</strong> : money(l.endYen)}</Num>
                  <Num label="増減">{signed(l.changeYen)}</Num>
                </tr>
              </Fragment>
            ))}
          </tbody>
        </table>
        <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>
          未収は受け取る予定のお金、未払は払う予定のお金、前払・前受は発生日より前に払った・受け取ったお金です。預りは預り金・仮受金の科目の残り、仮払は仮払金の科目の残り（先に渡して、まだ精算していないお金）で、どちらも収支には入りません。
        </p>
      </section>

      <section className={sec} aria-label="部局ごとの収支" id={sid('departments')}>
        <H>部局ごとの収支</H>
        <DepartmentSection r={r} print={print} />
      </section>

      {!print && (
        <div id={sectionId('months')}>
          <MonthTotals r={r} />
        </div>
      )}

      <section className={sec} aria-label="口座の出入り" id={sid('money')}>
        <H>口座の出入り（日付で数えたもの）</H>
        <MoneyTable r={r} print={print} />
      </section>

      <section className={sec} aria-label="未収・未払" id={sid('open')}>
        <H>{`未収・未払（${r.date} の終わり）`}</H>
        {r.open.length === 0 ? (
          <p className={print ? undefined : 'hint'}>この日の終わりに、未収・未払・前払・前受はありません。</p>
        ) : (
          <table className={table('ledger-rep-stack ledger-rep-cols')} data-testid={tid('ledger-rep-fin-open')}>
            <caption className={print ? undefined : 'sr-only'}>{`${r.date} の終わりの未収・未払（記録のある所ごと）`}</caption>
            <thead>
              <tr>
                <th scope="col">区分・記録のある所</th>
                <th scope="col" className="num">
                  件数
                </th>
                <th scope="col" className="num">
                  金額
                </th>
              </tr>
            </thead>
            <tbody>
              {r.open.map((g) => (
                <tr key={`${g.kind}:${g.source}`}>
                  <th scope="row">
                    {g.kindLabel}
                    <span className={print ? undefined : 'ledger-rep-sub'}>{print ? `・${g.sourceLabel}` : g.sourceLabel}</span>
                  </th>
                  <Num label="件数">{`${g.count} 件`}</Num>
                  <Num label="金額">{money(g.amountYen)}</Num>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {!print && <p className="ledger-rep-note">1 件ずつは「未収・未払」のタブで見られます。</p>}
      </section>

      <section className={sec} aria-label="これからの入金と支払" id={sid('upcoming')}>
        <H>{`これからの入金と支払（${r.date} の終わりの未収・未払）`}</H>
        <UpcomingSection r={r} print={print} />
      </section>

      <section className={sec} aria-label="大きな支出" id={sid('large')}>
        <H>{`${LARGE_EXPENSE_YEN / 10_000} 万円を超える支出`}</H>
        <LargeSection r={r} print={print} />
      </section>

      {(!print || withDetails) && (
        <section className={sec} aria-label="収入明細・支出明細" id={sid('details')}>
          <H>収入明細・支出明細</H>
          <DetailsSection r={r} print={print} />
        </section>
      )}

      <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>
        収入・支出は発生日で数えています。弥生の損益計算書（伝票の日付で数える）とは、月の分け方や年度の境目で額が違うことがあります。取り消した取引は数えません。
      </p>
      {/* On paper the months by 科目 come last: their landscape page starts a new sheet, so nothing is left half empty before it. */}
      {print && <MonthsByCategory r={r} />}
    </>
  );
}

/** One side of 収支計算書: its 科目 (a heading for each group when the side has more than one), then its total. */
function StatementPart({ kind, r, print }: { kind: 'income' | 'expense'; r: LedgerFinancialReport; print: boolean }) {
  const rows = r.statement.filter((s) => s.kind === kind);
  const total = kind === 'income' ? r.income : r.expense;
  const label = kind === 'income' ? '収入' : '支出';
  const groups = new Set(rows.map((s) => s.group)).size > 1;
  return (
    <>
      <tr className="ledger-rep-group">
        <th scope="colgroup" colSpan={4}>
          {`${label}の部`}
        </th>
      </tr>
      {rows.length === 0 && (
        <tr>
          <th scope="row" className="ledger-rep-indent">{`${label}はありません`}</th>
          <td className="num" />
          <td className="num" />
          <td className="num" />
        </tr>
      )}
      {rows.map((s, i) => (
        <Fragment key={`${s.kind}:${s.name}`}>
          {groups && s.group !== rows[i - 1]?.group && (
            <tr className="fin-subgroup">
              <th scope="colgroup" colSpan={4} className="ledger-rep-indent">
                {s.group || '（グループなし）'}
              </th>
            </tr>
          )}
          <StatementLine s={s} print={print} />
        </Fragment>
      ))}
      <tr className="fin-total" data-testid={print ? undefined : `ledger-rep-fin-${kind}-total`}>
        <th scope="row">
          <strong>{`${label}の合計`}</strong>
        </th>
        <Num label="予算">{total.budgetYen === null ? '' : yen(total.budgetYen)}</Num>
        <Num label="実績">
          <strong>{money(total.actualYen)}</strong>
        </Num>
        <Num label="残り">{remainingText(total.remainingYen)}</Num>
      </tr>
    </>
  );
}

function StatementLine({ s, print }: { s: FinancialStatementRow; print: boolean }) {
  const over = s.kind === 'expense' && s.remainingYen !== null && s.remainingYen < 0;
  return (
    <tr data-testid={print ? undefined : 'ledger-rep-fin-row'}>
      <th scope="row" className="ledger-rep-indent">
        {s.name}
      </th>
      <Num label="予算">{budgetText(s.budgetYen)}</Num>
      <Num label="実績">{money(s.actualYen)}</Num>
      <Num label="残り" className={over ? 'books-over' : ''}>
        {remainingText(s.remainingYen)}
        {over && <span>（予算超過）</span>}
      </Num>
    </tr>
  );
}

/** On screen: each month's income, spending and 収支差額 (the 科目 by month are on paper and in the CSV). */
function MonthTotals({ r }: { r: LedgerFinancialReport }) {
  return (
    <section className="books-report" aria-label="月別の収支">
      <h3>月別の収支（発生日で数えたもの）</h3>
      <table className="books-table ledger-rep-stack ledger-rep-cols" data-testid="ledger-rep-fin-months">
        <caption className="sr-only">{`${r.yearFrom} 〜 ${r.date} の月ごとの収入・支出・収支差額`}</caption>
        <thead>
          <tr>
            <th scope="col">月</th>
            <th scope="col" className="num">
              収入
            </th>
            <th scope="col" className="num">
              支出
            </th>
            <th scope="col" className="num">
              収支差額
            </th>
          </tr>
        </thead>
        <tbody>
          {r.months.map((m, i) => (
            <tr key={m.month} data-testid="ledger-rep-fin-month">
              <th scope="row">
                {m.label}
                {m.through < monthEnd(m.from) && <span className="ledger-rep-sub">{`${m.through} まで`}</span>}
              </th>
              <Num label="収入">{money(r.income.byMonth[i] ?? 0)}</Num>
              <Num label="支出">{money(r.expense.byMonth[i] ?? 0)}</Num>
              <Num label="収支差額">{signed(r.surplus.byMonth[i] ?? 0)}</Num>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">合計</th>
            <Num label="収入">{money(r.income.actualYen)}</Num>
            <Num label="支出">{money(r.expense.actualYen)}</Num>
            <Num label="収支差額">
              <strong>{signed(r.surplus.actualYen)}</strong>
            </Num>
          </tr>
        </tfoot>
      </table>
    </section>
  );
}

const monthEnd = (from: string) => {
  const y = Number(from.slice(0, 4));
  const m = Number(from.slice(5, 7));
  return `${from.slice(0, 7)}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/** On paper: each 科目 by month with the totals, on a landscape page of its own (financial-report.css). */
function MonthsByCategory({ r }: { r: LedgerFinancialReport }) {
  const line = (key: string, title: string, f: FinancialFigures, strong: boolean) => (
    <tr key={key} className={strong ? 'fin-total' : undefined}>
      <th scope="row">{title}</th>
      {r.months.map((m, i) => (
        <td key={m.month} className="num">
          {money(f.byMonth[i] ?? 0)}
        </td>
      ))}
      <td className="num">{money(f.actualYen)}</td>
    </tr>
  );
  return (
    <section className="fin-print-months" aria-label="月別の収支">
      <h2>{`月別の収支（${r.yearFrom} 〜 ${r.date}、発生日で数えたもの）`}</h2>
      <table>
        <thead>
          <tr>
            <th scope="col">科目</th>
            {r.months.map((m) => (
              <th key={m.month} scope="col" className="num">
                {m.label}
              </th>
            ))}
            <th scope="col" className="num">
              合計
            </th>
          </tr>
        </thead>
        <tbody>
          {(['income', 'expense'] as const).map((kind) => (
            <Fragment key={kind}>
              {r.statement.filter((s) => s.kind === kind).map((s) => line(`${kind}:${s.name}`, s.name, s, false))}
              {line(`${kind}:total`, kind === 'income' ? '収入の合計' : '支出の合計', kind === 'income' ? r.income : r.expense, true)}
            </Fragment>
          ))}
          {line('surplus', '収支差額（収入 − 支出）', r.surplus, true)}
        </tbody>
      </table>
    </section>
  );
}

function MoneyTable({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  if (r.money.length === 0) return <p className={print ? undefined : 'hint'}>口座はまだありません。</p>;
  const sum = (k: 'openingYen' | 'inYen' | 'outYen' | 'closingYen') => r.money.reduce((n, m) => n + m[k], 0);
  return (
    <>
      <table className={print ? undefined : 'books-table ledger-rep-stack ledger-rep-cols ledger-rep-cols-4 ledger-rep-wide'} data-testid={print ? undefined : 'ledger-rep-fin-money'}>
        <caption className={print ? undefined : 'sr-only'}>{`${r.yearFrom} 〜 ${r.date} の口座ごとの出入り`}</caption>
        <thead>
          <tr>
            <th scope="col">口座</th>
            <th scope="col" className="num">
              年度の初め
            </th>
            <th scope="col" className="num">
              入金
            </th>
            <th scope="col" className="num">
              出金
            </th>
            <th scope="col" className="num">
              {`${r.date} の終わり`}
            </th>
          </tr>
        </thead>
        <tbody>
          {r.money.map((m) => (
            <tr key={m.accountId}>
              <th scope="row">{m.title}</th>
              <Num label="年度の初め">{money(m.openingYen)}</Num>
              <Num label="入金">{money(m.inYen)}</Num>
              <Num label="出金">{money(m.outYen)}</Num>
              <Num label="この日">{money(m.closingYen)}</Num>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">合計</th>
            <Num label="年度の初め">{money(sum('openingYen'))}</Num>
            <Num label="入金">{money(sum('inYen'))}</Num>
            <Num label="出金">{money(sum('outYen'))}</Num>
            <Num label="この日">
              <strong>{money(sum('closingYen'))}</strong>
            </Num>
          </tr>
        </tfoot>
      </table>
      <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>口座どうしの移動は、両方の口座の入金・出金に入ります。年度の途中から使い始めた口座は、その期首が「年度の初め」に入らず、この日の残高に入ります。</p>
    </>
  );
}
