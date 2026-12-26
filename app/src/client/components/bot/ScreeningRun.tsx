import { useRef, useState } from 'react';
import type { AssistantJob, AssistantScreeningStatus } from '../../../shared/assistant';
import { api, ApiFailure, toFailure } from '../../api';
import { isActive, operationFor, type OperationSlots, type Outcome, OutcomeLine, settleOperation } from './common';
import { useJobPoll } from './useJobPoll';

/** Seconds between two looks at the list while a run is asked for or running (the list carries the run's state). */
export const SCREENING_POLL_MS = 10_000;

/** A time from the Bot host (UTC ISO) as Japanese month/day hour:minute, e.g. 12/7 18:00. */
function at(iso: string | null): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** What the last run did, in one sentence. */
function lastRunLine(status: AssistantScreeningStatus): string {
  const run = status.lastRun;
  if (!run) return 'まだ抽出したことはありません。';
  const when = at(run.startedAt);
  switch (run.status) {
    case 'running':
      return `${when} から抽出しています。数分かかります。`;
    case 'error':
      return `前回の抽出（${when}）は失敗しました。もう一度押しても続くときは、システム課に連絡してください。`;
    case 'skipped':
      return `前回の依頼（${when}）は見送りました。もう一度押してください。`;
    case 'abandoned':
      return `前回の抽出（${when}）は途中で止まりました。もう一度押してください。`;
    default: {
      if (run.messages === 0) return `前回の抽出（${when}）：新着はありませんでした。`;
      const dropped = Math.max(0, run.candidates - run.auto - run.review);
      return `前回の抽出（${when}）：新着 ${run.messages} 件から候補 ${run.candidates} 件（自動起票 ${run.auto}・承認待ち ${run.review}・見送り ${dropped}）。`;
    }
  }
}

/** The line about a request that has not started (requested, stalled); null otherwise. */
function requestLine(status: AssistantScreeningStatus): string | null {
  const when = at(status.requestedAt);
  const who = status.requestedBy ? `${status.requestedBy} さんが` : '';
  if (status.state === 'requested') return `${when} に${who}依頼しました。始まるまでお待ちください。`;
  if (status.state === 'stalled') return `${when} の依頼から 15 分たっても抽出が始まっていません。もう一度押しても続くときは、システム課に連絡してください。`;
  return null;
}

/**
 * Finding task candidates now (2026-12-07: started by hand instead of at 0, 9 and 18 o'clock). The button sits in the
 * panel head; ScreeningRunStatus below it says what the last run did and what is going on. Hidden when the Bot cannot
 * start a run (the status says why); held while a run is asked for or running.
 */
export function ScreeningRunButton({
  status,
  enabled,
  busy,
  onRun,
}: {
  status: AssistantScreeningStatus;
  enabled: boolean;
  busy: boolean;
  onRun: () => void;
}) {
  if (!status.canRun) return null;
  const waiting = status.state === 'requested' || status.state === 'running';
  return (
    <button type="button" className="secondary" data-testid="screening-run" disabled={!enabled || busy || waiting} onClick={onRun}>
      {busy ? '依頼中…' : waiting ? '抽出中…' : '今すぐ抽出する'}
    </button>
  );
}

export function ScreeningRunStatus({ status, outcome }: { status: AssistantScreeningStatus; outcome: Outcome | null }) {
  const request = requestLine(status);
  const showBacklog = status.backlog > 0 && status.state !== 'running' && status.state !== 'requested' && status.lastRun?.status === 'ok';
  return (
    <div className="bot-screening" data-testid="screening-status">
      {!status.canRun && <p className="hint">抽出を手で始める機能は、いまこの Bot では使えません。</p>}
      {request && (
        <p className="hint" role="status">
          {request}
        </p>
      )}
      {status.state !== 'requested' && <p className="hint">{lastRunLine(status)}</p>}
      {showBacklog && <p className="hint">まだ読んでいない新着が {status.backlog} 件あります。もう一度押すと続きを読みます。</p>}
      {outcome && <OutcomeLine outcome={outcome} testId="screening-result" what="抽出を依頼" />}
    </div>
  );
}

/** The request to start a run and its answer. The Bot answers at once (a light job); a slow answer is watched. */
export function useScreeningRun(onChanged: () => void) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [watchId, setWatchId] = useState<string | null>(null);
  const operations = useRef<OperationSlots>({});
  const watch = useJobPoll(watchId);
  const watched = watch.job && !isActive(watch.job) ? jobOutcome(watch.job) : null;

  /**
   * withRoster (2026-12-19): the Bot takes the roster for the RACI suggestions; the app's server adds it, with each
   * person's posts when the Bot takes them too (withPosts, 2026-12-27).
   */
  async function run(withRoster = false, withPosts = false) {
    const slot = 'screening-run';
    const clientOperationId = operationFor(operations.current, slot, slot);
    setBusy(true);
    setOutcome(null);
    setWatchId(null);
    try {
      const answer = await api<{ job: AssistantJob }>('POST', '/api/assistant/screening/run', { clientOperationId, ...(withRoster ? { withRoster: true, ...(withPosts ? { withPosts: true } : {}) } : {}) });
      operations.current[slot] = null;
      const job = answer.job;
      if (isActive(job)) {
        setWatchId(job.id);
        setOutcome({ text: 'Bot が受け付けています。' });
      } else {
        setOutcome(jobOutcome(job));
      }
    } catch (err) {
      settleOperation(operations.current, slot, err);
      setOutcome({ error: toFailure(err) });
    } finally {
      setBusy(false);
      onChanged();
    }
  }

  return { busy, outcome: watched ?? outcome, run };
}

/** A finished job as a line: the Bot's message, or its refusal (already asked for, running) shown as a failure. */
function jobOutcome(job: AssistantJob): Outcome {
  if (job.state === 'done') return { text: job.result?.message ?? '' };
  return { error: new ApiFailure(409, null, job.error?.message ?? 'Bot が依頼を受けられませんでした。') };
}
