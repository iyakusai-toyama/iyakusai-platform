import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { StatementLegacyDepositsResponse } from '../../../shared/books-statements';
import { yen, type DepositView, type InvoiceView, type PaymentsMe, type PaymentsOverview } from '../../../shared/payments';
import { api, fmtDate } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { failureOf, InvoiceBadges, ORG_AFTER_CHANGE, remainingOf, yearChoices, yearLabel } from './common';
import { DepositPane } from './DepositPane';
import { InvoiceForm } from './InvoiceForm';
import { InvoicePane } from './InvoicePane';
import { clearInvoiceHandoff, readInvoiceHandoff } from './invoiceHandoff';
import type { IntegratedBooksOptions } from './InvoiceSettleIntegrated';
import { StatementImport } from './StatementImport';
import './payments.css';

// 会計 (入金確認, 2026-11-03), opened from 連絡先 → 団体 by the people with the accounting permission, and since 2026-11-05
// also from the 会計 tab (入金確認, without the way back to the organizations).
// The four lists the accounting checks — 未入金 (overdue first), 入金済み, 照合できていない入金, 過不足 — with their
// counts, the opened invoice or deposit next to them (in their place on a phone), and the two screens that add
// something: 請求を作る and 明細を取り込む (only with 請求と入金の確定). Opening and reading never changes anything.
// Under the lists' switch, one line on what the list shown holds and what is done with it (2026-12-13, 委員長「何と何を
// 照合するのか、ユーザーが何をするのかぱっと見でわかりづらい」): 照合できていない入金 is a bank deposit not yet put to
// any invoice. The 会計 tab may add a note to 明細を取り込む (importNote: 口座 takes the same statement).

// 記帳テストの指摘 (2026-12-20):
// - K5: with 銀行明細 on, 照合できていない入金 gave way to the bank's lines, and the deposits 入金確認 took in before
//   (no statement line has them) were nowhere: 移行前の未照合の入金 lists them (only while there are some), to put to an
//   invoice or set aside on the deposit's own pane.
// - H5: the line about the bank's statements is one small line; ［＋ 請求を作成］ is the head's main button.
// - N10: after an invoice is made, the next step (how its payment is found) is said.
// - B-6: a bill a vendor sent (to pay) was first entered here; one small line says it goes to 領収書・証憑 (only while
//   that part is on: integratedBooks.fileboxOn).

type Tab = 'unpaid' | 'paid' | 'unmatched' | 'legacy' | 'discrepancies';
type Pane = { kind: 'none' } | { kind: 'invoice'; id: string } | { kind: 'deposit'; id: string } | { kind: 'new' } | { kind: 'import' };

const TABS: { key: Tab; label: string; what: string }[] = [
  { key: 'unpaid', label: '未入金', what: '請求したが、まだ入金を確定していない請求です。入金が届いたら、請求を開いて入金を充てて確定します。' },
  { key: 'paid', label: '入金済み', what: '入金を確定した請求です。' },
  {
    key: 'unmatched',
    label: '請求に充てていない入金',
    what: '銀行の明細から取り込んだ入金のうち、まだどの請求にも充てていないものです（年度に関係なく並べます）。開いて請求を選んで確定するか、請求の入金でなければ「請求に充てない入金」にします。',
  },
  {
    key: 'legacy',
    label: '移行前の請求に充てていない入金',
    what: '銀行明細を使い始める前に「入金確認」で取り込んだ入金のうち、まだどの請求にも充てていないものです（銀行明細には無い入金）。開いて請求を選んで確定するか、請求の入金でなければ「請求に充てない入金」にします。確定した入金は「未記帳の入金（移行回収）」で帳簿に記帳します。',
  },
  { key: 'discrepancies', label: '過不足', what: '入金済みのうち、入金額が請求額と違う（多い・少ない）請求です。' },
];

const THIS_YEAR = new Date().getFullYear();

/**
 * In the 会計 tab (2026-12-03) the year is the tab's (`year`, `onYear`, `currentYear`): the other screens of the tab
 * and this one show the same year, and the title is the switch's name (入金確認). From 連絡先 → 団体 it keeps its own.
 */
export function AccountingView({
  me,
  onBack,
  year: tabYear,
  onYear,
  currentYear,
  title = '会計（入金の確認）',
  onChanged,
  importNote,
  integratedBooks,
}: {
  me: PaymentsMe;
  onBack?: () => void;
  year?: number;
  onYear?: (year: number) => void;
  currentYear?: number;
  title?: string;
  /** After a change here (会計 tab): the counts that follow from it are read again (入金から記帳's 記帳待ち). */
  onChanged?: () => void;
  /** A line at the top of 明細を取り込む (会計 tab: where else the same statement is taken in). */
  importNote?: string;
  /** v2 会計統合モード: 銀行明細への CSV 一本化・連動バー・現金受領統合 */
  integratedBooks?: IntegratedBooksOptions;
}) {
  const [ownYear, setOwnYear] = useState<number | null>(null);
  const year = tabYear ?? ownYear;
  const setYear = (next: number) => (onYear ? onYear(next) : setOwnYear(next));
  const [tab, setTab] = useState<Tab>('unpaid');
  // 未収・未払 may have asked for an invoice (invoiceHandoff.ts, read once: cleared after the first paint).
  const [pane, setPane] = useState<Pane>(() => {
    const id = readInvoiceHandoff();
    return id ? { kind: 'invoice', id } : { kind: 'none' };
  });
  useEffect(() => clearInvoiceHandoff(), []);
  const [refresh, setRefresh] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<PaymentsOverview>('GET', `/api/payments/overview${year === null ? '' : `?fiscalYear=${year}`}`, undefined, signal);
    },
    [year, refresh],
  );
  const overview = useLoader(load);
  const data = overview.data;
  const statementsOn = integratedBooks?.statementsOn === true;
  // K5: 入金確認's deposits no statement line has (read with the overview while 銀行明細 is on).
  const [legacyIds, setLegacyIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!statementsOn) return;
    const ac = new AbortController();
    api<StatementLegacyDepositsResponse>('GET', '/api/books/ledger/statements/legacy-deposits', undefined, ac.signal)
      .then((r) => setLegacyIds(new Set(r.depositIds)))
      .catch(() => setLegacyIds(new Set()));
    return () => ac.abort();
  }, [statementsOn, refresh]);
  const legacy = statementsOn ? (data?.unmatched ?? []).filter((d) => legacyIds.has(d.id)) : [];
  const reload = () => {
    setRefresh((n) => n + 1);
    onChanged?.();
  };
  const shownYear = year ?? data?.fiscalYear ?? THIS_YEAR;
  const open = (next: Pane) => {
    setNotice(null);
    setPane(next);
  };
  // On a phone the opened invoice or deposit takes the list's place: its head may be above the screen (a row far down
  // the list was tapped), so it is brought into view.
  const detailRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = detailRef.current;
    if (pane.kind === 'none' || !el || !window.matchMedia?.('(max-width: 900px)').matches) return;
    if (el.getBoundingClientRect().top < 64) el.scrollIntoView?.({ block: 'start' });
  }, [pane]);

  const removeImport = async (id: string) => {
    if (busy) return;
    setBusy(true);
    setRemoveError(null);
    try {
      await api('POST', `/api/payments/imports/${encodeURIComponent(id)}/remove`, {});
      setRemoving(null);
      setNotice('取り込みを取り消しました。');
      reload();
    } catch (err) {
      setRemoveError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  const counts: Record<Tab, number> = {
    unpaid: data?.unpaid.length ?? 0,
    paid: data?.paid.length ?? 0,
    unmatched: data?.unmatched.length ?? 0,
    legacy: legacy.length,
    discrepancies: data?.discrepancies.length ?? 0,
  };
  // With 銀行明細 on: no 照合できていない入金 (the bank's lines are), and 移行前の未照合の入金 only while there are some.
  const tabs = TABS.filter((t) => (statementsOn ? t.key !== 'unmatched' && (t.key !== 'legacy' || legacy.length > 0) : t.key !== 'legacy'));
  const shownTab: Tab = tabs.some((t) => t.key === tab) ? tab : 'unpaid';
  const overdue = data?.unpaid.filter((i) => i.overdue).length ?? 0;
  const detailOpen = pane.kind !== 'none';

  const invoiceRow = (i: InvoiceView) => (
    <li key={i.id}>
      <button type="button" className="row-open" aria-current={pane.kind === 'invoice' && pane.id === i.id ? 'true' : undefined} onClick={() => open({ kind: 'invoice', id: i.id })}>
        <span className="pay-row-top">
          <span className="row-main">{i.orgName}</span>
          <span className="pay-amount">{yen(i.amountYen)}</span>
        </span>
        <span className="row-meta">
          <span>請求 {i.number}</span>
          <InvoiceBadges invoice={i} />
          {i.state === 'partial' && <span>残り {yen(remainingOf(i))}</span>}
          {i.state === 'paid' ? i.lastPaidOn && <span>入金 {i.lastPaidOn}</span> : i.dueOn && <span>期限 {i.dueOn}</span>}
        </span>
      </button>
    </li>
  );

  const depositRow = (d: DepositView) => (
    <li key={d.id}>
      <button type="button" className="row-open" aria-current={pane.kind === 'deposit' && pane.id === d.id ? 'true' : undefined} onClick={() => open({ kind: 'deposit', id: d.id })}>
        <span className="pay-row-top">
          <span className="row-main pay-desc">{d.description}</span>
          <span className="pay-amount">{yen(d.amountYen)}</span>
        </span>
        <span className="row-meta">
          <span>{d.bookedOn}</span>
          {d.excluded && <span className="pay-badge">請求に充てない{d.excludedNote ? `（${d.excludedNote}）` : ''}</span>}
        </span>
      </button>
    </li>
  );

  const empty = (text: string, extra?: ReactNode) => (
    <div className="list-empty">
      <p>{text}</p>
      {extra}
    </div>
  );

  const list = () => {
    if (!data) return null;
    if (shownTab === 'unpaid') {
      if (data.unpaid.length > 0) return <ul className="rows-list pay-rows" aria-label="未入金の請求">{data.unpaid.map(invoiceRow)}</ul>;
      if (data.paid.length + data.voided.length === 0) {
        return empty(
          `${data.fiscalYear}年度の請求はまだありません。`,
          me.canConfirm ? (
            <button type="button" onClick={() => open({ kind: 'new' })}>
              請求を作成
            </button>
          ) : (
            <p className="hint">請求は「請求と入金の確定」の権限がある人が作成します。</p>
          ),
        );
      }
      return empty('未入金の請求はありません。');
    }
    if (shownTab === 'paid') return data.paid.length > 0 ? <ul className="rows-list pay-rows" aria-label="入金済みの請求">{data.paid.map(invoiceRow)}</ul> : empty('入金済みの請求はまだありません。');
    if (shownTab === 'legacy') return legacy.length > 0 ? <ul className="rows-list pay-rows" aria-label="移行前の請求に充てていない入金" data-testid="accounting-legacy-list">{legacy.map(depositRow)}</ul> : empty('移行前の請求に充てていない入金はありません。');
    if (shownTab === 'discrepancies') {
      return data.discrepancies.length > 0 ? (
        <ul className="rows-list pay-rows" aria-label="過不足のある請求">{data.discrepancies.map(invoiceRow)}</ul>
      ) : (
        empty('過不足のある請求はありません。')
      );
    }
    if (data.unmatched.length > 0) {
      return (
        <ul className="rows-list pay-rows" aria-label="請求に充てていない入金">
          {data.unmatched.map(depositRow)}
        </ul>
      );
    }
    return empty(
      '請求に充てていない入金はありません。',
      me.canConfirm && data.imports.length === 0 ? (
        <button type="button" onClick={() => open({ kind: 'import' })}>
          明細を取り込む
        </button>
      ) : undefined,
    );
  };

  const detail = () => {
    if (pane.kind === 'none') {
      return (
        <div className="detail-placeholder">
          <h2>請求か入金を選択</h2>
          <p>一覧から請求か入金を選ぶと、ここで入金を請求に充てて確定できます。</p>
        </div>
      );
    }
    const back = (
      <button type="button" className="back-link" onClick={() => setPane({ kind: 'none' })}>
        ← 一覧に戻る
      </button>
    );
    if (pane.kind === 'invoice') {
      return (
        <>
          {back}
          <InvoicePane key={pane.id} id={pane.id} canConfirm={me.canConfirm} onChanged={reload} onOpenDeposit={(id) => open({ kind: 'deposit', id })} integratedBooks={integratedBooks} />
        </>
      );
    }
    if (pane.kind === 'deposit') {
      return (
        <>
          {back}
          <DepositPane key={pane.id} id={pane.id} canConfirm={me.canConfirm} onChanged={reload} onOpenInvoice={(id) => open({ kind: 'invoice', id })} afterConfirm={integratedBooks ? '帳簿にはまだ入っていません。「未記帳の入金（移行回収）」で記帳します。' : undefined} />
        </>
      );
    }
    if (pane.kind === 'new') {
      return (
        <>
          {back}
          {data ? (
            <InvoiceForm
              mode={{ kind: 'new', invoiceable: data.invoiceable, fiscalYear: data.fiscalYear }}
              onSaved={(saved) => {
                reload();
                setPane({ kind: 'invoice', id: saved.invoice.id });
                setTab('unpaid');
                // N10: how its payment is found next.
                const next = statementsOn
                  ? '次に：入金が届いたら、銀行明細の入金の行にこの請求が候補として出ます（振込名義が合うと先頭に出ます）。この請求の「取り込み済みの銀行入金と結び付ける」からも確定できます。'
                  : '次に：入金が届いたら明細を取り込み、この請求を開いて入金を選んで確定します。';
                setNotice(`請求 ${saved.invoice.number}（${saved.invoice.orgName}）を作成しました。${ORG_AFTER_CHANGE[saved.org ?? 'unchanged']}${next}`);
              }}
              onCancel={() => setPane({ kind: 'none' })}
            />
          ) : (
            <p className="status loading" role="status">
              読み込み中…
            </p>
          )}
        </>
      );
    }
    return (
      <>
        {back}
        {importNote && (
          <p className="status info" data-testid="accounting-import-note">
            {importNote}
          </p>
        )}
        <StatementImport
          onDone={(added) => {
            reload();
            setPane({ kind: 'none' });
            setTab('unmatched');
            setNotice(added > 0 ? `${added} 件の入金を取り込みました。` : '新しい入金はありませんでした。');
          }}
          onCancel={() => setPane({ kind: 'none' })}
        />
      </>
    );
  };

  return (
    <div className="pay-view" data-testid="accounting">
      {onBack && (
        <button type="button" className="back-link" onClick={onBack}>
          ← 団体の一覧に戻る
        </button>
      )}
      <div className="pay-head">
        <div className="pane-title">
          <h2>{title}</h2>
          <span className="pane-sub">銀行に入ったお金が、どの請求の支払いかを結び付けて確定します</span>
        </div>
        <div className="actions">
          {!integratedBooks && (
            <label className="pay-year">
              年度
              <select
                value={shownYear}
                onChange={(e) => {
                  setYear(Number(e.target.value));
                  setPane({ kind: 'none' });
                }}
              >
                {yearChoices(shownYear, currentYear ?? THIS_YEAR).map((y) => (
                  <option key={y} value={y}>
                    {yearLabel(y, currentYear ?? THIS_YEAR)}
                  </option>
                ))}
              </select>
            </label>
          )}
          {me.canConfirm && (
            <>
              <button type="button" className="pay-head-main" onClick={() => open({ kind: 'new' })} data-testid="accounting-new-invoice">
                ＋ 請求を作成
              </button>
              {!integratedBooks?.statementsOn && (
                <button type="button" className="secondary" onClick={() => open({ kind: 'import' })} data-testid="accounting-import">
                  明細を取り込む
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {integratedBooks?.statementsOn && integratedBooks.openBankCount > 0 && (
        // H5 (2026-12-20): one small line; the head's main button is［＋ 請求を作成］.
        <p className="hint pay-bank-link" data-testid="accounting-bank-link-bar">
          {`未処理の銀行明細が ${integratedBooks.openBankCount} 件あります（明細の入金の行は、請求の詳細からも銀行明細からも、請求と結び付けられます）。`}
          <button type="button" className="link-button pay-link" onClick={integratedBooks.onGoBank}>
            銀行明細で結び付ける ›
          </button>
        </p>
      )}
      {integratedBooks?.fileboxOn && (
        <p className="hint pay-bank-link" data-testid="accounting-filebox-link">
          {'業者などから届いた請求書（払うもの）は、'}
          <a className="link-button pay-link" href="#/books/filebox">
            「領収書・証憑」から登録します ›
          </a>
        </p>
      )}
      {!me.canConfirm && <p className="hint">閲覧の権限だけがあります。請求の作成と入金の確定には「請求と入金の確定」の権限が必要です。</p>}
      {notice && (
        <p className="status ok" role="status">
          {notice}
        </p>
      )}

      <div className="books-v2-utabs" role="tablist" aria-label="一覧の切り替え">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            className="books-v2-utab"
            aria-selected={shownTab === t.key}
            aria-pressed={shownTab === t.key}
            onClick={() => {
              setTab(t.key);
              if (pane.kind === 'new' || pane.kind === 'import') return;
              setPane({ kind: 'none' });
            }}
            data-testid={`accounting-tab-${t.key}`}
          >
            {t.label} <span className="books-v2-utab-count">{data ? counts[t.key] : '…'}</span>
          </button>
        ))}
      </div>

      <p className="hint pay-tab-what" data-testid="accounting-tab-what">
        {TABS.find((t) => t.key === shownTab)?.what}
      </p>

      <div style={{ position: 'relative' }}>
        <LoadStatus loader={overview} what="会計の一覧" />
      </div>

      {data && (
        <div className={`pay-body ${detailOpen ? 'has-detail' : ''}`}>
          <div className="pay-list">
            {shownTab === 'unpaid' && overdue > 0 && (
              <p className="hint">
                期限を過ぎた請求が {overdue} 件あります。
              </p>
            )}
            {list()}

            <div className="pay-more">
              {data.excluded.length > 0 && (
                <details>
                  <summary>請求に充てない入金（{data.excluded.length} 件）</summary>
                  <ul className="rows-list pay-rows">{data.excluded.map(depositRow)}</ul>
                </details>
              )}
              {data.voided.length > 0 && (
                <details>
                  <summary>取り消した請求（{data.voided.length} 件）</summary>
                  <ul className="rows-list pay-rows">{data.voided.map(invoiceRow)}</ul>
                </details>
              )}
              {data.imports.length > 0 && (
                <details>
                  <summary>明細の取り込みの記録（{data.imports.length} 件）</summary>
                  {removeError && (
                    <p className="status error" role="alert">
                      {removeError}
                    </p>
                  )}
                  <ul className="pay-imports">
                    {data.imports.map((i) => (
                      <li key={i.id}>
                        <span>
                          {fmtDate(i.at)} · {i.actorName} · {i.label} · {i.added} 件{i.removed ? '（取り消し済み）' : i.matched > 0 ? `（${i.matched} 件を確定済み）` : ''}
                        </span>
                        {me.canConfirm &&
                          !i.removed &&
                          i.matched === 0 &&
                          (removing === i.id ? (
                            <span className="actions">
                              <button type="button" className="danger" disabled={busy} onClick={() => void removeImport(i.id)}>
                                {i.added} 件を一覧から削除
                              </button>
                              <button type="button" className="secondary" disabled={busy} onClick={() => setRemoving(null)}>
                                戻る
                              </button>
                            </span>
                          ) : (
                            <button type="button" className="secondary" onClick={() => setRemoving(i.id)}>
                              この取り込みを取り消す
                            </button>
                          ))}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <details>
                <summary>CSV に書き出す</summary>
                <p className="hint">金額や振込人の名前が入るため、会計の外に送らないでください。</p>
                <div className="actions">
                  <a className="button secondary" href={`/api/payments/export.csv?fiscalYear=${shownYear}&what=invoices`} download>
                    {shownYear}年度の請求と入金
                  </a>
                  <a className="button secondary" href="/api/payments/export.csv?what=deposits" download>
                    取り込んだ入金のすべて
                  </a>
                </div>
              </details>
            </div>
          </div>
          <div className="pay-detail" aria-label="請求と入金の詳細" ref={detailRef}>
            {detail()}
          </div>
        </div>
      )}
    </div>
  );
}
