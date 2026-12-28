import { useCallback, type MouseEvent } from 'react';
import { yen, type BooksMe, type BooksSummary } from '../../../shared/books';
import { MONTH_CLOSE_FEATURE, type MonthCloseView } from '../../../shared/books-month-close';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import type { BooksGroup, BooksSection, BooksSectionDef, BooksSummaryState } from './BooksView';
import { YearSelect } from './common';
import { movesWords } from './ledger/balancesWords';
import { openLedgerWith } from './ledger/ledgerHandoff';
import { openSettingsAt } from './settingsHandoff';
import { BooksPageHeader } from './ui/BooksPageHeader';

// ホーム / やること (2026-12-05 / v2 再構成 2026-12-18):
// - 版 '2'（単式）: 状況把握コックピット。右上主役 CTA「＋ 取引を記帳」、要対応キュー、月次締め 1 行進捗バー、
//   2 カラム概況（口座別残高→帳簿の出納帳モード直行 / 今年度の収支サマリー）。左サイドナビと重複する画面案内カードは出さない。
// - 版 '1'（旧仕訳帳）: 従来の「やること」画面を互換維持。

const GROUP_HEADS: Record<Exclude<BooksGroup, 'home'>, string> = {
  edit: '記録する・処理する（編集・記帳）',
  view: '見る（閲覧）',
  apply: '会計課に出す（申請）',
  settings: '設定と弥生',
};

const HOME_HELP = [
  '上から順に「いま対応が必要なもの」を片付けると、月末の締めがスムーズに進みます。',
  '口座名を押すと、その口座の出納帳（残高列つきの帳簿）が開きます。',
];

/** The day the balances of the summary are of: today, or the year's last (first) day for a year that is over (to come). */
const balancesDay = (d: BooksSummary) => (d.today < d.from ? d.from : d.today > d.to ? d.to : d.today);

/**
 * Why the year's 収入・支出 and the balances do not meet (2026-12-28, 練習場の声「1兆円がホームで正しく反映されない」: a
 * 収入 dated next week is in the year's 収入, and in the balance only when its day comes).
 */
function AheadNote({ data }: { data: BooksSummary }) {
  if (!data.ahead || data.ahead.count === 0) return null;
  return (
    <p className="hint" data-testid="books-home-ahead">
      {`これからの日付の取引 ${movesWords(data.ahead)} は、口座の残高にはまだ入っていません。その日が来ると入ります。`}
    </p>
  );
}

function MonthCloseSummaryBar({ onOpen, label }: { onOpen: () => void; label: string }) {
  const load = useCallback((signal: AbortSignal) => api<MonthCloseView>('GET', '/api/books/ledger/month-close', undefined, signal), []);
  const loader = useLoader(load);
  const v = loader.data;
  if (!v) return null;
  const t = v.target;
  const done = t.checks.filter((c) => c.state === 'ok').length;
  const leftLabels = t.checks
    .filter((c) => c.state === 'open')
    .map((c) => c.label)
    .slice(0, 2)
    .join('・');
  return (
    <div className={`books-v2-status-bar ${t.ready ? 'is-ok' : ''}`} data-testid="books-home-month-close">
      <div>
        <strong>{`${t.rangeLabel}の締め進捗：${t.checks.length}項目中 ${done}項目済み`}</strong>
        <span style={{ color: 'var(--muted)', marginLeft: 8, fontSize: 13 }}>
          {leftLabels ? `残り：${leftLabels}` : t.ready ? '締めを実行できます' : `${t.closableFrom} から締められます`}
        </span>
      </div>
      <button type="button" className="secondary" onClick={onOpen} data-testid="books-home-open-month-close">
        {label}を開く ›
      </button>
    </div>
  );
}

export function TodoSection({
  me,
  year,
  onYear,
  summary,
  sections,
  groups,
  onSection,
}: {
  me: BooksMe;
  year: number;
  onYear: (year: number) => void;
  summary: BooksSummaryState;
  sections: readonly BooksSectionDef[];
  groups: (sections: readonly BooksSectionDef[]) => { group: BooksGroup; sections: BooksSectionDef[] }[];
  onSection: (section: BooksSection) => void;
  onChanged: () => void;
}) {
  const data: BooksSummary | null = summary.data;
  const isLedger = me.bookMode === 'ledger';
  const monthClose = isLedger && (me.features as Record<string, boolean> | undefined)?.[MONTH_CLOSE_FEATURE] === true;
  const go = (key: BooksSection) => (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    // What waits in 会計設定 is a file of 会計帳簿（原本・控え） to choose, or one that could not be written: in its 外部連携.
    if (key === 'settings' && (data?.sectionCounts.settings ?? 0) > 0) openSettingsAt('external');
    onSection(key);
  };
  const waiting = data ? sections.map((s) => ({ s, count: s.count ? s.count(data) : 0 })).filter((w) => w.count > 0) : [];
  const has = (key: BooksSection) => sections.some((s) => s.key === key);
  const tabs = sections.filter((s) => !s.tab || !sections.some((t) => t.key === s.tab));
  const balance = data ? data.balances.reduce((sum, b) => sum + b.balanceYen, 0) : 0;

  if (isLedger) {
    const openNewTx = () => {
      openLedgerWith({ openNew: true });
      onSection('ledger');
    };
    // The 出納帳 is read in 閲覧's 帳簿（取引一覧） (2026-12-21): nothing there changes a record.
    const openCashbook = (accountId: string) => {
      openLedgerWith({ accountId });
      onSection(has('ledger-view') ? 'ledger-view' : 'ledger');
    };

    return (
      <div className="pay-view" data-testid="books-todo">
        <BooksPageHeader
          title="ホーム"
          purpose={`${data ? `${data.fiscalYear}年度（${data.from}〜${data.to}）` : `${year}年度`}の${me.canEdit ? '要対応と' : ''}財政状況をひと目で確認します`}
          primary={
            me.canEdit && has('ledger') ? (
              <button type="button" onClick={openNewTx} data-testid="books-home-new-tx">
                ＋ 取引を記帳
              </button>
            ) : undefined
          }
          help={me.canEdit ? HOME_HELP : HOME_HELP.slice(1)}
        />

        {/* 会計課's work (2026-12-21); a member who only reads sees it only when something waits for them (現金の立ち会い確認). */}
        {(me.canEdit || waiting.length > 0) && (
          <section className="books-v2-surface" aria-labelledby="todo-waiting">
            <h3 id="todo-waiting" style={{ margin: '0 0 10px' }}>
              いま対応が必要なもの
            </h3>
            {(summary.loading || summary.error || summary.cancelled) && <LoadStatus loader={summary} what="件数" />}
            {data && !summary.error && waiting.length === 0 && (
              <p className="books-todo-none" data-testid="books-todo-none">
                いま対応が必要なものはありません。
              </p>
            )}
            {waiting.length > 0 && (
              <ul className="books-todo-list">
                {waiting.map(({ s, count }) => (
                  <li key={s.key}>
                    <a href={`#/books/${s.key}`} onClick={go(s.key)} data-testid={`books-todo-${s.key}`}>
                      <span className="books-todo-what">{s.countMeaning ?? s.label}</span>
                      <span className="books-todo-count">{count} 件</span>
                      <span className="books-todo-go">
                        {s.label}を開く<span aria-hidden="true"> ›</span>
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {monthClose && (has('month-close') || has('month-report')) && (
          <MonthCloseSummaryBar label={has('month-close') ? '月次締め' : '月次の報告'} onOpen={() => onSection(has('month-close') ? 'month-close' : 'month-report')} />
        )}

        {data && (
          <div className="books-v2-grid-2">
            <section className="books-v2-surface" aria-labelledby="todo-balances">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 8 }}>
                <h3 id="todo-balances" style={{ margin: 0 }}>
                  口座ごとの現在残高
                </h3>
                <span style={{ fontSize: 14, color: 'var(--muted)' }} data-testid="books-home-through">
                  {`${balancesDay(data)} の時点`}
                </span>
                <span style={{ fontSize: 14, color: 'var(--muted)' }}>合計 {yen(balance)}</span>
              </div>
              {data.balances.length === 0 ? (
                <p className="hint">口座がまだありません。</p>
              ) : (
                <table className="books-table" style={{ maxWidth: 'none' }}>
                  <thead>
                    <tr>
                      <th scope="col">口座（押すと出納帳）</th>
                      <th scope="col" className="num">
                        帳簿の残高
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.balances.map((b) => (
                      <tr key={b.accountId}>
                        <td>
                          <button type="button" className="link-button pay-link ledger-rep-link" onClick={() => openCashbook(b.accountId)}>
                            {b.title}
                          </button>
                        </td>
                        <td className="num">
                          <strong>{yen(b.balanceYen)}</strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </section>

            <section className="books-v2-surface" aria-labelledby="todo-figures">
              <h3 id="todo-figures" style={{ margin: '0 0 10px' }}>
                {data.fiscalYear}年度の収支と残高
              </h3>
              <dl className="books-todo-figures" data-testid="books-todo-figures">
                <div>
                  <dt>収入</dt>
                  <dd className="pay-amount">{yen(data.incomeYen)}</dd>
                </div>
                <div>
                  <dt>支出</dt>
                  <dd className="pay-amount">{yen(data.expenseYen)}</dd>
                </div>
                <div>
                  <dt>口座の残高</dt>
                  <dd className="pay-amount">{yen(balance)}</dd>
                </div>
                {data.owedYen > 0 && (
                  <div>
                    <dt>返金待ちの立替</dt>
                    <dd className="pay-amount">{yen(data.owedYen)}</dd>
                  </div>
                )}
              </dl>
              <AheadNote data={data} />
              {has('reports') && (
                <p className="books-todo-more">
                  <a href="#/books/reports" onClick={go('reports')}>
                    分析・レポート（予算と実績）を見る<span aria-hidden="true"> ›</span>
                  </a>
                </p>
              )}
            </section>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="pay-view books-todo" data-testid="books-todo">
      <div className="pay-head">
        <div className="pane-title">
          <h2>やること</h2>
          <span className="pane-sub">{data ? `${data.fiscalYear}年度（${data.from}〜${data.to}）` : `${year}年度`}</span>
        </div>
        <div className="actions">
          <YearSelect year={year} onChange={onYear} />
        </div>
      </div>

      <section className="books-todo-block" aria-labelledby="todo-waiting">
        <h3 id="todo-waiting">待っているもの</h3>
        {(summary.loading || summary.error || summary.cancelled) && <LoadStatus loader={summary} what="件数" />}
        {data && !summary.error && waiting.length === 0 && (
          <p className="books-todo-none" data-testid="books-todo-none">
            いま待っているものはありません。
          </p>
        )}
        {waiting.length > 0 && (
          <ul className="books-todo-list">
            {waiting.map(({ s, count }) => (
              <li key={s.key}>
                <a href={`#/books/${s.key}`} onClick={go(s.key)} data-testid={`books-todo-${s.key}`}>
                  <span className="books-todo-what">{s.countMeaning ?? s.label}</span>
                  <span className="books-todo-count">{count} 件</span>
                  <span className="books-todo-go">
                    {s.label}を開く<span aria-hidden="true"> ›</span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>

      {data && (
        <section className="books-todo-block" aria-labelledby="todo-figures">
          <h3 id="todo-figures">{data.fiscalYear}年度の数字</h3>
          <dl className="books-todo-figures" data-testid="books-todo-figures">
            <div>
              <dt>収入</dt>
              <dd className="pay-amount">{yen(data.incomeYen)}</dd>
            </div>
            <div>
              <dt>支出</dt>
              <dd className="pay-amount">{yen(data.expenseYen)}</dd>
            </div>
            <div>
              <dt>口座の残高</dt>
              <dd className="pay-amount">{yen(balance)}</dd>
            </div>
            {data.owedYen > 0 && (
              <div>
                <dt>返金待ちの立替</dt>
                <dd className="pay-amount">{yen(data.owedYen)}</dd>
              </div>
            )}
          </dl>
          {has('reports') && (
            <p className="books-todo-more">
              <a href="#/books/reports" onClick={go('reports')}>
                口座ごとの残高と予算の実績を見る<span aria-hidden="true"> ›</span>
              </a>
            </p>
          )}
        </section>
      )}

      <section className="books-todo-block" aria-labelledby="todo-map">
        <h3 id="todo-map">会計の画面</h3>
        <div className="books-todo-map">
          {groups(tabs)
            .filter((g) => g.group !== 'home')
            .map(({ group, sections: items }) => (
              <section key={group} aria-labelledby={`todo-map-${group}`}>
                <h4 id={`todo-map-${group}`}>{GROUP_HEADS[group as Exclude<BooksGroup, 'home'>]}</h4>
                <dl>
                  {items.map((s) => (
                    <div key={s.key} className="books-todo-card" data-testid={`books-todo-map-${s.key}`}>
                      <dt>
                        <a href={`#/books/${s.key}`} onClick={go(s.key)}>
                          {s.label}
                        </a>
                      </dt>
                      {s.description && <dd>{s.description}</dd>}
                    </div>
                  ))}
                </dl>
              </section>
            ))}
        </div>
      </section>
    </div>
  );
}
