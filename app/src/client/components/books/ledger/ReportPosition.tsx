import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import type { LedgerBalanceSheet, LedgerOpenItems, OpenInvoices, OpenItemActionResult, OpenItemLine, OpenItemNow } from '../../../../shared/books-ledger-reports';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { ClosedItems, lineName, SettleItemForm, SettleTxForm, VoidItemForm, type OpenItemAction } from './OpenItemActions';
import { money, Num, ReportDayField } from './ReportParts';

// What is owed on a day (未収・未払) and the balance sheet of a day (貸借対照表), single-entry (版 '2'). The words follow
// 数え方の定義 (要件 §3-1): 未収・未払 on a day are what arose by that day and was not yet received or paid at its end,
// even when it was settled later; 前払・前受 are money moved by that day for income or spending that arises after it.
// The day starts at today within the year shown (or the year's last day for a year that is over).
// 会計の確定 settles or withdraws an item of 移行・弥生 on its line (清算済にする・取り消す, P1-9, 2026-12-07); an item of
// another feature says where it is settled. A line shows what became of its item since the day (清算済, 今の残り).
// Since 2026-12-21 that is on 未収・未払 only (OpenItemsSection); 分析・レポート shows the same list read only.
// A transaction entered as まだ払っていない has 清算済にする too (2026-12-28): it puts the day paid on the transaction.
// Under 未収, 請求管理's invoices not paid yet (2026-12-20, 記帳テスト K7), apart from 未収 and 貸借対照表.

/** The words of the balance sheet's lines, said where the figures are (no 借方・貸方). */
function Words({ kinds }: { kinds: ('receivable' | 'payable' | 'prepaid' | 'deferred' | 'net')[] }) {
  const all = {
    receivable: ['未収', '収入が立った（発生日がこの日まで）のに、この日の終わりにまだ入金されていなかったお金。あとで入金されたものも、この日の時点では未収です。'],
    payable: ['未払', '支出が立った（承認した立替・届いた請求書など）のに、この日の終わりにまだ払っていなかったお金。あとで払ったものも、この日の時点では未払です。'],
    prepaid: ['前払', '先に払ったが、費用が立つ（発生日）のはこの日より後のもの。'],
    deferred: ['前受', '先に受け取ったが、収入が立つ（発生日）のはこの日より後のもの。'],
    net: ['正味財産', '資産（口座の残高＋未収＋前払）から負債（未払＋前受）を引いた額。'],
  } as const;
  return (
    <dl className="ledger-rep-words">
      {kinds.map((k) => (
        <div key={k} style={{ display: 'contents' }}>
          <dt>{all[k][0]}</dt>
          <dd>{all[k][1]}</dd>
        </div>
      ))}
    </dl>
  );
}

/** What the screen does to one line: the form opened under it. */
interface Acting {
  id: string;
  what: OpenItemAction;
}

interface TableActions {
  acting: Acting | null;
  accounts: { id: string; title: string }[];
  onOpen: (id: string, what: OpenItemAction) => void;
  onClose: () => void;
  onDone: (result: Pick<OpenItemActionResult, 'notice'>) => void;
  onReload: () => void;
  /** The row's buttons, to give the focus back when a form closes. */
  buttonRef: (key: string) => (el: HTMLButtonElement | null) => void;
}

const formId = (a: Acting) => `ledger-rep-${a.what}-${a.id}`;

/** What became of an item since the day of the list, said under where it is kept. */
function NowNote({ line, now }: { line: OpenItemLine; now: OpenItemNow }) {
  if (now.state === 'settled') return <span className="ledger-rep-sub" data-testid="ledger-rep-open-settled">{now.lastTx ? `清算済（${now.lastTx.date}・取引 ${now.lastTx.number}）` : '清算済'}</span>;
  if (now.openYen < line.openYen) return <span className="ledger-rep-sub">{`今の残り ${money(now.openYen)}${now.lastTx ? `（${now.lastTx.date} に一部を${line.kind === 'payable' ? '払った' : '受け取った'}）` : ''}`}</span>;
  return null;
}

function OpenTable({ kind, rows, totalYen, date, actions }: { kind: 'receivable' | 'payable'; rows: OpenItemLine[]; totalYen: number; date: string; actions: TableActions | null }) {
  const label = kind === 'receivable' ? '未収' : '未払';
  const columns = actions ? 6 : 5;
  return (
    <section className="books-report" aria-labelledby={`rep-open-${kind}`}>
      <h3 id={`rep-open-${kind}`}>{`${label}（${rows.length} 件・${money(totalYen)}）`}</h3>
      {rows.length === 0 ? (
        <p className="hint">{`${date} の終わりの${label}はありません。`}</p>
      ) : (
        <table className="books-table ledger-rep-stack ledger-rep-open-table" data-testid={`ledger-rep-open-${kind}`}>
          <caption className="sr-only">{`${date} の終わりの${label}`}</caption>
          <thead>
            <tr>
              <th scope="col">相手先・摘要</th>
              <th scope="col">発生日</th>
              <th scope="col">科目</th>
              <th scope="col">記録のある所</th>
              <th scope="col" className="num">
                {label}の額
              </th>
              {actions && <th scope="col">片付け</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const now = r.now;
              const open = actions && (now || r.tx) && actions.acting?.id === r.id ? actions.acting : null;
              const operable = actions !== null && now !== null && now.state === 'open';
              const button = (what: OpenItemAction, text: string) => (
                <button
                  type="button"
                  className="secondary"
                  ref={actions!.buttonRef(`${r.id}:${what}`)}
                  aria-expanded={open?.what === what}
                  aria-controls={open?.what === what ? formId(open) : undefined}
                  aria-label={`${text}（${lineName(r)}・${label} ${money(now ? now.openYen : r.openYen)}）`}
                  onClick={() => (open?.what === what ? actions!.onClose() : actions!.onOpen(r.id, what))}
                  data-testid={`ledger-rep-${what}`}
                >
                  {text}
                </button>
              );
              return (
                <Fragment key={`${r.via}:${r.id}`}>
                  <tr data-testid="ledger-rep-open-row" data-item={now ? r.id : undefined}>
                    <th scope="row">
                      {r.counterparty || '（相手先なし）'}
                      {(r.memo || r.department) && <span className="ledger-rep-sub">{[r.memo, r.department].filter(Boolean).join('・')}</span>}
                    </th>
                    <td data-label="発生日">{r.accrualDate}</td>
                    <td data-label="科目">{r.categoryTitle}</td>
                    <td data-label="記録のある所">
                      {r.ownerLabel}
                      {r.moneyDate && <span className="ledger-rep-sub">{r.tx ? `${kind === 'payable' ? '払う' : '入る'}予定の日 ${r.moneyDate}` : `お金が動いたのは ${r.moneyDate}`}</span>}
                      {now && <NowNote line={r} now={now} />}
                    </td>
                    <Num label={`${label}の額`}>{money(r.openYen)}</Num>
                    {actions && (
                      <td className="ledger-rep-open-ops-cell">
                        {operable && now!.here && (
                          <div className="ledger-rep-open-ops">
                            {button('settle', '清算済にする…')}
                            {button('void', '取り消す…')}
                          </div>
                        )}
                        {r.tx && <div className="ledger-rep-open-ops">{button('settle', '清算済にする…')}</div>}
                        {operable && !now!.here && now!.elsewhere && <span className="ledger-rep-sub">{now!.elsewhere}</span>}
                      </td>
                    )}
                  </tr>
                  {open && actions && r.tx && (
                    <tr className="ledger-rep-open-act">
                      <td colSpan={columns}>
                        <SettleTxForm
                          key={`${formId(open)}:${r.tx.version}`}
                          id={formId(open)}
                          tx={{ id: r.id, number: r.tx.number, version: r.tx.version, income: kind === 'receivable', amountYen: r.openYen, name: lineName(r), plannedDate: r.tx.plannedDate, accountId: r.tx.accountId }}
                          accounts={actions.accounts}
                          onDone={(notice) => actions.onDone({ notice })}
                          onCancel={actions.onClose}
                          onReload={actions.onReload}
                        />
                      </td>
                    </tr>
                  )}
                  {/* Only while it can still be done (read again after someone else settled it: the form closes). */}
                  {open && actions && now && operable && now.here && (
                    <tr className="ledger-rep-open-act">
                      <td colSpan={columns}>
                        {open.what === 'settle' ? (
                          <SettleItemForm key={formId(open)} id={formId(open)} line={{ ...r, now }} accounts={actions.accounts} onDone={actions.onDone} onCancel={actions.onClose} onReload={actions.onReload} />
                        ) : (
                          <VoidItemForm key={formId(open)} id={formId(open)} line={{ ...r, now }} onDone={actions.onDone} onCancel={actions.onClose} onReload={actions.onReload} />
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}

/**
 * 請求管理's invoices not paid yet (2026-12-20, 記帳テスト K7: the question 「まだもらっていないお金は」 was not answered
 * by the 未収 above, which has only what the book keeps). Apart from 未収: the single-entry book takes an invoice in when
 * it is paid. The year's invoices as they are today, and how many of the other years are not paid yet. No sum with 未収:
 * an item moved from the old books may be the same invoice. A row opens the invoice in 請求管理 (`onOpen`; absent when
 * this person cannot open 請求管理).
 */
function OpenInvoicesTable({ invoices, onOpen }: { invoices: OpenInvoices; onOpen?: (invoiceId: string) => void }) {
  const rows = invoices.rows;
  return (
    <section className="books-report" aria-labelledby="rep-open-invoices" data-testid="ledger-rep-open-invoices">
      <h3 id="rep-open-invoices">{`請求管理の未入金の請求（${invoices.fiscalYear}年度・${rows.length} 件・${money(invoices.totalYen)}）`}</h3>
      <p className="ledger-rep-note">帳簿には入金のときに収入として入るため、上の未収の合計と貸借対照表には入れていません。請求管理の今日の状態です（上の「いつの時点か」を変えても変わりません）。</p>
      {rows.length === 0 ? (
        <p className="hint">{`${invoices.fiscalYear}年度の未入金の請求はありません。`}</p>
      ) : (
        <table className="books-table ledger-rep-stack ledger-rep-open-table" data-testid="ledger-rep-invoices">
          <caption className="sr-only">{`${invoices.fiscalYear}年度の請求のうち、まだ入金が済んでいないもの（${invoices.today} の時点）`}</caption>
          <thead>
            <tr>
              <th scope="col">請求先・請求番号</th>
              <th scope="col">支払の期限</th>
              <th scope="col" className="num">
                請求額
              </th>
              <th scope="col" className="num">
                入金済み
              </th>
              <th scope="col" className="num">
                残り
              </th>
              {onOpen && <th scope="col">開く</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.invoiceId} data-testid="ledger-rep-invoice-row" data-invoice={r.invoiceId}>
                <th scope="row">
                  {r.orgName}
                  <span className="ledger-rep-sub">{`請求 ${r.number}${r.state === 'partial' ? '・一部入金' : ''}`}</span>
                </th>
                <td data-label="支払の期限">
                  {r.dueOn ?? '（期限なし）'}
                  {r.overdue && <span className="ledger-rep-sub ledger-rep-warn">期限を過ぎています</span>}
                </td>
                <Num label="請求額">{money(r.amountYen)}</Num>
                <Num label="入金済み">{money(r.paidYen)}</Num>
                <Num label="残り">
                  <strong>{money(r.openYen)}</strong>
                </Num>
                {onOpen && (
                  <td className="ledger-rep-open-ops-cell">
                    <button type="button" className="secondary" onClick={() => onOpen(r.invoiceId)} aria-label={`請求 ${r.number}（${r.orgName}）を請求管理で開く`} data-testid="ledger-rep-invoice-open">
                      請求管理で開く
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {invoices.otherYears.count > 0 && (
        <p className="ledger-rep-note" data-testid="ledger-rep-invoices-other-years">{`ほかの年度の請求にも、未入金が ${invoices.otherYears.count} 件・${money(invoices.otherYears.totalYen)} あります（請求管理で年度を切り替えると見られます）。`}</p>
      )}
    </section>
  );
}

/**
 * The list of 未収・未払 on a day. 未収・未払 (OpenItemsSection, 2026-12-21) shows it with 清算済にする・取り消す on each
 * line for 会計の確定 (`canEdit`), 未払 first; 分析・レポート shows it read only (the chair: a screen of figures changes no
 * record), with one line to 未収・未払 instead (`toSettle`: a link for 会計の確定, where it is done for the others).
 */
export function ReportOpenItems({
  year,
  canEdit = false,
  onChanged,
  onOpenInvoice,
  payableFirst = false,
  toSettle,
}: {
  year: number;
  canEdit?: boolean;
  onChanged?: () => void;
  onOpenInvoice?: (invoiceId: string) => void;
  payableFirst?: boolean;
  toSettle?: { canEdit: boolean; onOpen?: () => void };
}) {
  const [date, setDate] = useState<string | null>(null);
  const [acting, setActing] = useState<Acting | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const noticeRef = useRef<HTMLParagraphElement | null>(null);
  /** Where the focus goes once a form closes (after the render that closed it): back to its button, or to the notice. */
  const focusTo = useRef<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (date) p.set('date', date);
      return api<LedgerOpenItems>('GET', `/api/books/ledger/open-items?${p.toString()}`, undefined, signal);
    },
    [year, date],
  );
  const loader = useLoader(load);
  const o = loader.data;
  useEffect(() => {
    const to = focusTo.current;
    if (to === null) return;
    focusTo.current = null;
    if (to === 'notice') noticeRef.current?.focus();
    else buttons.current.get(to)?.focus();
  });
  const actions: TableActions | null =
    canEdit && o
      ? {
          acting,
          accounts: o.moneyAccounts,
          onOpen: (id, what) => {
            setNotice(null);
            setActing({ id, what });
          },
          onClose: () => {
            if (acting) focusTo.current = `${acting.id}:${acting.what}`;
            setActing(null);
          },
          onDone: (result) => {
            setActing(null);
            setNotice(result.notice);
            focusTo.current = 'notice';
            loader.retry();
            onChanged?.();
          },
          onReload: () => loader.retry(),
          buttonRef: (key) => (el) => {
            if (el) buttons.current.set(key, el);
            else buttons.current.delete(key);
          },
        }
      : null;
  return (
    <div data-testid="ledger-rep-open">
      {o && (
        <div className="ledger-rep-tools">
          <ReportDayField label="いつの時点か（その日の終わり）" value={o.date} onChange={setDate} testId="ledger-rep-open-date" />
        </div>
      )}
      <LoadStatus loader={loader} what="未収・未払" />
      {notice && (
        <p className="status ok" role="status" tabIndex={-1} ref={noticeRef} data-testid="ledger-rep-open-notice">
          {notice}
        </p>
      )}
      {o && toSettle && <ToSettleLine {...toSettle} />}
      {o && (
        <>
          <Words kinds={payableFirst ? ['payable', 'receivable'] : ['receivable', 'payable']} />
          {payableFirst && <OpenTable kind="payable" rows={o.payable} totalYen={o.payableYen} date={o.date} actions={actions} />}
          <OpenTable kind="receivable" rows={o.receivable} totalYen={o.receivableYen} date={o.date} actions={actions} />
          {o.invoices && <OpenInvoicesTable invoices={o.invoices} onOpen={onOpenInvoice} />}
          {!payableFirst && <OpenTable kind="payable" rows={o.payable} totalYen={o.payableYen} date={o.date} actions={actions} />}
          {o.prepaid.length > 0 && (
            <section className="books-report" aria-labelledby="rep-prepaid-head">
              <h3 id="rep-prepaid-head">{`前払・前受（${o.prepaid.length} 件）`}</h3>
              <Words kinds={['prepaid', 'deferred']} />
              <table className="books-table ledger-rep-stack ledger-rep-open-table" data-testid="ledger-rep-prepaid">
                <caption className="sr-only">{`${o.date} の終わりの前払・前受`}</caption>
                <thead>
                  <tr>
                    <th scope="col">相手先・摘要</th>
                    <th scope="col">区分</th>
                    <th scope="col">日付と発生日</th>
                    <th scope="col">科目</th>
                    <th scope="col" className="num">
                      金額
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {o.prepaid.map((p) => (
                    <tr key={p.txId}>
                      <th scope="row">
                        {p.counterparty || '（相手先なし）'}
                        <span className="ledger-rep-sub">{[p.number, p.memo].filter(Boolean).join('・')}</span>
                      </th>
                      <td data-label="区分">{p.kindLabel}</td>
                      <td data-label="日付と発生日">{`${p.date}（発生日 ${p.accrualDate}）`}</td>
                      <td data-label="科目">{p.categoryTitle}</td>
                      <Num label="金額">{money(p.amountYen)}</Num>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          <p className="ledger-rep-note">立替・請求などを入金・返金すると、その分は一覧から外れて取引になります。修正するときは、それぞれの画面（立替精算・請求管理）で行います。</p>
          {canEdit && <p className="ledger-rep-note">前の帳簿・弥生から来たものは、お金が動いたら「清算済にする」、不要になったら「取り消す」で片付けます。清算済にした取引を帳簿で取り消すと、一覧に戻ります。</p>}
          <ClosedItems rows={o.closed} />
        </>
      )}
    </div>
  );
}

/** 分析・レポート's line to 未収・未払 (2026-12-21): 会計の確定 opens it; the others read who does it there. */
function ToSettleLine({ canEdit, onOpen }: { canEdit: boolean; onOpen?: () => void }) {
  if (canEdit && onOpen) {
    return (
      <p className="ledger-rep-note">
        <button type="button" className="link-button pay-link" onClick={onOpen} data-testid="ledger-rep-to-open-items">
          払った・受け取ったら「未収・未払」で清算済にします<span aria-hidden="true"> ›</span>
        </button>
      </p>
    );
  }
  return (
    <p className="ledger-rep-note" data-testid="ledger-rep-to-open-items-note">
      清算済にする・取り消すは、会計の確定の権限がある人が「未収・未払」の画面でします。
    </p>
  );
}

export function ReportBalanceSheet({ year }: { year: number }) {
  const [date, setDate] = useState<string | null>(null);
  const load = useCallback(
    (signal: AbortSignal) => {
      const p = new URLSearchParams({ fiscalYear: String(year) });
      if (date) p.set('date', date);
      return api<LedgerBalanceSheet>('GET', `/api/books/ledger/balance-sheet?${p.toString()}`, undefined, signal);
    },
    [year, date],
  );
  const loader = useLoader(load);
  const s = loader.data;
  const line = (label: string, yen: number, opts: { indent?: true | 2; strong?: boolean; testId?: string } = {}) => (
    <tr key={label} data-testid={opts.testId}>
      <th scope="row" className={opts.indent === 2 ? 'ledger-rep-indent-2' : opts.indent ? 'ledger-rep-indent' : ''}>
        {opts.strong ? <strong>{label}</strong> : label}
      </th>
      <Num label="金額">
        {opts.strong ? <strong>{money(yen)}</strong> : money(yen)}
      </Num>
    </tr>
  );
  return (
    <div data-testid="ledger-rep-sheet">
      {s && (
        <div className="ledger-rep-tools">
          <ReportDayField label="いつの時点か（その日の終わり）" value={s.date} onChange={setDate} testId="ledger-rep-sheet-date" />
        </div>
      )}
      <LoadStatus loader={loader} what="貸借対照表" />
      {s && (
        <>
          <section className="books-report" aria-labelledby="rep-sheet-head">
            <h3 id="rep-sheet-head">{`貸借対照表（${s.date} の終わり）`}</h3>
            <table className="books-table" data-testid="ledger-rep-sheet-table">
              <caption className="sr-only">{`${s.date} の終わりの資産・負債・正味財産`}</caption>
              <thead>
                <tr>
                  <th scope="col">項目</th>
                  <th scope="col" className="num">
                    金額
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr className="ledger-rep-group">
                  <th scope="rowgroup" colSpan={2}>
                    資産
                  </th>
                </tr>
                {line('口座の残高', s.moneyYen, { indent: true })}
                {s.byAccount.map((a) => line(a.title, a.balanceYen, { indent: 2 }))}
                {line('未収', s.receivableYen, { indent: true })}
                {line('前払', s.prepaidYen, { indent: true })}
                {s.byAdvance.length > 0 && (
                  <>
                    {line('仮払（仮払金）', s.advanceYen, { indent: true, testId: 'ledger-rep-advance' })}
                    {s.byAdvance.map((a) => line(a.title, a.balanceYen, { indent: 2 }))}
                  </>
                )}
                {line('資産の合計', s.assetsYen, { strong: true, testId: 'ledger-rep-assets' })}
                <tr className="ledger-rep-group">
                  <th scope="rowgroup" colSpan={2}>
                    負債
                  </th>
                </tr>
                {line('未払', s.payableYen, { indent: true })}
                {line('前受', s.deferredYen, { indent: true })}
                {s.byHeld.length > 0 && (
                  <>
                    {line('預り（預り金・仮受金）', s.heldYen, { indent: true, testId: 'ledger-rep-held' })}
                    {s.byHeld.map((a) => line(a.title, a.balanceYen, { indent: 2 }))}
                  </>
                )}
                {line('負債の合計', s.liabilitiesYen, { strong: true, testId: 'ledger-rep-liabilities' })}
                {line('正味財産（資産 − 負債）', s.netYen, { strong: true, testId: 'ledger-rep-net' })}
              </tbody>
            </table>
            <Words kinds={['receivable', 'payable', 'prepaid', 'deferred', 'net']} />
            {s.byHeld.length > 0 && <p className="ledger-rep-note">預りは、預かったお金・何のお金か分からない入金（預り金・仮受金の科目）のうち、まだ渡していない・収入に移していない分です。収支には入りません。</p>}
            {s.byAdvance.length > 0 && <p className="ledger-rep-note">仮払は、先に渡したお金（仮払金の科目）のうち、まだ精算していない・戻っていない分です。収支には入りません。</p>}
          </section>
          <section className="books-report" aria-labelledby="rep-check-head" data-testid="ledger-rep-check">
            <h3 id="rep-check-head">{`${s.check.fiscalYear}年度の検算`}</h3>
            <p className="ledger-rep-note">{`年度の初め（${s.check.from} の前の日の終わり）から年度の終わり（${s.check.to} の終わり）までの正味財産の増え方が、年度の収支差と合うかを見ます。`}</p>
            <dl className="ledger-rep-figures">
              <dt>年度の初めの正味財産</dt>
              <dd>{money(s.check.netStartYen)}</dd>
              <dt>年度の終わりの正味財産</dt>
              <dd>{money(s.check.netEndYen)}</dd>
              <dt>年度の収支差</dt>
              <dd>{money(s.check.surplusYen)}</dd>
              <dt>差（増え方 − 収支差）</dt>
              <dd>{money(s.check.differenceYen)}</dd>
              {s.check.openingsAddedYen !== 0 && (
                <>
                  <dt>うち年度の途中に入力した期首</dt>
                  <dd>{money(s.check.openingsAddedYen)}</dd>
                </>
              )}
            </dl>
            {s.check.unexplainedYen === 0 ? (
              <p className="ledger-rep-ok" data-testid="ledger-rep-check-result">
                合っています{s.check.differenceYen !== 0 ? '（差は年度の途中に入力した期首の分です）' : ''}。
              </p>
            ) : (
              <p className="ledger-rep-bad" role="alert" data-testid="ledger-rep-check-result">
                {`説明できない差が ${money(s.check.unexplainedYen)} あります。締めた年度の数字をあとで変えていないか、期首を変更していないかを確認してください。`}
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
