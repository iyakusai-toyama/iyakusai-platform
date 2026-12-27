import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ASSISTANT_LIMITS,
  cleanText,
  type AssistantCandidate,
  type AssistantCandidateList,
  type AssistantJob,
  type AssistantMeta,
  type CandidateAction,
  type CandidateRaci,
  type CandidateRaciEntry,
  type CandidateRaciMissed,
  CANDIDATE_RACI_BASIS_WORDS,
} from '../../../shared/assistant';
import { RACI_LABELS, RACI_LETTERS, RACI_ROLES } from '../../../shared/tasks';
import { api, toFailure } from '../../api';
import { useLoader } from '../../useLoader';
import { ErrorLine, FeatureOff, isActive, operationFor, type OperationSlots, type Outcome, OutcomeLine, settleOperation } from './common';
import { SCREENING_POLL_MS, ScreeningRunButton, ScreeningRunStatus, useScreeningRun } from './ScreeningRun';
import { useJobPoll } from './useJobPoll';

type StateWords = { label: string; tone: 'warn' | 'info' | 'none' };

/** The state words of a candidate (the Bot's ledger values); the colour only repeats them. */
const STATE_WORDS: Record<string, StateWords> = {
  posted: { label: '承認待ち', tone: 'warn' },
  created: { label: '自動起票（差し戻し・取り消しできます）', tone: 'info' },
  returned: { label: '差し戻し中', tone: 'none' },
  revised: { label: '修正済み', tone: 'none' },
  rejected: { label: '不要として閉じた', tone: 'none' },
  undone: { label: '誤起票として閉じた', tone: 'none' },
};

/**
 * A closed candidate is one state in the Bot's ledger (rejected); how it was closed comes with it (2026-12-12):
 * 完了済みとして閉じた when the work was already finished, 不要として閉じた otherwise.
 */
function stateWords(candidate: AssistantCandidate): StateWords {
  if (candidate.state === 'rejected' && candidate.closedAs === 'done') return { label: '完了済みとして閉じた', tone: 'none' };
  return STATE_WORDS[candidate.state] ?? { label: '処理済み', tone: 'none' };
}

/**
 * The button words follow the Discord buttons: 起票する, 不要, 誤起票として閉じる, and returning with a comment.
 * 完了済みとして閉じる (2026-12-12) is this app's only: the work is already finished, so no task is made and the
 * candidate is not shown again. An action this version does not know has no word and gets no button (null).
 */
function actionLabel(candidate: AssistantCandidate, action: CandidateAction): string | null {
  if (action === 'ok') return '起票する';
  if (action === 'ng') return '不要';
  if (action === 'done') return '完了済みとして閉じる';
  if (action === 'undo') return '誤起票として閉じる';
  if (action === 'return') return candidate.state === 'created' ? '差し戻す' : 'コメントして差し戻す';
  return null;
}

/** The rows of a RACI suggestion: the role, the name, and what the choice is based on. */
function RaciRows({ rows, on, disabled, onToggle }: { rows: RaciRow[]; on: readonly string[]; disabled: boolean; onToggle: (key: string, on: boolean) => void }) {
  return (
    <ul>
      {rows.map(({ role, entry }) => (
        <li key={entry.key}>
          <label className="checkbox">
            <input type="checkbox" checked={on.includes(entry.key)} disabled={disabled} onChange={(e) => onToggle(entry.key, e.target.checked)} data-raci-key={entry.key} />
            <span className="bot-raci-role">{role}</span>
            <strong>{entry.name}</strong>
            <span className="row-sub">{[basisText(entry), entry.facts].filter(Boolean).join('｜')}</span>
          </label>
        </li>
      ))}
    </ul>
  );
}

/**
 * Task candidates the Bot found in the committee's documents: approve, mark as not needed, close an
 * automatic task as a mistake, or return it with a comment. Each action is the Discord button's action,
 * so the Discord post changes the same way. The buttons are the ones the Bot says are possible.
 */
/**
 * What the list shows. unfiled (2026-12-07): only the candidates not made into a task yet (承認待ち), read from the
 * same open list as `open` without the automatic tasks; the Bot host has no view of its own for it. The list opens
 * with it (2026-12-19): what waits for a person comes first; the automatic tasks are one choice away.
 */
type CandidateView = 'unfiled' | 'open' | 'recent';

type RaciRow = { role: string; entry: CandidateRaciEntry };
const raciRole = (role: (typeof RACI_ROLES)[number]) => `${RACI_LABELS[role]}（${RACI_LETTERS[role]}）`;
const RACI_RESPONSIBLE = '主担当（R）';
const RACI_HELPER = '副担当（R補）';
const RACI_MISSED_ROLES: Record<CandidateRaciMissed['role'], string> = { R: '主担当', H: '副担当', A: '承認', C: '相談', I: '報告' };

/** What a return asked for and could not be settled on one member (2026-12-28), and what to do about it. */
function missedText({ role, name, why }: CandidateRaciMissed): string {
  const word = RACI_MISSED_ROLES[role];
  if (why === 'many') return `${word}：「${name}」に当てはまる委員が複数います。下の「ほかの候補」から選んでください。`;
  if (name) return `${word}：「${name}」に当てはまる委員が見つかりませんでした。必要なら、起票したあとにタスクで設定してください。`;
  return `${word}：差し戻しのコメントに合う人や部局を決められなかったため、元の案のままです。`;
}

/** The RACI suggestion's rows in the order of the chart: R and 副担当, then A, C, I (2026-12-19). */
function raciRows(raci: CandidateRaci): RaciRow[] {
  return [
    ...(raci.responsible ? [{ role: RACI_RESPONSIBLE, entry: raci.responsible }] : []),
    ...(raci.helpers ?? []).map((entry) => ({ role: RACI_HELPER, entry })),
    ...RACI_ROLES.flatMap((role) => raci[role].map((entry) => ({ role: raciRole(role), entry }))),
  ];
}

/** The others who could take each role (2026-12-27), in the same order; unticked until someone picks them. */
function raciOthers(raci: CandidateRaci): RaciRow[] {
  const others = raci.alternatives;
  if (others === undefined) return [];
  return [
    ...others.responsible.map((entry) => ({ role: RACI_RESPONSIBLE, entry })),
    ...(others.helpers ?? []).map((entry) => ({ role: RACI_HELPER, entry })),
    ...RACI_ROLES.flatMap((role) => others[role].map((entry) => ({ role: raciRole(role), entry }))),
  ];
}

const raciDefaults = (raci: CandidateRaci) => raciRows(raci).map(({ entry }) => entry.key);

/**
 * The ticks after one was changed (2026-12-27). A task has one 主担当 and one 承認, and a person or a department is in
 * one role, so ticking one takes off the other of that role and the same person's other roles: what is ticked is
 * exactly what goes into the task.
 */
function raciTicked(now: readonly string[], key: string, on: boolean): string[] {
  if (!on) return now.filter((k) => k !== key);
  const role = key.slice(0, 1);
  const who = key.slice(2);
  const single = role === 'R' || role === 'A';
  return [...now.filter((k) => k.slice(2) !== who && !(single && k.slice(0, 1) === role)), key];
}

/**
 * Why the AI chose them: the facts behind the marks as the Bot's code read them (2026-12-27), or, for an older
 * suggestion, the marks in the screen's words.
 */
function basisText(entry: CandidateRaciEntry): string {
  if (entry.details && entry.details.length > 0) return entry.details.join('／');
  return entry.basis
    .map((b) => (CANDIDATE_RACI_BASIS_WORDS as Record<string, string | undefined>)[b])
    .filter((w): w is string => w !== undefined)
    .join('・');
}
const VIEW_QUERY: Record<CandidateView, 'open' | 'recent'> = { unfiled: 'open', open: 'open', recent: 'recent' };
const VIEW_EMPTY: Record<CandidateView, string> = {
  unfiled: '未起票の候補はありません。',
  open: '承認待ちの候補はありません。',
  recent: '直近7日の候補はありません。',
};

export function CandidatesView({ meta, onChanged }: { meta: AssistantMeta; /** A candidate was handled (the tasks tab counts them again). */ onChanged?: () => void }) {
  const [view, setView] = useState<CandidateView>('unfiled');
  const [version, setVersion] = useState(0);
  // A reload for the run's state (every few seconds while a run is asked for or running) does not show 読み込み中,
  // so the list does not jump; a reload the person asked for does.
  const [quiet, setQuiet] = useState(false);
  const [watchId, setWatchId] = useState<string | null>(null);
  const watch = useJobPoll(watchId);
  const watchDone = watch.job && !isActive(watch.job) ? watch.job.id : '';
  // An action the Bot finished later (watched) changes the counts too.
  useEffect(() => {
    if (watchDone) onChanged?.();
  }, [watchDone, onChanged]);
  const load = useCallback(
    (signal: AbortSignal) => {
      void version;
      void watchDone;
      return api<AssistantCandidateList>('GET', `/api/assistant/candidates?state=${VIEW_QUERY[view]}`, undefined, signal);
    },
    [view, version, watchDone],
  );
  const list = useLoader(load);
  const screening = list.data?.screening ?? null;
  const screeningRun = useScreeningRun(() => {
    setQuiet(true);
    setVersion((n) => n + 1);
  });
  const runWaiting = screening?.state === 'requested' || screening?.state === 'running';
  useEffect(() => {
    if (!runWaiting || list.loading) return;
    const timer = window.setTimeout(() => {
      setQuiet(true);
      setVersion((n) => n + 1);
    }, SCREENING_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [runWaiting, list.loading, list.data]);
  // The ticked entries of each candidate's RACI suggestion, once changed (2026-12-19): until then the suggestion is
  // ticked and the others (2026-12-27) are not.
  const [raciOn, setRaciOn] = useState<Record<number, string[]>>({});
  const toggleRaci = (id: number, raci: CandidateRaci, key: string, on: boolean) =>
    setRaciOn((all) => ({ ...all, [id]: raciTicked(all[id] ?? raciDefaults(raci), key, on) }));
  /** What 起票する sends: the suggestion's entries taken off, and the others picked (only when some are). */
  const raciChoice = (id: number, raci: CandidateRaci) => {
    const on = new Set(raciOn[id] ?? raciDefaults(raci));
    const pick = raciOthers(raci).map(({ entry }) => entry.key).filter((key) => on.has(key));
    return { skip: raciDefaults(raci).filter((key) => !on.has(key)), ...(pick.length > 0 ? { pick } : {}) };
  };
  const [returning, setReturning] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [returnMessage, setReturnMessage] = useState<string | null>(null);
  // Only the candidate being handled waits, and its result shows on its row, or above the list once the row has
  // left it (2026-10-26: every row's buttons stopped while one was handled, and the result was above the list).
  const [busy, setBusy] = useState<Record<number, true>>({});
  const [results, setResults] = useState<Record<number, Outcome>>({});
  const [last, setLast] = useState<number | null>(null);
  const [watching, setWatching] = useState<number | null>(null);
  const operations = useRef<OperationSlots>({});
  const enabled = meta.features.screening;
  const watched = watch.job && !isActive(watch.job) ? (watch.job.result?.message ?? watch.job.error?.message ?? null) : null;
  const outcome = (id: number): Outcome | undefined => (id === watching && watched !== null ? { text: watched } : results[id]);
  const put = (id: number, value: Outcome) => setResults((r) => ({ ...r, [id]: value }));

  /** The answer of an action: done now, or still working and watched until it is. */
  function take(id: number, job: AssistantJob) {
    if (isActive(job)) {
      setWatchId(job.id);
      setWatching(id);
      put(id, { text: 'Bot が処理しています。' });
      return;
    }
    put(id, { text: job.result?.message ?? job.error?.message ?? '' });
    setQuiet(false);
    setVersion((n) => n + 1);
    onChanged?.();
  }

  async function act(candidate: AssistantCandidate, action: CandidateAction, text?: string) {
    // 起票する with a RACI suggestion sends what was changed; the Bot puts what is ticked into the task (2026-12-19).
    // A return carries the roster when the Bot takes it, so the people its comment names go into the suggestion (2026-12-28).
    const withRoster = screening?.acceptsReturnRoster === true ? { withRoster: true, ...(screening.acceptsPosts === true ? { withPosts: true } : {}) } : {};
    const body = text !== undefined ? { comment: text, ...withRoster } : action === 'ok' && candidate.raci ? { raci: raciChoice(candidate.id, candidate.raci) } : {};
    const slot = `${candidate.id}:${action}`;
    const clientOperationId = operationFor(operations.current, slot, JSON.stringify({ slot, ...body }));
    setBusy((b) => ({ ...b, [candidate.id]: true }));
    // The results of rows that are still listed stay; the rest were already read.
    const listed = new Set(candidates.map((c) => c.id));
    setResults((r) => Object.fromEntries(Object.entries(r).filter(([id]) => Number(id) !== candidate.id && listed.has(Number(id)))));
    if (watching === candidate.id) setWatching(null);
    setLast(candidate.id);
    try {
      const answer = await api<{ job: AssistantJob }>('POST', `/api/assistant/candidates/${candidate.id}/${action}`, { clientOperationId, ...body });
      operations.current[slot] = null;
      if (returning === candidate.id) {
        setReturning(null);
        setComment('');
        setReturnMessage(null);
      }
      take(candidate.id, answer.job);
    } catch (err) {
      settleOperation(operations.current, slot, err);
      put(candidate.id, { error: toFailure(err) });
    } finally {
      setBusy((b) => {
        const rest = { ...b };
        delete rest[candidate.id];
        return rest;
      });
    }
  }

  function submitReturn(candidate: AssistantCandidate) {
    const text = cleanText(comment);
    if (!text) {
      setReturnMessage('差し戻すときは理由を入力してください。');
      return;
    }
    if (text.length > ASSISTANT_LIMITS.returnCommentMax) {
      setReturnMessage(`コメントは ${ASSISTANT_LIMITS.returnCommentMax} 字までです。`);
      return;
    }
    void act(candidate, 'return', text);
  }

  const candidates = (list.data?.candidates ?? []).filter((c) => view !== 'unfiled' || c.state === 'posted');
  // The latest result whose row has left the list (approved, closed, returned) shows above the list.
  const away = last !== null && !candidates.some((c) => c.id === last) ? outcome(last) : undefined;

  return (
    <div className="bot-candidates">
      {!enabled && <FeatureOff reason="タスク候補の操作は、いまこの Bot では使えません。" />}
      <section className="panel" aria-labelledby="candidates-title">
        <div className="panel-head">
          <h2 id="candidates-title">候補の一覧</h2>
          {screening && <ScreeningRunButton status={screening} enabled={enabled} busy={screeningRun.busy} onRun={() => void screeningRun.run(screening.acceptsRoster === true, screening.acceptsPosts === true)} />}
        </div>
        {screening && <ScreeningRunStatus status={screening} outcome={screeningRun.outcome} />}
        <div className="bot-filter">
          <label htmlFor="candidates-view">表示</label>
          <select
            id="candidates-view"
            value={view}
            onChange={(e) => {
              setQuiet(false);
              setView(e.target.value as CandidateView);
            }}
          >
            <option value="unfiled">未起票のもの（承認待ち）</option>
            <option value="open">承認待ち・自動起票のもの</option>
            <option value="recent">直近7日の全状態</option>
          </select>
        </div>
        {!meta.mock && <p className="hint">操作すると、Discord の候補の投稿も同じように書き換わります。</p>}
        {list.loading && !(quiet && list.data) && (
          <p className="status loading" role="status">
            読み込み中…
          </p>
        )}
        {list.error && <ErrorLine error={list.error} what="タスク候補の一覧を読み込み" onRetry={list.retry} />}
        {away && <OutcomeLine outcome={away} testId="candidate-notice" what="タスク候補の操作" />}
        {list.data && candidates.length === 0 && (
          <p className="empty">{VIEW_EMPTY[view]}</p>
        )}
        <ul className="bot-candidate-list">
          {candidates.map((c) => {
            const words = stateWords(c);
            // The 主担当 named in the sources or in a return is settled: it is not one of the ticks (2026-12-28).
            const leadUnknown = c.assigneeName !== null && c.assigneeKnown === false && c.actions.includes('ok');
            const on = c.raci ? (raciOn[c.id] ?? raciDefaults(c.raci)) : [];
            const helperAlone = on.some((key) => key.startsWith('H:')) && !on.some((key) => key.startsWith('R:')) && (c.assigneeName === null || leadUnknown);
            const missed = (c.raci?.missed ?? []).filter((m) => !(leadUnknown && m.role === 'R'));
            return (
              <li key={c.id} className="bot-candidate" data-testid="candidate" data-id={c.id}>
                <h3>{c.title}</h3>
                <div className="bot-candidate-meta">
                  <span className={`bot-tag bot-tag-${words.tone}`}>{words.label}</span>
                  <span className="row-sub">期限 {c.deadline ?? 'なし'}・担当候補 {c.assigneeName ?? '未定'}</span>
                </div>
                {c.departments.length > 0 && (
                  <ul className="bot-chips" aria-label="部局">
                    {c.departments.map((d) => (
                      <li key={d} className="chip">
                        {d}
                      </li>
                    ))}
                  </ul>
                )}
                {leadUnknown && <p className="hint">「{c.assigneeName}」に当てはまる委員を 1 人に決められないため、起票しても主担当は未割当です。起票したあとにタスクで設定してください。</p>}
                {c.description && <p className="bot-description">{c.description}</p>}
                {c.raci && c.actions.includes('ok') && (
                  <fieldset className="bot-raci" data-testid="candidate-raci">
                    <legend>RACI の案（AI の推測）</legend>
                    <p className="hint">［起票する］で、チェックしたものがタスクに入ります。承認・相談・報告に入った人には Bot から Discord の DM が届きます。</p>
                    {missed.length > 0 && (
                      <ul className="bot-raci-missed" data-testid="candidate-raci-missed">
                        {missed.map((m, i) => (
                          <li key={i}>{missedText(m)}</li>
                        ))}
                      </ul>
                    )}
                    {c.assigneeName !== null && !leadUnknown && (
                      <p className="bot-raci-lead">
                        <span className="bot-raci-role">{RACI_RESPONSIBLE}</span>
                        <strong>{c.assigneeName}</strong>
                        <span className="row-sub">根拠の原文か差し戻しで決まった担当</span>
                      </p>
                    )}
                    <RaciRows rows={raciRows(c.raci)} on={on} disabled={!!busy[c.id]} onToggle={(key, ticked) => toggleRaci(c.id, c.raci!, key, ticked)} />
                    {raciOthers(c.raci).length > 0 && (
                      <details className="bot-raci-others" data-testid="candidate-raci-others" open={missed.some((m) => m.why === 'many')}>
                        <summary>ほかの候補（{raciOthers(c.raci).length}件）</summary>
                        <p className="hint">入れたい人にチェックを入れます。主担当と承認は 1 人だけなので、選ぶと上の案と入れ替わります。</p>
                        <RaciRows rows={raciOthers(c.raci)} on={on} disabled={!!busy[c.id]} onToggle={(key, ticked) => toggleRaci(c.id, c.raci!, key, ticked)} />
                      </details>
                    )}
                    {helperAlone && (
                      <p className="hint" role="status">
                        副担当は、主担当がいるときだけタスクに入ります。主担当も選んでください。
                      </p>
                    )}
                  </fieldset>
                )}
                {c.sources.length > 0 && (
                  <details className="bot-sources">
                    <summary>根拠の抜粋（{c.sources.length}件）</summary>
                    <ul>
                      {c.sources.map((s, i) => (
                        <li key={i}>
                          <strong>{s.label}</strong>
                          <p>{s.excerpt}</p>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                {c.discordUrl && (
                  <p>
                    <a href={c.discordUrl} target="_blank" rel="noopener noreferrer">
                      Discord の候補投稿を開く
                    </a>
                  </p>
                )}
                {returning === c.id ? (
                  <div className="bot-return" role="group" aria-label="差し戻しのコメント">
                    <label htmlFor={`return-${c.id}`}>差し戻しの理由（必須・{ASSISTANT_LIMITS.returnCommentMax}字まで）</label>
                    <textarea id={`return-${c.id}`} rows={3} maxLength={ASSISTANT_LIMITS.returnCommentMax} value={comment} onChange={(e) => setComment(e.target.value)} {...(screening?.acceptsReturnRoster === true ? { 'aria-describedby': `return-hint-${c.id}` } : {})} />
                    {screening?.acceptsReturnRoster === true && (
                      <p className="hint" id={`return-hint-${c.id}`}>
                        担当や RACI も直せます。例：主担当は◯◯さん、副担当は△△さん、承認は会計課長、報告に広報課を追加。書かなかった役は元の案のままです。
                      </p>
                    )}
                    {returnMessage && (
                      <p className="status error" role="alert">
                        {returnMessage}
                      </p>
                    )}
                    <div className="bot-actions">
                      <button type="button" className="primary" disabled={!enabled || !!busy[c.id]} onClick={() => submitReturn(c)}>
                        {busy[c.id] ? '処理中…' : '差し戻す'}
                      </button>
                      <button
                        type="button"
                        className="secondary"
                        onClick={() => {
                          setReturning(null);
                          setComment('');
                          setReturnMessage(null);
                        }}
                      >
                        キャンセル
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="bot-actions">
                    {c.actions.filter((action) => actionLabel(c, action) !== null).map((action) => (
                      <button
                        key={action}
                        type="button"
                        className={action === 'ok' ? 'primary' : 'secondary'}
                        disabled={!enabled || !!busy[c.id]}
                        onClick={() => {
                          if (action === 'return') {
                            setReturning(c.id);
                            setComment('');
                            setReturnMessage(null);
                          } else {
                            void act(c, action);
                          }
                        }}
                      >
                        {actionLabel(c, action)}
                      </button>
                    ))}
                    {busy[c.id] && (
                      <span className="hint" role="status">
                        処理中…
                      </span>
                    )}
                  </div>
                )}
                {outcome(c.id) && <OutcomeLine outcome={outcome(c.id)!} testId="candidate-result" what="タスク候補の操作" />}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
