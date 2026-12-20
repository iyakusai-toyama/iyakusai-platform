import { useState, type FormEvent } from 'react';
import { yen } from '../../../../shared/books';
import type { CashCountView, CashEntryView, CashScreen } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { failureOf, newClientToken, type Failure } from '../common';
import { WitnessSelect } from './cashParts';

// 差を記帳する (N5, 2026-12-20): the difference a count left, put in the book from the count, through the same write
// as 出し入れ (POST /api/books/ledger/cash/entries with the count's id, which ties the movement to the count). What is
// left is the server's figure (unbookedYen: the count's own difference less what the movements booked from it moved;
// a movement put in otherwise never changes it), on the day counted, on the account counted: less cash than the book is
// a 出金, more is a 入金. The 科目 is chosen here (none is offered first). The server counts it again inside the write,
// so a difference booked meanwhile is refused (409) rather than booked twice.

export function differenceWords(d: number): string {
  return d === 0 ? '差はありません' : d > 0 ? `現金が帳簿より ${yen(d)} 多い` : `現金が帳簿より ${yen(-d)} 少ない`;
}

export function CountDifference({ screen, count, onBooked }: { screen: CashScreen; count: CashCountView; onBooked: (e: CashEntryView) => void }) {
  const left = count.unbookedYen;
  const kind = left < 0 ? 'expense' : 'income';
  const amount = Math.abs(left);
  const needsCheck = amount >= screen.settings.checkYen;
  // The 科目 of the way it goes, then 預り金・仮受金・仮払金 last (as 出し入れ offers them).
  const categories = [...screen.categories.filter((c) => c.kind === kind), ...screen.categories.filter((c) => c.kind === 'held')];
  const [categoryId, setCategoryId] = useState('');
  const [witnessId, setWitnessId] = useState(count.witnessId && count.witnessId !== screen.me.id ? count.witnessId : '');
  const [token, setToken] = useState(newClientToken);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!categoryId) {
      setError({ message: '科目を選んでください（例：現金が少ないときは雑費）。', field: 'categoryId', conflict: false, status: 0, details: null });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ entry: CashEntryView }>('POST', '/api/books/ledger/cash/entries', {
        clientToken: token,
        countId: count.id,
        entry: { kind, date: count.countedOn, amountYen: amount, accountId: count.accountId, toAccountId: null, categoryId, counterparty: '', memo: `実査の差（${count.countedOn} に数えた分）`, department: '', witnessId: needsCheck ? witnessId || null : null },
      });
      onBooked(res.entry);
    } catch (err) {
      const f = failureOf(err);
      setError(f);
      // Refused by the book (a conflict): the next press is a new write.
      if (f.conflict) setToken(newClientToken());
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="cash-settle" onSubmit={(e) => void submit(e)} noValidate data-testid="cash-count-settle-form">
      <p className="cash-settle-lead">
        {`帳簿を数えた額に合わせるには、差 ${yen(amount)} を ${count.countedOn} の${kind === 'expense' ? '出金（現金が減った分）' : '入金（現金が増えた分）'}として記帳します。科目を選んでください（例：${kind === 'expense' ? '雑費' : '雑収入'}）。`}
      </p>
      <p className="hint cash-settle-lead">記帳し忘れの出し入れを見つけたときは、ここでは記帳せず、「出し入れ」で登録してから、もう一度数えて記録します。</p>
      <label>
        科目
        <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} aria-invalid={error?.field === 'categoryId'} data-testid="cash-count-settle-category">
          <option value="">選んでください</option>
          {categories.map((c) => (
            <option key={c.id} value={c.id}>
              {c.kind === 'held' ? `${c.title}（収支に入らない）` : c.title}
            </option>
          ))}
        </select>
      </label>
      {needsCheck && <WitnessSelect people={screen.witnesses} meId={screen.me.id} value={witnessId} onChange={setWitnessId} required invalid={error?.field === 'witnessId'} testId="cash-count-settle-witness" />}
      {error && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-count-settle">
          {busy ? '記帳中…' : `差 ${yen(amount)} を記帳する`}
        </button>
      </div>
    </form>
  );
}
