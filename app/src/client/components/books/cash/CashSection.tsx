import { useCallback, useState } from 'react';
import type { BooksMe } from '../../../../shared/books';
import type { CashScreen } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { CashCount } from './CashCount';
import { CashEntries } from './CashEntries';
import { CashSettings } from './CashSettings';
import './cash.css';

// 現金 (現金出納帳・金庫, 担当 B, 2026-12-04): a part of 会計 after the switch to the single-entry book (版 '2'), on
// while its switch 'cash' is on. Used on a phone at the safe as much as on a PC. Its views, most used first: 出し入れ
// (what waits for a check, the form, the year's movements), 実査 (counting the safe), and 現金の設定 for 会計の確定.
// Since 2026-12-11 it is a part of 口座 (AccountsSection), under the cards of the accounts that show the balances and the
// year: its own 出納帳 view went to レポート › 出納帳 (one 出納帳 for every account, printable there), and its 設定 is
// called 現金の設定, apart from 会計's tab 設定.

const VIEWS = [
  { key: 'entries', label: '出し入れ' },
  { key: 'count', label: '実査' },
  { key: 'settings', label: '現金の設定' },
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

export function CashSection({ year, onChanged }: { me: BooksMe; year: number; onChanged: () => void }) {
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
      // a private window: the view is not remembered, nothing else changes
    }
  };
  const views = VIEWS.filter((v) => v.key !== 'settings' || screen?.me.canEdit === true);
  const current = views.some((v) => v.key === view) ? view : 'entries';

  return (
    <section className="pay-view cash" data-testid="cash-view" aria-labelledby="cash-head">
      <h3 id="cash-head" className="cash-head">
        現金
      </h3>
      <p className="hint cash-lead" data-testid="cash-lead">
        金庫の現金の出し入れを「出し入れ」で登録し、「実査」で金庫の現金を数えて帳簿の残高と比べます。
      </p>
      <nav className="cash-tabs" aria-label="現金の画面">
        {views.map((v) => (
          <button key={v.key} type="button" aria-pressed={current === v.key} onClick={() => choose(v.key)} data-testid={`cash-tab-${v.key}`}>
            {v.key === 'entries' && screen && screen.pending.length > 0 ? `${v.label}（確認待ち ${screen.pending.length}）` : v.label}
          </button>
        ))}
      </nav>
      <LoadStatus loader={loader} what="現金" />
      {screen && current === 'entries' && <CashEntries key={`${year}-${screen.settings.version}`} screen={screen} onChanged={changed} />}
      {screen && current === 'count' && <CashCount key={year} screen={screen} onChanged={changed} />}
      {screen && current === 'settings' && screen.me.canEdit && <CashSettings key={screen.settings.version} screen={screen} onSaved={changed} />}
    </section>
  );
}
