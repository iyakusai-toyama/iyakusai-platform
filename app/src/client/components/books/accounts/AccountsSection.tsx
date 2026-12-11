import { useCallback, useState, type MouseEvent } from 'react';
import { yen, type BooksMe } from '../../../../shared/books';
import type { LedgerReport } from '../../../../shared/books-ledger-reports';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import type { BooksSection } from '../BooksView';
import { CashSection } from '../cash/CashSection';
import { YearSelect } from '../common';
import { openCashbookOf } from '../ledger/cashbookHandoff';
import './accounts.css';

// 口座 (2026-12-11, 委員長の決定・docs/ui-guidelines.md §11): where the money of each account (the bank accounts and the
// cash) is dealt with, after freee会計's 口座. For now: a card for each money account with its balance at the end of
// the day レポート shows first (today, or the year's last day), each opening that account's 出納帳 in レポート; and 現金
// (出し入れ・実査・現金の設定, its switch 'cash' on), which was a tab of its own. The bank statements (明細から記帳,
// 要件定義 v5 の C) will come into the bank accounts' cards here, not into a tab of their own. The figures come from
// GET /api/books/ledger/report, counted by ledger/read.ts as 残高と予算 counts them.

export function AccountsSection({ me, year, onYear, onChanged, onSection }: { me: BooksMe; year: number; onYear: (year: number) => void; onChanged: () => void; onSection: (section: BooksSection) => void }) {
  // Read again after a movement of 現金 is written: the cards show its balance.
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<LedgerReport>('GET', `/api/books/ledger/report?fiscalYear=${year}`, undefined, signal);
    },
    [year, refresh],
  );
  const loader = useLoader(load);
  const cashChanged = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const r = loader.data;
  const cashOn = (me.features as Record<string, boolean> | undefined)?.cash === true;
  const open = (accountId: string) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    openCashbookOf(accountId);
    onSection('reports');
  };

  return (
    <div className="pay-view money-accounts" data-testid="money-accounts">
      <div className="pay-head">
        <div className="pane-title">
          <h2>口座</h2>
          <span className="pane-sub">{r ? `${r.asOf} の終わりの残高` : `${year}年度`}</span>
        </div>
        <div className="actions">
          <YearSelect year={year} onChange={onYear} />
        </div>
      </div>
      <LoadStatus loader={loader} what="口座の残高" />
      {r && r.balances.length === 0 && <p className="hint">口座（現金・預金）の科目がまだありません。「設定」で口座の印を付けた科目を追加してください。</p>}
      {r && r.balances.length > 0 && (
        <section aria-labelledby="accounts-balances-head">
          <h3 id="accounts-balances-head" className="sr-only">
            口座ごとの残高
          </h3>
          <ul className="money-accounts-cards">
            {r.balances.map((b) => (
              <li key={b.accountId} className="money-accounts-card" data-testid="money-accounts-card">
                <a href="#/books/reports" onClick={open(b.accountId)} aria-label={`${b.title}：${yen(b.balanceYen)}。出納帳を見る`}>
                  <span className="money-accounts-name">{b.title}</span>
                  <span className="money-accounts-amount pay-amount">{yen(b.balanceYen)}</span>
                  <span className="money-accounts-go" aria-hidden="true">
                    <span className="money-accounts-go-text">出納帳を見る</span> ›
                  </span>
                </a>
              </li>
            ))}
          </ul>
          {r.balances.length > 1 && (
            <p className="money-accounts-total" data-testid="money-accounts-total">
              合計 <strong className="pay-amount">{yen(r.balancesTotalYen)}</strong>
            </p>
          )}
        </section>
      )}
      {cashOn ? (
        <CashSection me={me} year={year} onChanged={cashChanged} />
      ) : (
        me.canEdit && <p className="hint">現金の出し入れと実査は、「設定」の「機能の切り替え」で現金出納帳を有効にすると、ここに出ます。</p>
      )}
    </div>
  );
}
