import { useEffect, useState, type FormEvent } from 'react';
import { yen, type AccountView, type BooksSettings } from '../../../shared/books';
import type { StatementOpenDeposit, StatementOpenDepositsResponse } from '../../../shared/books-statements';
import { api } from '../../api';
import { failureOf } from './common';

export interface IntegratedBooksOptions {
  statementsOn: boolean;
  openBankCount: number;
  onGoBank: () => void;
  canConfirmBooks: boolean;
}

function todayJst(): string {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * 請求詳細ドロワー内のフロー統合ブロック（v2, 2026-12-18）:
 * ① 取り込み済みの銀行入金から選んで消込（確定と同時に単式帳簿へ自動記帳）
 * ② 現金で直接受領（金庫現金へ記帳＋請求を入金済みに）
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
  const [shortNote, setShortNote] = useState('振込手数料差し引き');
  const [bankCatId, setBankCatId] = useState('');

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
      api<StatementOpenDepositsResponse>('GET', '/api/books/ledger/statements/open-deposits', undefined, ac.signal)
        .then((r) => setDeposits(r.deposits))
        .catch(() => setDeposits([]));
    }
    return () => ac.abort();
  }, [invoiceId, statementsOn]);

  const incomeAccounts = accounts.filter((a) => a.active && !a.money && a.kind === 'income');
  const moneyAccounts = accounts.filter((a) => a.active && a.money);
  const pickedLine = deposits.find((d) => d.lineId === pickedLineId) ?? null;
  const isShort = pickedLine !== null && pickedLine.amountYen < remainingYen;
  const isOver = pickedLine !== null && pickedLine.amountYen > remainingYen;

  const submitBank = async (e: FormEvent) => {
    e.preventDefault();
    if (!pickedLine || !bankCatId || isOver || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ number: string; org: string }>('POST', '/api/books/ledger/statements/match-invoice', {
        lineId: pickedLine.lineId,
        expectedVersion: pickedLine.version,
        invoiceId,
        invoiceVersion,
        categoryId: bankCatId,
        ...(isShort && bankMode === 'short' ? { acceptShortNote: shortNote.trim() || '振込手数料差し引き' } : {}),
        ...(isShort && bankMode === 'partial' ? { allowPartial: true } : {}),
      });
      const orgMsg = r.org === 'advanced' ? '団体の状態を「入金済み」にしました。' : '';
      onDone(`銀行入金と消込し、帳簿に ${r.number} を自動記帳しました。${orgMsg}`);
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
      <h3 id="inv-integrated-head">入金の消込・現金受領（確定と同時に帳簿へ記帳）</h3>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}

      {statementsOn && (
        <form className="pay-form books-v2-surface" onSubmit={(e) => void submitBank(e)} data-testid="invoice-bank-match-form">
          <h4 style={{ margin: '0 0 8px' }}>① 取り込み済みの銀行入金から消込</h4>
          {deposits.length === 0 ? (
            <p className="hint" style={{ margin: 0 }}>
              未処理の銀行入金はありません。「銀行明細」で CSV を取り込むとここに表示されます。
            </p>
          ) : (
            <>
              <label>
                未処理の銀行入金
                <select value={pickedLineId} onChange={(e) => setPickedLineId(e.target.value)} data-testid="invoice-bank-deposit-select">
                  <option value="">入金行を選んでください</option>
                  {deposits.map((d) => (
                    <option key={d.lineId} value={d.lineId}>
                      {`${d.date} ${yen(d.amountYen)}・${d.description}（${d.accountName}）`}
                    </option>
                  ))}
                </select>
              </label>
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
                    差額（{yen(remainingYen - pickedLine!.amountYen)}）の扱い
                    <select value={bankMode} onChange={(e) => setBankMode(e.target.value as 'short' | 'partial')}>
                      <option value="short">振込手数料差引などで完済として確定</option>
                      <option value="partial">一部入金として記録</option>
                    </select>
                  </label>
                  {bankMode === 'short' && (
                    <label>
                      差額のメモ
                      <input type="text" value={shortNote} maxLength={200} onChange={(e) => setShortNote(e.target.value)} />
                    </label>
                  )}
                </>
              )}
              {isOver && <p className="status error">選んだ入金額が請求の残額を超えています。</p>}
              <div className="actions">
                <button type="submit" disabled={busy || !pickedLine || !bankCatId || isOver} data-testid="invoice-bank-match-submit">
                  銀行入金で確定・記帳する
                </button>
              </div>
            </>
          )}
        </form>
      )}

      <div className="books-v2-surface" data-testid="invoice-cash-receive-box">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <h4 style={{ margin: 0 }}>② 現金で直接受領（手渡し等）</h4>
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
              <input type="text" maxLength={150} value={cashMemo} onChange={(e) => setCashMemo(e.target.value)} placeholder="例：窓口にて現金で受領" data-testid="invoice-cash-memo" />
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
