import { useEffect, useRef, useState } from 'react';
import { yen, type AccountView, type BooksMe } from '../../../../shared/books';
import type { FileboxItemView } from '../../../../shared/books-filebox';
import type { TxDetailResponse, TxDraft } from '../../../../shared/books-ledger-tx';
import { STATEMENT_CANDIDATE_SOURCE_LABELS, STATEMENT_LINE_STATE_LABELS, STATEMENT_RULE_LIMITS, STATEMENT_YAYOI_NOTE, type StatementCandidate, type StatementLineCandidates, type StatementLineView } from '../../../../shared/books-statements';
import { api } from '../../../api';
import { Facts, failureOf } from '../common';
import { afterError, savedWords } from '../filebox/FileboxPick';
import { TxForm, type TxOffer } from '../ledger/TxForm';
import { candidateText, dayInJapan, excludeLines, markYayoi, registerDraft, restoreLines, runRowAction, unlinkLine, type RowAction } from './statementActions';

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
  /** What became of the rule asked for with the registration (said with it). */
  const ruleWords = useRef('');
  const titleOf = (id: string | null) => accounts.find((a) => a.id === id)?.title ?? '';
  const closed = closedThrough !== null && line.date <= closedThrough;
  const canEdit = me.canEdit;
  const incomeCategories = accounts.filter((a) => a.active && !a.money && a.kind === 'income');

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
    if (c.kind === 'precedent' || c.kind === 'rule') setOffer((o) => ({ seq: (o?.seq ?? 0) + 1, label: STATEMENT_CANDIDATE_SOURCE_LABELS[c.source], values: { categoryId: c.categoryId, counterparty: c.counterparty, department: c.department } }));
  };
  const pickBox = async (fileboxId: string) => {
    try {
      const r = await api<{ item: FileboxItemView }>('GET', `/api/books/filebox/${encodeURIComponent(fileboxId)}`);
      setOffer((o) => ({ seq: (o?.seq ?? 0) + 1, label: `証憑 No.${r.item.no}`, values: {}, picked: r.item }));
    } catch (err) {
      setError(failureOf(err).message);
    }
  };

  const amount = `${line.direction === 'in' ? '入金' : '出金'} ${yen(line.amountYen)}`;
  return (
    <section className="ledger-tx-pane stmt-pane" aria-labelledby="stmt-pane-head" data-testid="stmt-pane">
      <button type="button" className="back-link" onClick={onClose}>
        ← 明細の一覧
      </button>
      <div className="pane-title">
        <h3 id="stmt-pane-head">{`${line.date} ${amount}`}</h3>
        <span className={`pay-badge ${line.state === 'booked' ? 'paid' : line.state === 'open' ? 'partial' : ''}`}>{STATEMENT_LINE_STATE_LABELS[line.state]}</span>
      </div>
      <Facts
        items={[
          ['摘要', line.description],
          ['金額', amount],
          ['明細の残高', line.balanceYen !== null ? yen(line.balanceYen) : '（明細に残高の列なし）'],
        ]}
      />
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
                <span className="hint">登録した取引は取り消します。照合しただけの取引はそのまま残ります。</span>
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
          <p>{`対象外にしました${line.excluded.note ? `（${line.excluded.note}）` : ''}。`}</p>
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
              {`別の口座（${line.conflict.accountName}）の同じ日・同じ摘要・同じ金額の行が、帳簿に結び付いています。取り込む口座を間違えていないか確かめてください。両方の口座に本当にある行なら、帳簿に手で記帳して、この行は対象外にしてください。`}
            </p>
          )}
          {closed && !line.conflict && (
            <p className="status info" role="status" data-testid="stmt-pane-closed">
              {`${closedThrough} まで締めてあるので、この行は登録・照合できません。登録するには「設定」の「期首と締め」で締めの日を戻します。`}
            </p>
          )}
          {!canEdit && <p className="hint">登録・照合は「会計の確定」の権限がある人が行います。</p>}
          <p className="hint stmt-phone-note">明細の片付け（登録・照合）はパソコンの画面で行います。</p>
          {!line.conflict && (
            <section className="stmt-cands" aria-labelledby="stmt-cands-head">
              <h4 id="stmt-cands-head">候補</h4>
              {cands && cands.candidates.length > 0 && canEdit && !closed && (
                <p className="hint stmt-cands-what stmt-pc-only" data-testid="stmt-cands-what">
                  この行に当たりそうなものです。「照合」は帳簿にもうあるものと結び付けます（新しく記帳しません）。「フォームに入力」「この証憑を使う」は、下のフォームの空いている欄に入れるだけで、登録はフォームの［登録する］で行います。
                </p>
              )}
              {!cands || cands.candidates.length === 0 ? (
                <p className="hint" data-testid="stmt-cands-none">
                  候補はありません。下のフォームで登録してください。
                </p>
              ) : (
                <ul className="stmt-cand-list" data-testid="stmt-cands">
                  {cands.candidates.map((c, i) => (
                    <li key={i} data-testid="stmt-cand">
                      <span className={`pay-badge stmt-tag stmt-tag-${c.source}`}>{STATEMENT_CANDIDATE_SOURCE_LABELS[c.source]}</span>
                      <span className="stmt-cand-text">
                        {candidateText(c, titleOf)}
                        {c.kind === 'rule' && c.note && <span className="hint stmt-cand-note">{c.note}</span>}
                        {(c.kind === 'notice' || c.kind === 'invoice' || c.kind === 'claims') && <span className="hint stmt-cand-note">{c.reasons.join('。')}</span>}
                        {c.kind === 'claims' && c.own && <span className="hint stmt-cand-note">ご自身の立替が含まれるので、返金はほかの「会計の確定」の人が照合します。</span>}
                      </span>
                      {canEdit && !closed && (
                        <span className="stmt-cand-act stmt-pc-only">
                          {c.kind === 'tx' && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void run({ kind: 'match', label: '照合', txIds: c.txs.map((t) => t.id) })} data-testid="stmt-cand-match">
                              照合
                            </button>
                          )}
                          {c.kind === 'transfer' && (
                            <button type="button" className="secondary" disabled={busy} onClick={() => void run({ kind: 'mark', label: '照合', note: c.note })} data-testid="stmt-cand-match">
                              照合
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
                                onClick={() => void run({ kind: 'deposit', label: '照合', depositId: c.depositId, categoryId: (c.categoryId ?? depositCategory)! })}
                                data-testid="stmt-cand-match"
                              >
                                照合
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
                                onClick={() => void run({ kind: 'invoice', label: '照合', invoiceId: c.invoiceId, invoiceVersion: c.invoiceVersion, categoryId: (c.categoryId ?? depositCategory)!, number: c.number })}
                                data-testid="stmt-cand-invoice"
                              >
                                請求の入金として確定して登録
                              </button>
                            </>
                          )}
                          {c.kind === 'claims' && !c.own && (
                            <button
                              type="button"
                              className="secondary"
                              disabled={busy}
                              onClick={() => void run({ kind: 'claims', label: '照合', claims: c.claims.map((x) => ({ id: x.id, expectedVersion: x.version })), numbers: c.claims.map((x) => x.number).join('・') })}
                              data-testid="stmt-cand-claims"
                            >
                              返金済みにして照合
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
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
          {canEdit && !line.conflict && !closed && (
            <div className="stmt-form stmt-pc-only">
              <label className="checkbox stmt-make-rule">
                <input type="checkbox" checked={makeRule} onChange={(e) => setMakeRule(e.target.checked)} data-testid="stmt-make-rule" />
                次から同じ摘要は、この科目を候補にする
                <span className="hint">登録すると、設定の「明細のルール」に追加します（摘要「{line.description}」の{line.direction === 'in' ? '入金' : '出金'}の行・すべての口座）。候補に出すだけで、登録は毎回押します。口座の移動には使えません。</span>
              </label>
              <TxForm
                key={line.id}
                accounts={accounts}
                editing={null}
                heading="明細の行から登録"
                submitLabel="登録する"
                filebox={fileboxOn}
                line={{ date: line.date, amountYen: line.amountYen, accountId: line.accountId, direction: line.direction }}
                initial={cands ? { categoryId: cands.draft.categoryId, counterparty: cands.draft.counterparty, memo: cands.draft.memo, department: cands.draft.department } : { memo: line.description }}
                offer={offer}
                send={async (tx) => {
                  const r = await registerDraft(line, tx);
                  // Registered: the rule is asked for now and never fails the registration (TxForm would call it a
                  // failure, and a second press would be refused).
                  ruleWords.current = makeRule ? await addRule(line, tx) : '';
                  return api<TxDetailResponse>('GET', `/api/books/ledger/tx/${encodeURIComponent(r.registered[0]!.txId)}`);
                }}
                onSaved={(saved, after) => onDone({ text: `${saved.tx.number} を登録しました（${yen(saved.tx.amountYen)}）。${savedWords(after)}${ruleWords.current}`, error: afterError(after, '取引'), next: true })}
              />
            </div>
          )}
          {canEdit && (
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
                  void act(async () => (await excludeLines([line], note), { text: `${line.date} ${yen(line.amountYen)} の行を対象外にしました。「対象外」から未処理に戻せます。`, next: true }));
                }}
              >
                <label>
                  対象外にするときのメモ（任意）
                  <input type="text" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} data-testid="stmt-exclude-note" />
                </label>
                <button type="submit" className="secondary" disabled={busy} data-testid="stmt-exclude">
                  対象外にする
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
 * or out, every account, and the 科目・相手先・部局 registered. Answers what became of it, in words; never throws.
 */
async function addRule(line: StatementLineView, tx: TxDraft): Promise<string> {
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
      counterparty: tx.counterparty,
      department: tx.department,
      active: true,
    });
    return '次から同じ摘要の行に、この科目を候補に出します（明細のルールに追加しました）。';
  } catch (err) {
    return `明細のルールは追加できませんでした（${failureOf(err).message}）。`;
  }
}
