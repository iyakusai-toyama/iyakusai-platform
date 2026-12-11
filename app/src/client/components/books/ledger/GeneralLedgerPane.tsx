import { Fragment, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import type { GeneralLedgerAccount, GeneralLedgerRow, LedgerGeneral } from '../../../../shared/books-double-entry';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { fileName, generalCsv, trialCsv } from './bookCsv';
import { money, Num, periodIn, ReportDayField } from './ReportParts';
import { saveText } from './txCsv';

// 総勘定元帳 (版 '2', 2026-12-12): each account's rows of the 仕訳帳 with the account on the other side and the balance
// after each row. First the list of the accounts (each one's balance before the period, the period's 借方・貸方 and the
// balance: 合計残高試算表), with the server's check that these figures are the ones レポート's other screens show; an
// account's name opens its ledger. 印刷する prints what is shown (the list and every account's ledger, or the one
// account); CSV に書き出す saves the same. Every figure comes from the server (ledger/double-entry.ts).

const rowMark = (r: GeneralLedgerRow) => [r.number, r.pieceLabel].filter(Boolean).join('・');
const rowWords = (r: GeneralLedgerRow) => [r.counterparty, r.memo].filter(Boolean).join('　');
const sideWord = (a: GeneralLedgerAccount) => (a.side === 'debit' ? '借方' : '貸方');

export function GeneralLedgerPane({ year }: { year: number }) {
  const [range, setRange] = useState<{ from: string; to: string } | null>(null);
  /** The account whose ledger is shown; empty: the list of the accounts. */
  const [picked, setPicked] = useState('');
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (range) {
        p.set('from', range.from);
        p.set('to', range.to);
      }
      return api<LedgerGeneral>('GET', `/api/books/ledger/general-ledger?${p.toString()}`, undefined, signal);
    },
    [year, range],
  );
  const loader = useLoader(load);
  const g = loader.data;
  // An account without a balance or a row in the period chosen is not in the answer: the list is shown instead.
  const account = g?.accounts.find((a) => a.key === picked) ?? null;
  const period = g ? [`${g.fiscalYear}年度`, g.from, g.to] : [];

  return (
    <section className="books-report" aria-labelledby="rep-general-head" data-testid="ledger-rep-general">
      <h3 id="rep-general-head" className="sr-only">
        総勘定元帳
      </h3>
      {g && (
        <div className="ledger-rep-tools">
          <label className="books-inline-field">
            科目
            <select value={account?.key ?? ''} onChange={(e) => setPicked(e.target.value)} data-testid="ledger-rep-general-account">
              <option value="">すべての科目（一覧）</option>
              {g.accounts.map((a) => (
                <option key={a.key} value={a.key}>
                  {`${a.title}（${a.kindLabel}）`}
                </option>
              ))}
            </select>
          </label>
          <ReportDayField label="始めの日" value={g.from} min={g.yearFrom} max={g.yearTo} onChange={(from) => setRange(periodIn(g, { from, to: g.to }, 'from'))} testId="ledger-rep-general-from" />
          <ReportDayField label="終わりの日" value={g.to} min={g.yearFrom} max={g.yearTo} onChange={(to) => setRange(periodIn(g, { from: g.from, to }, 'to'))} testId="ledger-rep-general-to" />
          <button type="button" className="secondary" onClick={() => window.print()} disabled={g.accounts.length === 0} data-testid="ledger-rep-general-print">
            印刷する
          </button>
          <button
            type="button"
            className="secondary"
            onClick={() => saveText(fileName('総勘定元帳', ...(account ? [account.title] : []), ...period), generalCsv(g, account ? [account] : g.accounts))}
            disabled={g.accounts.length === 0}
            data-testid="ledger-rep-general-csv"
          >
            CSV に書き出す
          </button>
          {!account && (
            <button type="button" className="secondary" onClick={() => saveText(fileName('科目の一覧', ...period), trialCsv(g))} disabled={g.accounts.length === 0} data-testid="ledger-rep-general-trial-csv">
              一覧を CSV に書き出す
            </button>
          )}
        </div>
      )}
      <LoadStatus loader={loader} what="総勘定元帳" />
      {g && g.accounts.length === 0 && <p className="hint">この期間に、残高や仕訳のある科目はありません。</p>}
      {g && g.accounts.length > 0 && !account && <AccountList ledger={g} onPick={setPicked} />}
      {g && account && (
        <>
          <p className="ledger-rep-general-title" data-testid="ledger-rep-general-title">
            <button type="button" className="secondary" onClick={() => setPicked('')} data-testid="ledger-rep-general-back">
              ← 科目の一覧
            </button>
            <strong>{account.title}</strong>
            <span className="ledger-rep-sub">{`${account.kindLabel}・残高は${sideWord(account)}の側（この科目が増える側）をプラスで出しています。`}</span>
          </p>
          <AccountTable account={account} from={g.from} to={g.to} />
        </>
      )}
      {g && (
        <>
          <p className="ledger-rep-note">仕訳帳の行を科目ごとに並べたものです。前の残高は、口座と未払金・未収入金などは始めの日の前の日の終わりの残高、収入・支出の科目は年度の初めからの累計です。</p>
          {createPortal(<GeneralPrint ledger={g} accounts={account ? [account] : g.accounts} withList={!account} />, document.body)}
        </>
      )}
    </section>
  );
}

/** The accounts of the period, each with its figures (合計残高試算表), and the check against the book. */
function AccountList({ ledger: g, onPick }: { ledger: LedgerGeneral; onPick: (key: string) => void }) {
  const grew = g.net.endYen - g.net.startYen;
  return (
    <>
      <table className="books-table ledger-rep-stack ledger-rep-cols ledger-rep-cols-4 ledger-rep-wide ledger-rep-trial" data-testid="ledger-rep-general-list">
        <caption className="sr-only">{`科目の一覧（${g.from}〜${g.to}）`}</caption>
        <thead>
          <tr>
            <th scope="col">科目</th>
            <th scope="col" className="num">
              前の残高
            </th>
            <th scope="col" className="num">
              借方
            </th>
            <th scope="col" className="num">
              貸方
            </th>
            <th scope="col" className="num">
              残高
            </th>
          </tr>
        </thead>
        <tbody>
          {g.accounts.map((a, i) => (
            <Fragment key={a.key}>
              {a.kind !== g.accounts[i - 1]?.kind && (
                <tr className="ledger-rep-group">
                  <th scope="colgroup" colSpan={5}>
                    {a.kindLabel}
                  </th>
                </tr>
              )}
              <tr data-testid="ledger-rep-general-list-row">
                <th scope="row" className="ledger-rep-indent">
                  <button type="button" className="link-button ledger-rep-link" onClick={() => onPick(a.key)} aria-label={`${a.title}の元帳を開く`} data-testid="ledger-rep-general-open">
                    {a.title}
                  </button>
                </th>
                <Num label="前の残高">{money(a.openingYen)}</Num>
                <Num label="借方">{money(a.debitYen)}</Num>
                <Num label="貸方">{money(a.creditYen)}</Num>
                <Num label="残高">{money(a.closingYen)}</Num>
              </tr>
            </Fragment>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">{`合計（${g.accounts.length} 科目）`}</th>
            <td className="num" />
            <Num label="借方">
              <span data-testid="ledger-rep-general-debit">{money(g.debitYen)}</span>
            </Num>
            <Num label="貸方">
              <span data-testid="ledger-rep-general-credit">{money(g.creditYen)}</span>
            </Num>
            <td className="num" />
          </tr>
        </tfoot>
      </table>
      <p className="ledger-rep-note">残高は、その科目が増える側（資産・支出は借方、負債・収入は貸方）をプラスで出しています。科目の名前を押すと、その科目の元帳が開きます。</p>
      <div className="ledger-rep-check" data-testid="ledger-rep-general-check">
        {g.debitYen === g.creditYen && g.differences.length === 0 && grew === g.net.surplusYen ? (
          <p className="ledger-rep-ok">借方と貸方の合計が同じで、口座の残高・未収と未払・科目ごとの額は、レポートのほかの画面と合っています。</p>
        ) : (
          <>
            <p className="ledger-rep-bad">レポートのほかの画面と合わない数字があります。システム課に知らせてください。</p>
            <ul>
              {g.debitYen !== g.creditYen && <li>{`借方の合計 ${money(g.debitYen)}・貸方の合計 ${money(g.creditYen)}`}</li>}
              {g.differences.map((d) => (
                <li key={d.title}>{`${d.title}：ここでは ${money(d.hereYen)}・ほかの画面では ${money(d.bookYen)}`}</li>
              ))}
              {grew !== g.net.surplusYen && <li>{`正味財産の増え方 ${money(grew)}・この期間の収支差額 ${money(g.net.surplusYen)}`}</li>}
            </ul>
          </>
        )}
        <p className="ledger-rep-note">{`正味財産（資産 − 負債）：始め ${money(g.net.startYen)} → 終わり ${money(g.net.endYen)}。この期間の収支差額 ${money(g.net.surplusYen)}。`}</p>
      </div>
    </>
  );
}

/** One account's ledger: 前の残高, then each row with the other side's account and the balance after it. */
function AccountTable({ account: a, from, to }: { account: GeneralLedgerAccount; from: string; to: string }) {
  return (
    <>
      <table className="books-table ledger-rep-stack ledger-rep-wide ledger-rep-general-table" data-testid="ledger-rep-general-table">
        <caption className="sr-only">{`${a.title} の元帳（${from}〜${to}）`}</caption>
        <thead>
          <tr>
            <th scope="col">日付</th>
            <th scope="col">相手科目・摘要</th>
            <th scope="col" className="num">
              借方
            </th>
            <th scope="col" className="num">
              貸方
            </th>
            <th scope="col" className="num">
              残高
            </th>
          </tr>
        </thead>
        <tbody>
          <tr data-testid="ledger-rep-general-opening">
            <td>
              <strong>前の残高</strong>
            </td>
            <td>
              <span className="ledger-rep-sub">{a.role === 'category' ? `年度の初めから ${from} の前の日まで` : `${from} の前の日の終わり`}</span>
            </td>
            <td className="num" />
            <td className="num" />
            <Num label="残高">{money(a.openingYen)}</Num>
          </tr>
          {a.rows.map((r) => (
            <tr key={r.key} data-testid="ledger-rep-general-row">
              <td>
                {r.date}
                <span className="ledger-rep-sub">{rowMark(r)}</span>
              </td>
              <td>
                {r.counter}
                <span className="ledger-rep-sub">{[rowWords(r), r.department].filter(Boolean).join('・')}</span>
              </td>
              <Num label="借方">{r.debitYen > 0 ? money(r.debitYen) : ''}</Num>
              <Num label="貸方">{r.creditYen > 0 ? money(r.creditYen) : ''}</Num>
              <Num label="残高">{money(r.balanceYen)}</Num>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={2}>
              {`合計（${a.rows.length} 行）・${to} の終わりの残高`}
            </th>
            <Num label="借方">{money(a.debitYen)}</Num>
            <Num label="貸方">{money(a.creditYen)}</Num>
            <Num label="残高">
              <strong data-testid="ledger-rep-general-closing">{money(a.closingYen)}</strong>
            </Num>
          </tr>
        </tfoot>
      </table>
      {a.rows.length === 0 && <p className="hint">この期間に、この科目の仕訳はありません。</p>}
    </>
  );
}

/** The paper 総勘定元帳: shown only when printing (report-screens.css). The list first when every account is printed. */
function GeneralPrint({ ledger: g, accounts, withList }: { ledger: LedgerGeneral; accounts: readonly GeneralLedgerAccount[]; withList: boolean }) {
  return (
    <div className="ledger-rep-print" data-testid="ledger-rep-print">
      <h1>総勘定元帳</h1>
      <p>{[`${g.fiscalYear}年度`, `${g.from} 〜 ${g.to}`].join('　')}</p>
      {withList && (
        <>
          <h2>科目の一覧（合計残高試算表）</h2>
          <table>
            <thead>
              <tr>
                <th scope="col">区分</th>
                <th scope="col">科目</th>
                <th scope="col" className="num">
                  前の残高
                </th>
                <th scope="col" className="num">
                  借方
                </th>
                <th scope="col" className="num">
                  貸方
                </th>
                <th scope="col" className="num">
                  残高
                </th>
              </tr>
            </thead>
            <tbody>
              {g.accounts.map((a) => (
                <tr key={a.key}>
                  <td>{a.kindLabel}</td>
                  <td>{a.title}</td>
                  <td className="num">{money(a.openingYen)}</td>
                  <td className="num">{money(a.debitYen)}</td>
                  <td className="num">{money(a.creditYen)}</td>
                  <td className="num">{money(a.closingYen)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={3}>合計</td>
                <td className="num">{money(g.debitYen)}</td>
                <td className="num">{money(g.creditYen)}</td>
                <td />
              </tr>
            </tfoot>
          </table>
          <p className="ledger-rep-print-note">残高は、その科目が増える側（資産・支出は借方、負債・収入は貸方）をプラスで出しています。</p>
        </>
      )}
      {accounts.map((a) => (
        <section key={a.key} data-testid="ledger-rep-print-account">
          <h2>{`${a.title}（${a.kindLabel}）`}</h2>
          <table className="ledger-rep-print-ledger">
            <thead>
              <tr>
                <th scope="col">日付</th>
                <th scope="col">番号</th>
                <th scope="col">相手科目</th>
                <th scope="col">摘要</th>
                <th scope="col" className="num">
                  借方
                </th>
                <th scope="col" className="num">
                  貸方
                </th>
                <th scope="col" className="num">
                  残高
                </th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colSpan={4}>前の残高</td>
                <td />
                <td />
                <td className="num">{money(a.openingYen)}</td>
              </tr>
              {a.rows.map((r) => (
                <tr key={r.key}>
                  <td>{r.date}</td>
                  <td>{rowMark(r)}</td>
                  <td>{r.counter}</td>
                  <td>{rowWords(r)}</td>
                  <td className="num">{r.debitYen > 0 ? money(r.debitYen) : ''}</td>
                  <td className="num">{r.creditYen > 0 ? money(r.creditYen) : ''}</td>
                  <td className="num">{money(r.balanceYen)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4}>{`合計（${a.rows.length} 行）・${g.to} の終わりの残高`}</td>
                <td className="num">{money(a.debitYen)}</td>
                <td className="num">{money(a.creditYen)}</td>
                <td className="num">{money(a.closingYen)}</td>
              </tr>
            </tfoot>
          </table>
        </section>
      ))}
    </div>
  );
}
