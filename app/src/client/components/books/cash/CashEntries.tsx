import { useState, type FormEvent } from 'react';
import { BOOKS_LIMITS, yen } from '../../../../shared/books';
import { CASH_KIND_LABELS, type CashEntryKind, type CashEntryView, type CashScreen } from '../../../../shared/books-cash';
import { api } from '../../../api';
import { failureOf, newClientToken, parseYen, type Failure } from '../common';
import { CashStateBadge, FieldName, ReasonAction, signedCash, WitnessSelect } from './cashParts';
import { YenInput } from '../YenInput';
import { yenProblem } from '../yenText';

// 出し入れ: what waits for a check (the person named checks it here), the form to put a movement in on the spot (a
// phone at the safe: one column, the kind first, the amount, the 科目, who watched), 預かっているお金, and the year's
// movements.
// N8 (2026-12-20): with 預り金・仮受金 chosen as the 科目, the kinds read 預かる（入金）・返す（出金）, with 仮払金
// 渡す（出金）・戻る（入金） (no 収入・支出: the money is not the committee's). 預かっているお金 lists what is held by
// 相手先, with 返す filling the form in. N4 (2026-12-20): after a movement is put in, only the day and the kind stay.
// B-4 (2026-12-20): a receipt handed over and paid back in cash on the spot was put in here first, where neither the
// receipt nor the member is kept: the form says it is 立替精算's 代わりに登録 (the line opens it).

const KINDS: CashEntryKind[] = ['expense', 'income', 'move'];
/** The kind's word on the safe's side, and the book's word under it (two lines on purpose: a phone's third of the width). */
const KIND_WORDS: Record<CashEntryKind, [string, string]> = { expense: ['出金', '支出'], income: ['入金', '収入'], move: ['移動', '口座の間'] };
/** The same while a 科目 that carries no 収支 is chosen: 預り金・仮受金 ('held') or 仮払金 ('advance'). */
const SUSPENSE_WORDS: Record<'held' | 'advance', Record<'income' | 'expense', [string, string]>> = {
  held: { income: ['預かる', '（入金）'], expense: ['返す', '（出金）'] },
  advance: { expense: ['渡す', '（出金）'], income: ['戻る', '（入金）'] },
};
const SUSPENSE_NOTE: Record<'held' | 'advance', string> = {
  held: '預り金・仮受金は、委員会の収入・支出に入りません。預かったときは「預かる（入金）」、返したときは「返す（出金）」を選びます。返すときは、預かったときと同じ相手先にします。',
  advance: '仮払金は、委員会の収入・支出に入りません。先に渡したときは「渡す（出金）」、お釣りが戻ったときは「戻る（入金）」を選びます。',
};

/** What 返す puts in the form (預かっているお金). */
interface EntryPrefill {
  kind: CashEntryKind;
  categoryId: string;
  counterparty: string;
  amount: string;
}

/** Which way a movement moves the cash: + into a cash account, − out of one, 0 between two cash accounts. */
export function cashDirection(e: Pick<CashEntryView, 'kind' | 'accountId' | 'toAccountId'>, cashIds: string[]): 1 | -1 | 0 {
  if (e.kind === 'income') return 1;
  if (e.kind === 'expense') return -1;
  const from = e.accountId !== null && cashIds.includes(e.accountId);
  const to = e.toAccountId !== null && cashIds.includes(e.toAccountId);
  return from && to ? 0 : to ? 1 : -1;
}

export function CashEntries({
  screen,
  onChanged,
  onClaimOnTheSpot,
  witnessOnly = false,
}: {
  screen: CashScreen;
  onChanged: () => void;
  /** Opens 立替精算's 代わりに登録 with その場で返金した chosen (B-4). */
  onClaimOnTheSpot?: () => void;
  /** 現金の立ち会い確認 (2026-12-21): only the movements this person was named to watch; no form, no 預かっているお金. */
  witnessOnly?: boolean;
}) {
  const [shown, setShown] = useState(50);
  // 返す from 預かっているお金: the form starts again with these (a new key).
  const [prefill, setPrefill] = useState<{ n: number; values: EntryPrefill } | null>(null);
  const cashIds = screen.cashAccounts.map((a) => a.accountId);
  const mine = screen.pending.filter((e) => e.canConfirm);
  const others = screen.pending.filter((e) => !e.canConfirm);
  const watched = (e: CashEntryView) => e.witnessId === screen.me.id;
  const waiting = witnessOnly ? mine : [...mine, ...others];
  const done = screen.entries.filter((e) => e.state !== 'pending' && (!witnessOnly || watched(e)));
  return (
    <div className="cash-pane" data-testid="cash-entries">
      {witnessOnly && waiting.length === 0 && (
        <p className="books-todo-none" data-testid="cash-witness-none">
          いま、あなたの確認を待っている出し入れはありません。
        </p>
      )}
      {waiting.length > 0 && (
        <section className="cash-block cash-waiting" aria-labelledby="cash-pending-head" data-testid="cash-pending">
          <h3 id="cash-pending-head">確認待ち（{waiting.length} 件）</h3>
          <p className="hint">{`${yen(screen.settings.checkYen)}以上の出し入れは、立ち会った人がここで「確認する」を押すまで確認待ちです（帳簿にはもう入っています）。`}</p>
          <ul className="cash-list">
            {waiting.map((e) => (
              <EntryRow key={e.id} entry={e} cashIds={cashIds} onChanged={onChanged} />
            ))}
          </ul>
        </section>
      )}
      {witnessOnly ? null : screen.me.canEdit ? (
        <EntryForm key={prefill?.n ?? 0} screen={screen} initial={prefill?.values ?? null} onSaved={onChanged} onClaimOnTheSpot={onClaimOnTheSpot} />
      ) : (
        <p className="hint">現金の出し入れを登録するには「会計の確定」の権限が要ります。立ち会った人として選ばれたら、上の「確認待ち」で確認できます。</p>
      )}
      {!witnessOnly && screen.held.length > 0 && (
        <HeldList
          screen={screen}
          onReturn={(values) => {
            setPrefill((p) => ({ n: (p?.n ?? 0) + 1, values }));
          }}
        />
      )}
      <section className="cash-block" aria-labelledby="cash-list-head">
        <h3 id="cash-list-head">{witnessOnly ? `${screen.fiscalYear}年度にあなたが立ち会った出し入れ` : `${screen.fiscalYear}年度の出し入れ`}</h3>
        {done.length === 0 ? (
          <p className="hint">まだありません。</p>
        ) : (
          <>
            <ul className="cash-list" data-testid="cash-entry-list">
              {done.slice(0, shown).map((e) => (
                <EntryRow key={e.id} entry={e} cashIds={cashIds} onChanged={onChanged} />
              ))}
            </ul>
            {done.length > shown && (
              <button type="button" className="secondary" onClick={() => setShown((n) => n + 50)}>
                {`もっと見る（あと ${done.length - shown} 件）`}
              </button>
            )}
          </>
        )}
      </section>
    </div>
  );
}

function EntryRow({ entry: e, cashIds, onChanged }: { entry: CashEntryView; cashIds: string[]; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const live = e.state === 'pending' || e.state === 'confirmed' || e.state === 'recorded';
  const what = e.kind === 'move' ? `${e.accountTitle} → ${e.toAccountTitle}` : e.categoryTitle;
  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('POST', `/api/books/ledger/cash/entries/${e.id}/confirm`, { expectedVersion: e.version });
      onChanged();
    } catch (err) {
      setError(failureOf(err));
      setBusy(false);
    }
  };
  const withReason = (action: 'return' | 'void') => async (reason: string) => {
    await api('POST', `/api/books/ledger/cash/entries/${e.id}/${action}`, { expectedVersion: e.version, reason });
    onChanged();
  };
  return (
    <li className={`cash-row ${live ? '' : 'cash-row-gone'}`} data-testid={e.state === 'pending' ? 'cash-pending-row' : 'cash-entry-row'}>
      <div className="cash-row-main">
        <div className="cash-row-what">
          <span className="cash-row-head">
            <span>{e.date}</span>
            <span>{CASH_KIND_LABELS[e.kind]}</span>
            <CashStateBadge state={e.state} />
          </span>
          <strong className="cash-row-title">{[e.counterparty, e.memo].filter(Boolean).join('　') || what}</strong>
          <span className="cash-sub">
            {what}
            {e.department && `・${e.department}`}
            {`・${e.number}`}
          </span>
          <span className="cash-sub">
            {`登録した人 ${e.enteredByName}`}
            {e.witnessName && `・立ち会った人 ${e.witnessName}`}
            {e.state === 'confirmed' && `（確認済み）`}
          </span>
          {e.voidReason && <span className="cash-sub">{`${e.state === 'returned' ? '差し戻し' : '取り消し'}：${e.voidReason}（${e.voidedByName}）`}</span>}
        </div>
        <span className="cash-row-amount">{signedCash(cashDirection(e, cashIds), e.amountYen)}</span>
      </div>
      {(e.canConfirm || e.canVoid) && (
        <div className="cash-row-actions">
          {e.canConfirm && (
            <>
              <button type="button" className="cash-confirm-button" onClick={() => void confirm()} disabled={busy} data-testid="cash-confirm">
                {busy ? '確認中…' : `${yen(e.amountYen)}を確認する`}
              </button>
              <ReasonAction label="差し戻す" doing="差し戻し中…" placeholderHint="例：金額が違う。差し戻すと帳簿から取り消され、登録した人が登録し直します。" run={withReason('return')} testId="cash-return" />
            </>
          )}
          {e.canVoid && <ReasonAction label="取り消す" doing="取り消し中…" placeholderHint="例：金額の打ち間違い。取引は消えずに「取り消し」として残ります。" run={withReason('void')} testId="cash-void" />}
        </div>
      )}
      {error && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
    </li>
  );
}

/**
 * 預かっているお金 (N8): what is held for others now, by 相手先 (預り金・仮受金, whichever money account it went through).
 * 返す fills the form in with the same 科目, 相手先 and amount, as a 出金 (返す).
 */
function HeldList({ screen, onReturn }: { screen: CashScreen; onReturn: (values: EntryPrefill) => void }) {
  const total = screen.held.reduce((s, r) => s + r.balanceYen, 0);
  const offered = new Set(screen.categories.map((c) => c.id));
  return (
    <section className="cash-block cash-held" aria-labelledby="cash-held-head" data-testid="cash-held">
      <h3 id="cash-held-head">{`預かっているお金（${yen(total)}）`}</h3>
      <p className="hint cash-held-note">預り金・仮受金の科目の取引を、相手先ごとに足し引きした残りです（現金・預金のどちらで動いたものも入ります）。返したら、「返す（出金）」で同じ科目・同じ相手先にして登録します。</p>
      <ul className="cash-list">
        {screen.held.map((r) => (
          <li key={`${r.accountId}:${r.counterparty}`} className="cash-row" data-testid="cash-held-row">
            <div className="cash-row-main">
              <div className="cash-row-what">
                <strong className="cash-row-title">{r.counterparty || '（相手先なし）'}</strong>
                <span className="cash-sub">{`${r.accountTitle}・最後に動いた日 ${r.lastDate}`}</span>
                {r.balanceYen < 0 && <span className="cash-sub cash-warn">預かった額より多く返しています。相手先の書き方が、預かったときと違う取引が無いか確かめてください。</span>}
              </div>
              <span className="cash-row-amount">{yen(r.balanceYen)}</span>
            </div>
            {screen.me.canEdit && r.balanceYen > 0 && offered.has(r.accountId) && (
              <div className="cash-row-actions">
                <button type="button" className="secondary" onClick={() => onReturn({ kind: 'expense', categoryId: r.accountId, counterparty: r.counterparty, amount: String(r.balanceYen) })} data-testid="cash-held-return">
                  返す（出金のフォームに入れる）
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

function EntryForm({ screen, initial, onSaved, onClaimOnTheSpot }: { screen: CashScreen; initial: EntryPrefill | null; onSaved: () => void; onClaimOnTheSpot?: () => void }) {
  const usable = screen.cashAccounts.filter((a) => a.active);
  const firstCash = usable[0]?.accountId ?? '';
  const otherMoney = screen.moneyAccounts.find((a) => a.accountId !== firstCash)?.accountId ?? '';
  const [kind, setKind] = useState<CashEntryKind>(initial?.kind ?? 'expense');
  const [date, setDate] = useState(screen.today);
  const [accountId, setAccountId] = useState(firstCash);
  const [fromId, setFromId] = useState(firstCash);
  const [toId, setToId] = useState(otherMoney);
  const [categoryId, setCategoryId] = useState(initial?.categoryId ?? '');
  const [amount, setAmount] = useState(initial?.amount ?? '');
  const [counterparty, setCounterparty] = useState(initial?.counterparty ?? '');
  const [memo, setMemo] = useState('');
  const [department, setDepartment] = useState('');
  const [witnessId, setWitnessId] = useState('');
  const [token, setToken] = useState(newClientToken);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);
  const [saved, setSaved] = useState<CashEntryView | null>(null);

  if (usable.length === 0) {
    return <p className="status warning">現金の口座がありません。「現金の設定」で現金の口座を選ぶか、会計の「設定」で口座（現金・預金）の科目を追加してください。</p>;
  }

  const amountYen = parseYen(amount);
  const needsCheck = amountYen !== null && amountYen >= screen.settings.checkYen;
  // 預り金・仮受金・仮払金 go both ways (found money comes in and is handed over; change is handed out and comes back):
  // offered with either kind, last.
  const categories = [...screen.categories.filter((c) => c.kind === (kind === 'income' ? 'income' : 'expense')), ...screen.categories.filter((c) => c.kind === 'held')];
  // 預り金・仮受金・仮払金 chosen: the kinds read in their own words (預かる・返す, 渡す・戻る), with one line under the 科目.
  const suspense = kind === 'move' ? null : (screen.categories.find((c) => c.id === categoryId)?.suspense ?? null);
  const kindWords = (k: CashEntryKind): [string, string] => (suspense && k !== 'move' ? SUSPENSE_WORDS[suspense][k] : KIND_WORDS[k]);
  // A 科目 of the other kind is not kept when the kind changes (an expense's 科目 on an income would count as a refund).
  const chooseKind = (k: CashEntryKind) => {
    setKind(k);
    const wanted = k === 'income' ? 'income' : 'expense';
    if (!screen.categories.some((c) => c.id === categoryId && (c.kind === wanted || c.kind === 'held'))) setCategoryId('');
  };

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    if (amountYen === null) {
      setError({ message: yenProblem(amount, '1200'), field: 'amountYen', conflict: false, status: 0, details: null });
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(null);
    const entry =
      kind === 'move'
        ? { kind, date, amountYen, accountId: fromId, toAccountId: toId, categoryId: null, counterparty, memo, department, witnessId: witnessId || null }
        : { kind, date, amountYen, accountId, toAccountId: null, categoryId: categoryId || null, counterparty, memo, department, witnessId: witnessId || null };
    try {
      const res = await api<{ entry: CashEntryView }>('POST', '/api/books/ledger/cash/entries', { clientToken: token, entry });
      setSaved(res.entry);
      // Ready for the next one (N4, 2026-12-20): only the kind and the day stay. The 科目, the accounts and the 部局 go
      // back to their first state, so the next movement is not booked to the last one's 科目 by mistake.
      setAmount('');
      setCounterparty('');
      setMemo('');
      setDepartment('');
      setCategoryId('');
      setAccountId(firstCash);
      setFromId(firstCash);
      setToId(otherMoney);
      setWitnessId('');
      setToken(newClientToken());
      onSaved();
    } catch (err) {
      setError(failureOf(err));
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (...fields: string[]) =>
    error && error.field !== null && fields.includes(error.field) ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  const known = ['kind', 'date', 'amountYen', 'accountId', 'toAccountId', 'categoryId', 'counterparty', 'memo', 'department', 'witnessId'];

  return (
    <form className="pay-form cash-form" onSubmit={(e) => void submit(e)} noValidate aria-labelledby="cash-form-head" data-testid="cash-form">
      <h3 id="cash-form-head">出し入れを登録する</h3>
      {onClaimOnTheSpot && (
        <p className="cash-claim-hint">
          <button type="button" className="link-button pay-link" onClick={onClaimOnTheSpot} data-testid="cash-claim-hint">
            立替のレシートを受け取ってその場で現金で返したときは、立替の確認・返金の［代わりに登録］から記録します（領収書と返した記録が残ります）›
          </button>
        </p>
      )}
      <fieldset className="cash-kinds">
        <legend>区分</legend>
        {KINDS.map((k) => (
          <label key={k} className={`cash-kind ${kind === k ? 'cash-kind-on' : ''}`}>
            <input type="radio" name="cash-kind" value={k} checked={kind === k} onChange={() => chooseKind(k)} data-testid={`cash-kind-${k}`} />
            <span className="cash-kind-name" data-testid={`cash-kind-words-${k}`}>
              {kindWords(k)[0]}
              <span className="cash-kind-sub">{kindWords(k)[1]}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {fieldError('kind')}
      <label>
        日付
        <input type="date" value={date} max={screen.today} onChange={(e) => setDate(e.target.value)} aria-invalid={error?.field === 'date'} data-testid="cash-date" />
      </label>
      {fieldError('date')}
      {kind === 'move' ? (
        <>
          <label>
            移す元
            <select value={fromId} onChange={(e) => setFromId(e.target.value)} aria-invalid={error?.field === 'accountId'} data-testid="cash-from">
              {screen.moneyAccounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.title}
                </option>
              ))}
            </select>
          </label>
          {fieldError('accountId')}
          <label>
            移す先
            <select value={toId} onChange={(e) => setToId(e.target.value)} aria-invalid={error?.field === 'toAccountId'} data-testid="cash-to">
              <option value="">選んでください</option>
              {screen.moneyAccounts.map((a) => (
                <option key={a.accountId} value={a.accountId}>
                  {a.title}
                </option>
              ))}
            </select>
            <span className="hint">現金を預金に預ける・預金から引き出す・金庫から釣り銭へ移すとき。どちらかは現金の口座です。</span>
          </label>
          {fieldError('toAccountId')}
        </>
      ) : (
        usable.length > 1 && (
          <>
            <label>
              現金の口座
              <select value={accountId} onChange={(e) => setAccountId(e.target.value)} aria-invalid={error?.field === 'accountId'} data-testid="cash-account">
                {usable.map((a) => (
                  <option key={a.accountId} value={a.accountId}>
                    {a.title}
                  </option>
                ))}
              </select>
            </label>
            {fieldError('accountId')}
          </>
        )
      )}
      <label>
        金額（円）
        <YenInput value={amount} onValue={setAmount} aria-invalid={error?.field === 'amountYen'} aria-describedby="cash-amount-line" autoFocus={initial !== null} data-testid="cash-amount" />
        <span id="cash-amount-line" className={needsCheck ? 'cash-line cash-line-on' : 'hint'}>
          {needsCheck ? `${yen(screen.settings.checkYen)}以上です。立ち会った人がアプリで確認するまで「確認待ち」になります。` : `${yen(screen.settings.checkYen)}以上は、立ち会った人の確認が要ります。`}
        </span>
      </label>
      {fieldError('amountYen')}
      {kind !== 'move' && (
        <>
          <label>
            科目
            <select value={categoryId} onChange={(e) => setCategoryId(e.target.value)} aria-invalid={error?.field === 'categoryId'} data-testid="cash-category">
              <option value="">選んでください</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.kind === 'held' ? `${c.title}（収支に入らない）` : c.title}
                </option>
              ))}
            </select>
            {suspense && (
              <span className="hint" data-testid="cash-suspense-note">
                {SUSPENSE_NOTE[suspense]}
              </span>
            )}
          </label>
          {fieldError('categoryId')}
        </>
      )}
      <label>
        <FieldName name="相手先" required={false} />
        <input type="text" value={counterparty} maxLength={BOOKS_LIMITS.counterparty} onChange={(e) => setCounterparty(e.target.value)} aria-invalid={error?.field === 'counterparty'} data-testid="cash-counterparty" />
      </label>
      {fieldError('counterparty')}
      <label>
        <FieldName name="摘要" required={false} />
        <input type="text" value={memo} maxLength={BOOKS_LIMITS.memo} onChange={(e) => setMemo(e.target.value)} aria-invalid={error?.field === 'memo'} data-testid="cash-memo" />
      </label>
      {fieldError('memo')}
      <label>
        <FieldName name="部局" required={false} />
        <input type="text" value={department} maxLength={BOOKS_LIMITS.department} onChange={(e) => setDepartment(e.target.value)} aria-invalid={error?.field === 'department'} data-testid="cash-department" />
      </label>
      {fieldError('department')}
      <WitnessSelect people={screen.witnesses} meId={screen.me.id} value={witnessId} onChange={setWitnessId} required={needsCheck} invalid={error?.field === 'witnessId'} testId="cash-witness" />
      {fieldError('witnessId')}
      {error && (error.field === null || !known.includes(error.field)) && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      {saved && (
        <p className="status ok" role="status" data-testid="cash-saved">
          {saved.state === 'pending' ? `${yen(saved.amountYen)}を登録しました（${saved.number}）。${saved.witnessName}さんの確認を待っています。` : `${yen(saved.amountYen)}を登録しました（${saved.number}）。`}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="cash-submit">
          {busy ? '登録中…' : needsCheck ? '登録して確認を依頼' : '登録'}
        </button>
      </div>
    </form>
  );
}
