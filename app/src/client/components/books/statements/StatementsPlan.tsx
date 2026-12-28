import { useEffect, useRef } from 'react';
import { yen } from '../../../../shared/payments';
import type { StatementImportResponse, StatementPlanLine } from '../../../../shared/books-statements';

// The preview of 明細を取り込む (from a CSV or from the bank) and its 取り込む: the new lines and those that cannot be read
// in the open, the ones the account has already folded, with the lines whose 摘要 only is written another way said apart.
// 取り込む is under the counts, above the lines, and the heading says that nothing is imported yet (2026-12-28, 練習場:
// under the lines it was below the end of the window, and the preview was made three times and never imported).

const ACTION_LABEL: Record<StatementPlanLine['action'], string> = { new: '新しい行', duplicate: '取り込み済み', unreadable: '読めない行' };

export function StatementsPlan({
  plan,
  unit,
  busy,
  onCommit,
  onBack,
  backLabel,
}: {
  plan: StatementImportResponse;
  /** How a row is counted: 行目 of a file, 件目 of the bank's answer. */
  unit: '行目' | '件目';
  busy: boolean;
  onCommit: () => void;
  onBack: () => void;
  backLabel: string;
}) {
  const c = plan.counts;
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    actions.current?.scrollIntoView?.({ block: 'nearest' });
  }, []);
  const listed = plan.rows.filter((r) => r.action !== 'duplicate');
  const folded = plan.rows.filter((r) => r.action === 'duplicate');
  return (
    <section className="pay-section" aria-labelledby="stmt-plan-title" data-testid="stmt-plan">
      <h3 id="stmt-plan-title">プレビュー（まだ取り込んでいません）</h3>
      <p className="status info" role="status" data-testid="stmt-plan-counts">
        新しい行 {c.new} 件（入金 {c.newIn}・出金 {c.newOut}）· 取り込み済み {c.duplicate} 件 · 読めない行 {c.unreadable} 件
      </p>
      {c.booked > 0 && <p className="hint">新しい行のうち {c.booked} 件は、入金確認の「入金から記帳」でもう帳簿に入っています。登録済みとして入ります。</p>}
      {c.sameAs > 0 && (
        <p className="hint" data-testid="stmt-plan-same">
          取り込み済みのうち {c.sameAs} 件は、日付・金額・残高が同じで、摘要だけが違います（CSV と銀行の API では、摘要の書き方が違うことがあります）。同じ明細として、取り込みません。
        </p>
      )}
      {c.otherAccount > 0 && (
        <p className="status error" role="alert" data-testid="stmt-plan-other">
          新しい行のうち {c.otherAccount} 件は、ほかの口座の明細にも同じ行があります。取り込む口座を間違えていないか確かめてください。
        </p>
      )}
      <div className="actions" ref={actions}>
        <button type="button" disabled={busy || c.new === 0} onClick={onCommit} data-testid="stmt-import-commit">
          {busy ? '取り込み中…' : `新しい行 ${c.new} 件を取り込む`}
        </button>
        <button type="button" className="secondary" disabled={busy} onClick={onBack}>
          {backLabel}
        </button>
      </div>
      {c.new === 0 && <p className="hint">{plan.rows.length === 0 ? 'この期間の明細はありません。' : '新しい行がないため、取り込むものがありません。'}</p>}
      {listed.length > 0 && (
        <ul className="pay-plan" aria-label="新しい行と読めない行">
          {listed.map((r) => (
            <li key={r.line}>
              <span className="pay-plan-head">
                <span>
                  {r.line} {unit}
                </span>
                <span className={`pay-badge ${r.action === 'unreadable' ? 'short' : ''}`}>{ACTION_LABEL[r.action]}</span>
                {r.date && <span>{r.date}</span>}
                {r.amountYen !== null && <span className="pay-amount">{`${r.direction === 'out' ? '出金' : '入金'} ${yen(r.amountYen)}`}</span>}
                {r.booked && <span className="pay-badge paid">帳簿に記帳済み</span>}
                {r.otherAccount && <span className="pay-badge partial">{`${r.otherAccount}にもある`}</span>}
              </span>
              {r.description && <span className="pay-desc">{r.description}</span>}
              {r.reason && <span className="hint">{r.reason}</span>}
            </li>
          ))}
        </ul>
      )}
      {folded.length > 0 && (
        <details>
          <summary>取り込み済みの行（{folded.length} 件）</summary>
          <ul className="pay-plan">
            {folded.map((r) => (
              <li key={r.line}>
                <span className="pay-plan-head">
                  <span>
                    {r.line} {unit}
                  </span>
                  {r.date && <span>{r.date}</span>}
                  {r.amountYen !== null && <span className="pay-amount">{yen(r.amountYen)}</span>}
                </span>
                {r.description && <span className="pay-desc">{r.description}</span>}
                {r.sameAs !== null && <span className="hint">{r.reason}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
