import { useEffect, useRef, useState } from 'react';
import { yen, type AccountView, type BooksMe } from '../../../../shared/books';
import type { FileboxItemView } from '../../../../shared/books-filebox';
import type { TxDetailResponse, TxDraft } from '../../../../shared/books-ledger-tx';
import {
  STATEMENT_CANDIDATE_SOURCE_LABELS,
  STATEMENT_FEE_ACCOUNT_NAME,
  STATEMENT_LINE_STATE_LABELS,
  STATEMENT_RULE_LIMITS,
  STATEMENT_YAYOI_NOTE,
  type StatementCandidate,
  type StatementLineCandidates,
  type StatementLineView,
  type StatementMatchInvoiceResponse,
  type StatementOpenInvoice,
  type StatementOpenInvoicesResponse,
} from '../../../../shared/books-statements';
import { TRANSFER_FEE_MAX } from '../../../../shared/payments';
import { api } from '../../../api';
import { failureOf } from '../common';
import { afterError, savedWords } from '../filebox/FileboxPick';
import { TxForm, type TxOffer } from '../ledger/TxForm';
import { FeeChoice } from './FeeChoice';
import { UntiedPick } from './UntiedPick';
import { candidateText, dayInJapan, excludeLines, invoiceBookedWords, lineWords, markYayoi, noMatchText, orgWords, registerDraft, restoreLines, runRowAction, unlinkLine, type RowAction } from './statementActions';

// A statement line opened at the right of 口座's list (A-3, 見直し_v1 §5.3 (a)): the line, then what can be done with
// it. 未処理: its candidates (each with its tag and its own button: 照合 ties it at once; 証憑・前例・ルール put their
// values into the form's empty fields only), 弥生で記帳済み, 対象外, and the entry form of 帳簿 (TxForm) with the line's
// day, amount and account fixed. 登録済み: how, and 解除 with a reason when it is the line's own. 対象外: 未処理に戻す.
// A line another account holds the key of, or of a closed period, says why it cannot be registered.
// 明細のルール (A-4b): 「次から同じ摘要は、この科目を候補にする」 above the form adds a rule once the line is registered
// (the 摘要 as it is, money in or out, every account, with the 科目・相手先・部局 registered). A rule that cannot be added
// (one of the same 摘要 is there already…) is said after the registration, which stays.
// Under 候補 (2026-12-13): what 照合 does and what the buttons that fill the form do, so that pressing one is not taken
// for the registration.
// 移動 (2026-12-20, 記帳テストの再試験): the side of a move the line is not on starts at the cash account when there is one
// (ATM の預け入れ: 現金 → this account, 引き出し: this account → 現金); before, it was left to be chosen either way.
// 続けて登録 (2026-12-28, 練習場の試し): after one ATM line the next started again at 支出, and was nearly registered so. A line
// whose 摘要 was registered as a move before starts at 移動 with the same account (draft.move), and the button, always in
// view at the foot, says the 区分 it registers (「移動」で登録).

export interface PaneOutcome {
  text: string;
  error?: string | null;
  /** Open the next 未処理 line (after a line was dealt with). */
  next: boolean;
}

export function StatementLinePane({
  line,
  cands,
  accounts,
  me,
  closedThrough,
  fileboxOn,
  cashAccountId = null,
  onTx,
  onDone,
  onConflict,
  onClose,
}: {
  line: StatementLineView;
  cands: StatementLineCandidates | undefined;
  accounts: AccountView[];
  me: BooksMe;
  closedThrough: string | null;
  fileboxOn: boolean;
  /** The one cash account in use (null: none, or more than one): the other side of a move from this line. */
  cashAccountId?: string | null;
  /** Opens a transaction in 帳簿. */
  onTx?: (txId: string) => void;
  onDone: (o: PaneOutcome) => void;
  onConflict: (message: string) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [reason, setReason] = useState('');
  const [offer, setOffer] = useState<TxOffer | null>(null);
  const [depositCategory, setDepositCategory] = useState('');
  const [makeRule, setMakeRule] = useState(false);
  const hasMatchCand = Boolean(cands?.candidates.some((c) => c.source === 'match' || c.source === 'notice'));
  const move = cands?.draft.move ?? null;
  // ① while something can be tied there: a candidate, or an invoice to choose (money in that no candidate is of).
  const [paneTab, setPaneTab] = useState<'match' | 'new' | 'other'>(() => (hasMatchCand || (cands?.pickInvoice === true && !move) ? 'match' : 'new'));
  const [openInvoices, setOpenInvoices] = useState<StatementOpenInvoice[]>([]);
  const [pickedInvId, setPickedInvId] = useState('');
  const [invMode, setInvMode] = useState<'short' | 'partial'>('short');
  const [shortNote, setShortNote] = useState('振込手数料差し引き');
  const [invCategory, setInvCategory] = useState('');
  /** N11: the difference of a fee taken off booked as 支払手数料 (the default when it can be). */
  const [feeAsExpense, setFeeAsExpense] = useState(true);
  /** N11: the deposits of 入金確認 (confirmed with the fee taken off) whose difference is not to be split (default: split). */
  const [depositFeeOff, setDepositFeeOff] = useState<Set<string>>(new Set());
  /** N4: the rule made with the registration gives the 科目 only, unless this is checked. */
  const [ruleWithParty, setRuleWithParty] = useState(false);
  /** What became of the rule asked for with the registration (said with it). */
  const ruleWords = useRef('');
  const titleOf = (id: string | null) => accounts.find((a) => a.id === id)?.title ?? '';
  const closed = closedThrough !== null && line.date <= closedThrough;
  const canEdit = me.canEdit;
  const incomeCategories = accounts.filter((a) => a.active && !a.money && a.kind === 'income');
  const feeAccount = accounts.find((a) => a.active && !a.money && a.kind === 'expense' && a.name === STATEMENT_FEE_ACCOUNT_NAME) ?? null;

  useEffect(() => {
    if (line.state !== 'open' || line.direction !== 'in' || !canEdit || closed) return;
    const ac = new AbortController();
    // The invoices best for this line first (金額・名義), with why (N10).
    api<StatementOpenInvoicesResponse>('GET', `/api/books/ledger/statements/open-invoices?lineId=${encodeURIComponent(line.id)}`, undefined, ac.signal)
      .then((r) => setOpenInvoices(r.invoices))
      .catch(() => setOpenInvoices([]));
    return () => ac.abort();
  }, [line.id, line.state, line.direction, canEdit, closed]);

  // A 証憑 the candidates found for the line is offered to the form once, when the line is opened.
  const draftBox = cands?.draft.fileboxId ?? null;
  useEffect(() => {
    if (!draftBox || !fileboxOn || !canEdit) return;
    const ac = new AbortController();
    api<{ item: FileboxItemView }>('GET', `/api/books/filebox/${encodeURIComponent(draftBox)}`, undefined, ac.signal)
      .then((r) => setOffer({ seq: 1, label: `証憑 No.${r.item.no}`, values: {}, picked: r.item }))
      .catch(() => undefined);
    return () => ac.abort();
  }, [draftBox, fileboxOn, canEdit]);

  const act = async (fn: () => Promise<PaneOutcome>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await fn());
    } catch (err) {
      const f = failureOf(err);
      if (f.conflict) onConflict(f.message);
      else setError(f.message);
    } finally {
      setBusy(false);
    }
  };
  const run = (action: RowAction) => act(async () => ({ text: await runRowAction(line, action), next: true }));
  const offerOf = (c: StatementCandidate) => {
    if (c.kind === 'precedent' || c.kind === 'rule') {
      setOffer((o) => ({ seq: (o?.seq ?? 0) + 1, label: STATEMENT_CANDIDATE_SOURCE_LABELS[c.source], values: { categoryId: c.categoryId, counterparty: c.counterparty, department: c.department } }));
      setPaneTab('new');
    }
  };
  const pickBox = async (fileboxId: string) => {
    try {
      const r = await api<{ item: FileboxItemView }>('GET', `/api/books/filebox/${encodeURIComponent(fileboxId)}`);
      setOffer((o) => ({ seq: (o?.seq ?? 0) + 1, label: `証憑 No.${r.item.no}`, values: {}, picked: r.item }));
      setPaneTab('new');
    } catch (err) {
      setError(failureOf(err).message);
    }
  };

  const amount = `${line.direction === 'in' ? '入金' : '出金'} ${yen(line.amountYen)}`;
  // A move's other side: money in came from the cash (移す元), money out went to it (移す先). Only a move reads it.
  const otherId = move?.otherAccountId ?? cashAccountId;
  const moveOther = { ...(move ? { kind: 'move' as const } : {}), ...(otherId && otherId !== line.accountId ? (line.direction === 'in' ? { accountId: otherId } : { toAccountId: otherId }) : {}) };
  return (
    <section className="ledger-tx-pane stmt-pane" aria-labelledby="stmt-pane-head" data-testid="stmt-pane">
      <button type="button" className="back-link" onClick={onClose}>
        ← 明細の一覧
      </button>
      <div className="pane-title">
        <h3 id="stmt-pane-head">{`${line.date} ${amount}`}</h3>
        <span className={`pay-badge ${line.state === 'booked' ? 'paid' : line.state === 'open' ? 'partial' : ''}`}>{STATEMENT_LINE_STATE_LABELS[line.state]}</span>
        {/* H2 (2026-12-20): on a PC the open line closes here (the list's checks and row buttons come back). */}
        <button type="button" className="secondary stmt-pane-close" onClick={onClose} data-testid="stmt-pane-close">
          閉じる
        </button>
      </div>
      {/* The line in one line (H2): the day and amount are the heading. */}
      <p className="stmt-pane-facts" data-testid="stmt-pane-facts">
        <span>{`摘要 ${line.description}`}</span>
        <span>{`明細の残高 ${line.balanceYen !== null ? yen(line.balanceYen) : '（明細に残高の列なし）'}`}</span>
      </p>
      {error && (
        <p className="status error" role="alert">
          {error}
        </p>
      )}

      {line.state === 'booked' && line.booked && (
        <div className="stmt-pane-block" data-testid="stmt-pane-booked">
          <p>
            {line.booked.txs.length > 0
              ? `${line.booked.txs.map((t) => t.number).join('・')} に結び付いています。`
              : `取引には結び付けず、「${line.booked.note}」として片付けました。`}
            {line.booked.via === 'payments_deposit' ? '（入金確認の「入金から記帳」から）' : ''}
          </p>
          <p className="hint">{`${dayInJapan(line.booked.at)}・${line.booked.byName}`}</p>
          {canEdit && line.booked.sameLine && (
            <form
              className="pay-form stmt-pc-only"
              onSubmit={(e) => {
                e.preventDefault();
                void act(async () => {
                  const r = await unlinkLine(line, reason);
                  return { text: `${line.date} ${yen(line.amountYen)} の行を未処理に戻しました。${r.voided > 0 ? `登録した取引 ${r.voided} 件を取り消しました。` : ''}${r.fileboxReturned > 0 ? `証憑 ${r.fileboxReturned} 件を未処理に戻しました。` : ''}`, next: false };
                });
              }}
            >
              <label>
                解除する理由（記録に残ります）
                <input type="text" value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} data-testid="stmt-unlink-reason" />
                <span className="hint">登録した取引は取り消します。結び付けただけの帳簿の取引はそのまま残ります。</span>
              </label>
              <div className="actions">
                <button type="submit" className="secondary danger" disabled={busy} data-testid="stmt-unlink">
                  {busy ? '解除中…' : '結び付けを解除'}
                </button>
              </div>
            </form>
          )}
          {line.booked.via === 'payments_deposit' && <p className="hint">取り消すときは、「請求」の「入金から記帳」で取り消します。</p>}
        </div>
      )}

      {line.state === 'excluded' && line.excluded && (
        <div className="stmt-pane-block">
          <p>{`帳簿に入れない行にしました${line.excluded.note ? `（${line.excluded.note}）` : ''}。`}</p>
          <p className="hint">{`${dayInJapan(line.excluded.at)}・${line.excluded.byName}`}</p>
          {canEdit && (
            <div className="actions stmt-pc-only">
              <button type="button" className="secondary" disabled={busy} onClick={() => void act(async () => (await restoreLines([line]), { text: '未処理に戻しました。', next: false }))} data-testid="stmt-restore">
                未処理に戻す
              </button>
            </div>
          )}
        </div>
      )}

      {line.state === 'open' && (
        <>
          {line.conflict && (
            <p className="status error" role="alert" data-testid="stmt-pane-conflict">
              {`別の口座（${line.conflict.accountName}）の同じ日・同じ摘要・同じ金額の行が、帳簿に結び付いています。取り込む口座を間違えていないか確かめてください。両方の口座に本当にある行なら、帳簿に手で記帳して、この行は「帳簿に入れない」にしてください。`}
            </p>
          )}
          {closed && !line.conflict && (
            <p className="status info" role="status" data-testid="stmt-pane-closed">
              {`${closedThrough} まで締めてあるので、この行は登録も、帳簿の記録との結び付けもできません。登録するには「設定」の「期首と締め」で締めの日を戻します。`}
            </p>
          )}
          {!canEdit && <p className="hint">登録と、帳簿の記録との結び付けは、「会計の確定」の権限がある人が行います。</p>}
          <p className="hint stmt-phone-note">明細の片付け（登録・帳簿の記録との結び付け）はパソコンの画面で行います。</p>

          <div className="books-v2-utabs" role="tablist" aria-label="明細行の処理方法" data-testid="stmt-pane-tabs">
            <button type="button" role="tab" className="books-v2-utab" aria-selected={paneTab === 'match'} onClick={() => setPaneTab('match')} data-testid="stmt-pane-tab-match">
              ① 帳簿の記録と結び付ける
            </button>
            <button type="button" role="tab" className="books-v2-utab" aria-selected={paneTab === 'new'} onClick={() => setPaneTab('new')} data-testid="stmt-pane-tab-new">
              ② 新しく登録
            </button>
            <button type="button" role="tab" className="books-v2-utab" aria-selected={paneTab === 'other'} onClick={() => setPaneTab('other')} data-testid="stmt-pane-tab-other">
              ③ 帳簿に入れない・その他
            </button>
          </div>
          <p className="hint stmt-pane-tabhint" data-testid="stmt-pane-tabhint">
            {paneTab === 'match'
              ? '帳簿にもうある取引・請求・立替・未払と、この行を結び付けます。新しく登録はしません（二重になるため）。'
              : paneTab === 'new'
                ? `この行を、新しい取引として帳簿に登録します。${hasMatchCand ? '' : line.direction === 'out' ? '結び付けられる帳簿の記録はありません（帳簿の取引・立替・未払を探しました）。' : '結び付けられる帳簿の記録はありません（帳簿の取引・請求・未収を探しました）。'}`
                : '帳簿に入れない行にする（あとで未処理に戻せます）か、弥生で記帳済みの印を付けます。'}
          </p>

          {paneTab === 'match' && !line.conflict && (
            <section className="stmt-cands" aria-labelledby="stmt-cands-head">
              <h4 id="stmt-cands-head">結び付ける帳簿の記録の候補</h4>
              {!hasMatchCand && (
                <p className="hint" data-testid="stmt-cands-none">
                  {noMatchText(line.direction, canEdit && !closed && openInvoices.length > 0)}
                </p>
              )}
              {cands && cands.candidates.length > 0 && (
                <ul className="stmt-cand-list" data-testid="stmt-cands">
                  {cands.candidates.map((c, i) => (
                    <li key={i} data-testid="stmt-cand">
                      <span className={`pay-badge stmt-tag stmt-tag-${c.source}`}>{STATEMENT_CANDIDATE_SOURCE_LABELS[c.source]}</span>
                      <span className="stmt-cand-text">
                        {candidateText(c, titleOf)}
                        {c.kind === 'rule' && c.note && <span className="hint stmt-cand-note">{c.note}</span>}
                        {(c.kind === 'notice' || c.kind === 'invoice' || c.kind === 'claims' || c.kind === 'item' || c.kind === 'planned' || (c.kind === 'deposit' && (c.apart || typeof c.feeYen === 'number'))) && <span className="hint stmt-cand-note">{c.reasons.join('。')}</span>}
                        {c.kind === 'precedent' && (c.counterparty || c.department) && (
                          <span className="hint stmt-cand-note" data-testid="stmt-cand-precedent-note">
                            フォームには科目だけが入っています。前回の相手先・部局は［フォームに入力］で入ります。相手が前回と違うときは押さずに、相手先を入力してください。
                          </span>
                        )}
                        {c.kind === 'item' && <span className="hint stmt-cand-note">{`${c.ownerLabel}。押すと、この行の日付・口座で${c.itemKind === 'payable' ? '払った' : '受け取った'}ことにして（清算済）、取引をこの行と結び付けます。`}</span>}
                        {c.kind === 'claims' && c.own && <span className="hint stmt-cand-note">ご自身の立替が含まれるので、この行と返金の結び付けは、ほかの「会計の確定」の人が行います。</span>}
                      </span>
                      {/* N11: 入金確認 accepted the shortfall; the 収入 can be the invoice's amount and the difference 支払手数料. */}
                      {c.kind === 'deposit' && typeof c.feeYen === 'number' && canEdit && !closed && (
                        <div className="stmt-cand-fee stmt-pc-only">
                          <FeeChoice
                            shortYen={c.feeYen}
                            lineYen={line.amountYen}
                            remainingYen={line.amountYen + c.feeYen}
                            feeAccount={feeAccount !== null}
                            on={!depositFeeOff.has(c.depositId)}
                            onChange={(on) =>
                              setDepositFeeOff((prev) => {
                                const next = new Set(prev);
                                if (on) next.delete(c.depositId);
                                else next.add(c.depositId);
                                return next;
                              })
                            }
                            testId="stmt-cand-deposit-fee"
                          />
                        </div>
                      )}
                      {canEdit && !closed && (
                        <span className="stmt-cand-act stmt-pc-only">
                          {c.kind === 'tx' && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void run({ kind: 'match', label: '結び付ける', txIds: c.txs.map((t) => t.id) })} data-testid="stmt-cand-match">
                              結び付ける
                            </button>
                          )}
                          {c.kind === 'transfer' && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void run({ kind: 'mark', label: '記帳済みにする', note: c.note })} data-testid="stmt-cand-match">
                              記帳済みにする
                            </button>
                          )}
                          {c.kind === 'deposit' && (
                            <>
                              {!c.categoryId && (
                                <select aria-label="収入の科目" value={depositCategory} onChange={(e) => setDepositCategory(e.target.value)} data-testid="stmt-cand-deposit-category">
                                  <option value="">科目を選んでください</option>
                                  {incomeCategories.map((a) => (
                                    <option key={a.id} value={a.id}>
                                      {a.title}
                                    </option>
                                  ))}
                                </select>
                              )}
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy || !(c.categoryId ?? depositCategory)}
                                onClick={() => void run({ kind: 'deposit', label: '結び付ける', depositId: c.depositId, categoryId: (c.categoryId ?? depositCategory)!, ...(typeof c.feeYen === 'number' && feeAccount !== null ? { feeAsExpense: !depositFeeOff.has(c.depositId) } : {}) })}
                                data-testid={c.apart ? 'stmt-cand-deposit-apart' : 'stmt-cand-match'}
                              >
                                {c.apart ? `この入金と結び付ける（${line.date.slice(5).replace('-', '/')} の日付で記帳）` : '結び付ける'}
                              </button>
                            </>
                          )}
                          {c.kind === 'notice' && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void run({ kind: 'mark', label: '記帳済みにする', note: c.note })} data-testid="stmt-cand-notice">
                              記帳済みにする
                            </button>
                          )}
                          {c.kind === 'invoice' && (
                            <>
                              {!c.categoryId && (
                                <select aria-label="収入の科目" value={depositCategory} onChange={(e) => setDepositCategory(e.target.value)} data-testid="stmt-cand-invoice-category">
                                  <option value="">科目を選んでください</option>
                                  {incomeCategories.map((a) => (
                                    <option key={a.id} value={a.id}>
                                      {a.title}
                                    </option>
                                  ))}
                                </select>
                              )}
                              <button
                                type="button"
                                className="secondary"
                                disabled={busy || !(c.categoryId ?? depositCategory)}
                                onClick={() => void run({ kind: 'invoice', label: '結び付ける', invoiceId: c.invoiceId, invoiceVersion: c.invoiceVersion, categoryId: (c.categoryId ?? depositCategory)!, number: c.number })}
                                data-testid="stmt-cand-invoice"
                              >
                                請求の入金として結び付ける
                              </button>
                            </>
                          )}
                          {c.kind === 'claims' && !c.own && (
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => void run({ kind: 'claims', label: '結び付ける', claims: c.claims.map((x) => ({ id: x.id, expectedVersion: x.version })), numbers: c.claims.map((x) => x.number).join('・') })}
                              data-testid="stmt-cand-claims"
                            >
                              立替を返金済みにして結び付ける
                            </button>
                          )}
                          {c.kind === 'filebox' && fileboxOn && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void pickBox(c.fileboxId)} data-testid="stmt-cand-filebox">
                              この証憑を使う
                            </button>
                          )}
                          {(c.kind === 'precedent' || c.kind === 'rule') && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => offerOf(c)} data-testid="stmt-cand-fill">
                              フォームに入力
                            </button>
                          )}
                          {c.kind === 'item' && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void run({ kind: 'item', label: '結び付ける', itemId: c.itemId, itemVersion: c.itemVersion })} data-testid="stmt-cand-item">
                              {c.itemKind === 'payable' ? '未払を払い済みにして結び付ける' : '未収を受け取り済みにして結び付ける'}
                            </button>
                          )}
                          {c.kind === 'planned' && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void run({ kind: 'planned', label: '結び付ける', txId: c.tx.id, txVersion: c.txVersion })} data-testid="stmt-cand-planned">
                              {`日付を ${line.date.slice(5).replace('-', '/')} に直して結び付ける`}
                            </button>
                          )}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {canEdit && !closed && line.direction === 'in' && openInvoices.length > 0 && (() => {
                const picked = openInvoices.find((i) => i.invoiceId === pickedInvId) ?? null;
                const catId = picked?.categoryId || invCategory || incomeCategories[0]?.id || '';
                const isShort = picked !== null && line.amountYen < picked.remainingYen;
                const isOver = picked !== null && line.amountYen > picked.remainingYen;
                const shortYen = picked ? picked.remainingYen - line.amountYen : 0;
                // N11: a bank's fee only (TRANSFER_FEE_MAX), and only onto an active 支払手数料.
                const feeFits = isShort && invMode === 'short' && shortYen <= TRANSFER_FEE_MAX;
                const feeOn = feeFits && feeAccount !== null && feeAsExpense;
                return (
                  <form
                    className="pay-form"
                    style={{ marginTop: 12, padding: 12, border: '1px solid var(--line)', borderRadius: 8 }}
                    data-testid="stmt-flex-invoice-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!picked || !catId || isOver) return;
                      void act(async () => {
                        const r = await api<StatementMatchInvoiceResponse>('POST', '/api/books/ledger/statements/match-invoice', {
                          lineId: line.id,
                          expectedVersion: line.version,
                          invoiceId: picked.invoiceId,
                          invoiceVersion: picked.invoiceVersion,
                          categoryId: catId,
                          ...(isShort && invMode === 'short' ? { acceptShortNote: shortNote.trim() || '振込手数料差し引き', feeAsExpense: feeOn } : {}),
                          ...(isShort && invMode === 'partial' ? { allowPartial: true } : {}),
                        });
                        return { text: `${lineWords(line)} の行を請求 ${r.invoiceNumber} の入金として結び付け、${invoiceBookedWords(r)}${orgWords(r.org)}`, next: true };
                      });
                    }}
                  >
                    <h4 style={{ margin: '0 0 8px' }}>請求を選んで結び付ける（手数料が引かれた入金・一部だけの入金も）</h4>
                    <label>
                      未入金・一部入金の請求（この行に近い順）
                      <select value={pickedInvId} onChange={(e) => setPickedInvId(e.target.value)} data-testid="stmt-flex-invoice-select">
                        <option value="">請求を選んでください</option>
                        {openInvoices.map((i) => (
                          <option key={i.invoiceId} value={i.invoiceId}>
                            {`${i.number} ${i.orgName}（残額 ${yen(i.remainingYen)}）${i.reasons && i.reasons.length > 0 ? `・${i.reasons.join('・')}` : ''}`}
                          </option>
                        ))}
                      </select>
                    </label>
                    {picked && !picked.categoryId && (
                      <label>
                        収入の科目
                        <select value={invCategory} onChange={(e) => setInvCategory(e.target.value)}>
                          <option value="">選ぶ</option>
                          {incomeCategories.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.title}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {isShort && (
                      <>
                        <label>
                          請求の扱い（差額 {yen(picked!.remainingYen - line.amountYen)}）
                          <select value={invMode} onChange={(e) => setInvMode(e.target.value as 'short' | 'partial')} data-testid="stmt-flex-invoice-mode">
                            <option value="short">振込手数料差引などで完済として確定</option>
                            <option value="partial">一部入金として記録（残額を残す）</option>
                          </select>
                        </label>
                        {invMode === 'short' && (
                          <label>
                            差額のメモ
                            <input type="text" value={shortNote} maxLength={200} onChange={(e) => setShortNote(e.target.value)} data-testid="stmt-flex-short-note" />
                          </label>
                        )}
                        {feeFits && <FeeChoice shortYen={shortYen} lineYen={line.amountYen} remainingYen={picked!.remainingYen} feeAccount={feeAccount !== null} on={feeAsExpense} onChange={setFeeAsExpense} testId="stmt-flex-fee" />}
                      </>
                    )}
                    {isOver && <p className="status error">この行の金額が請求の残額を超えています。</p>}
                    <div className="actions stmt-sticky-actions">
                      <button type="submit" disabled={busy || !picked || !catId || isOver} data-testid="stmt-flex-invoice-submit">
                        請求の入金として結び付ける
                      </button>
                    </div>
                  </form>
                );
              })()}
              {canEdit && !closed && (
                <div className="stmt-pc-only">
                  <UntiedPick line={line} busy={busy} onMatch={(txIds, settleAhead) => void run({ kind: 'match', label: '結び付ける', txIds, settleAhead })} onTx={onTx} />
                </div>
              )}
            </section>
          )}
          {canEdit && !line.conflict && !closed && (
            <div className="stmt-form stmt-pc-only" hidden={paneTab !== 'new'}>
              {/* H2 (2026-12-20): one line until checked, so the form and its［登録する］come up the pane. */}
              <label className="checkbox stmt-make-rule">
                <input type="checkbox" checked={makeRule} onChange={(e) => setMakeRule(e.target.checked)} data-testid="stmt-make-rule" />
                次から同じ摘要は、この科目を候補にする
                {makeRule && <span className="hint">{`設定の「明細のルール」に追加します（摘要「${line.description}」の${line.direction === 'in' ? '入金' : '出金'}・すべての口座）。候補に出すだけで、登録は毎回押します。`}</span>}
              </label>
              {makeRule && (
                // N4 (2026-12-20): the rule gives the 科目 only by default; the same 摘要 can be another payee's.
                <label className="checkbox stmt-make-rule stmt-make-rule-sub">
                  <input type="checkbox" checked={ruleWithParty} onChange={(e) => setRuleWithParty(e.target.checked)} data-testid="stmt-make-rule-party" />
                  相手先・部局も候補にする
                  <span className="hint">同じ摘要でも相手が毎回違う行（振込手数料など）では、入れないでください。</span>
                </label>
              )}
              <TxForm
                key={line.id}
                accounts={accounts}
                editing={null}
                heading="明細の行から登録"
                submitLabel={(kind) => `「${kind === 'move' ? '移動' : kind === 'income' ? '収入' : '支出'}」で登録`}
                kindNote={move ? `前回の同じ摘要の行（${move.fromDate}・${move.fromNumber}）が「移動」だったので、「移動」から始めています。` : undefined}
                filebox={fileboxOn}
                line={{ date: line.date, amountYen: line.amountYen, accountId: line.accountId, direction: line.direction }}
                initial={cands ? { categoryId: cands.draft.categoryId, counterparty: cands.draft.counterparty, memo: cands.draft.memo, department: cands.draft.department, ...moveOther } : { memo: line.description, ...moveOther }}
                offer={offer}
                send={async (tx) => {
                  const r = await registerDraft(line, tx);
                  // Registered: the rule is asked for now and never fails the registration (TxForm would call it a
                  // failure, and a second press would be refused).
                  ruleWords.current = makeRule ? await addRule(line, tx, ruleWithParty) : '';
                  return api<TxDetailResponse>('GET', `/api/books/ledger/tx/${encodeURIComponent(r.registered[0]!.txId)}`);
                }}
                onSaved={(saved, after) => onDone({ text: `${saved.tx.number} を登録しました（${yen(saved.tx.amountYen)}）。${savedWords(after)}${ruleWords.current}`, error: afterError(after, '取引'), next: true })}
              />
            </div>
          )}
          {paneTab === 'other' && canEdit && (
            <div className="stmt-pane-block stmt-other stmt-pc-only">
              <h3>ほかの片付け方</h3>
              {!line.conflict && !closed && (
                <div className="actions">
                  <button type="button" className="secondary" disabled={busy} onClick={() => void act(async () => (await markYayoi(line), { text: `${line.date} ${yen(line.amountYen)} の行に「${STATEMENT_YAYOI_NOTE}」の印を付けました。`, next: true }))} data-testid="stmt-mark-yayoi">
                    {STATEMENT_YAYOI_NOTE}
                  </button>
                </div>
              )}
              <form
                className="stmt-exclude"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async () => (await excludeLines([line], note), { text: `${line.date} ${yen(line.amountYen)} の行を帳簿に入れない行にしました。「帳簿に入れない」のタブから未処理に戻せます。`, next: true }));
                }}
              >
                <label>
                  帳簿に入れない理由のメモ（任意）
                  <input type="text" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} data-testid="stmt-exclude-note" />
                </label>
                <button type="submit" className="secondary" disabled={busy} data-testid="stmt-exclude">
                  帳簿に入れない
                </button>
              </form>
            </div>
          )}
        </>
      )}
    </section>
  );
}

/**
 * Adds the rule 「次から同じ摘要は、この科目を候補にする」 from a registered line: the 摘要 as it is (same words), money in
 * or out, every account, and the 科目 registered — with the 相手先・部局 only when asked (`withParty`, N4 2026-12-20: a
 * rule of the 手数料 put the last payee on another payee's line). Answers what became of it, in words; never throws.
 */
async function addRule(line: StatementLineView, tx: TxDraft, withParty: boolean): Promise<string> {
  if (tx.kind === 'move' || !tx.categoryId) return '明細のルールは追加していません（口座の移動・科目の無い登録には使えません）。';
  try {
    await api('POST', '/api/books/ledger/statements/rules', {
      name: line.description.slice(0, STATEMENT_RULE_LIMITS.name),
      note: `${line.date} の明細の行の登録から`,
      match: 'equals',
      text: line.description,
      direction: line.direction,
      accountId: null,
      categoryId: tx.categoryId,
      counterparty: withParty ? tx.counterparty : '',
      department: withParty ? tx.department : '',
      active: true,
    });
    return withParty ? '次から同じ摘要の行に、この科目・相手先・部局を候補に出します（明細のルールに追加しました）。' : '次から同じ摘要の行に、この科目を候補に出します（明細のルールに追加しました）。';
  } catch (err) {
    return `明細のルールは追加できませんでした（${failureOf(err).message}）。`;
  }
}
