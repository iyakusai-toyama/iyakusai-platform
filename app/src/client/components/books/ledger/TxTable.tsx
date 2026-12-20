import { useMemo, useState } from 'react';
import { yen } from '../../../../shared/books';
import type { TxListResponse, TxView } from '../../../../shared/books-ledger-tx';
import { accountsLine, categoriesLine, flowLine, rowInOut, upcomingText } from './txText';

// 帳簿 on a wide screen (2026-12-11, R4・委員長の決定 Q2「PCは表、スマホはカード」): one row a transaction, the columns of
// freee's 取引の一覧 and of the bank's book — 日付・番号・区分・口座・科目・相手先・摘要・入金・出金, the balance of the
// account when the list is narrowed to one, and whether a receipt is on it. The totals of what is listed under it
// (counted by the server: listTotals). A row opens the transaction at the right; while one is open (compact) the
// number and the kind give their room to it, and 相手先 goes under 摘要. Sorted by 日付 (as listed: newest first), 入金 or 出金.
// 2026-12-20 (記帳テスト H3: at 1280px the table ran 8〜22px past its box and 証憑 was cut; with a row open, 190px): the
// number and the kind are no columns of their own any more — the number goes under the date, the kind is read from the
// columns (入金・出金, a 移動 or a 付け替え says so in their place) — and 相手先 and 摘要 share one column. The section
// picks the layout that fits the list's width (TxSection.tsx): `full` with 口座 and 科目 as columns, `compact` (a row
// open, or a narrow window) with them under 摘要, else the cards.
// 2026-12-20 (記帳テスト B-6): a transaction whose money moves after today carries a badge (UpcomingBadge) with the other
// badges under 摘要: 「未払・1/15 に払う予定」 was not told apart from one paid.

type SortKey = 'date' | 'in' | 'out';
interface Sort {
  key: SortKey;
  dir: 'asc' | 'desc';
}

const LABELS: Record<SortKey, string> = { date: '日付', in: '入金', out: '出金' };

export function TxTable({ data, openId, compact, onOpen }: { data: TxListResponse; openId: string | null; compact: boolean; onOpen: (id: string) => void }) {
  const [sort, setSort] = useState<Sort>({ key: 'date', dir: 'desc' });
  const accountId = data.accountId;
  const rows = useMemo(() => {
    const listed = data.txs.map((t, i) => ({ t, i, ...(t.voided ? { inYen: null, outYen: null } : rowInOut(t, accountId)) }));
    if (sort.key === 'date') return sort.dir === 'desc' ? listed : [...listed].reverse();
    const of = (r: (typeof listed)[number]) => (sort.key === 'in' ? r.inYen : r.outYen);
    // The rows without the figure stay last, in the order listed.
    return [...listed].sort((a, b) => {
      const x = of(a);
      const y = of(b);
      if (x === null || y === null) return x === y ? a.i - b.i : x === null ? 1 : -1;
      return (sort.dir === 'asc' ? x - y : y - x) || a.i - b.i;
    });
  }, [data, accountId, sort]);
  const by = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === 'desc' ? 'asc' : 'desc' } : { key, dir: 'desc' }));
  const head = (key: SortKey, className = '') => (
    <th scope="col" className={className} aria-sort={sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}>
      <button type="button" className="ledger-tx-sort" onClick={() => by(key)} data-testid={`ledger-tx-sort-${key}`}>
        {LABELS[key]}
        <span aria-hidden="true">{sort.key === key ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : ''}</span>
      </button>
    </th>
  );
  const withBalance = accountId !== null;
  // 日付・(口座・科目)・相手先と摘要 before the figures.
  const leading = compact ? 2 : 4;
  const voidedShown = data.txs.some((t) => t.voided);

  return (
    <>
      <div className="ledger-tx-scroll">
        <table className={`books-table ledger-tx-table ${compact ? 'is-compact' : ''}`} data-testid="ledger-tx-table">
          <caption className="sr-only">{`${data.fiscalYear}年度の取引（${data.total} 件）。行を選ぶと取引を開きます。`}</caption>
          <thead>
            <tr>
              {head('date')}
              {!compact && <th scope="col">口座</th>}
              {!compact && <th scope="col">科目</th>}
              <th scope="col">相手先・摘要</th>
              {head('in', 'num')}
              {head('out', 'num')}
              {withBalance && (
                <th scope="col" className="num">
                  残高
                </th>
              )}
              <th scope="col">証憑</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ t, inYen, outYen }) => (
              <Row key={t.id} t={t} inYen={inYen} outYen={outYen} open={openId === t.id} compact={compact} withBalance={withBalance} onOpen={onOpen} />
            ))}
          </tbody>
          <tfoot>
            <tr data-testid="ledger-tx-totals">
              <th scope="row" colSpan={leading}>
                {`合計（${data.total} 件）`}
              </th>
              <td className="num" data-testid="ledger-tx-total-in">
                {yen(data.totals.inYen)}
              </td>
              <td className="num" data-testid="ledger-tx-total-out">
                {yen(data.totals.outYen)}
              </td>
              {withBalance && <td />}
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      {(data.totals.leftOut > 0 || voidedShown) && (
        <p className="ledger-rep-note">
          {[data.totals.leftOut > 0 ? `移動・付け替えと預り金・仮受金・仮払金の出し入れ（${data.totals.leftOut} 件）は委員会の収入・支出ではないので、合計に入れていません。口座で絞ると、その口座の入金・出金として数えます。` : '', voidedShown ? '取り消した取引は合計に入れていません。' : ''].filter(Boolean).join('')}
        </p>
      )}
    </>
  );
}

/** 「未払・1/15 に払う予定」 (amber: 未収・未払 counts it today) or 「1/15 に払う予定」; nothing for the rest. */
export function UpcomingBadge({ t }: { t: TxView }) {
  const text = upcomingText(t);
  if (!text) return null;
  return (
    <span className={`pay-badge ledger-tx-upcoming ${t.upcoming === 'open' ? 'partial' : ''}`} data-testid="ledger-tx-upcoming" data-upcoming={t.upcoming}>
      {text}
    </span>
  );
}

function Row({ t, inYen, outYen, open, compact, withBalance, onOpen }: { t: TxView; inYen: number | null; outYen: number | null; open: boolean; compact: boolean; withBalance: boolean; onOpen: (id: string) => void }) {
  const transfer = inYen === null && outYen === null;
  const receipts = t.receiptCount ?? 0;
  return (
    // The whole row opens it (a click anywhere bubbles here); the date is its button for the keyboard and a reader.
    <tr className={`${open ? 'is-open' : ''} ${t.voided ? 'ledger-tx-voided' : ''}`} onClick={() => onOpen(t.id)} data-testid="ledger-tx-row">
      <td className="ledger-tx-date">
        <button type="button" className="ledger-tx-rowbtn" aria-current={open ? 'true' : undefined} aria-label={`${t.date}・${t.number} を開く`}>
          {t.date}
        </button>
        {t.accrualDate !== t.date && (
          <span className="ledger-rep-sub ledger-tx-accrual">
            発生日 <span className="ledger-tx-nowrap">{t.accrualDate}</span>
          </span>
        )}
        {!compact && <span className="ledger-rep-sub ledger-tx-number">{t.number}</span>}
      </td>
      {!compact && <td className="ledger-tx-name">{accountsLine(t) ?? '—'}</td>}
      {!compact && <td className="ledger-tx-name">{categoriesLine(t) ?? '—'}</td>}
      <td className="ledger-tx-memo">
        {t.counterparty && <span className="ledger-tx-party-line">{t.counterparty}</span>}
        {t.memo && <span className="ledger-tx-memo-line">{t.memo}</span>}
        {compact && <span className="ledger-rep-sub">{flowLine(t)}</span>}
        {t.department && <span className="ledger-rep-sub">{t.department}</span>}
        <UpcomingBadge t={t} />
        {t.source !== 'manual' && <span className="pay-badge">{t.sourceLabel}</span>}
        {t.voided && <span className="pay-badge short">取り消し</span>}
      </td>
      {t.voided ? (
        // Withdrawn: its amount struck through, in neither column (not counted).
        <td className="num ledger-tx-transfer" colSpan={2}>
          <s>{`${t.kindLabel} ${yen(t.amountYen)}`}</s>
        </td>
      ) : transfer ? (
        // A 移動 or a 付け替え without an account chosen: neither in nor out of the committee.
        <td className="num ledger-tx-transfer" colSpan={2}>
          {`${t.kindLabel} ${yen(t.amountYen)}`}
        </td>
      ) : (
        <>
          <td className="num">{inYen !== null ? yen(inYen) : ''}</td>
          <td className="num">{outYen !== null ? yen(outYen) : ''}</td>
        </>
      )}
      {withBalance && <td className="num">{t.balanceYen !== undefined ? yen(t.balanceYen) : ''}</td>}
      <td className={`ledger-tx-receipt ${receipts > 0 ? '' : 'ledger-tx-none'}`} data-testid="ledger-tx-receipt">
        {receipts > 0 ? (receipts > 1 ? `あり（${receipts}）` : 'あり') : 'なし'}
      </td>
    </tr>
  );
}
