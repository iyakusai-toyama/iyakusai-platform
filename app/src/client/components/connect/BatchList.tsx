import { useCallback, useEffect, useState } from 'react';
import { BATCHES_DONE_STEP, BATCH_STATE_LABELS, type BatchKind, type BatchListResponse, type BatchState, type BatchSummary } from '../../../shared/connect';
import { api, fmtListDate } from '../../api';
import { useLoader } from '../../useLoader';
import { batchProgress } from './batchText';

// The batches (差し込み送信, 2026-12-31) as rows: in 「承認待ち・予約」 of the mail, and above the form of the official
// LINE. While one is being sent the list looks again by itself, so its count moves.

const LOOK_AGAIN_MS = 5_000;

export function BatchStateChip({ state }: { state: BatchState }) {
  return <span className={`chip approval-state batch-${state}`}>{BATCH_STATE_LABELS[state]}</span>;
}

/** `more`: reads on in the finished ones; null at their end. */
export function useBatches(kind: BatchKind, enabled: boolean, refresh: number) {
  const [tick, setTick] = useState(0);
  const [done, setDone] = useState(BATCHES_DONE_STEP);
  const load = useCallback(
    (signal: AbortSignal) => {
      void refresh;
      void tick;
      return enabled ? api<BatchListResponse>('GET', `/api/connect/batches?kind=${kind}&done=${done}`, undefined, signal) : Promise.resolve(null);
    },
    [kind, enabled, refresh, tick, done],
  );
  const loader = useLoader(load);
  const { data } = loader;
  const moving = data?.open.some((b) => b.state === 'sending') ?? false;
  useEffect(() => {
    if (!moving) return;
    const t = window.setTimeout(() => setTick((v) => v + 1), LOOK_AGAIN_MS);
    return () => window.clearTimeout(t);
  }, [moving, data]);
  return { ...loader, more: data?.doneMore ? () => setDone((v) => v + BATCHES_DONE_STEP) : null };
}

/** Under the finished ones. */
export function MoreBatches({ of: { more, loading } }: { of: { more: (() => void) | null; loading: boolean } }) {
  return more ? (
    <div className="actions">
      <button type="button" className="secondary" disabled={loading} onClick={more} data-testid="batches-more">
        {loading ? '読み込み中…' : '続きを読む'}
      </button>
    </div>
  ) : null;
}

export function BatchRow({ item, selected, onSelect, showAuthor }: { item: BatchSummary; selected: boolean; onSelect: (id: string) => void; showAuthor: boolean }) {
  return (
    <li className={`row ${selected ? 'selected' : ''}`}>
      <button type="button" className={`row-open thread ${selected ? 'selected' : ''}`} aria-current={selected ? 'true' : undefined} onClick={() => onSelect(item.id)} data-testid="batch-row">
        <span className="row-line">
          <span className="subject">{item.title || '（件名なし）'}</span>
          <BatchStateChip state={item.state} />
          <span className="date">{fmtListDate(item.updatedAt)}</span>
        </span>
        <span className="row-meta">
          <span className="mailbox-badge">{item.from.name}</span>
          {showAuthor && (
            <span>
              {item.asked ? '依頼した人' : '書いた人'}：{item.authorName}
            </span>
          )}
          <span>{item.asked ? item.source : batchProgress(item)}</span>
        </span>
        {item.reason && (
          <span className="row-meta">
            <span className="approval-row-delayed">{item.reason}</span>
          </span>
        )}
      </button>
    </li>
  );
}
