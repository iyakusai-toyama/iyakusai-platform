import { useCallback, useState, type FormEvent } from 'react';
import { yen } from '../../../../shared/books';
import { CASH_DENOMINATIONS, CASH_LIMITS, type CashBalance, type CashCountView, type CashEntryView, type CashScreen } from '../../../../shared/books-cash';
import { api, fmtDate } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf, newClientToken, type Failure } from '../common';
import { CountReason, FieldName, WitnessSelect } from './cashParts';
import { CountDifference, differenceWords } from './CountDifference';

// 実査: counting the safe. The pieces of each note and coin add up here; the book's balance of the account at the end
// of the day comes from the server (ledger/read.ts moneyBalance, the same figure as the 出納帳), and the difference is
// shown before the count is kept, so its reason can be written at once, or later from the list. The figures of a count
// are never changed or deleted (a wrong one is counted again). N5 (2026-12-20): once kept, the form closes and the result stays alone, with 差を記帳する
// (CountDifference) to put the book right; nothing entered shows no difference; the newest count of an account with a
// difference still left offers the same in the list, and a count says which movements booked its difference.

/** The result of the count just kept, as the screen reads it now (its difference may be booked since). */
function CountResult({ screen, count, booked, onBooked, onAgain }: { screen: CashScreen; count: CashCountView; booked: CashEntryView | null; onBooked: (e: CashEntryView) => void; onAgain: () => void }) {
  return (
    <section className={`cash-result ${count.differenceYen === 0 ? 'cash-result-ok' : 'cash-result-warn'}`} aria-labelledby="cash-count-result-head" data-testid="cash-count-result">
      <h3 id="cash-count-result-head">実査の結果</h3>
      <p role="status">{`${count.countedOn} の実査を記録しました。数えた額 ${yen(count.countedYen)}・帳簿 ${yen(count.bookYen)}・${differenceWords(count.differenceYen)}。`}</p>
      {booked ? (
        <p className="status ok" role="status" data-testid="cash-count-settled">
          {`差 ${yen(booked.amountYen)} を ${booked.number}（${booked.categoryTitle}・${booked.kind === 'expense' ? '出金' : '入金'}）として記帳しました。この実査の差は、これで帳簿に入りました。`}
          {booked.state === 'pending' && '「会計を見る」の権限があるほかの人の確認を待っています。'}
        </p>
      ) : (
        count.unbookedYen !== 0 &&
        screen.me.canEdit &&
        count.latest && <CountDifference screen={screen} count={count} onBooked={onBooked} />
      )}
      {!booked && count.differenceYen !== 0 && count.unbookedYen === 0 && <p className="hint">{`差は、${count.booked.map((b) => b.number).join('・')} で帳簿に記帳しています。`}</p>}
      <div className="actions">
        <button type="button" className="secondary" onClick={onAgain} data-testid="cash-count-again">
          もう一度数える
        </button>
      </div>
    </section>
  );
}

function CountRow({ screen, c, open, onOpen, onBooked, onReason }: { screen: CashScreen; c: CashCountView; open: boolean; onOpen: () => void; onBooked: () => void; onReason: () => void }) {
  const canSettle = screen.me.canEdit && c.latest && c.unbookedYen !== 0;
  return (
    <li className="cash-row" data-testid="cash-count-row">
      <div className="cash-row-main">
        <div className="cash-row-what">
          <span className="cash-row-head">
            <span>{c.countedOn}</span>
            <span>{c.accountTitle}</span>
            <span className={`pay-badge ${c.differenceYen === 0 ? 'paid' : 'partial'}`}>{c.differenceYen === 0 ? '一致' : '差あり'}</span>
          </span>
          <strong className="cash-row-title">{`数えた額 ${yen(c.countedYen)}・帳簿 ${yen(c.bookYen)}`}</strong>
          {c.differenceYen !== 0 && <span className="cash-sub">{`${differenceWords(c.differenceYen)}${c.reason ? `：${c.reason}` : ''}`}</span>}
          {c.booked.length > 0 && <span className="cash-sub">{`差は ${c.booked.map((b) => `${b.number}（${b.categoryTitle}）`).join('・')} で帳簿に記帳済みです。`}</span>}
          {c.latest && c.unbookedYen !== 0 && <span className="cash-sub cash-warn">{`まだ帳簿に入れていない差：${differenceWords(c.unbookedYen)}`}</span>}
          <span className="cash-sub">
            {`数えた人 ${c.countedByName}`}
            {c.witnessName && `・立ち会った人 ${c.witnessName}`}
            {`・記録 ${fmtDate(c.createdAt)}`}
          </span>
        </div>
      </div>
      {screen.me.canEdit && c.differenceYen !== 0 && <CountReason count={c} onChanged={onReason} />}
      {canSettle &&
        (open ? (
          <CountDifference screen={screen} count={c} onBooked={onBooked} />
        ) : (
          <div className="cash-row-actions">
            <button type="button" className="secondary" onClick={onOpen} data-testid="cash-count-row-settle">
              {`差 ${yen(Math.abs(c.unbookedYen))} を記帳する`}
            </button>
          </div>
        ))}
    </li>
  );
}

export function CashCount({ screen, onChanged }: { screen: CashScreen; onChanged: () => void }) {
  const accounts = screen.cashAccounts;
  const [accountId, setAccountId] = useState(accounts.find((a) => a.active)?.accountId ?? accounts[0]?.accountId ?? '');
  const [countedOn, setCountedOn] = useState(screen.today);
  const [last, setLast] = useState<CashCountView | null>(null);
  const [booked, setBooked] = useState<CashEntryView | null>(null);
  const [formOpen, setFormOpen] = useState(true);
  const [rowOpen, setRowOpen] = useState<string | null>(null);

  if (accounts.length === 0) return <p className="status warning">現金の口座がありません。「設定」で現金の口座を選んでください。</p>;

  // The count just kept as the screen reads it now (its difference may be booked since).
  const shown = last ? (screen.counts.find((c) => c.id === last.id) ?? last) : null;

  return (
    <div className="cash-pane" data-testid="cash-count">
      {!screen.me.canEdit ? (
        <p className="hint">実査を記録するには「会計の確定」の権限が要ります。</p>
      ) : formOpen ? (
        <CountForm
          screen={screen}
          accountId={accountId}
          onAccount={setAccountId}
          countedOn={countedOn}
          onCountedOn={setCountedOn}
          onSaved={(c) => {
            setLast(c);
            setBooked(null);
            setRowOpen(null);
            setFormOpen(false);
            onChanged();
          }}
        />
      ) : null}
      {shown && !formOpen && (
        <CountResult
          screen={screen}
          count={shown}
          booked={booked}
          onBooked={(e) => {
            setBooked(e);
            onChanged();
          }}
          onAgain={() => {
            setLast(null);
            setBooked(null);
            setFormOpen(true);
          }}
        />
      )}
      <section className="cash-block" aria-labelledby="cash-counts-head">
        <h3 id="cash-counts-head">{`${screen.fiscalYear}年度の実査`}</h3>
        {screen.counts.length === 0 ? (
          <p className="hint">まだ記録がありません。</p>
        ) : (
          <ul className="cash-list" data-testid="cash-count-list">
            {screen.counts.map((c) => (
              <CountRow
                key={c.id}
                screen={screen}
                // The count just kept offers its 差を記帳する in the result above, not twice.
                c={shown && !formOpen && c.id === shown.id ? { ...c, latest: false } : c}
                open={rowOpen === c.id}
                onOpen={() => setRowOpen(c.id)}
                onReason={onChanged}
                onBooked={() => {
                  setRowOpen(null);
                  onChanged();
                }}
              />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function CountForm({
  screen,
  accountId,
  onAccount,
  countedOn,
  onCountedOn,
  onSaved,
}: {
  screen: CashScreen;
  accountId: string;
  onAccount: (id: string) => void;
  countedOn: string;
  onCountedOn: (day: string) => void;
  onSaved: (c: CashCountView) => void;
}) {
  const [pieces, setPieces] = useState<Record<string, string>>({});
  const [witnessId, setWitnessId] = useState('');
  const [reason, setReason] = useState('');
  const [token, setToken] = useState(newClientToken);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [refresh, setRefresh] = useState(0);
  const loadBalance = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<CashBalance>('GET', `/api/books/ledger/cash/balance?accountId=${encodeURIComponent(accountId)}&date=${encodeURIComponent(countedOn)}`, undefined, signal);
    },
    [accountId, countedOn, refresh],
  );
  const balance = useLoader(loadBalance);

  const counts = CASH_DENOMINATIONS.map((face) => {
    const t = (pieces[String(face)] ?? '').normalize('NFKC').trim();
    return { face, entered: t !== '', n: t === '' ? 0 : /^\d+$/.test(t) && Number(t) <= CASH_LIMITS.pieces ? Number(t) : NaN };
  });
  const bad = counts.some((c) => Number.isNaN(c.n));
  // Nothing entered yet (an empty safe is counted with a 0): no difference is shown, nothing is kept.
  const entered = counts.some((c) => c.entered);
  const sum = counts.reduce((s, c) => s + (Number.isNaN(c.n) ? 0 : c.face * c.n), 0);
  const book = balance.data && balance.dataIsCurrent ? balance.data : null;
  const diff = book && entered ? sum - book.bookYen : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (bad) {
      setError({ message: `枚数は 0 から ${CASH_LIMITS.pieces.toLocaleString('ja-JP')} までの数字で入力してください。`, field: 'denominations', conflict: false, status: 0, details: null });
      return;
    }
    if (!entered) {
      setError({ message: '金種ごとの枚数を入力してください（金庫が空のときは、どれかの欄に 0 と入力します）。', field: 'denominations', conflict: false, status: 0, details: null });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const denominations = Object.fromEntries(counts.filter((c) => c.n > 0).map((c) => [String(c.face), c.n]));
      const res = await api<{ count: CashCountView }>('POST', '/api/books/ledger/cash/counts', { clientToken: token, count: { accountId, countedOn, denominations, witnessId: witnessId || null, reason } });
      setPieces({});
      setReason('');
      setWitnessId('');
      setToken(newClientToken());
      onSaved(res.count);
    } catch (err) {
      setError(failureOf(err));
      // The book may have moved since it was read (a movement put in meanwhile): read it again.
      setRefresh((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;

  return (
    <form className="pay-form cash-form" onSubmit={(e) => void submit(e)} noValidate aria-labelledby="cash-count-head" data-testid="cash-count-form">
      <h3 id="cash-count-head">金庫を数える（実査）</h3>
      <p className="hint cash-form-lead">実査は、金庫の現金を数えて、帳簿の残高と比べることです。金種ごとの枚数を入れると、帳簿との差が出ます。</p>
      {screen.cashAccounts.length > 1 && (
        <label>
          数える口座
          <select value={accountId} onChange={(e) => onAccount(e.target.value)} data-testid="cash-count-account">
            {screen.cashAccounts.map((a) => (
              <option key={a.accountId} value={a.accountId}>
                {a.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {fieldError('accountId')}
      <label>
        数えた日
        <input type="date" value={countedOn} max={screen.today} onChange={(e) => onCountedOn(e.target.value)} aria-invalid={error?.field === 'countedOn'} data-testid="cash-count-date" />
      </label>
      {fieldError('countedOn')}
      <fieldset className="cash-pieces" aria-describedby="cash-count-sum">
        <legend>金種ごとの枚数</legend>
        {counts.map((c) => (
          <label key={c.face} className="cash-piece">
            <span className="cash-piece-face">{`${c.face.toLocaleString('ja-JP')}円`}</span>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={pieces[String(c.face)] ?? ''}
              onChange={(e) => setPieces((p) => ({ ...p, [String(c.face)]: e.target.value }))}
              aria-invalid={Number.isNaN(c.n)}
              aria-label={`${c.face.toLocaleString('ja-JP')}円の枚数`}
              data-testid={`cash-piece-${c.face}`}
            />
            <span className="cash-piece-sum">{Number.isNaN(c.n) ? '—' : yen(c.face * c.n)}</span>
          </label>
        ))}
      </fieldset>
      {fieldError('denominations')}
      <dl className="cash-figures" id="cash-count-sum" aria-live="polite">
        <dt>数えた合計</dt>
        <dd data-testid="cash-count-sum">{yen(sum)}</dd>
        <dt>{`帳簿の残高（${countedOn} の終わり）`}</dt>
        <dd data-testid="cash-count-book">{book ? yen(book.bookYen) : '…'}</dd>
        <dt>差</dt>
        <dd data-testid="cash-count-diff" className={diff === null ? '' : diff === 0 ? 'cash-ok' : 'cash-warn'}>
          {!entered ? '枚数を入れると出ます' : diff === null ? '…' : differenceWords(diff)}
        </dd>
      </dl>
      {!book && <LoadStatus loader={balance} what="帳簿の残高" compact />}
      {book && book.pendingCount > 0 && <p className="hint">{`この日までの出し入れのうち ${book.pendingCount} 件は確認待ちです（帳簿の残高には入っています）。`}</p>}
      <label>
        <FieldName name="差の理由" />
        <input type="text" value={reason} onChange={(e) => setReason(e.target.value)} aria-invalid={error?.field === 'reason'} data-testid="cash-count-reason" />
        <span className="hint">差があるときは、まず「出し入れ」と「出納帳」に記帳し忘れが無いか確かめます。理由は空のまま記録して、あとから書くこともできます。帳簿の側は、記録のあとに出る［差を記帳する］で数えた額に合わせます。</span>
      </label>
      {fieldError('reason')}
      <WitnessSelect people={screen.witnesses} meId={screen.me.id} value={witnessId} onChange={setWitnessId} invalid={error?.field === 'witnessId'} testId="cash-count-witness" />
      {fieldError('witnessId')}
      {error && (error.field === null || !['accountId', 'countedOn', 'denominations', 'reason', 'witnessId'].includes(error.field)) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <p className="hint">数えた人と日時も記録されます。数えた枚数と金額はあとから修正・削除できません（差の理由は、あとから書けます）。数え間違えたときは、数え直してもう一度記録します。</p>
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-count-submit">
          {busy ? '記録中…' : '実査を記録する'}
        </button>
      </div>
    </form>
  );
}
