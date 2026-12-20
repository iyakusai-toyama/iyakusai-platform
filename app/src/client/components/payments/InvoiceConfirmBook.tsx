import { useEffect, useState, type ReactNode } from 'react';
import type { InvoiceBookPlan } from '../../../shared/books-invoices';
import { TRANSFER_FEE_MAX, yen, type DepositCandidate, type InvoiceView } from '../../../shared/payments';
import { api } from '../../api';
import { FeeChoice } from '../books/statements/FeeChoice';
import { failureOf } from './common';

// 確定して帳簿に記帳する (2026-12-20, 記帳テスト C-1): on 請求の詳細 with the single-entry book, the deposits chosen for the
// invoice are confirmed and booked in one press (POST /api/books/ledger/invoices/confirm-and-book). Asked in the same
// place: what the invoice becomes when less came in (完済として確定 with a note, or 一部入金), the money account and the
// 科目 of the 収入 (入金から記帳's defaults: 入金確認の入金先, the 科目 of the organization's kind), and — one deposit, the
// invoice's first, the difference a bank's fee — whether to book the difference as 支払手数料 (FeeChoice, split by
// default). The bar at the foot (it stays in view, as before) says what will be written before it is.
// ［記帳せずに確定］(入金確認's own 確定) stays for a payment already booked elsewhere (弥生).
// 完済として確定 is the default only when the difference is a bank's fee (TRANSFER_FEE_MAX); a larger one is 一部入金 until
// the person says otherwise (AI の判断: one press must not write off money not paid).

export interface ConfirmBookRequest {
  depositIds: string[];
  acceptShortNote?: string;
  moneyAccountId: string;
  categoryId: string;
  feeAsExpense?: boolean;
}

export interface ConfirmOnlyRequest {
  depositIds: string[];
  acceptShort?: { note: string };
}

const FEE_NOTE = '振込手数料差し引き';

export function InvoiceConfirmBook({
  invoice: inv,
  allocationsCount,
  picked,
  hasCandidates,
  busy,
  message,
  onBook,
  onConfirmOnly,
}: {
  invoice: InvoiceView;
  allocationsCount: number;
  picked: DepositCandidate[];
  hasCandidates: boolean;
  busy: boolean;
  /** The answer of the last press, shown next to the button. */
  message: ReactNode;
  onBook: (r: ConfirmBookRequest) => void;
  onConfirmOnly: (r: ConfirmOnlyRequest) => void;
}) {
  const [plan, setPlan] = useState<InvoiceBookPlan | null>(null);
  const [planError, setPlanError] = useState<string | null>(null);
  const [money, setMoney] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [modeChosen, setModeChosen] = useState<'short' | 'partial' | null>(null);
  const [noteText, setNoteText] = useState<string | null>(null);
  const [feeOn, setFeeOn] = useState(true);
  // 不足を認めて入金済みにする without a deposit (a part payment confirmed before): nothing goes to the books.
  const [acceptRest, setAcceptRest] = useState(false);
  const [restNote, setRestNote] = useState('');

  useEffect(() => {
    const ac = new AbortController();
    api<InvoiceBookPlan>('GET', `/api/books/ledger/invoices/${encodeURIComponent(inv.id)}/book-plan`, undefined, ac.signal)
      .then((p) => {
        setPlan(p);
        setPlanError(null);
      })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) setPlanError(failureOf(err).message);
      });
    return () => ac.abort();
  }, [inv.id]);

  const sum = picked.reduce((n, c) => n + c.deposit.amountYen, 0);
  const after = inv.paidYen + sum;
  const diff = after - inv.amountYen;
  const shortYen = picked.length > 0 && diff < 0 ? -diff : 0;
  const feeSized = shortYen >= 1 && shortYen <= TRANSFER_FEE_MAX;
  const mode = modeChosen ?? (feeSized ? 'short' : 'partial');
  const note = noteText ?? (feeSized ? FEE_NOTE : '');
  const settles = shortYen > 0 && mode === 'short';
  const feeFits = picked.length === 1 && allocationsCount === 0 && inv.paidYen === 0 && settles && feeSized;
  const feeAccount = plan?.feeAccountId != null;
  const split = feeFits && feeAccount && feeOn;
  const moneyId = money ?? plan?.moneyAccountId ?? '';
  const categoryId = category ?? plan?.accountId ?? '';
  const titleOf = (id: string, list: { id: string; title: string }[] | undefined) => list?.find((a) => a.id === id)?.title ?? '';
  const noteMissing = settles && note.trim() === '';
  const ready = picked.length > 0 && moneyId !== '' && categoryId !== '' && !noteMissing && plan !== null;
  const depositIds = picked.map((c) => c.deposit.id);
  const closedHit = plan?.closedThrough ? picked.filter((c) => c.deposit.bookedOn <= plan.closedThrough!) : [];

  const book = () =>
    onBook({
      depositIds,
      ...(settles ? { acceptShortNote: note.trim() } : {}),
      moneyAccountId: moneyId,
      categoryId,
      ...(feeFits && feeAccount ? { feeAsExpense: feeOn } : {}),
    });
  const confirmOnly = () => onConfirmOnly({ depositIds, ...(settles ? { acceptShort: { note: note.trim() } } : {}) });

  // What the books and the invoice will get, said before the press (in the bar that stays in view).
  const moneyTitle = titleOf(moneyId, plan?.moneyAccounts);
  const categoryTitle = titleOf(categoryId, plan?.incomeAccounts);
  const income = split ? `収入 ${yen(sum + shortYen)}（${categoryTitle}）と支払手数料 ${yen(shortYen)}` : picked.length > 1 ? `収入 ${picked.length} 件・計 ${yen(sum)}（${categoryTitle}）` : `収入 ${yen(sum)}（${categoryTitle}）`;
  const outcome =
    shortYen === 0
      ? diff > 0
        ? `請求は入金済み（過払い ${yen(diff)}）`
        : '請求は入金済み'
      : settles
        ? `請求は入金済み（差額 ${yen(shortYen)} を認める）`
        : `請求は一部入金（残り ${yen(shortYen)}）`;

  // ---- no deposit chosen
  if (picked.length === 0) {
    const restShort = inv.state === 'partial' && after > 0 && diff < 0;
    return (
      <div className="pay-sum" role="region" aria-label="確定" data-testid="accounting-confirm-book-box">
        <p>
          入金の合計 {yen(after)}／請求 {yen(inv.amountYen)}
          {inv.paidYen > 0 && (diff === 0 ? '：ちょうど' : diff > 0 ? `：過払い ${yen(diff)}` : `：不足 ${yen(-diff)}`)}
        </p>
        {restShort && (
          <>
            <label className="checkbox">
              <input type="checkbox" checked={acceptRest} disabled={busy} onChange={(e) => setAcceptRest(e.target.checked)} />
              不足 {yen(-diff)} を認めて入金済みにする
            </label>
            {acceptRest && (
              <label>
                理由（振込手数料を引かれた、など）
                <input type="text" value={restNote} maxLength={200} onChange={(e) => setRestNote(e.target.value)} />
              </label>
            )}
          </>
        )}
        {message}
        <div className="actions">
          {acceptRest && restShort ? (
            <button type="button" disabled={busy || restNote.trim() === ''} onClick={() => onConfirmOnly({ depositIds: [], acceptShort: { note: restNote.trim() } })} data-testid="accounting-confirm">
              {busy ? '確定中…' : '不足を認めて入金済みにする'}
            </button>
          ) : (
            <button type="button" disabled data-testid="accounting-confirm-book">
              確定して帳簿に記帳する
            </button>
          )}
        </div>
        {!busy && (
          <p className="hint">
            {acceptRest && restShort
              ? restNote.trim() === ''
                ? '不足を認める理由を書いてください。帳簿には何も記帳しません。'
                : '帳簿には何も記帳しません（入金は確定済みです）。'
              : hasCandidates
                ? '入金を選ぶと、確定して帳簿に記帳できます。'
                : restShort
                  ? '不足を認めるときは、上の印を付けて理由を書いてください。'
                  : ''}
          </p>
        )}
      </div>
    );
  }

  // ---- deposits chosen
  return (
    <>
      <div className="pay-book-fields" data-testid="accounting-book-fields">
        {shortYen > 0 && (
          <>
            <label>
              請求の扱い（差額 {yen(shortYen)}）
              <select
                value={mode}
                disabled={busy}
                onChange={(e) => {
                  setModeChosen(e.target.value as 'short' | 'partial');
                }}
                data-testid="accounting-book-mode"
              >
                <option value="short">振込手数料差し引きなどで完済として確定</option>
                <option value="partial">一部入金として記録（残りはあとで入金）</option>
              </select>
            </label>
            {settles && (
              <label>
                差額のメモ（記録に残ります）
                <input type="text" value={note} maxLength={200} disabled={busy} onChange={(e) => setNoteText(e.target.value)} aria-invalid={noteMissing} data-testid="accounting-book-note" />
              </label>
            )}
          </>
        )}
        {planError ? (
          <p className="status error" role="alert">
            帳簿の口座と科目を読めませんでした（{planError}）。
          </p>
        ) : !plan ? (
          <p className="hint">帳簿の口座と科目を読み込み中…</p>
        ) : (
          <>
            <label>
              帳簿に記帳する口座
              <select value={moneyId} disabled={busy} onChange={(e) => setMoney(e.target.value)} data-testid="accounting-book-money">
                <option value="">選んでください</option>
                {plan.moneyAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
              </select>
            </label>
            <label>
              収入の科目
              <select value={categoryId} disabled={busy} onChange={(e) => setCategory(e.target.value)} data-testid="accounting-book-category">
                <option value="">選んでください</option>
                {plan.incomeAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.title}
                  </option>
                ))}
              </select>
              {plan.accountId && category === null && <span className="hint">{`団体の種類（${plan.orgKindLabel}）の科目です（会計設定 › 記帳・照合ルール）。`}</span>}
            </label>
            {feeFits && <FeeChoice shortYen={shortYen} lineYen={sum} remainingYen={sum + shortYen} feeAccount={feeAccount} on={feeOn} onChange={setFeeOn} testId="accounting-book-fee" />}
            {closedHit.length > 0 && <p className="status warning">{`${plan.closedThrough} まで締めてあるので、${closedHit.map((c) => c.deposit.bookedOn).join('・')} の入金は帳簿に記帳できません。記帳せずに確定してください。`}</p>}
          </>
        )}
        <details className="pay-book-only" data-testid="accounting-confirm-only">
          <summary>帳簿に記帳せずに確定する（弥生で記帳済みのときなど）</summary>
          <p className="hint">入金確認の確定だけをします。帳簿には何も記帳しません。あとで記帳するときは「未記帳の入金（移行回収）」で記帳します。</p>
          <div className="actions">
            <button type="button" className="secondary" disabled={busy || noteMissing} onClick={confirmOnly} data-testid="accounting-confirm">
              {busy ? '確定中…' : '記帳せずに確定'}
            </button>
          </div>
        </details>
      </div>
      <div className="pay-sum" role="region" aria-label="確定" data-testid="accounting-confirm-book-box">
        <p>
          選んだ入金 <strong className="pay-amount">{yen(sum)}</strong>（{picked.length} 件）→ 入金の合計 {yen(after)}／請求 {yen(inv.amountYen)}
          {diff === 0 ? '：ちょうど' : diff > 0 ? `：過払い ${yen(diff)}` : `：不足 ${yen(-diff)}`}
        </p>
        {plan && moneyId && categoryId && (
          <p className="hint pay-book-preview" data-testid="accounting-book-preview">
            {`帳簿：${moneyTitle}に${income}を登録・${outcome}`}
          </p>
        )}
        {message}
        <div className="actions">
          <button type="button" disabled={!ready || busy} onClick={book} data-testid="accounting-confirm-book">
            {busy ? '記帳中…' : '確定して帳簿に記帳する'}
          </button>
        </div>
        {!ready && !busy && plan && <p className="hint">{noteMissing ? '差額のメモを書いてください。' : !moneyId ? '帳簿に記帳する口座を選んでください。' : !categoryId ? '収入の科目を選んでください。' : ''}</p>}
      </div>
    </>
  );
}
