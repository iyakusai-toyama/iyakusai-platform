import { useId, useState, type RefObject } from 'react';
import { findingRows, type RowsFinding } from '../../../shared/mergeChecks';
import { n } from './count';
import { emptyReason, leftReason, sentOf, type MergedRow } from './mergeRows';

// The parts of a 差し込み送信 that the mail and the official LINE forms share (2026-12-31): the columns to press while
// writing, and the messages as each row gets them, looked through one by one before they are sent.

/** The columns of the table: pressing one writes {…} where the cursor last was. */
export function MergeColumns({ columns, where, onInsert, disabled }: { columns: string[]; where: string; onInsert: (name: string) => void; disabled: boolean }) {
  const id = useId();
  return (
    <div className="merge-columns" role="group" aria-labelledby={id} data-testid="merge-columns">
      <p className="field-hint" id={id}>
        差し込む列（押すと、{where}のカーソルの位置に入ります）
      </p>
      <div className="filter-chips">
        {columns.map((c) => (
          // The field keeps the cursor while a column is pressed with the mouse.
          <button key={c} type="button" className="filter-chip" onMouseDown={(e) => e.preventDefault()} onClick={() => onInsert(c)} disabled={disabled} data-testid="merge-column">
            {`{${c}}`}
          </button>
        ))}
      </div>
    </div>
  );
}

const SHOWN = 200;

/** The message shown is often out of sight above what asked for it: it comes into view, and the keyboard goes to it. */
export function showMessage(message: RefObject<HTMLElement | null>): void {
  requestAnimationFrame(() => {
    message.current?.focus({ preventScroll: true });
    message.current?.scrollIntoView({ block: 'start' });
  });
}

export function MergePreview({ rows, onSend, at, onAt, message, unit, busy }: { rows: MergedRow[]; onSend: (key: string, send: boolean) => void; at: number; onAt: (index: number) => void; /** Where the row shown is (showMessage). */ message: RefObject<HTMLElement | null>; unit: '通' | '人'; busy: boolean }) {
  const sent = sentOf(rows);
  const left = rows.length - sent;
  // The rows left out are listed first: those of when the list was opened, so that no row moves when it is ticked.
  const [first] = useState(() => new Set(rows.filter((r) => !r.send).map((r) => r.key)));
  // The list starts open when a row was left out, so the reason is seen without looking for it.
  const [listOpen, setListOpen] = useState(() => left > 0);
  const [shown, setShown] = useState(SHOWN);
  const index = Math.min(at, rows.length - 1);
  const row = rows[index];
  const listed = rows.map((r, i) => ({ r, i })).sort((a, b) => Number(first.has(b.r.key)) - Number(first.has(a.r.key)) || a.i - b.i);
  if (!row) return null;
  const note = (r: MergedRow) => (r.send ? (r.empty.length > 0 ? `${emptyReason(r.empty)}（空欄のまま送信します）` : null) : leftReason(r));
  return (
    <section className="merge-preview" aria-label="行ごとのプレビュー" data-testid="merge-preview">
      <p className={`status ${left > 0 ? 'warning' : 'info'}`} role="status" data-testid="merge-count">
        <span>
          {left === 0 ? (
            <strong>{n(rows.length)} 行すべて</strong>
          ) : (
            <>
              {n(rows.length)} 行のうち <strong>{n(sent)} 行</strong>
            </>
          )}
          に、1 {unit === '人' ? '人' : '通'}ずつ送信します。
          {left > 0 && `送信しない行が ${n(left)} 行あります。理由は下の一覧に出ています。`}
        </span>
      </p>
      <div className="merge-pager">
        {/* Not disabled at the ends: the keyboard would lose its place. */}
        <button type="button" className="secondary" onClick={() => index > 0 && onAt(index - 1)} aria-disabled={index === 0} data-testid="merge-prev">
          前の行
        </button>
        <span role="status" data-testid="merge-at">
          {n(index + 1)} / {n(rows.length)}
        </span>
        <button type="button" className="secondary" onClick={() => index < rows.length - 1 && onAt(index + 1)} aria-disabled={index >= rows.length - 1} data-testid="merge-next">
          次の行
        </button>
      </div>
      <article ref={message} tabIndex={-1} className={`merge-message ${row.send ? '' : 'is-left'}`} aria-label={`${n(row.line)} 行目「${row.title}」`} data-testid="merge-message">
        <label className="confirm-check">
          <input type="checkbox" checked={row.send} onChange={(e) => onSend(row.key, e.target.checked)} disabled={busy || row.problem !== null} data-testid="merge-send" />
          {n(row.line)} 行目「{row.title}」に送信する
        </label>
        {note(row) && <p className="field-hint caution">{note(row)}</p>}
        <dl>
          <dt>宛先</dt>
          <dd data-testid="merge-to">{row.to}</dd>
          {row.subject && (
            <>
              <dt>件名</dt>
              <dd data-testid="merge-subject">{row.subject}</dd>
            </>
          )}
        </dl>
        <pre className="mail-text compose-preview-body" data-testid="merge-body">
          {row.body || '（本文なし）'}
        </pre>
      </article>
      <details className="line-to-list" open={listOpen} onToggle={(e) => setListOpen((e.currentTarget as HTMLDetailsElement).open)} data-testid="merge-list">
        <summary>行の一覧（{n(rows.length)} 行）</summary>
        <ul className="broadcast-list merge-rows" aria-label="行の一覧">
          {listed.slice(0, shown).map(({ r, i }) => (
            <li key={r.key}>
              <label>
                <input type="checkbox" checked={r.send} onChange={(e) => onSend(r.key, e.target.checked)} disabled={busy || r.problem !== null} data-testid="merge-row" />
                {r.title}
                <span className={`hint ${note(r) ? 'caution' : ''}`}>
                  {' '}
                  {n(r.line)} 行目{note(r) ? `・${note(r)}` : ''}
                </span>
              </label>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  onAt(i);
                  showMessage(message);
                }}
                aria-label={`${n(r.line)} 行目「${r.title}」の内容を表示`}
                data-testid="merge-row-show"
              >
                表示
              </button>
            </li>
          ))}
          {listed.length > shown && (
            <li>
              <button type="button" className="quiet" onClick={() => setShown((v) => v + SHOWN)}>
                続きを表示（残り {n(listed.length - shown)} 行）
              </button>
            </li>
          )}
        </ul>
      </details>
    </section>
  );
}

/** The checks of all the messages: each once, with the rows it is about and a way to see the first. */
export function MergeChecks({ findings, clean, onShow, testId }: { findings: RowsFinding[]; clean: string; onShow?: (key: string) => void; testId: string }) {
  return (
    <section className="compose-screen" aria-label="送信前のチェック" data-testid={testId}>
      <h5>送信前のチェック</h5>
      {findings.length === 0 ? (
        <p className="status ok">{clean}</p>
      ) : (
        <ul>
          {findings.map((f) => (
            <li key={`${f.level}${f.text}`} className={`screen-${f.level}`}>
              <strong>{f.level === 'warning' ? '注意' : '参考'}</strong> {f.text}
              {findingRows(f)}
              {!f.rows.all && onShow && (
                <button type="button" className="quiet merge-show" onClick={() => onShow(f.rows.first.key)}>
                  この行を表示
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
