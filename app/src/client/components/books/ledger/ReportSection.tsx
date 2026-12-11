import { useState } from 'react';
import type { BooksMe } from '../../../../shared/books';
import { YearSelect } from '../common';
import { CashbookPane } from './CashbookPane';
import { ReportBalances } from './ReportBalances';
import type { BooksSection } from '../BooksView';
import { ReportBalanceSheet, ReportOpenItems } from './ReportPosition';
import './report-screens.css';

// レポート (残高と予算 until 2026-12-11) after the switch to the single-entry book (版 '2', P1-5, 2026-12-04), at the
// same place as before (#/books/reports). Its views, most used first: the money in each account and the budget against
// what was spent (残高と予算), one account's book by day (出納帳, printable; the one 出納帳 of 会計 since 2026-12-11, also
// for the cash, and where 口座's cards lead: cashbookHandoff.ts), what is owed on a day (未収・未払, where 会計の確定 marks an
// item of 移行・弥生 清算済 or withdraws it: P1-9), and the balance sheet of a day with the year's check (貸借対照表).
// Each account's starting balance and the day the books are closed through (期首と締め) moved to 設定 on 2026-12-11.
// One year for the whole 会計 tab (p.year). Every figure comes from the server, which counts with ledger/read.ts only;
// the screens never count. No 借方・貸方 here.

const VIEWS = [
  { key: 'balances', label: '残高と予算' },
  { key: 'cashbook', label: '出納帳' },
  { key: 'open', label: '未収・未払' },
  { key: 'sheet', label: '貸借対照表' },
] as const;
type View = (typeof VIEWS)[number]['key'];

const STORE_KEY = 'books-ledger-report-view';
const remembered = (): View => {
  try {
    const v = sessionStorage.getItem(STORE_KEY);
    return VIEWS.some((x) => x.key === v) ? (v as View) : 'balances';
  } catch {
    return 'balances';
  }
};

export function LedgerReportSection({ me, year, onYear, onChanged, onSection }: { me: BooksMe; year: number; onYear: (year: number) => void; onChanged: () => void; onSection: (section: BooksSection) => void }) {
  const [view, setView] = useState<View>(remembered);
  const choose = (v: View) => {
    setView(v);
    try {
      sessionStorage.setItem(STORE_KEY, v);
    } catch {
      // a private window: the view is not remembered, nothing else changes
    }
  };
  const shown = VIEWS.find((v) => v.key === view)!;
  return (
    <div className="pay-view ledger-rep" data-testid="ledger-reports">
      <div className="pay-head">
        <div className="pane-title">
          <h2>レポート</h2>
          <span className="pane-sub">{`${year}年度・${shown.label}`}</span>
        </div>
        <div className="actions">
          <YearSelect year={year} onChange={onYear} />
        </div>
      </div>
      <nav className="ledger-rep-tabs" aria-label="レポートの画面">
        {VIEWS.map((v) => (
          <button key={v.key} type="button" aria-pressed={view === v.key} onClick={() => choose(v.key)} data-testid={`ledger-rep-view-${v.key}`}>
            {v.label}
          </button>
        ))}
      </nav>
      {view === 'balances' && <ReportBalances key={year} me={me} year={year} onChanged={onChanged} onSection={onSection} />}
      {view === 'cashbook' && <CashbookPane key={year} year={year} />}
      {view === 'open' && <ReportOpenItems key={year} year={year} canEdit={me.canEdit} onChanged={onChanged} />}
      {view === 'sheet' && <ReportBalanceSheet key={year} year={year} />}
    </div>
  );
}
