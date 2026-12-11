import { useCallback, useState, type FormEvent } from 'react';
import {
  REFUND_ACCOUNT_TYPE_LABELS,
  REFUND_ACCOUNT_TYPES,
  REFUND_LIMITS,
  REFUND_METHOD_LABELS,
  zenginName,
  type RefundAccountResponse,
  type RefundAccountType,
  type RefundMethod,
  type RefundSummary,
} from '../../../../shared/books-claims';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf } from '../common';
import './claims-refund.css';

// 返金先 (2026-12-03, 担当 A): where a member's claims are paid back — by transfer to one account, or in cash from the
// safe. One per member, kept in the app encrypted (the chair's decisions), seen by the member and by 会計の確定 only.
// The fields are those of the bank's bulk transfer file (codes, kind, number, the holder as a transfer writes it).
// Shown only while the part is switched on (会計 → 設定 → 機能の切り替え).

export type Account = NonNullable<RefundAccountResponse['account']>;

/** What the member types: the way of taking the money and the account's fields, as the PUT takes them. */
export interface RefundDraft {
  method: RefundMethod;
  bankCode: string;
  bankName: string;
  branchCode: string;
  branchName: string;
  accountType: RefundAccountType;
  accountNumber: string;
  holder: string;
}

/** The fields filled with a saved account (empty for none: transfer, 普通). */
export function draftOf(start: Account | null): RefundDraft {
  return {
    method: start?.method ?? 'transfer',
    bankCode: start?.bankCode ?? '',
    bankName: start?.bankName ?? '',
    branchCode: start?.branchCode ?? '',
    branchName: start?.branchName ?? '',
    accountType: start?.accountType ?? 1,
    accountNumber: start?.accountNumber ?? '',
    holder: start?.holder ?? '',
  };
}

export const sameDraft = (a: RefundDraft, b: RefundDraft) => (Object.keys(a) as (keyof RefundDraft)[]).every((k) => a[k] === b[k]);

export function RefundAccountForm({ onSaved, onCancel }: { onSaved: (account: Account) => void; onCancel: () => void }) {
  const load = useCallback((signal: AbortSignal) => api<RefundAccountResponse>('GET', '/api/books/refund-account', undefined, signal), []);
  const loader = useLoader(load);
  if (!loader.data) return <LoadStatus loader={loader} what="返金先" />;
  if (!loader.data.available) {
    return (
      <div className="books-pane" data-testid="refund-unavailable">
        <h2>返金先</h2>
        <p className="status warning" role="note">
          返金先を登録できません。システム課に連絡してください。
        </p>
        <div className="actions">
          <button type="button" className="secondary" onClick={onCancel}>
            戻る
          </button>
        </div>
      </div>
    );
  }
  return <Form start={loader.data.account} version={loader.data.version} unreadable={loader.data.unreadable} onSaved={onSaved} onCancel={onCancel} />;
}

function Form({ start, version, unreadable, onSaved, onCancel }: { start: Account | null; version: number; unreadable: boolean; onSaved: (account: Account) => void; onCancel: () => void }) {
  const [draft, setDraft] = useState<RefundDraft>(() => draftOf(start));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RefundError>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api<RefundAccountResponse>('PUT', '/api/books/refund-account', { expectedVersion: version, account: draft });
      if (res.account) onSaved(res.account);
    } catch (err) {
      setError(refundFailure(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate data-testid="refund-form">
      <h2>返金先</h2>
      <p className="hint">口座は、ご本人と「会計の確定」の権限がある人だけが閲覧できます。</p>
      {unreadable && (
        <p className="status warning" role="note" data-testid="refund-unreadable">
          前に登録した口座を読み込めませんでした。もう一度入力してください。
        </p>
      )}
      <RefundFields draft={draft} onDraft={setDraft} error={error} />
      {error && error.field === null && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="refund-submit">
          {busy ? '保存中…' : '保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}

export type RefundError = { message: string; field: string | null } | null;

/** A refused save in words: a conflict says the account was changed elsewhere. */
export function refundFailure(err: unknown): NonNullable<RefundError> {
  const f = failureOf(err);
  return { message: f.conflict ? `${f.message}（別の画面で変更されています。開き直してください）` : f.message, field: f.field };
}

/**
 * The fields of a refund account (受け取り方 and, for a transfer, the account), without a form of their own: the 返金先
 * screen puts them in its form, and the claim form (ClaimRefund.tsx, 2026-12-12) puts them in its own. The test ids
 * are the same in both.
 */
export function RefundFields({ draft, onDraft, error, disabled = false }: { draft: RefundDraft; onDraft: (next: RefundDraft) => void; error: RefundError; disabled?: boolean }) {
  const set = <K extends keyof RefundDraft>(key: K, value: RefundDraft[K]) => onDraft({ ...draft, [key]: value });
  const shown = zenginName(draft.holder);
  const fieldError = (field: string) =>
    error?.field === field ? (
      <p className="field-error" role="alert">
        {error.message}
      </p>
    ) : null;
  const text = (label: string, field: 'bankCode' | 'bankName' | 'branchCode' | 'branchName' | 'accountNumber' | 'holder', props: { inputMode?: 'numeric'; maxLength?: number; hint?: string; testId?: string } = {}) => (
    <>
      <label>
        {label}
        <input
          type="text"
          value={draft[field]}
          onChange={(e) => set(field, e.target.value)}
          inputMode={props.inputMode}
          maxLength={props.maxLength}
          autoComplete="off"
          disabled={disabled}
          aria-invalid={error?.field === field}
          data-testid={props.testId}
        />
        {props.hint && <span className="hint">{props.hint}</span>}
      </label>
      {fieldError(field)}
    </>
  );

  return (
    <>
      <fieldset className="books-forms">
        <legend>受け取り方</legend>
        {(['transfer', 'cash'] as const).map((m) => (
          <label key={m} className="books-form-choice">
            <input type="radio" name="refund-method" value={m} checked={draft.method === m} disabled={disabled} onChange={() => set('method', m)} data-testid={`refund-method-${m}`} />
            <span>
              <strong>{REFUND_METHOD_LABELS[m]}</strong>
              <span className="hint">{m === 'transfer' ? '下の口座に振り込んでもらう' : '金庫の現金で受け取る'}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {fieldError('method')}
      {draft.method === 'transfer' && (
        <>
          <p className="hint">
            金融機関コード（4 桁）と支店コード（3 桁）は、通帳や銀行のアプリで確認できます。ゆうちょ銀行は「振込用」の店番と口座番号を使い、金融機関コードは 9900 です。
          </p>
          <div className="books-refund-pair">
            {text('金融機関コード', 'bankCode', { inputMode: 'numeric', maxLength: 4, testId: 'refund-bank-code' })}
            {text('金融機関名', 'bankName', { maxLength: REFUND_LIMITS.bankName, testId: 'refund-bank-name' })}
          </div>
          <div className="books-refund-pair">
            {text('支店コード', 'branchCode', { inputMode: 'numeric', maxLength: 3, testId: 'refund-branch-code' })}
            {text('支店名', 'branchName', { maxLength: REFUND_LIMITS.branchName, testId: 'refund-branch-name' })}
          </div>
          <label>
            預金の種類
            <select value={draft.accountType} disabled={disabled} onChange={(e) => set('accountType', Number(e.target.value) as RefundAccountType)} aria-invalid={error?.field === 'accountType'}>
              {REFUND_ACCOUNT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {REFUND_ACCOUNT_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          {fieldError('accountType')}
          {text('口座番号', 'accountNumber', { inputMode: 'numeric', maxLength: 8, testId: 'refund-number' })}
          {text('口座の名義（カナ）', 'holder', {
            maxLength: 60,
            hint: shown ? `振込では「${shown}」と書きます。` : '通帳やキャッシュカードの名義をカナで（例: イヤク タロウ）。',
            testId: 'refund-holder',
          })}
        </>
      )}
    </>
  );
}

/** A claim's refund account in words: the line for those who may see it, otherwise only whether there is one. */
export function refundText(summary: RefundSummary | null | undefined): string {
  if (!summary || !summary.method) return '未登録（申請した人が「返金先」で登録します）';
  if (summary.method === 'cash') return '現金で受け取る';
  if (summary.unreadable) return '振込（口座の再登録が必要）';
  if (!summary.registered) return '振込（口座が未登録）';
  return summary.line ? `振込：${summary.line}` : '振込（口座は登録済み）';
}

/** The member's own account in one line (the claim form): 現金, or the transfer's bank, branch, kind and number. */
export function ownRefundText(account: Account): string {
  return account.method === 'cash' ? '現金' : `振込（${account.bankName || account.bankCode} ${account.branchName || account.branchCode} ${REFUND_ACCOUNT_TYPE_LABELS[account.accountType]} ${account.accountNumber}）`;
}
