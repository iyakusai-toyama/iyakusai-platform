import { useCallback, useEffect, useRef, useState } from 'react';
import { bankOf, yen, type AccountView, type BooksMe, type BooksSettings } from '../../../../shared/books';
import type { LedgerReport } from '../../../../shared/books-ledger-reports';
import { diffWords, reconcileParts, type StatementAccountView, type StatementsOverview } from '../../../../shared/books-statements';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import type { BooksSection } from '../BooksView';
import { openCashbookOf } from '../ledger/cashbookHandoff';
import { openLedgerWith } from '../ledger/ledgerHandoff';
import { dayInJapan } from '../statements/statementActions';
import { StatementsPanel } from '../statements/StatementsPanel';
import { BooksPageHeader } from '../ui/BooksPageHeader';
import { cardName, groupAccounts } from './accountGroups';
import './accounts.css';

// 銀行明細 / 口座 (v2 再構成 2026-12-18):
// - 現金（金庫）は独立画面 CashSection へ分離。
// - 明細から記帳 (statements) が有効のときは、銀行口座切替ストリップ + 1行の残高対比バー + 明細テーブルへ純化し、
//   全口座カード群で作業領域を押し下げない。出納帳リンクは「帳簿」の口座フィルタ（出納帳モード）へ直行する。

const BANK_HELP = [
  '銀行の明細を取り込んで 1 行ずつ帳簿と結び付け、残高が合うことを確認します。',
  '銀行の明細（銀行の連携・CSV）の取り込み口はここ 1 か所に統一されています。',
  '前例・ルールどおりの登録と、同じ日・同じ金額の帳簿の取引との結び付けは、行のボタン 1 つ。請求・立替・未払・支払予定との結び付けは、行を開いて中身を確かめてから押します。',
  '差額があるときは「銀行と帳簿の残高の比較」から日別の内訳や出納帳を見比べられます。',
];

export function AccountsSection({
  me,
  year,
  onChanged,
  onSection,
  focus,
}: {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  onChanged: () => void;
  onSection: (section: BooksSection) => void;
  focus?: 'statements';
}) {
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
  const loadAccounts = useCallback((signal: AbortSignal) => api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, signal), []);
  const accountsList = useLoader(loadAccounts).data?.accounts ?? [];
  const named = new Map<string, AccountView>(accountsList.map((a) => [a.id, a]));
  const changed = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const r = loader.data;
  const stmtOf = new Map((overview.data?.accounts ?? []).filter((a) => !a.cash).map((a) => [a.accountId, a]));
  const cashIds = new Set((overview.data?.accounts ?? []).filter((a) => a.cash).map((a) => a.accountId));
  const isCash = (id: string) => cashIds.has(id) || ['現金', '小口現金'].includes(named.get(id)?.name ?? '');
  // The other side of a move from a bank line (ATM の預け入れ・引き出し), filled in when there is one cash account in use.
  const activeCash = (overview.data?.accounts ?? []).filter((a) => a.cash && a.active);
  const moveCashId = activeCash.length === 1 ? activeCash[0]!.accountId : null;
  const groups = groupAccounts(r?.balances ?? [], named, isCash);

  const titleOf = (b: { accountId: string; title: string }) => {
    const a = named.get(b.accountId);
    return a ? { ...cardName(a), bank: bankOf(a) } : { title: b.title, formal: null, bank: null };
  };

  const banks = groups
    .flatMap((g) => g.items)
    .map((b) => ({ b, s: stmtOf.get(b.accountId) }))
    .filter((x): x is { b: LedgerReport['balances'][number]; s: StatementAccountView } => x.s !== undefined);

  const [chosen, setChosen] = useState<string | null>(null);
  /** The parts of the difference pressed on the bar: 残高照合 below shows them. */
  const [askParts, setAskParts] = useState(0);
  const selectedEntry = banks.find((x) => x.s.accountId === chosen) ?? banks.find((x) => x.s.counts.open > 0) ?? banks[0] ?? null;
  const selected = selectedEntry?.s ?? null;
  const selectedBalance = selectedEntry?.b ?? null;

  const panelRef = useRef<HTMLDivElement>(null);
  const focused = useRef(false);
  useEffect(() => {
    if (focus !== 'statements' || focused.current || !selected) return;
    focused.current = true;
    panelRef.current?.scrollIntoView?.({ block: 'start' });
  }, [focus, selected]);

  const openTx = (txId: string) => {
    openLedgerWith({ txId });
    onSection('ledger');
  };
  const openCashbook = (accountId: string) => {
    openLedgerWith({ accountId });
    onSection('ledger-view');
  };

  if (statementsOn) {
    const sb = selected?.statementBalance ?? null;
    const parts = sb ? reconcileParts(sb) : [];
    const diffZero = sb !== null && sb.diffYen === 0 && parts.length === 0;
    const unexplained = sb !== null && sb.unexplainedYen !== 0;
    const selectedName = selectedBalance ? titleOf(selectedBalance) : null;

    return (
      <div className="pay-view money-accounts" data-testid="money-accounts">
        <BooksPageHeader
          title="銀行明細"
          purpose="入出金を取り込み、請求・立替・帳簿の記録と結び付けて残高を合わせます"
          help={BANK_HELP}
        />
        <LoadStatus loader={loader} what="口座の残高" />
        <LoadStatus loader={overview} what="明細" />

        {banks.length > 0 && (
          <div className="books-v2-acc-strip" role="group" aria-label="銀行口座の切り替え">
            {banks.map(({ b, s }) => {
              const name = titleOf(b);
              const number = named.get(b.accountId)?.accountNumber ?? '';
              const isSelected = selected?.accountId === b.accountId;
              return (
                <button
                  key={b.accountId}
                  type="button"
                  className="books-v2-acc-pill"
                  aria-pressed={isSelected}
                  onClick={() => setChosen(b.accountId)}
                  data-testid="money-accounts-pick"
                >
                  {/* The bank over the name (2026-12-26): a 表示名 (「メインバンク」) does not say which bank it is. */}
                  <span className="books-v2-acc-name">
                    {name.bank && (
                      <span className="books-v2-acc-sub" data-testid="money-accounts-bank">
                        {name.bank}
                      </span>
                    )}
                    <span>
                      {name.title}
                      {number && (
                        <>
                          {' '}
                          <span className="books-v2-acc-sub" data-testid="money-accounts-number">
                            {number}
                          </span>
                        </>
                      )}
                    </span>
                  </span>
                  <span className={`books-v2-badge ${s.counts.open === 0 ? 'is-info' : ''}`} data-testid="money-accounts-open">
                    {s.counts.open > 0 ? `未処理 ${s.counts.open}` : '0'}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {selected && selectedBalance && selectedName && (
          // One row (H1 of 記帳テストの指摘_v1, 2026-12-19): the account by its name, each figure with its name beside it,
          // so the lines to deal with start on the first screen of a laptop.
          <div className={`books-v2-status-bar stmt-status-compact ${diffZero ? 'is-ok' : unexplained ? 'is-warn' : ''}`} data-testid="money-accounts-card">
            <div className="books-v2-metrics">
              <strong className="stmt-status-name" data-testid="money-accounts-name">
                {selectedName.bank && <span className="stmt-status-bank">{selectedName.bank} </span>}
                {selectedName.title}
              </strong>
              <div className="books-v2-metric">
                <span className="books-v2-metric-label">銀行明細の残高{sb ? `（${sb.date}）` : ''}</span>
                <span className="books-v2-metric-value">{sb ? yen(sb.statementYen) : '—'}</span>
              </div>
              <div className="books-v2-metric">
                <span className="books-v2-metric-label">帳簿の残高</span>
                <span className="books-v2-metric-value">{yen(selectedBalance.balanceYen)}</span>
              </div>
              <div className="books-v2-metric" data-testid="money-accounts-diff">
                <span className="books-v2-metric-label">{sb ? `${sb.date} の帳簿との差` : '差額'}</span>
                <span className="books-v2-metric-value">{!sb ? '—' : diffZero ? '0円（一致）' : diffWords(sb.diffYen)}</span>
              </div>
            </div>
            {/* 最後の取り込み on the second row (2026-12-20): the difference, said with the books as the subject, is longer. */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              {selected.lastImportAt && (
                <div className="books-v2-metric">
                  <span className="books-v2-metric-label">最後の取り込み</span>
                  <span className="books-v2-metric-value is-small">{dayInJapan(selected.lastImportAt)}</span>
                </div>
              )}
              {parts.length > 0 && (
                <button type="button" className="pay-badge partial" onClick={() => setAskParts((n) => n + 1)} data-testid="money-accounts-diff-parts">
                  {parts.join('・')}
                  <span aria-hidden="true"> ›</span>
                </button>
              )}
              <button type="button" className="link-button pay-link" onClick={() => openCashbook(selected.accountId)}>
                この口座の出納帳 ›
              </button>
            </div>
          </div>
        )}

        {selected && overview.data && (
          <div ref={panelRef}>
            <StatementsPanel
              key={selected.accountId}
              account={selected}
              accounts={accountsList}
              imports={overview.data.imports}
              cashAccountId={moveCashId}
              me={me}
              closedThrough={r?.closedThrough ?? null}
              onChanged={changed}
              onTx={openTx}
              askParts={askParts}
              onCashbook={(day) => {
                openCashbookOf(selected.accountId, day ? { from: day, to: day } : undefined);
                onSection('reports');
              }}
            />
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pay-view money-accounts" data-testid="money-accounts">
      <BooksPageHeader title="口座" purpose="口座ごとの帳簿残高を確認します。押すと出納帳（帳簿）が開きます" />
      <LoadStatus loader={loader} what="口座の残高" />
      {r && r.balances.length === 0 && <p className="hint">口座（現金・預金）の科目がまだありません。「会計設定」で口座を追加してください。</p>}
      {r && r.balances.length > 0 && (
        <section aria-labelledby="accounts-balances-head">
          <h3 id="accounts-balances-head" className="sr-only">
            口座ごとの残高
          </h3>
          {groups.map((g) => (
            <div key={g.key} className="money-accounts-group" data-testid="money-accounts-group">
              {groups.length > 1 && <h4 className="money-accounts-group-head">{g.heading}</h4>}
              <ul className="money-accounts-cards">
                {g.items.map((b) => {
                  const name = titleOf(b);
                  const number = named.get(b.accountId)?.accountNumber ?? '';
                  return (
                    <li key={b.accountId} className="money-accounts-card" data-testid="money-accounts-card">
                      <button type="button" className="money-accounts-pick" onClick={() => openCashbook(b.accountId)}>
                        <span className="money-accounts-title">
                          <span className="money-accounts-name">{name.title}</span>
                          {name.formal && <span className="money-accounts-formal">{name.formal}</span>}
                          {number && (
                            <span className="money-accounts-number" data-testid="money-accounts-number">
                              口座番号 {number}
                            </span>
                          )}
                        </span>
                        <span className="money-accounts-figure">
                          <span className="money-accounts-k">帳簿の残高</span>
                          <span className="money-accounts-amount pay-amount">{yen(b.balanceYen)}</span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
          {r.balances.length > 1 && (
            <p className="money-accounts-total" data-testid="money-accounts-total">
              帳簿の残高の合計 <strong className="pay-amount">{yen(r.balancesTotalYen)}</strong>
            </p>
          )}
        </section>
      )}
    </div>
  );
}
