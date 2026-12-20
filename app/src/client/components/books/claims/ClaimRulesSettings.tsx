import { useCallback, useState, type FormEvent } from 'react';
import { CLAIM_RULE_LIMITS, type ClaimNoReceiptRule, type ClaimRules } from '../../../../shared/books-claims';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';
import { failureOf, type Failure } from '../common';

// 立替の確認の決まり (2026-12-20, 記帳テスト N7) in 会計設定: the days within which a claim is filed after the day paid
// (30 by default; 0: no such rule) and what the check says of a claim without a receipt. 会計を見る reads them,
// 会計の確定 changes them (a version: 409 for an older screen). They change the words on the claim screens only.

const NO_RECEIPT_LABELS: Record<ClaimNoReceiptRule, { label: string; hint: string }> = {
  unset: { label: '決めていない', hint: '確認の画面に「付けてもらうなら差し戻してください」と出します。' },
  reject: { label: '差し戻す', hint: '確認の画面に「領収書の無い申請は差し戻します」と出します。' },
  allow: { label: '承認してよい', hint: '確認の画面に「領収書が無くても承認できます」と出します。' },
};

export function ClaimRulesSettings({ canEdit }: { canEdit: boolean }) {
  const [refresh, setRefresh] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      return api<{ rules: ClaimRules }>('GET', '/api/books/claims/rules', undefined, signal);
    },
    [refresh],
  );
  const loader = useLoader(load);
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState(false);
  const rules = loader.data?.rules;
  return (
    <section className="books-report" aria-labelledby="claim-rules-head" data-testid="claim-rules">
      <div className="books-report-head">
        <h3 id="claim-rules-head">立替の確認の決まり</h3>
        {canEdit && rules && !editing && (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setSaved(false);
              setEditing(true);
            }}
            data-testid="claim-rules-edit"
          >
            編集
          </button>
        )}
      </div>
      <p className="hint">立替精算の申請と確認の画面に出す、委員会の決まりです。決まりに合わない申請も、自動では差し戻しません。</p>
      <LoadStatus loader={loader} what="立替の確認の決まり" />
      {rules &&
        (editing ? (
          <RulesForm
            rules={rules}
            onCancel={() => setEditing(false)}
            onSaved={() => {
              setEditing(false);
              setSaved(true);
              setRefresh((n) => n + 1);
            }}
          />
        ) : (
          <>
            {saved && (
              <p className="status ok" role="status">
                立替の確認の決まりを保存しました。
              </p>
            )}
            <dl className="pay-facts">
              <dt>申請の期限</dt>
              <dd data-testid="claim-rules-days">{rules.deadlineDays > 0 ? `払った日から ${rules.deadlineDays} 日以内` : '決まりなし'}</dd>
              <dt>領収書の無い申請</dt>
              <dd data-testid="claim-rules-receipt">{NO_RECEIPT_LABELS[rules.noReceipt].label}</dd>
            </dl>
          </>
        ))}
    </section>
  );
}

function RulesForm({ rules, onCancel, onSaved }: { rules: ClaimRules; onCancel: () => void; onSaved: () => void }) {
  const [days, setDays] = useState(String(rules.deadlineDays));
  const [noReceipt, setNoReceipt] = useState<ClaimNoReceiptRule>(rules.noReceipt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Failure | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const text = days.normalize('NFKC').trim();
    const n = /^\d+$/.test(text) ? Number(text) : NaN;
    if (!Number.isInteger(n) || n > CLAIM_RULE_LIMITS.deadlineDaysMax) {
      setError({ message: `日数を 0〜${CLAIM_RULE_LIMITS.deadlineDaysMax} の数字で入力してください（0 は決まりなし）。`, field: 'deadlineDays', conflict: false, status: 0, details: null });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('PUT', '/api/books/claims/rules', { expectedVersion: rules.version, rules: { deadlineDays: n, noReceipt } });
      onSaved();
    } catch (err) {
      setError(failureOf(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="pay-form" onSubmit={(e) => void submit(e)} noValidate data-testid="claim-rules-form">
      <label>
        申請の期限（払った日から何日以内）
        <input type="text" inputMode="numeric" autoComplete="off" value={days} onChange={(e) => setDays(e.target.value)} aria-invalid={error?.field === 'deadlineDays'} data-testid="claim-rules-days-input" />
        <span className="hint">申請の画面に「払った日から ◯ 日以内に申請してください」と出し、過ぎた申請には確認の画面で注意を出します。0 にすると出しません。</span>
      </label>
      {error?.field === 'deadlineDays' && (
        <p className="field-error" role="alert">
          {error.message}
        </p>
      )}
      <fieldset className="books-forms">
        <legend>領収書の無い申請</legend>
        {(Object.keys(NO_RECEIPT_LABELS) as ClaimNoReceiptRule[]).map((k) => (
          <label key={k} className="books-form-choice">
            <input type="radio" name="claim-no-receipt" value={k} checked={noReceipt === k} onChange={() => setNoReceipt(k)} data-testid={`claim-rules-receipt-${k}`} />
            <span>
              <strong>{NO_RECEIPT_LABELS[k].label}</strong>
              <span className="hint">{NO_RECEIPT_LABELS[k].hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {error && error.field !== 'deadlineDays' && (
        <p className="status error" role="alert">
          {error.message}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={busy} data-testid="claim-rules-save">
          {busy ? '保存中…' : '保存する'}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onCancel}>
          キャンセル
        </button>
      </div>
    </form>
  );
}
