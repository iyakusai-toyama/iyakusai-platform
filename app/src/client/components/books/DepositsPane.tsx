import { useCallback, useEffect, useMemo, useState } from 'react';
import { BOOKS_LIMITS, yen, type AccountView, type BooksSettings, type DepositsBookResponse, type DepositToBook } from '../../../shared/books';
import type { StatementDepositTwinsResponse } from '../../../shared/books-statements';
import { api } from '../../api';
import { useLoader } from '../../useLoader';
import { LoadStatus } from '../LoadStatus';
import { failureOf } from './common';
import { FeeChoice } from './statements/FeeChoice';

// 入金から記帳 (2026-11-05): the deposits the payments screen confirmed against an invoice, not in the books yet. Each
// goes in as 収入 (the bank account ← the income of the organization's kind, as the settings say), several together;
// one already entered in 弥生 is marked so instead (it then stays out of the books here).
// After the switch (版 '2', P1-6) the same pane works on the single-entry book: `base` is /api/books/ledger/deposits,
// the numbers are the transactions' (T-…), and a booking is taken back here (the line is untied with the transaction).
// 2026-12-20 (記帳テスト U3): 記帳を取り消す can be pressed with the reason empty and then asks for it at the field (it was
// disabled, with an example in the field that read as if it were filled in).
// 2026-12-20 (記帳テスト N11): on the single-entry book, a deposit confirmed on 入金確認 with the shortfall accepted (請求
// 5,000円・入金 4,560円) says the invoice's amount and the difference, and offers to book the difference as 支払手数料
// (FeeChoice, on by default): the 収入 is then the invoice's amount. Each row's choice is sent with まとめて記帳.

interface Deposits {
  paymentsAvailable: boolean;
  toBook: DepositToBook[];
  booked: (DepositToBook & { journalNumber: string })[];
  markedElsewhere: (DepositToBook & { note: string })[];
  takenBack: (DepositToBook & { journalNumber: string })[];
  settings: BooksSettings;
  moneyAccounts: AccountView[];
  incomeAccounts: AccountView[];
  /** 版 '2': the active 支払手数料 a difference is booked to, or null (N11). */
  feeAccountId?: string | null;
}

export function DepositsPane({
  canEdit,
  onBooked,
  onOpenJournal,
  base = '/api/books/deposits',
  ledger = false,
}: {
  canEdit: boolean;
  onBooked: (notice: string) => void;
  /** Opens the journal (版 '1'); absent: the number is shown as text. */
  onOpenJournal?: (id: string) => void;
  base?: string;
  /** 版 '2': a booking can be taken back here, with the reason. */
  ledger?: boolean;
}) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<Deposits>('GET', base, undefined, signal);
    },
    [refresh, base],
  );
  const loader = useLoader(load);
  const data = loader.data;
  // K4 (2026-12-20): the open bank lines of a deposit's amount (銀行明細 on, 版 '2'): matched there, the money is booked
  // once; booked here as well, the line would stay 未処理 and be booked a second time. 404 while 銀行明細 is off: none.
  const [twins, setTwins] = useState<StatementDepositTwinsResponse['twins']>({});
  useEffect(() => {
    if (!ledger) return;
    const ac = new AbortController();
    void refresh;
    api<StatementDepositTwinsResponse>('GET', '/api/books/ledger/statements/deposit-twins', undefined, ac.signal)
      .then((r) => setTwins(r.twins))
      .catch(() => setTwins({}));
    return () => ac.abort();
  }, [ledger, refresh]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [money, setMoney] = useState<Record<string, string>>({});
  const [income, setIncome] = useState<Record<string, string>>({});
  const [marking, setMarking] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [undoing, setUndoing] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [reasonAsked, setReasonAsked] = useState(false);
  /** N11: the deposits whose difference is not to be booked as 支払手数料 (the default is to book it). */
  const [feeOff, setFeeOff] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const moneyOf = (d: DepositToBook) => money[d.depositId] ?? data?.settings.depositMoneyAccountId ?? '';
  const incomeOf = (d: DepositToBook) => income[d.depositId] ?? d.suggestedAccountId ?? '';
  const chosen = useMemo(() => (data?.toBook ?? []).filter((d) => picked.has(d.depositId)), [data, picked]);
  const ready = chosen.length > 0 && chosen.every((d) => moneyOf(d) && incomeOf(d));

  if (!data) return <LoadStatus loader={loader} what="記帳する入金" />;

  const run = async (fn: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const text = await fn();
      setPicked(new Set());
      setFeeOff(new Set());
      setMarking(null);
      setNote('');
      setUndoing(null);
      setReason('');
      setReasonAsked(false);
      setRefresh((n) => n + 1);
      onBooked(text);
    } catch (err) {
      setError(failureOf(err).message);
      if (failureOf(err).conflict) setRefresh((n) => n + 1);
    } finally {
      setBusy(false);
    }
  };
  /** N11: whether a deposit's difference can be split here (版 '2', an active 支払手数料), and whether it is. */
  const feeShown = (d: DepositToBook) => ledger && typeof d.feeYen === 'number';
  const feeSent = (d: DepositToBook) => feeShown(d) && Boolean(data.feeAccountId);
  const book = () =>
    run(async () => {
      const res = await api<DepositsBookResponse>('POST', `${base}/book`, {
        items: chosen.map((d) => ({ depositId: d.depositId, moneyAccountId: moneyOf(d), accountId: incomeOf(d), ...(feeSent(d) ? { feeAsExpense: !feeOff.has(d.depositId) } : {}) })),
      });
      const fees = res.fees ?? [];
      const feeWords = fees.length > 0 ? `差額は支払手数料として記帳しました（${fees.map((f) => `${f.number} ${yen(f.amountYen)}`).join('・')}）。収入は請求の額です。` : '';
      return `${res.booked} 件の入金を帳簿に登録しました（${yen(chosen.reduce((s, d) => s + d.amountYen, 0))}）。${feeWords}${res.feeNote ?? ''}`;
    });

  const number = (d: DepositToBook & { journalNumber: string }, label = d.journalNumber) =>
    onOpenJournal ? (
      <button type="button" className="link-button pay-link" onClick={() => onOpenJournal(d.journalId!)}>
        {label}
      </button>
    ) : (
      <span>{d.journalNumber}</span>
    );
  const unbook = (d: DepositToBook & { journalNumber: string }) =>
    ledger && canEdit ? (
      undoing === d.depositId ? (
        <div className="pay-row-extra">
          <label>
            取り消す理由（記録に残ります）
            <input
              type="text"
              value={reason}
              maxLength={200}
              placeholder="例：入金確認で確定を取り消したため"
              onChange={(e) => {
                setReason(e.target.value);
                setReasonAsked(false);
              }}
              aria-invalid={reasonAsked}
              aria-describedby={reasonAsked ? `unbook-reason-${d.depositId}` : undefined}
              autoFocus
              data-testid="deposits-unbook-reason"
            />
          </label>
          {reasonAsked && (
            <p className="field-error" role="alert" id={`unbook-reason-${d.depositId}`}>
              取り消す理由を書いてください。
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (!reason.trim()) {
                  setReasonAsked(true);
                  return;
                }
                void run(async () => {
                  const res = await api<{ unbooked: number }>('POST', `${base}/unbook`, { depositId: d.depositId, reason });
                  // A 支払手数料 booked with it (N11) is withdrawn with it.
                  return `${d.journalNumber}${res.unbooked > 1 ? ` ほか ${res.unbooked - 1} 件（一緒に記帳した支払手数料）` : ''} を取り消し、${d.orgName} の入金を「記帳する入金」に戻しました。`;
                });
              }}
              data-testid="deposits-unbook"
            >
              記帳を取り消す
            </button>
            <button type="button" className="secondary" disabled={busy} onClick={() => setUndoing(null)}>
              戻る
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="secondary"
          disabled={busy}
          onClick={() => {
            setReason('');
            setReasonAsked(false);
            setUndoing(d.depositId);
          }}
          data-testid="deposits-unbook-open"
        >
          取り消す…
        </button>
      )
    ) : null;

  if (!data.paymentsAvailable) return <p className="status error">入金確認を読み込めませんでした。システム課に連絡してください。</p>;

  return (
    <div className="books-pane" data-testid="deposits-pane">
      <h2>入金から記帳</h2>
      <p className="hint">「入金確認」で請求に充てて確定した入金のうち、まだ帳簿に入っていないものです。弥生で入れた入金は「弥生で記帳済み」にすると、二重になりません。</p>
      {data.takenBack.length > 0 && (
        <div className="status warning" role="note">
          入金確認で確定を取り消した入金が、帳簿に残っています。
          {data.takenBack.map((d) => (
            <span key={d.depositId} className="actions">
              {number(d, `${d.journalNumber} を開く`)}
              {unbook(d)}
            </span>
          ))}
        </div>
      )}
      {data.toBook.length === 0 ? (
        <div className="list-empty">
          <p>帳簿に登録する入金はありません。</p>
        </div>
      ) : (
        <ul className="pay-picks">
          {data.toBook.map((d) => (
            <li key={d.depositId} className="pay-pick books-deposit">
              <label>
                <input
                  type="checkbox"
                  disabled={!canEdit}
                  checked={picked.has(d.depositId)}
                  onChange={(e) =>
                    setPicked((prev) => {
                      const next = new Set(prev);
                      if (e.target.checked) next.add(d.depositId);
                      else next.delete(d.depositId);
                      return next;
                    })
                  }
                  aria-label={`${d.bookedOn} ${d.orgName} ${yen(d.amountYen)}`}
                />
                <span className="pay-pick-main">
                  <span className="pay-row-top">
                    <span className="row-main">{d.orgName}</span>
                    <span className="pay-amount">{yen(d.amountYen)}</span>
                  </span>
                  <span className="row-meta">
                    <span>{d.bookedOn}</span>
                    <span>{d.orgKindLabel}</span>
                    <span>請求 {d.invoiceNumber}</span>
                    <span>{d.description}</span>
                  </span>
                  {feeShown(d) && (
                    <span className="row-meta" data-testid="deposits-fee-facts">
                      <span>{`請求額 ${yen(d.amountYen + d.feeYen!)}`}</span>
                      <span>{`入金額 ${yen(d.amountYen)}`}</span>
                      <span>{`差額 ${yen(d.feeYen!)}（入金確認で不足を認めて確定）`}</span>
                    </span>
                  )}
                </span>
              </label>
              {canEdit && feeShown(d) && (
                <div className="books-deposit-fee">
                  <FeeChoice
                    shortYen={d.feeYen!}
                    lineYen={d.amountYen}
                    remainingYen={d.amountYen + d.feeYen!}
                    feeAccount={Boolean(data.feeAccountId)}
                    on={!feeOff.has(d.depositId)}
                    onChange={(on) =>
                      setFeeOff((prev) => {
                        const next = new Set(prev);
                        if (on) next.delete(d.depositId);
                        else next.add(d.depositId);
                        return next;
                      })
                    }
                    testId="deposits-fee"
                  />
                </div>
              )}
              {twins[d.depositId] && (
                <p className="status warning books-deposit-twin" role="note" data-testid="deposits-twin">
                  {`銀行明細に同じ金額の行があります（${twins[d.depositId]!.map((t) => `${t.date} ${t.description}・${t.accountName}`).join('／')}）。そちらで明細の行をこの入金と結び付けると、二重になりません。ここで記帳すると、明細の行が未処理のまま残ります。`}
                  <a href="#/books/accounts">銀行明細で結び付ける ›</a>
                </p>
              )}
              {canEdit && (
                <div className="books-deposit-fields">
                  <label className="books-inline-field">
                    口座
                    <select value={moneyOf(d)} onChange={(e) => setMoney({ ...money, [d.depositId]: e.target.value })}>
                      <option value="">選んでください</option>
                      {data.moneyAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="books-inline-field">
                    科目
                    <select value={incomeOf(d)} onChange={(e) => setIncome({ ...income, [d.depositId]: e.target.value })}>
                      <option value="">選んでください</option>
                      {data.incomeAccounts.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  {marking === d.depositId ? (
                    <div className="pay-row-extra">
                      <label>
                        メモ（どこに記帳したか）
                        <input type="text" value={note} maxLength={BOOKS_LIMITS.note} placeholder="弥生で記帳済み" onChange={(e) => setNote(e.target.value)} autoFocus />
                      </label>
                      <div className="actions">
                        <button type="button" disabled={busy} onClick={() => void run(async () => { await api('POST', `${base}/mark`, { depositId: d.depositId, note }); return `${d.orgName} の入金を「別に記帳済み」にしました。`; })}>
                          記帳済みにする
                        </button>
                        <button type="button" className="secondary" disabled={busy} onClick={() => setMarking(null)}>
                          キャンセル
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button type="button" className="link-button pay-link" onClick={() => setMarking(d.depositId)}>
                      弥生で記帳済み…
                    </button>
                  )}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}
      {canEdit && data.toBook.length > 0 && (
        <div className="pay-sum">
          <p>
            選んだ入金 {chosen.length} 件・合計 <strong className="pay-amount">{yen(chosen.reduce((s, d) => s + d.amountYen, 0))}</strong>
          </p>
          {chosen.length > 0 && !ready && <p className="hint">選んだ入金の口座と科目を選んでください。</p>}
          <div className="actions">
            <button type="button" disabled={busy || !ready} onClick={() => void book()} data-testid="deposits-book">
              {chosen.length === 0 ? '記帳する入金を選んでください' : `${chosen.length} 件を記帳する`}
            </button>
          </div>
        </div>
      )}
      {data.markedElsewhere.length > 0 && (
        <details className="books-more">
          <summary>別に記帳済みにした入金（{data.markedElsewhere.length} 件）</summary>
          <ul className="pay-plan">
            {data.markedElsewhere.map((d) => (
              <li key={d.depositId}>
                <span className="pay-plan-head">
                  <span>
                    {d.bookedOn} · {d.orgName} · {yen(d.amountYen)} · {d.note}
                  </span>
                  {canEdit && (
                    <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => { await api('POST', `${base}/unmark`, { depositId: d.depositId }); return `${d.orgName} の入金を「記帳する入金」に戻しました。`; })}>
                      印を解除
                    </button>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {data.booked.length > 0 && (
        <details className="books-more">
          <summary>帳簿に登録した入金（{data.booked.length} 件）</summary>
          <ul className="pay-plan">
            {data.booked.map((d) => (
              <li key={d.depositId}>
                <span className="pay-plan-head">
                  <span>
                    {d.bookedOn} · {d.orgName} · {yen(d.amountYen)}
                  </span>
                  {number(d)}
                  {unbook(d)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
