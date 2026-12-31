import { useCallback, useState } from 'react';
import { BOOKS_LIMITS, yen } from '../../../../shared/books';
import { FILEBOX_LIMITS, type FileboxCandidates, type FileboxTarget } from '../../../../shared/books-filebox';
import { api } from '../../../api';
import { useLoader } from '../../../useLoader';
import { LoadStatus } from '../../LoadStatus';

// 既存の…に添付: the journals, transactions and open claims a file (or several chosen files, まとめて既存に添付,
// 2026-12-19) may go on — the same amount first, a search, or the nearest days — each with a button to attach.
// Moved here from FileboxSection so the bundle screen uses it too. The first 20, how many there are in all, and the
// ones after them by さらに表示 (2026-12-31: those past the 20th could not be reached, nor told to be there).

/** How many more さらに表示 brings. */
const MORE = 100;

export function Candidates({
  base,
  params = {},
  amountYen,
  adding = 1,
  busy,
  onAttach,
  thing,
}: {
  /** The candidates' address: /api/books/filebox/<id>/candidates, or …/bundle-candidates with `ids`. */
  base: string;
  params?: Record<string, string>;
  /** The amount the candidates of the same amount are of (the file's, or the chosen files' sum). */
  amountYen: number | null;
  /** How many files are to go on the one chosen (one, or the chosen files). */
  adding?: number;
  busy: boolean;
  onAttach: (target: FileboxTarget, number: string) => void;
  thing: string;
}) {
  const [query, setQuery] = useState('');
  const [sent, setSent] = useState('');
  const [limit, setLimit] = useState<number>(FILEBOX_LIMITS.candidates);
  const search = new URLSearchParams({ ...params, ...(sent ? { q: sent } : {}), ...(limit > FILEBOX_LIMITS.candidates ? { limit: String(limit) } : {}) }).toString();
  const url = `${base}${search ? `?${search}` : ''}`;
  const load = useCallback((signal: AbortSignal) => api<FileboxCandidates>('GET', url, undefined, signal), [url]);
  const found = useLoader(load);
  const basis = found.data?.basis;
  const many = adding > 1;
  const left = found.data ? found.data.total - found.data.candidates.length : 0;
  return (
    <div className="filebox-candidates">
      <form
        className="filebox-search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          setSent(query.trim());
          setLimit(FILEBOX_LIMITS.candidates);
        }}
      >
        <label>
          {thing}を検索
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="" data-testid="filebox-candidate-query" />
        </label>
        <button type="submit" className="secondary">
          検索
        </button>
      </form>
      <p className="hint">
        {basis === 'amount'
          ? `${many ? '合計と' : ''}同じ金額（${yen(amountYen ?? 0)}）の${thing}を、日付の近い順に出しています。`
          : basis === 'query'
            ? `「${sent}」を含む${thing}です。番号・取引先・摘要・科目・金額で検索します。`
            : `${many ? '選んだ証憑のいちばん遅い日付' : 'この証憑の日付'}に近い${thing}です。番号・取引先・摘要・金額で検索できます。`}
      </p>
      {!found.data ? (
        <LoadStatus loader={found} what={thing} />
      ) : found.data.candidates.length === 0 ? (
        <p className="hint">見つかりませんでした。</p>
      ) : (
        <>
          <ul className="filebox-candidate-list" data-testid="filebox-candidates">
            {found.data.candidates.map((c) => (
              <li key={c.id}>
                <span className="filebox-candidate-text">
                  <strong>{c.number}</strong> {c.date}
                  <span className="num">{yen(c.amountYen)}</span>
                  <span className="hint">{[c.accountTitle, c.counterparty, c.memo].filter(Boolean).join('・')}</span>
                </span>
                <button type="button" className="secondary" disabled={busy || c.full} onClick={() => onAttach({ kind: c.kind, id: c.id }, c.number)} aria-label={`${c.number} に${many ? `まとめて ${adding} 件を` : ''}添付`}>
                  {!c.full ? (many ? `${adding} 件を添付` : '添付') : many ? `あと ${Math.max(0, BOOKS_LIMITS.receipts - c.receipts)} 枚まで` : `${BOOKS_LIMITS.receipts} 枚付いています`}
                </button>
              </li>
            ))}
          </ul>
          {left > 0 && (
            <div className="actions">
              <span className="hint" data-testid="filebox-candidates-count">
                全部で {found.data.total.toLocaleString('ja-JP')} 件のうち {found.data.candidates.length.toLocaleString('ja-JP')} 件
              </span>
              <button type="button" className="secondary" disabled={found.loading} onClick={() => setLimit(found.data!.candidates.length + MORE)} data-testid="filebox-candidates-more">
                {found.loading ? '読み込み中…' : `さらに表示（あと ${left.toLocaleString('ja-JP')} 件）`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
