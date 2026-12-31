import { useEffect, useState, type FormEvent } from 'react';
import { yen, type AccountView, type BooksSettings } from '../../../shared/books';
import { STATEMENT_FEE_ACCOUNT_NAME, type StatementMatchInvoiceResponse, type StatementOpenDeposit, type StatementOpenDepositsResponse } from '../../../shared/books-statements';
import { FEE_NOTE, feeSized, normalizePayerName, TRANSFER_FEE_MAX } from '../../../shared/payments';
import { api } from '../../api';
import { FeeChoice } from '../books/statements/FeeChoice';
import { invoiceBookedWords, orgWords } from '../books/statements/statementActions';
import { failureOf } from './common';
import { YenInput } from '../books/YenInput';

export interface IntegratedBooksOptions {
  statementsOn: boolean;
  openBankCount: number;
  onGoBank: () => void;
  canConfirmBooks: boolean;
  /** 領収書・証憑 is on: 請求管理 says that a bill to pay is entered there (記帳テスト B-6). */
  fileboxOn?: boolean;
}

function todayJst(): string {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/** How many bank lines the list shows before「ほかの入金も表示する」(AI の判断). */
const FIRST_SHOWN = 6;

/**
 * 請求詳細ドロワー内のフロー統合ブロック（v2, 2026-12-18）:
 * ① 取り込み済みの銀行入金から選んで照合（確定と同時に単式帳簿へ自動記帳）
 * ② 現金で直接受領（金庫現金へ記帳＋請求を入金済みに）
 * 記帳テストの指摘 (2026-12-20):
 * - N10: the bank lines come best first for this invoice (金額の合い方・振込人の名前, 入金確認's ranking on the server),
 *   each with why, and can be narrowed by amount and by name; before, a select of every open line by day.
 * - N11: a payment with the bank's fee taken off can be booked as its 収入 and its 支払手数料 (FeeChoice).
 */
export function InvoiceSettleIntegrated({
  invoiceId,
  invoiceVersion,
  invoiceNumber,
  remainingYen,
  orgName,
  statementsOn,
  onDone,
}: {
  invoiceId: string;
  invoiceVersion: number;
  invoiceNumber: string;
  remainingYen: number;
  orgName: string;
  statementsOn: boolean;
  onDone: (message: string) => void;
}) {
  const [deposits, setDeposits] = useState<StatementOpenDeposit[]>([]);
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [pickedLineId, setPickedLineId] = useState('');
  const [bankMode, setBankMode] = useState<'short' | 'partial'>('short');
  const [noteText, setNoteText] = useState<string | null>(null);
  const [bankCatId, setBankCatId] = useState('');
  const [feeChosen, setFeeChosen] = useState<boolean | null>(null);
  const [amountFilter, setAmountFilter] = useState('');
  const [nameFilter, setNameFilter] = useState('');
  const [showAll, setShowAll] = useState(false);

  const [cashOpen, setCashOpen] = useState(false);
  const [cashDate, setCashDate] = useState(todayJst);
  const [cashAmount, setCashAmount] = useState(String(remainingYen));
  const [cashAccountId, setCashAccountId] = useState('');
  const [cashCatId, setCashCatId] = useState('');
  const [cashMemo, setCashMemo] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ac = new AbortController();
    api<{ settings: BooksSettings; accounts: AccountView[] }>('GET', '/api/books/settings', undefined, ac.signal)
      .then((r) => {
        setAccounts(r.accounts);
        const firstIncome = r.accounts.find((a) => a.active && !a.money && a.kind === 'income')?.id ?? '';
        const firstCash = r.accounts.find((a) => a.active && a.money && ['現金', '小口現金'].includes(a.name))?.id ?? r.accounts.find((a) => a.active && a.money)?.id ?? '';
        setBankCatId((prev) => prev || firstIncome);
        setCashCatId((prev) => prev || firstIncome);
        setCashAccountId((prev) => prev || firstCash);
      })
      .catch(() => undefined);
    if (statementsOn) {
      api<StatementOpenDepositsResponse>('GET', `/api/books/ledger/statements/open-deposits?invoiceId=${encodeURIComponent(invoiceId)}`, undefined, ac.signal)
        .then((r) => setDeposits(r.deposits))
        .catch(() => setDeposits([]));
    }
    return () => ac.abort();
  }, [invoiceId, statementsOn]);

  const incomeAccounts = accounts.filter((a) => a.active && !a.money && a.kind === 'income');
  const moneyAccounts = accounts.filter((a) => a.active && a.money);
  const feeAccount = accounts.some((a) => a.active && !a.money && a.kind === 'expense' && a.name === STATEMENT_FEE_ACCOUNT_NAME);
  const pickedLine = deposits.find((d) => d.lineId === pickedLineId) ?? null;
  const isShort = pickedLine !== null && pickedLine.amountYen < remainingYen;
  const isOver = pickedLine !== null && pickedLine.amountYen > remainingYen;
  const shortYen = pickedLine ? remainingYen - pickedLine.amountYen : 0;
  const feeFits = isShort && bankMode === 'short';
  const feeAsExpense = feeChosen ?? feeSized(shortYen);
  const shortNote = noteText ?? (feeSized(shortYen) ? FEE_NOTE : '');

  // The filters (N10): an amount — the lines of it, and of it less a bank's fee —, and a name or a part of the 摘要.
  const wantYen = Number(amountFilter.replace(/[,，円\s]/g, ''));
  const wantName = normalizePayerName(nameFilter);
  const filtered = deposits.filter((d) => {
    if (amountFilter.trim() && Number.isFinite(wantYen) && wantYen > 0 && !(d.amountYen <= wantYen && wantYen - d.amountYen <= TRANSFER_FEE_MAX)) return false;
    if (nameFilter.trim() && !(wantName ? normalizePayerName(d.description).includes(wantName) : d.description.includes(nameFilter.trim()))) return false;
    return true;
  });
  const filtering = amountFilter.trim() !== '' || nameFilter.trim() !== '';
  const listed = showAll || filtering ? filtered : filtered.slice(0, FIRST_SHOWN);

  const submitBank = async (e: FormEvent) => {
    e.preventDefault();
    if (!pickedLine || !bankCatId || isOver || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<StatementMatchInvoiceResponse>('POST', '/api/books/ledger/statements/match-invoice', {
        lineId: pickedLine.lineId,
        expectedVersion: pickedLine.version,
        invoiceId,
        invoiceVersion,
        categoryId: bankCatId,
        ...(isShort && bankMode === 'short' ? { acceptShortNote: shortNote.trim(), feeAsExpense: feeFits && feeAccount && feeAsExpense } : {}),
        ...(isShort && bankMode === 'partial' ? { allowPartial: true } : {}),
      });
      onDone(`銀行の入金（${pickedLine.date} ${yen(pickedLine.amountYen)}）と結び付け、${invoiceBookedWords(r)}${orgWords(r.org)}`);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  const submitCash = async (e: FormEvent) => {
    e.preventDefault();
    const amt = Number(cashAmount);
    if (!Number.isInteger(amt) || amt <= 0 || !cashAccountId || !cashCatId || busy) {
      setError('金額・現金口座・収入の科目を正しく入力してください。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ number: string; org: string }>('POST', '/api/books/ledger/invoices/receive-cash', {
        invoiceId,
        invoiceVersion,
        date: cashDate,
        amountYen: amt,
        cashAccountId,
        categoryId: cashCatId,
        memo: cashMemo.trim() || `${orgName} 現金受領`,
      });
      const orgMsg = r.org === 'advanced' ? '団体の状態を「入金済み」にしました。' : '';
      onDone(`請求 ${invoiceNumber} を現金で受領し、${r.number} を記帳しました。${orgMsg}`);
    } catch (err) {
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="pay-section" aria-labelledby="inv-integrated-head" data-testid="invoice-integrated-settle">
      <h3 id="inv-integrated-head">{statementsOn ? '入金の確定：銀行の入金か、現金での受け取りか' : '入金の確定'}（確定と同時に帳簿へ記帳）</h3>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}

      {statementsOn && (
        <form className="pay-form books-v2-surface" onSubmit={(e) => void submitBank(e)} data-testid="invoice-bank-match-form">
          <h4 style={{ margin: '0 0 8px' }}>銀行に入金があったとき：取り込み済みの銀行入金と結び付ける</h4>
          {deposits.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              未処理の銀行入金はありません。「銀行明細」で明細を取り込むとここに表示されます。
            </p>
          ) : (
            <>
              <p className="hint" style={{ margin: 0 }}>
                {`未処理の銀行入金 ${deposits.length} 件を、この請求（残り ${yen(remainingYen)}）に近い順に並べています（金額の合い方・振込人の名前）。`}
              </p>
              <div className="pay-filter-row" role="group" aria-label="銀行入金の絞り込み">
                <label>
                  金額で絞り込む（円）
                  <YenInput value={amountFilter} onValue={setAmountFilter} placeholder={remainingYen.toLocaleString('en-US')} data-testid="invoice-bank-filter-amount" />
                </label>
                <label>
                  振込人・摘要で絞り込む
                  <input type="text" value={nameFilter} onChange={(e) => setNameFilter(e.target.value)} placeholder="例：ゴウセイ" data-testid="invoice-bank-filter-name" />
                </label>
              </div>
              {amountFilter.trim() && <p className="hint pay-filter-hint">{`金額は、その額と、その額から振込手数料（${yen(TRANSFER_FEE_MAX)} まで）を引いた額の入金を出します。`}</p>}
              {filtered.length === 0 ? (
                <p className="hint">絞り込みに合う入金はありません。</p>
              ) : (
                <ul className="pay-picks" role="radiogroup" aria-label="未処理の銀行入金" data-testid="invoice-bank-deposits">
                  {listed.map((d) => (
                    <li key={d.lineId} className="pay-pick">
                      <label>
                        <input type="radio" name={`bank-line-${invoiceId}`} checked={pickedLineId === d.lineId} onChange={() => setPickedLineId(d.lineId)} data-testid="invoice-bank-deposit-option" />
                        <span className="pay-pick-main">
                          <span className="pay-row-top">
                            <span className="pay-desc">{d.description}</span>
                            <span className="pay-amount">{yen(d.amountYen)}</span>
                          </span>
                          <span className="row-meta">
                            <span>{d.date}</span>
                            <span>{d.accountName}</span>
                          </span>
                          {d.reasons && d.reasons.length > 0 && (
                            <span className="pay-reasons">
                              {d.reasons.map((r) => (
                                <span key={r}>{r}</span>
                              ))}
                            </span>
                          )}
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
              )}
              {!showAll && !filtering && filtered.length > listed.length && (
                <button type="button" className="secondary" onClick={() => setShowAll(true)} data-testid="invoice-bank-show-all">
                  {`ほかの入金も表示する（${filtered.length - listed.length} 件）`}
                </button>
              )}
              <label>
                収入の科目
                <select value={bankCatId} onChange={(e) => setBankCatId(e.target.value)} data-testid="invoice-bank-cat-select">
                  <option value="">選ぶ</option>
                  {incomeAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.title}
                    </option>
                  ))}
                </select>
              </label>
              {isShort && (
                <>
                  <label>
                    請求の扱い（差額 {yen(shortYen)}）
                    <select value={bankMode} onChange={(e) => setBankMode(e.target.value as 'short' | 'partial')} data-testid="invoice-bank-mode">
                      <option value="short">振込手数料差引などで完済として確定</option>
                      <option value="partial">一部入金として記録</option>
                    </select>
                  </label>
                  {bankMode === 'short' && (
                    <label>
                      差額のメモ（任意）
                      <input type="text" value={shortNote} onChange={(e) => setNoteText(e.target.value)} />
                    </label>
                  )}
                  {feeFits && <FeeChoice shortYen={shortYen} lineYen={pickedLine!.amountYen} remainingYen={remainingYen} feeAccount={feeAccount} on={feeAsExpense} onChange={setFeeChosen} testId="invoice-bank-fee" />}
                </>
              )}
              {isOver && <p className="status error">選んだ入金額が請求の残額を超えています。</p>}
              <div className="actions">
                <button type="submit" disabled={busy || !pickedLine || !bankCatId || isOver} data-testid="invoice-bank-match-submit">
                  銀行入金で確定・記帳する
                </button>
              </div>
              {!pickedLine && <p className="hint">入金を 1 つ選ぶと、確定して帳簿に記帳できます。</p>}
            </>
          )}
        </form>
      )}

      <div className="books-v2-surface" data-testid="invoice-cash-receive-box">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <h4 style={{ margin: 0 }}>現金で受け取ったとき（手渡しなど）</h4>
          <button type="button" className="secondary" onClick={() => setCashOpen((v) => !v)} data-testid="invoice-cash-toggle">
            {cashOpen ? '閉じる' : '現金受領を入力'}
          </button>
        </div>
        {cashOpen && (
          <form className="pay-form" style={{ marginTop: 10 }} onSubmit={(e) => void submitCash(e)} data-testid="invoice-cash-form">
            <label>
              受領日
              <input type="date" value={cashDate} onChange={(e) => setCashDate(e.target.value)} required data-testid="invoice-cash-date" />
            </label>
            <label>
              受領額（円・残額 {yen(remainingYen)}）
              <input type="number" min={1} max={remainingYen} value={cashAmount} onChange={(e) => setCashAmount(e.target.value)} required data-testid="invoice-cash-amount" />
            </label>
            <label>
              受領先の現金口座
              <select value={cashAccountId} onChange={(e) => setCashAccountId(e.target.value)} required data-testid="invoice-cash-account">
                <option value="">選ぶ</option>
                {moneyAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
              </select>
            </label>
            <label>
              収入の科目
              <select value={cashCatId} onChange={(e) => setCashCatId(e.target.value)} required data-testid="invoice-cash-category">
                <option value="">選ぶ</option>
                {incomeAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
              </select>
            </label>
            <label>
              メモ（任意）
              <input type="text" value={cashMemo} onChange={(e) => setCashMemo(e.target.value)} placeholder="例：窓口にて現金で受領" data-testid="invoice-cash-memo" />
            </label>
            <div className="actions">
              <button type="submit" disabled={busy} data-testid="invoice-cash-submit">
                現金で受領して入金済みにする
              </button>
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
