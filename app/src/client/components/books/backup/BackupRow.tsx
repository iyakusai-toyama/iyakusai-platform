import { useId, type MouseEvent } from 'react';
import { yen } from '../../../../shared/books';
import { BACKUP_COLUMNS, BACKUP_LIMITS, BACKUP_STATE_LABELS, type BackupPlan, type BackupRowState, type BackupRowView, type BackupTxView, type BackupWritten } from '../../../../shared/books-backup';
import { fmtDate } from '../../../api';
import { choose, CHOICE_LABELS, type Draft, type Missing } from './choices';

// One row of 「記帳」 on 控えの取り込み (2026-12-26): as it was written, what it comes to, and what to do with it.

const TONE: Record<BackupRowState, string> = { ready: 'paid', similar: 'partial', screen: 'partial', other: 'partial', fix: 'short', changed: 'short', voided: 'partial', taken: '', skipped: '' };
const slash = (day: string) => (/^\d{4}-\d{2}-\d{2}$/.test(day) ? day.replaceAll('-', '/') : day);
const wordsOf = (w: BackupWritten, key: keyof BackupWritten) => (key === 'amount' && typeof w.amount === 'number' ? yen(w.amount) : key === 'date' || key === 'accrualDate' ? slash(w[key]) : String(w[key]));

/** What was written then and is written otherwise now. */
function Before({ before, now }: { before: BackupWritten; now: BackupWritten }) {
  return (
    <ul className="backup-diff" aria-label="取り込んだときとの違い">
      {BACKUP_COLUMNS.filter(([key]) => before[key] !== now[key]).map(([key, label]) => (
        <li key={key}>
          {label}：{wordsOf(before, key) || '（空）'} → {wordsOf(now, key) || '（空）'}
        </li>
      ))}
    </ul>
  );
}

function TxWords({ tx }: { tx: BackupTxView }) {
  return (
    <span>
      <strong>{tx.number}</strong> {slash(tx.date)} {yen(tx.amountYen)} {tx.title}
      <span className="hint">{[tx.memo, tx.counterparty, tx.sourceLabel].filter(Boolean).join(' ／ ')}</span>
    </span>
  );
}

export function BackupRow({
  row,
  plan,
  draft,
  missing,
  disabled,
  onDraft,
  onGo,
  onTx,
}: {
  row: BackupRowView;
  plan: BackupPlan;
  draft: Draft;
  missing: Missing | null;
  disabled: boolean;
  onDraft: (d: Draft) => void;
  /** Opens another screen of 会計; null when this person does not have it. */
  onGo: ((section: string) => ((e: MouseEvent<HTMLAnchorElement>) => void) | null) | null;
  onTx: (id: string) => (e: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const id = useId();
  const w = row.written;
  const name = row.number || `${row.sheetRow} 行目`;
  const error = (field: Missing['field']) => (missing?.field === field ? { 'aria-invalid': true as const, 'aria-describedby': `${id}-error` } : {});
  const go = row.go && onGo ? onGo(row.go.section) : null;
  return (
    <li className="backup-row" data-state={row.state} data-testid={`backup-row-${row.number || row.sheetRow}`}>
      <div className="backup-row-head">
        <strong>{name}</strong>
        <span className={`pay-badge ${TONE[row.state]}`}>{BACKUP_STATE_LABELS[row.state]}</span>
        {w.date && <span>{slash(w.date)}</span>}
        {w.way && <span>{w.way}</span>}
        {w.amount !== '' && <span className="pay-amount">{wordsOf(w, 'amount')}</span>}
        {(w.account || w.category) && <span>{w.way === '振替' ? `${w.account || '？'} → ${w.category || '？'}` : [w.account, w.category].filter(Boolean).join('・')}</span>}
      </div>
      <p className="backup-row-words">
        {[w.memo, w.counterparty, w.settles && `番号 ${w.settles}`, w.accrualDate && `発生日 ${slash(w.accrualDate)}`, w.receipt && `証憑 ${w.receipt}`, w.writer && `書いた人 ${w.writer}`].filter(Boolean).join(' ／ ') || '（ほかの欄は空です）'}
      </p>
      {row.message && <p className="backup-row-why">{row.message}</p>}
      {row.similar.length > 0 && draft.choice !== 'same' && (
        <ul className="backup-similar" aria-label="帳簿にある似た取引">
          {row.similar.map((t) => (
            <li key={t.id}>
              <TxWords tx={t} />
            </li>
          ))}
        </ul>
      )}
      {row.done?.before && <Before before={row.done.before} now={w} />}
      {row.what && row.state !== 'skipped' && <p className="hint">{row.state === 'ready' ? row.what : `取り込むと：${row.what}`}</p>}
      {row.notes.map((n) => (
        <p key={n} className="hint">
          {n}
        </p>
      ))}
      {row.done && (
        <p className="hint">
          {row.done.result === 'skipped' ? `取り込まない理由：${row.done.reason}` : row.done.result === 'same' ? '帳簿の取引と結び付けました：' : '帳簿に取り込みました：'}
          {row.done.tx && (
            <a href="#/books/ledger" onClick={onTx(row.done.tx.id)}>
              {row.done.tx.number}
            </a>
          )}
          （{fmtDate(row.done.at)}・{row.done.byName}）
        </p>
      )}
      {row.go && go && (
        <p className="backup-row-go">
          <a href={`#/books/${row.go.section}`} onClick={go}>
            {row.go.label}を開く ›
          </a>
        </p>
      )}
      {row.choices.length > 0 && (
        <div className="backup-row-act">
          <label className="books-inline-field">
            <span>{name} の扱い</span>
            <select value={draft.choice} disabled={disabled} onChange={(e) => onDraft(choose(draft, row, e.target.value as Draft['choice']))} data-testid={`backup-choice-${row.number}`}>
              <option value="">あとで決める</option>
              {row.choices.map((c) => (
                <option key={c} value={c}>
                  {CHOICE_LABELS[c]}
                </option>
              ))}
            </select>
          </label>
          {draft.choice === 'import' && row.witness !== 'none' && (
            <label className="books-inline-field">
              <span>立ち会った人{row.witness === 'required' ? '（必須）' : '（任意）'}</span>
              <select value={draft.witnessId} disabled={disabled} onChange={(e) => onDraft({ ...draft, witnessId: e.target.value })} data-testid={`backup-witness-${row.number}`} data-field="witnessId" {...error('witnessId')}>
                <option value="">{row.witness === 'required' ? '選択してください' : 'なし'}</option>
                {plan.people.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft.choice === 'same' && (
            <fieldset className="backup-same" disabled={disabled}>
              <legend>結び付ける帳簿の取引</legend>
              {row.similar.map((t) => (
                <label key={t.id} className="backup-same-tx">
                  <input type="radio" name={`${id}-tx`} checked={draft.tx === t.number} onChange={() => onDraft({ ...draft, tx: t.number })} />
                  <TxWords tx={t} />
                </label>
              ))}
              <label className="books-inline-field">
                <span>{row.similar.length > 0 ? 'ほかの取引の伝票番号' : '伝票番号'}</span>
                <input
                  type="text"
                  value={row.similar.some((t) => t.number === draft.tx) ? '' : draft.tx}
                  maxLength={40}
                  autoComplete="off"
                  aria-label={`${name} と結び付ける取引の伝票番号（例 T-2026-000123）`}
                  placeholder="例 T-2026-000123"
                  onChange={(e) => onDraft({ ...draft, tx: e.target.value })}
                  data-testid={`backup-tx-${row.number}`}
                  data-field="tx"
                  {...error('tx')}
                />
              </label>
            </fieldset>
          )}
          {draft.choice === 'skip' && (
            <label className="books-inline-field backup-reason">
              <span>取り込まない理由（必須）</span>
              <input type="text" value={draft.reason} maxLength={BACKUP_LIMITS.reason} disabled={disabled} onChange={(e) => onDraft({ ...draft, reason: e.target.value })} data-testid={`backup-reason-${row.number}`} data-field="reason" {...error('reason')} />
            </label>
          )}
          {missing && (
            <p id={`${id}-error`} className="field-error" role="alert">
              {missing.message}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
