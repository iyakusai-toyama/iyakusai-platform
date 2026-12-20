import { useCallback, useEffect, useImperativeHandle, useRef, useState, type RefObject } from 'react';
import type { RefundAccountResponse, RefundSetBy } from '../../../../shared/books-claims';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import { codesMissing, draftOf, ownRefundText, RefundFields, refundFailure, sameDraft, setByText, type Account, type RefundDraft, type RefundError } from './RefundAccount';

// 返金先 in the claim form (2026-12-12, 見直し R6): a member without one registers it here, in the form, instead of
// being sent to the 返金先 screen (which dropped what they had typed in the claim). The account is still one per
// member, saved with the same PUT /api/books/refund-account (encrypted on the server, the same permissions): the one
// registered before is the default, shown in one line with [変更]. The claim form calls `stepRef` before it sends the
// claim: an account typed or changed here is saved first, and a refused save stops the claim with the reason by its
// field (nothing is sent). A member may still send a claim without one (the accounting sees 未登録), as before.
// Shown only while 返金先と総合振込 (claims-refund) is switched on, like the rest of that part. Without the server's key
// (or the account not read) the form says so in one line, and the claim is sent as before.
// 2026-12-20 (記帳テスト K2・U4): an account 会計課 saved for the member says so ("違っていたら直してください"), one
// without its codes says it is not in the bank's file yet, and closing the fields (今は登録しない) tells the form, which
// takes away its line about a refused 返金先.

/** Saves what was typed in the claim form's 返金先 (nothing when untouched): false when the save was refused. */
export type RefundStep = RefObject<(() => Promise<boolean>) | null>;

export function ClaimRefund({ stepRef, ask, disabled, onClose }: { stepRef: RefundStep; ask: number; disabled: boolean; onClose?: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<RefundAccountResponse>('GET', '/api/books/refund-account', undefined, signal), []);
  const loader = useLoader(load);
  const data = loader.data;
  // [返金先] at the top while there are no fields to open (not read, no key): the line that says why comes into view.
  const wrap = useRef<HTMLDivElement>(null);
  const handledAsk = useRef(ask);
  useEffect(() => {
    if (ask === handledAsk.current) return;
    handledAsk.current = ask;
    if (!data?.available) wrap.current?.scrollIntoView?.({ block: 'center' });
  }, [ask, data]);
  let body = null;
  if (!data) {
    // Not read (yet): the claim is sent without touching the account.
    if (loader.error) body = <LoadStatus loader={loader} what="返金先" compact />;
  } else if (!data.available) {
    body = (
      <fieldset className="claim-refund" data-testid="claim-refund-box">
        <legend>返金先</legend>
        <p className="status warning" data-testid="claim-own-refund">
          今は返金先を登録できません。システム課に連絡してください（申請はできます）。
        </p>
      </fieldset>
    );
  } else {
    body = <Editor start={data.account} version={data.version} unreadable={data.unreadable} setBy={data.setBy ?? null} stepRef={stepRef} ask={ask} disabled={disabled} onClose={onClose} />;
  }
  return body && <div ref={wrap}>{body}</div>;
}

function Editor({
  start,
  version,
  unreadable,
  setBy,
  stepRef,
  ask,
  disabled,
  onClose,
}: {
  start: Account | null;
  version: number;
  unreadable: boolean;
  setBy: RefundSetBy | null;
  stepRef: RefundStep;
  ask: number;
  disabled: boolean;
  onClose?: () => void;
}) {
  // The account as saved (after a save here, the one just saved) and the version to send with the next save.
  const [saved, setSaved] = useState<{ account: Account | null; version: number; unreadable: boolean; setBy: RefundSetBy | null }>({ account: start, version, unreadable, setBy });
  // Open: the fields are shown. A member without an account sees them at once; one with an account, after [変更].
  const [open, setOpen] = useState(start === null);
  const [draft, setDraft] = useState<RefundDraft>(() => draftOf(start));
  const [error, setError] = useState<RefundError>(null);
  const [justSaved, setJustSaved] = useState(false);
  // Counts the refused saves: each brings the field refused (or the reason) into view, with the keyboard on it.
  const [refusals, setRefusals] = useState(0);
  const box = useRef<HTMLFieldSetElement>(null);
  const dirty = open && !sameDraft(draft, draftOf(saved.account));

  useImperativeHandle(stepRef, () => async () => {
    if (!dirty) return true;
    setError(null);
    try {
      const res = await api<RefundAccountResponse>('PUT', '/api/books/refund-account', { expectedVersion: saved.version, account: draft });
      if (res.account) {
        setSaved({ account: res.account, version: res.version, unreadable: false, setBy: res.setBy ?? null });
        setDraft(draftOf(res.account));
        setOpen(false);
        setJustSaved(true);
      }
      return true;
    } catch (err) {
      if (failureOf(err).conflict) {
        // Changed on another screen since this form read it: the latest is read, what was typed stays, and the next
        // 申請する saves it over the latest.
        try {
          const fresh = await api<RefundAccountResponse>('GET', '/api/books/refund-account');
          setSaved({ account: fresh.account, version: fresh.version, unreadable: fresh.unreadable, setBy: fresh.setBy ?? null });
        } catch {
          // The words below still say what to do; the next save is refused again until the account is read.
        }
        setError({ message: '返金先がほかの画面で変更されていました。最新の返金先を読み込みました。入力した内容で保存するなら、もう一度［申請する］を押してください。', field: null });
      } else {
        setError(refundFailure(err));
      }
      setRefusals((n) => n + 1);
      return false;
    }
  });
  const shownRefusal = useRef(0);
  useEffect(() => {
    if (disabled || refusals === shownRefusal.current) return;
    shownRefusal.current = refusals;
    const field = box.current?.querySelector<HTMLInputElement | HTMLSelectElement>('[aria-invalid="true"]');
    const reason = field ?? box.current?.querySelector<HTMLElement>('.status.error');
    reason?.scrollIntoView?.({ block: 'center' });
    field?.focus({ preventScroll: true });
  }, [refusals, disabled]);

  // The 返金先 button at the top of the screen, pressed while this form is open: the fields open here (the form and
  // what was typed in it stay), brought into view with the keyboard on the way of taking the money.
  const [firstAsk] = useState(ask);
  const [seenAsk, setSeenAsk] = useState(ask);
  if (ask !== seenAsk) {
    setSeenAsk(ask);
    setOpen(true);
  }
  useEffect(() => {
    if (seenAsk === firstAsk) return;
    const frame = requestAnimationFrame(() => {
      box.current?.scrollIntoView?.({ block: 'start' });
      box.current?.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [seenAsk, firstAsk]);

  const close = () => {
    setDraft(draftOf(saved.account));
    setError(null);
    setOpen(false);
    onClose?.();
  };

  if (!open) {
    return (
      <fieldset className="claim-refund" ref={box} data-testid="claim-refund-box">
        <legend>返金先</legend>
        {saved.account ? (
          <>
            <p className="hint" data-testid="claim-own-refund">
              返金の受け取り方：{ownRefundText(saved.account)}。{justSaved ? '保存しました。次の申請からもこの返金先を使います。' : '前に登録した返金先を使います。'}
            </p>
            {saved.setBy && (
              <p className="status warning" role="note" data-testid="refund-set-by">
                {setByText(saved.setBy)}違っていたら［返金先を変更］で直してください。
              </p>
            )}
            {codesMissing(saved.account) && (
              <p className="status warning" role="note" data-testid="refund-codes-missing">
                金融機関コードか支店コードが入っていません。分かったら［返金先を変更］で入力してください（入力するまで、振込のファイルに入りません）。
              </p>
            )}
          </>
        ) : (
          <p className="status warning" data-testid="claim-own-refund">
            返金先がまだ登録されていません。登録しないまま申請することもできますが、返金を受け取るには登録が必要です。
          </p>
        )}
        <div className="actions">
          <button type="button" className="secondary" disabled={disabled} onClick={() => setOpen(true)} data-testid="claim-refund-open">
            {saved.account ? '返金先を変更' : '返金先を登録'}
          </button>
        </div>
      </fieldset>
    );
  }

  return (
    <fieldset className="claim-refund claim-refund-open" ref={box} data-testid="claim-refund-box">
      <legend>返金先</legend>
      {saved.unreadable && (
        <p className="status warning" role="note" data-testid="refund-unreadable">
          前に登録した口座を読み込めませんでした。もう一度入力してください。
        </p>
      )}
      <p className="hint">
        {saved.account
          ? '変更した返金先は、申請と一緒に保存します（次の申請からもこの返金先を使います）。'
          : 'ここで登録すると、申請と一緒に保存します。次の申請からはこの返金先が入ります。口座を閲覧できるのは、ご本人と会計課だけです。'}
      </p>
      <RefundFields draft={draft} onDraft={setDraft} error={error} disabled={disabled} />
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="button" className="secondary" disabled={disabled} onClick={close} data-testid="claim-refund-close">
          {saved.account ? '返金先の変更をキャンセル' : '今は登録しない'}
        </button>
      </div>
    </fieldset>
  );
}
