import { Fragment } from 'react';
import { LARGE_EXPENSE_YEN, type FinancialDetailGroup, type FinancialDetailLine, type LedgerFinancialReport } from '../../../../shared/books-financial-report';
import { yen } from '../../../../shared/books';
import { fmtDate } from '../../../api';
import { money, Num } from './ReportParts';

// The parts of 財務レポート added on 2026-12-12 (委員長「もっと充実したレポートに」): on paper a cover with the table of
// contents and the boxes to sign; 今月と前の月, the 部局, what is still to come in or go out by the day due, the
// spending above 5 万円 with its receipts, and 収入明細・支出明細. Each part is drawn for the screen (print false: the
// app's tables, lists on a phone) and for paper (print true: plain tables). The figures are the server's.

const signed = (n: number) => (n > 0 ? `＋${money(n)}` : money(n));

/** The parts of the report in their order: the screen's table of contents and the cover's. */
export const FINANCIAL_SECTIONS = [
  { key: 'summary', title: '要約' },
  { key: 'compare', title: '今月と前の月' },
  { key: 'charts', title: 'グラフ' },
  { key: 'statement', title: '収支計算書（予算と実績）' },
  { key: 'net', title: '正味財産の増減（検算）' },
  { key: 'sheet', title: '貸借対照表' },
  { key: 'departments', title: '部局ごとの収支' },
  { key: 'months', title: '月別の収支' },
  { key: 'money', title: '口座の出入り' },
  { key: 'open', title: '未収・未払' },
  { key: 'upcoming', title: 'これからの入金と支払' },
  { key: 'large', title: `${LARGE_EXPENSE_YEN / 10_000} 万円を超える支出` },
  { key: 'details', title: '収入明細・支出明細' },
] as const;
export type FinancialSectionKey = (typeof FINANCIAL_SECTIONS)[number]['key'];

/** The id of a part on screen (the table of contents scrolls to it); none on paper. */
export const sectionId = (key: FinancialSectionKey) => `fin-sec-${key}`;

/** The screen's table of contents: a button a part, scrolling to it (the app's address is its own, so no #links). */
export function FinancialToc() {
  return (
    <nav className="fin-toc" aria-label="財務レポートの目次">
      <span className="fin-toc-head">目次</span>
      {FINANCIAL_SECTIONS.map((s) => (
        <button key={s.key} type="button" className="link-button" onClick={() => document.getElementById(sectionId(s.key))?.scrollIntoView({ block: 'start' })}>
          {s.title}
        </button>
      ))}
    </nav>
  );
}

/** The cover of the paper report: the committee, the period, the contents and the boxes for the people who check it. */
export function FinancialCover({ r, organization, withDetails }: { r: LedgerFinancialReport; organization: string | null; withDetails: boolean }) {
  const parts = FINANCIAL_SECTIONS.filter((s) => s.key !== 'details' || withDetails);
  return (
    <section className="fin-cover" aria-label="表紙">
      {organization && <p className="fin-cover-org">{organization}</p>}
      <h1>{`財務レポート（${r.fiscalYear}年度）`}</h1>
      <p className="fin-cover-period">{`${r.yearFrom} 〜 ${r.date}（${r.date} の終わりまで）`}</p>
      <p>{`作成 ${fmtDate(r.madeAt)}・統合医薬祭システムの会計から`}</p>
      <h2>目次</h2>
      <ol className="fin-cover-toc">
        {parts.map((s) => (
          <li key={s.key}>{s.title}</li>
        ))}
        <li>月別の収支（科目ごと・横向きのページ）</li>
      </ol>
      <h2>確認</h2>
      <table className="fin-cover-sign">
        <thead>
          <tr>
            {['作成', '確認', '会計監査', '会計監査'].map((role, i) => (
              <th key={`${role}${i}`} scope="col">
                {role}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            {[0, 1, 2, 3].map((i) => (
              <td key={i}>
                <span>役職</span>
                <span>氏名</span>
                <span>日付</span>
              </td>
            ))}
          </tr>
        </tbody>
      </table>
      <p className="ledger-rep-print-note">数字は帳簿から作った日時のものです。締めた期間より後の日を含むときは、記帳が進むと変わることがあります。</p>
    </section>
  );
}

/** 今月と前の月: the month of the day (up to it) against the whole month before. */
export function CompareSection({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  const { previous: p, current: c } = r.compare;
  const rows = [
    { label: '収入', prev: p.incomeYen, cur: c.incomeYen, sign: false },
    { label: '支出', prev: p.expenseYen, cur: c.expenseYen, sign: false },
    { label: '収支差額', prev: p.surplusYen, cur: c.surplusYen, sign: true },
    { label: '月末の口座の残高', prev: p.moneyYen, cur: c.moneyYen, sign: false },
    { label: '月末の正味財産', prev: p.netYen, cur: c.netYen, sign: false },
  ];
  const curHead = `${c.label}（${c.through.slice(8, 10).replace(/^0/, '')}日まで）`;
  return (
    <>
      <table className={print ? undefined : 'books-table ledger-rep-stack ledger-rep-cols ledger-rep-wide'} data-testid={print ? undefined : 'ledger-rep-fin-compare'}>
        <caption className={print ? undefined : 'sr-only'}>{`${p.label}と${c.label}`}</caption>
        <thead>
          <tr>
            <th scope="col">項目</th>
            <th scope="col" className="num">
              {p.label}
            </th>
            <th scope="col" className="num">
              {curHead}
            </th>
            <th scope="col" className="num">
              増減
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((x) => (
            <tr key={x.label}>
              <th scope="row">{x.label}</th>
              <Num label={p.label}>{x.sign ? signed(x.prev) : money(x.prev)}</Num>
              <Num label={curHead}>{x.sign ? signed(x.cur) : money(x.cur)}</Num>
              <Num label="増減">{signed(x.cur - x.prev)}</Num>
            </tr>
          ))}
        </tbody>
      </table>
      <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>
        {`収入・支出は発生日で数えています。${c.label}は ${c.from} から ${c.through} までの分で、月の途中なら前の月の全体より少なく出ます。前の月が前の年度でも、その月の分を出します。`}
      </p>
    </>
  );
}

/** 部局ごとの収支 of the period; the totals are the report's. */
export function DepartmentSection({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  if (r.departments.length === 0) return <p className={print ? undefined : 'hint'}>この期間の収入・支出はありません。</p>;
  return (
    <>
      <table className={print ? undefined : 'books-table ledger-rep-stack ledger-rep-cols ledger-rep-wide'} data-testid={print ? undefined : 'ledger-rep-fin-departments'}>
        <caption className={print ? undefined : 'sr-only'}>{`${r.yearFrom} 〜 ${r.date} の部局ごとの収入・支出`}</caption>
        <thead>
          <tr>
            <th scope="col">部局</th>
            <th scope="col" className="num">
              収入
            </th>
            <th scope="col" className="num">
              支出
            </th>
            <th scope="col" className="num">
              差額
            </th>
          </tr>
        </thead>
        <tbody>
          {r.departments.map((d) => (
            <tr key={d.department} data-testid={print ? undefined : 'ledger-rep-fin-department'}>
              <th scope="row">{d.department || '（部局なし）'}</th>
              <Num label="収入">{money(d.incomeYen)}</Num>
              <Num label="支出">{money(d.expenseYen)}</Num>
              <Num label="差額">{signed(d.surplusYen)}</Num>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">合計</th>
            <Num label="収入">{money(r.income.actualYen)}</Num>
            <Num label="支出">{money(r.expense.actualYen)}</Num>
            <Num label="差額">
              <strong>{signed(r.surplus.actualYen)}</strong>
            </Num>
          </tr>
        </tfoot>
      </table>
      <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>取引・未収・未払に入れた部局で分けています。部局の予算はまだ無いので、予算との比較は収支計算書（科目ごと）で見ます。</p>
    </>
  );
}

/** これからの入金と支払: 未収・未払 on the day by the day due; one past its day is marked. */
export function UpcomingSection({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  if (r.upcoming.length === 0) return <p className={print ? undefined : 'hint'}>この日の終わりに、これから入金・支払する未収・未払はありません。</p>;
  return (
    <>
      <table className={print ? undefined : 'books-table ledger-rep-stack ledger-rep-wide fin-upcoming'} data-testid={print ? undefined : 'ledger-rep-fin-upcoming'}>
        <caption className={print ? undefined : 'sr-only'}>{`${r.date} の終わりの未収・未払（期日の順）`}</caption>
        <thead>
          <tr>
            <th scope="col">期日</th>
            <th scope="col">区分</th>
            <th scope="col">相手先・摘要</th>
            <th scope="col">科目</th>
            <th scope="col">記録のある所</th>
            <th scope="col" className="num">
              金額
            </th>
          </tr>
        </thead>
        <tbody>
          {r.upcoming.map((u) => {
            const late = u.due !== null && u.due < r.date;
            return (
              <tr key={u.key} data-testid={print ? undefined : 'ledger-rep-fin-upcoming-row'}>
                <td data-label="期日">
                  {u.due ?? '期日なし'}
                  {late && <span className={print ? 'fin-late' : 'ledger-rep-warn fin-late'}>⚠ 期日を過ぎています</span>}
                </td>
                <td data-label="区分">{u.kindLabel}</td>
                <td data-label="相手先・摘要">
                  {u.counterparty || '（相手先なし）'}
                  {u.memo && <span className={print ? undefined : 'ledger-rep-sub'}>{print ? `・${u.memo}` : u.memo}</span>}
                </td>
                <td data-label="科目">{u.title}</td>
                <td data-label="記録のある所">{u.sourceLabel}</td>
                <Num label="金額">{money(u.amountYen)}</Num>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>期日は、未収・未払に入れた期日、または取引の日付（お金が動く日）です。この日のあとに入金・支払が済んだものも、この日の終わりの時点の一覧として出ます。</p>
    </>
  );
}

const receiptText = (n: number | null) => (n === null ? '—' : n === 0 ? 'なし' : `${n} 枚`);

/** The spending above LARGE_EXPENSE_YEN, with its receipts; a line without one is marked. */
export function LargeSection({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  if (r.large.length === 0) return <p className={print ? undefined : 'hint'}>{`この期間に ${yen(LARGE_EXPENSE_YEN)}を超える支出はありません。`}</p>;
  const missing = r.large.filter((l) => l.receipts === 0).length;
  return (
    <>
      <DetailTable lines={r.large} print={print} withTitle testId="ledger-rep-fin-large" />
      <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>
        {`1 件の額が ${yen(LARGE_EXPENSE_YEN)}を超える支出です（発生日の順）。領収書は、取引に添付したものと、立替精算の申請に添付したものを数えています。`}
        {missing > 0 && `領収書の無いものが ${missing} 件あります。`}
      </p>
    </>
  );
}

/** Lines of 明細 as a table: on screen a list a line on a phone, on paper plain. */
function DetailTable({ lines, print, withTitle, testId, total }: { lines: FinancialDetailLine[]; print: boolean; withTitle?: boolean; testId?: string; total?: { label: string; yen: number } }) {
  return (
    <table className={print ? 'fin-print-detail' : 'books-table ledger-rep-stack ledger-rep-wide fin-detail'} data-testid={print ? undefined : testId}>
      <thead>
        <tr>
          <th scope="col">発生日</th>
          <th scope="col">番号・区分</th>
          {withTitle && <th scope="col">科目</th>}
          <th scope="col">相手先・摘要</th>
          <th scope="col">部局</th>
          <th scope="col" className="num">
            金額
          </th>
          <th scope="col">領収書</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.key} data-testid={print ? undefined : 'ledger-rep-fin-detail-line'}>
            <td data-label="発生日">
              {l.accrualDate}
              {l.date && l.date !== l.accrualDate && <span className={print ? undefined : 'ledger-rep-sub'}>{print ? `（日付 ${l.date}）` : `日付 ${l.date}`}</span>}
            </td>
            <td data-label="番号・区分">{[l.number, l.kindLabel].filter(Boolean).join('・')}</td>
            {withTitle && <td data-label="科目">{l.title}</td>}
            <td data-label="相手先・摘要">
              {l.counterparty || '（相手先なし）'}
              {l.memo && <span className={print ? undefined : 'ledger-rep-sub'}>{print ? `・${l.memo}` : l.memo}</span>}
            </td>
            <td data-label="部局">{l.department}</td>
            <Num label="金額">{money(l.amountYen)}</Num>
            <td data-label="領収書">{l.receipts === 0 ? <span className={print ? 'fin-late' : 'ledger-rep-warn fin-late'}>{`⚠ ${receiptText(0)}`}</span> : receiptText(l.receipts)}</td>
          </tr>
        ))}
      </tbody>
      {total && (
        <tfoot>
          <tr>
            <th scope="row" colSpan={withTitle ? 5 : 4}>
              {total.label}
            </th>
            <Num label="合計">
              <strong>{money(total.yen)}</strong>
            </Num>
            <td />
          </tr>
        </tfoot>
      )}
    </table>
  );
}

/** 収入明細・支出明細: a table a 科目, its total the 実績 of 収支計算書. On screen each side folded until opened. */
export function DetailsSection({ r, print }: { r: LedgerFinancialReport; print: boolean }) {
  const side = (kind: 'income' | 'expense') => r.details.filter((g) => g.kind === kind);
  const part = (kind: 'income' | 'expense', groups: FinancialDetailGroup[]) => {
    const label = kind === 'income' ? '収入明細' : '支出明細';
    const count = groups.reduce((n, g) => n + g.lines.length, 0);
    const body = (
      <>
        {groups.length === 0 && <p className={print ? undefined : 'hint'}>{`この期間の${kind === 'income' ? '収入' : '支出'}はありません。`}</p>}
        {groups.map((g) => (
          <Fragment key={g.name}>
            <h4 className="fin-detail-head">{`${g.name}（${g.lines.length} 件）`}</h4>
            <DetailTable lines={g.lines} print={print} total={{ label: `${g.name}の合計`, yen: g.totalYen }} testId="ledger-rep-fin-detail" />
          </Fragment>
        ))}
      </>
    );
    if (print) {
      return (
        <section key={kind} className="fin-print-details">
          <h3>{`${label}（${count} 件）`}</h3>
          {body}
        </section>
      );
    }
    return (
      <details key={kind} className="fin-details" data-testid={`ledger-rep-fin-details-${kind}`}>
        <summary>{`${label}（${groups.length} 科目・${count} 件）を開く`}</summary>
        {body}
      </details>
    );
  };
  return (
    <>
      {part('income', side('income'))}
      {part('expense', side('expense'))}
      <p className={print ? 'ledger-rep-print-note' : 'ledger-rep-note'}>
        科目ごとの合計は、収支計算書の実績と同じです。未収・未払はまだお金が動いていない分（残り）、付け替えは科目を移した分です（移した元ではマイナス）。
      </p>
    </>
  );
}
