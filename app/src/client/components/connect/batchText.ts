import type { BatchAction, BatchKind, BatchSummary } from '../../../shared/connect.js';
import { n } from './count.js';

// The words of a batch's progress (2026-12-31), without React.

export const BATCH_ACTION_LABELS: Record<BatchAction, string> = {
  submitted: '承認を依頼',
  resubmitted: '修正して再依頼',
  approved: '承認',
  returned: '差し戻し',
  withdrawn: '取り下げ',
  started: '送信を開始',
  paused: '一時停止',
  paused_by_app: '自動で一時停止',
  resumed: '送信を再開',
  stopped: '残りを送信しないで終了',
  retried: '送信できなかった分をもう一度送信',
  finished: '送信を終了',
  given_back: '送信待ちに戻す',
};

export const unitOf = (kind: BatchKind) => (kind === 'line' ? '人' : '通');

type Progress = Pick<BatchSummary, 'kind' | 'state' | 'count' | 'counts'>;

/** Nothing of it has been handed over yet: only how many there are is said. */
const untouched = (b: Progress) => b.state === 'pending' || b.state === 'returned' || b.state === 'withdrawn';

/** 「40 通のうち 12 通を送信済み・送信できず 1 通」 */
export function batchProgress(b: Progress): string {
  const unit = unitOf(b.kind);
  if (untouched(b)) return `${n(b.count)} ${unit}`;
  const { sent, failed, unknown } = b.counts;
  return [sent === b.count ? `${n(b.count)} ${unit}すべて送信済み` : `${n(b.count)} ${unit}のうち ${n(sent)} ${unit}を送信済み`, ...(failed > 0 ? [`送信できず ${n(failed)} ${unit}`] : []), ...(unknown > 0 ? [`結果不明 ${n(unknown)} ${unit}`] : [])].join('・');
}
