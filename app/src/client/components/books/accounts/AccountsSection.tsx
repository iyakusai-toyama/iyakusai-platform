import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react';
import { yen, type AccountView, type BooksMe, type BooksSettings } from '../../../../shared/books';
import type { LedgerReport } from '../../../../shared/books-ledger-reports';
import { reconcileParts, type StatementAccountView, type StatementsOverview } from '../../../../shared/books-statements';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import type { BooksSection } from '../BooksView';
import { CashSection } from '../cash/CashSection';
import { YearSelect } from '../common';
import { openCashbookOf } from '../ledger/cashbookHandoff';
import { dayInJapan } from '../statements/statementActions';
import { StatementsPanel } from '../statements/StatementsPanel';
import { diffWords } from '../statements/StatementsReconcile';
import { cardName, groupAccounts } from './accountGroups';
import './accounts.css';

// 口座 (2026-12-11, 委員長の決定・docs/ui-guidelines.md §11): where the money of each account (the bank accounts and the
// cash) is dealt with, after freee会計's 口座. A card for each money account with its balance at the end of the day
// レポート shows first (today, or the year's last day), each opening that account's 出納帳 in レポート; and 現金
// (出し入れ・実査・現金の設定, its switch 'cash' on), which was a tab of its own. The figures come from
// GET /api/books/ledger/report, counted by ledger/read.ts as 残高と予算 counts them.
// 明細から記帳 (A-3, 2026-12-12, its switch 'statements' on): a bank account's card also shows its statement — the
// statement's balance on its last line and the difference from the book's balance that day, the 未処理 lines and the
// last import — and selects the account; its statement (StatementsPanel) opens under the cards. 出納帳 is then a link
// of its own on the card. Cash accounts keep their card as it was (their money is counted at the safe).
// The card's 差 is 残高照合's last day (A-4a, 2026-12-12), with its parts when it differs.
// The cards in groups (2026-12-12, accountGroups.ts): 現金 on a row of its own, then each bank under its name, every
// card of the same width; a card is named by the account's 表示名 when it has one, and shows its 口座番号 when it has one.
// Said on the screen (2026-12-13, 委員長「口座の照合って何と何を照合するのか、ユーザーが何をするのかぱっと見でわかりづらい」):
// a line under the title on what the screen is for and what is done here; every card names its big figure 帳簿の残高
// (it was said to the screen reader only), the statement's figure 銀行の明細の残高, and the 差 says which is more.

export function AccountsSection({
  me,
  year,
  onYear,
  onChanged,
  onSection,
  focus,
}: {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  onChanged: () => void;
  onSection: (section: BooksSection) => void;
  /** Opened from やること's 未処理の明細 (#/books/statements): the statement comes into view. */
  focus?: 'statements';
}) {
  // Read again after a movement of 現金 or a statement line is written: the cards show the balances.
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<LedgerReport>('GET', `/api/books/ledger/report?fiscalYear=${year}`, undefined, signal);
    },
    [year, refresh],
  );
  const loader = useLoader(load);
  const statementsOn = (me.features as Record<string, boolean> | undefined)?.statements === true;
  const loadOverview = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return statementsOn ? api<StatementsOverview>('GET', '/api/books/ledger/statements', undefined, signal) : Promise.resolve(null);
    },
    [statementsOn, refresh],
  );
  const overview = useLoader(loadOverview);
  // The accounts (their names, sub-accounts and 表示名): the cards' groups and names, and the statement's forms.
  const loadAccounts = useCallback((signal: AbortSignal) => api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal), []);
  const accountsList = useLoader(loadAccounts).data?.accounts ?? [];
  const named = new Map<string, AccountView>(accountsList.map((a) => [a.id, a]));
  const changed = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const r = loader.data;
  const cashOn = (me.features as Record<string, boolean> | undefined)?.cash === true;
  const stmtOf = new Map((overview.data?.accounts ?? []).filter((a) => !a.cash).map((a) => [a.accountId, a]));
  const cashIds = new Set((overview.data?.accounts ?? []).filter((a) => a.cash).map((a) => a.accountId));
  // 現金: the accounts 現金出納帳 counts (when 口座の明細 says so), else those named 現金・小口現金 (AI の案).
  const isCash = (id: string) => cashIds.has(id) || ['現金', '小口現金'].includes(named.get(id)?.name ?? '');
  const groups = groupAccounts(r?.balances ?? [], named, isCash);
  // Any card with a statement: every group's cards take that card's width, so the columns line up from row to row.
  const wide = (r?.balances ?? []).some((b) => stmtOf.has(b.accountId));
  const titleOf = (b: { accountId: string; title: string }) => {
    const a = named.get(b.accountId);
    return a ? cardName(a) : { title: b.title, formal: null };
  };
  /** The card's name: its 表示名 (or the account's name), the 弥生 name under a 表示名, and the 口座番号 when it has one. */
  const cardTitle = (b: { accountId: string; title: string }) => {
    const name = titleOf(b);
    const number = named.get(b.accountId)?.accountNumber ?? '';
    return (
      <span className="money-accounts-title">
        <span className="money-accounts-name">{name.title}</span>
        {name.formal && <span className="money-accounts-formal">{name.formal}</span>}
        {number && (
          <span className="money-accounts-number" data-testid="money-accounts-number">
            口座番号 {number}
          </span>
        )}
      </span>
    );
  };
  // The bank accounts without a 表示名: the hint below the cards says where to give them one.
  const unnamed = groups.some((g) => g.key.startsWith('bank:') && g.items.some((b) => !named.get(b.accountId)?.label.trim()));
  const banks = groups.flatMap((g) => g.items).map((b) => stmtOf.get(b.accountId)).filter((a): a is StatementAccountView => a !== undefined);
  // The account whose statement is open: the one chosen, else the first with 未処理 lines, else the first bank account.
  const [chosen, setChosen] = useState<string | null>(null);
  const selected = banks.find((a) => a.accountId === chosen) ?? banks.find((a) => a.counts.open > 0) ?? banks[0] ?? null;
  const panelRef = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (focus !== 'statements' || focused.current || !selected) return;
    focused.current = true;
    panelRef.current?.scrollIntoView?.({ block: 'start' });
  }, [focus, selected]);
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
      <p className="books-lead" data-testid="money-accounts-lead">
        {statementsOn
          ? 'ネットバンキングの入出金明細（銀行の明細）を取り込み、1 行ずつ帳簿の取引と結び付けて、帳簿の残高を銀行の残高に合わせる画面です。'
          : '口座（銀行・現金）ごとの帳簿の残高です。カードを押すと、その口座の出納帳（出入りの一覧）が開きます。'}
        {cashOn && '現金は下の「現金」で出し入れを登録し、金庫の現金を数えて（実査）帳簿と合わせます。'}
      </p>
      <LoadStatus loader={loader} what="口座の残高" />
      {statementsOn && <LoadStatus loader={overview} what="明細" />}
      {r && r.balances.length === 0 && <p className="hint">口座（現金・預金）の科目がまだありません。「設定」で口座の印を付けた科目を追加してください。</p>}
      {r && r.balances.length > 0 && (
        <section aria-labelledby="accounts-balances-head">
          <h3 id="accounts-balances-head" className="sr-only">
            口座ごとの残高
          </h3>
          {groups.map((g) => (
            <div key={g.key} className="money-accounts-group" data-testid="money-accounts-group">
              {groups.length > 1 && <h4 className="money-accounts-group-head">{g.heading}</h4>}
              <ul className={`money-accounts-cards ${wide ? 'has-stmt' : ''}`}>
                {g.items.map((b) => {
                  const s = stmtOf.get(b.accountId);
                  const name = titleOf(b);
                  const number = named.get(b.accountId)?.accountNumber ?? '';
                  if (!s) {
                    return (
                      <li key={b.accountId} className="money-accounts-card" data-testid="money-accounts-card">
                        <a href="#/books/reports" onClick={open(b.accountId)} aria-label={`${name.title}${number ? `（口座番号 ${number}）` : ''}：帳簿の残高 ${yen(b.balanceYen)}。出納帳を見る`}>
                          {cardTitle(b)}
                          <span className="money-accounts-figure">
                            <span className="money-accounts-k">帳簿の残高</span>
                            <span className="money-accounts-amount pay-amount">{yen(b.balanceYen)}</span>
                          </span>
                          <span className="money-accounts-go" aria-hidden="true">
                            <span className="money-accounts-go-text">出納帳を見る</span> ›
                          </span>
                        </a>
                      </li>
                    );
                  }
                  const sb = s.statementBalance;
                  const parts = sb ? reconcileParts(sb) : [];
                  const isSelected = selected?.accountId === b.accountId;
                  return (
                    <li key={b.accountId} className="money-accounts-card has-stmt" data-selected={isSelected} data-testid="money-accounts-card">
                      <button type="button" className="money-accounts-pick" aria-pressed={isSelected} onClick={() => setChosen(b.accountId)} data-testid="money-accounts-pick">
                        {cardTitle(b)}
                        <span className="money-accounts-figure">
                          <span className="money-accounts-k">帳簿の残高</span>
                          <span className="money-accounts-amount pay-amount">{yen(b.balanceYen)}</span>
                        </span>
                        <span className="money-accounts-stmt">
                          <span className="money-accounts-k">銀行の明細の残高</span>
                          <span>{sb ? `${yen(sb.statementYen)}（${sb.date}）` : '—'}</span>
                          <span className="money-accounts-k">差</span>
                          <span className={sb && sb.unexplainedYen !== 0 ? 'stmt-diff' : ''} data-testid="money-accounts-diff">
                            {!sb ? '—' : sb.diffYen === 0 && parts.length === 0 ? `なし（${sb.date} の帳簿と同じ）` : `${diffWords(sb.diffYen)}（${sb.date} の帳簿との差）`}
                          </span>
                          {parts.length > 0 && (
                            <>
                              <span className="money-accounts-k">内訳</span>
                              <span data-testid="money-accounts-diff-parts">{parts.join('・')}</span>
                            </>
                          )}
                          <span className="money-accounts-k">未処理</span>
                          <span data-testid="money-accounts-open">{`${s.counts.open} 件`}</span>
                          <span className="money-accounts-k">最後の取り込み</span>
                          <span>{s.lastImportAt ? dayInJapan(s.lastImportAt) : 'まだありません'}</span>
                        </span>
                      </button>
                      <a href="#/books/reports" onClick={open(b.accountId)}>
                        出納帳を見る ›
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {unnamed && me.canEdit && (
            <p className="hint" data-testid="money-accounts-name-hint">
              口座に「メインバンク」などの名前や口座番号を出すには、「設定」でその科目を開き、「画面での名前」と「口座番号」に入力します（弥生会計の科目の名前は変わりません）。
            </p>
          )}
          {r.balances.length > 1 && (
            <p className="money-accounts-total" data-testid="money-accounts-total">
              帳簿の残高の合計 <strong className="pay-amount">{yen(r.balancesTotalYen)}</strong>
            </p>
          )}
        </section>
      )}
      {selected && overview.data && (
        <div ref={panelRef}>
          <StatementsPanel
            key={selected.accountId}
            account={selected}
            accounts={accountsList}
            imports={overview.data.imports}
            me={me}
            closedThrough={r?.closedThrough ?? null}
            onChanged={changed}
            onCashbook={(day) => {
              openCashbookOf(selected.accountId, { from: day, to: day });
              onSection('reports');
            }}
          />
        </div>
      )}
      {cashOn ? (
        <CashSection me={me} year={year} onChanged={changed} />
      ) : (
        me.canEdit && <p className="hint">現金の出し入れと実査は、「設定」の「機能の切り替え」で現金出納帳を有効にすると、ここに出ます。</p>
      )}
    </div>
  );
}
