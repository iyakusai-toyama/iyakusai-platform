import { useState } from 'react';
import type { StatementBankAvailability, StatementBankImportResponse } from '../../../../shared/books-statements';
import { api } from '../../../api';
import { failureOf } from '../common';
import { StatementsPlan } from './StatementsPlan';

// 明細を取り込む from the bank (2026-12-24, 要件 v5「GMO の API（照会）で全口座の入出金明細」): the period is filled in from
// the account's last day to today, so the usual import is プレビュー, then 取り込む. Which of the bank's accounts is read is
// not chosen here: it is the one with this account's 口座番号, and the preview says which it was.

export function StatementsBankImport({ accountId, bank, onBusy, onDone, onCancel }: { accountId: string; bank: StatementBankAvailability; onBusy: (busy: boolean) => void; onDone: (answer: StatementBankImportResponse) => void; onCancel: () => void }) {
  const [dateFrom, setDateFrom] = useState(bank.dateFrom);
  const [dateTo, setDateTo] = useState(bank.dateTo);
  const [plan, setPlan] = useState<StatementBankImportResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const send = async (dryRun: boolean) => {
    if (busy) return;
    if (!dateFrom || !dateTo || dateFrom > dateTo) {
      setError('期間は「から」が「まで」より前の日付になるように選んでください。');
      return;
    }
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      const answer = await api<StatementBankImportResponse>('POST', '/api/books/ledger/statements/bank', { accountId, dryRun, dateFrom, dateTo, ...(dryRun ? {} : { planToken: plan?.planToken }) });
      if (dryRun) setPlan(answer);
      else onDone(answer);
    } catch (err) {
      // Refused: the bank's statement, the account's or the books changed since the preview. It is made again.
      if (!dryRun) setPlan(null);
      setError(failureOf(err).message);
    } finally {
      setBusy(false);
      onBusy(false);
    }
  };
  const change = (set: (v: string) => void) => (e: { target: { value: string } }) => {
    set(e.target.value);
    setPlan(null);
  };

  const read = plan?.bankAccount;
  return (
    <div className="stmt-import" data-testid="stmt-bank">
      <p className="hint">つないでいる銀行：{bank.environmentLabel}。入金も出金も取り込みます。取り込み済みの行は、期間が重なっていても 2 回は入りません。</p>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      <div className="orgs-mapping">
        <label>
          期間（から）
          <input type="date" value={dateFrom} max={dateTo || bank.today} disabled={busy} onChange={change(setDateFrom)} data-testid="stmt-bank-from" />
        </label>
        <label>
          期間（まで）
          <input type="date" value={dateTo} min={dateFrom} max={bank.today} disabled={busy} onChange={change(setDateTo)} data-testid="stmt-bank-to" />
        </label>
      </div>
      {!plan && (
        <div className="actions">
          <button type="button" disabled={busy} onClick={() => void send(true)} data-testid="stmt-bank-check">
            {busy ? '銀行から読み込み中…' : 'プレビューを表示（まだ取り込みません）'}
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
            キャンセル
          </button>
        </div>
      )}
      {plan && read && (
        <p className="hint" data-testid="stmt-bank-account">
          読んだ口座：{[read.branchName, read.accountTypeName, read.accountNumberLast4 ? `下 4 桁 ${read.accountNumberLast4}` : null].filter(Boolean).join(' ')}（{plan.dateFrom}〜{plan.dateTo}）
        </p>
      )}
      {plan && <StatementsPlan plan={plan} unit="件目" busy={busy} onCommit={() => void send(false)} onBack={() => setPlan(null)} backLabel="期間を変更" />}
    </div>
  );
}
