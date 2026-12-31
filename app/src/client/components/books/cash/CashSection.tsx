import { useCallback, useState } from 'react';
import { yen, type BooksMe } from '../../../../shared/books';
import type { CashScreen } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import type { BooksSection } from '../BooksView';
import { openClaimsWith } from '../claims/claimsHandoff';
import { openLedgerWith } from '../ledger/ledgerHandoff';
import { BooksPageHeader } from '../ui/BooksPageHeader';
import { CashCount } from './CashCount';
import { CashEntries } from './CashEntries';
import './cash.css';

// 現金（金庫）(v2 独立画面, 2026-12-18):
// - 口座タブから独立し、金庫の出し入れ・2人目確認・金種実査に純化。
// - 「現金の設定」は「会計設定 › 記帳・照合ルール」へ移管したため、画面内は 2 タブ（出し入れ / 金種実査）。
// - 2026-12-20（記帳テスト B-4）：出し入れのフォームに、手渡しのレシートをその場で現金で返したときは立替精算の［代わりに登録］
//   から記録する案内（押すと、その場で返金した を選んだ形で開く）。
// - 2026-12-21（区分の再編）：witness＝申請の「現金の出し入れの確認」。会計を見るだけの人が、ほかの人の登録した確認待ちの出し入れを
//   確認・差し戻す（記録・実査・設定・残高は出さない）。会計課は今までどおり編集・記帳の 現金（金庫） で確認する。
// - 2026-12-31：確認できるのは、立ち会った人として選ばれた人だけでなく、登録した人以外の「会計を見る」の全員。

const VIEWS = [
  { key: 'entries', label: '出し入れ' },
  { key: 'count', label: '金種実査' },
] as const;
type View = (typeof VIEWS)[number]['key'];

const STORE_KEY = 'books-cash-view';
const remembered = (): View => {
  try {
    const v = sessionStorage.getItem(STORE_KEY);
    return VIEWS.some((x) => x.key === v) ? (v as View) : 'entries';
  } catch {
    return 'entries';
  }
};

const WITNESS_HELP = [
  '金庫の現金の出し入れのうち、基準金額以上のものは、登録した人とは別の人が確認するまで「確認待ち」です。',
  'あなたが確認できる出し入れが出ます。金額と中身が合っていれば［確認する］、違っていれば理由を書いて差し戻します。',
];

const HELP = [
  '金庫の現金の出し入れを記録し、基準金額以上の記録は、登録した人とは別の人（「会計を見る」の権限がある人）が確認します。',
  '月末は「金種実査」タブで金種ごとの枚数を入力し、帳簿残高との差額がないか確かめます。',
  '現金確認の基準金額や対象口座は「会計設定 › 記帳のルール」で変更できます。',
];

export function CashSection({
  year,
  onChanged,
  onSection,
  witness = false,
}: {
  me: BooksMe;
  year: number;
  onChanged: () => void;
  onSection?: (s: BooksSection) => void;
  /** 申請's 現金の出し入れの確認: only the movements this person can check or send back, nothing else of 現金. */
  witness?: boolean;
}) {
  const [view, setView] = useState<View>(remembered);
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<CashScreen>('GET', `/api/books/ledger/cash?fiscalYear=${year}`, undefined, signal);
    },
    [year, refresh],
  );
  const loader = useLoader(load);
  const screen = loader.data;
  const changed = () => {
    setRefresh((n) => n + 1);
    onChanged();
  };
  const choose = (v: View) => {
    setView(v);
    try {
      sessionStorage.setItem(STORE_KEY, v);
    } catch {
      // private window
    }
  };
  const current = VIEWS.some((v) => v.key === view) ? view : 'entries';
  const totalCash = screen ? screen.cashAccounts.reduce((s, a) => s + a.balanceYen, 0) : 0;
  const firstCashId = screen?.cashAccounts[0]?.accountId ?? null;

  if (witness) {
    return (
      <section className="pay-view cash" data-testid="cash-witness-view">
        <BooksPageHeader title="現金の出し入れの確認" purpose="ほかの人が登録した金額の大きい現金の出し入れを確かめ、確認するか差し戻します" help={WITNESS_HELP} />
        <LoadStatus loader={loader} what="現金" />
        {screen && <CashEntries key={`${year}-${screen.settings.version}`} screen={screen} onChanged={changed} witnessOnly />}
      </section>
    );
  }

  return (
    <section className="pay-view cash" data-testid="cash-view">
      <BooksPageHeader title="現金（金庫）" purpose="金庫の現金の出し入れを記録し、実査で残高を合わせます" help={HELP} />

      {screen && (
        <div className="books-v2-status-bar" data-testid="cash-status-bar">
          <div className="books-v2-metrics">
            <div className="books-v2-metric">
              <span className="books-v2-metric-label">帳簿の現金残高</span>
              <span className="books-v2-metric-value">{yen(totalCash)}</span>
            </div>
            <div className="books-v2-metric">
              <span className="books-v2-metric-label">2人目確認待ち</span>
              <span className="books-v2-metric-value">{screen.pending.length} 件</span>
            </div>
          </div>
          {firstCashId && onSection && (
            <button
              type="button"
              className="link-button pay-link"
              data-testid="cash-open-cashbook"
              onClick={() => {
                openLedgerWith({ accountId: firstCashId });
                onSection('ledger-view');
              }}
            >
              現金出納帳を見る ›
            </button>
          )}
        </div>
      )}

      <nav className="books-v2-utabs" aria-label="現金の画面" role="tablist">
        {VIEWS.map((v) => (
          <button
            key={v.key}
            type="button"
            role="tab"
            className="books-v2-utab"
            aria-selected={current === v.key}
            aria-pressed={current === v.key}
            onClick={() => choose(v.key)}
            data-testid={`cash-tab-${v.key}`}
          >
            {v.label}
            {v.key === 'entries' && screen && screen.pending.length > 0 && <span className="books-v2-utab-count">{screen.pending.length}</span>}
          </button>
        ))}
      </nav>
      <LoadStatus loader={loader} what="現金" />
      {screen && current === 'entries' && (
        <CashEntries
          key={`${year}-${screen.settings.version}`}
          screen={screen}
          onChanged={changed}
          onClaimOnTheSpot={
            onSection
              ? () => {
                  openClaimsWith({ onBehalf: true, spot: true });
                  onSection('claims-review');
                }
              : undefined
          }
        />
      )}
      {screen && current === 'count' && <CashCount key={year} screen={screen} onChanged={changed} />}
    </section>
  );
}
