import { createHash, randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import {
  AI_MODEL_ID,
  cleanText,
  REMINDER_REPEATS,
  type AssistantCandidate,
  type AssistantJob,
  type AssistantJobKind,
  type AssistantJobResult,
  type AssistantJobState,
  type AssistantMeta,
  type AssistantNamed,
  type AssistantReminder,
  type AssistantScreeningStatus,
  type CandidateAction,
  type CandidateRaci,
  type CandidateRaciBasis,
  type CandidateRaciEntry,
  type ReminderRepeat,
  type TaskDraft,
  type TaskDraftItem,
  type TaskDraftPerson,
} from '../../shared/assistant.js';
import type { AiUsageCopy, AiUsageRow } from '../../shared/ai-usage.js';
import { composeMailRequest, parseMailRequest } from '../../shared/mailDraft.js';
import { TASK_LIMITS } from '../../shared/tasks.js';
import { ASSISTANT_API_PREFIX, AssistantServiceClient } from '../assistant/client.js';
import type { AssistantRuntime } from '../assistant/routes.js';
import type { User } from '../domain/types.js';
import type { TaskIdentityBridge } from '../tasks/bridge.js';
import { SVC_HEADERS } from '../tasks/signing.js';
import { TASK_FULL_USER } from './tasks.js';

// デモの追加層（Bot タブ、2026-12-16）: 全データのデモ（SMM_DEMO_DATA=full）で Bot タブを動かす、模擬の Bot ホスト。
// AssistantServiceClient の fetchImpl に差す関数で、Bot ホストの連携口（docs/contracts/bot-front.md §3）と同じ形で答える。
// 署名は確かめない（同じプロセスの中だけで呼ばれ、外へは何も送らない。グローバルの fetch は使わない）。AI には接続せず、
// 答えは合成の定型文。Discord には何も送らない（discordUrl と shareChannel は null）。状態はプロセスの中だけに持ち、
// 再起動で初めに戻る。依頼（ジョブ）は読むたびに経過時間と読まれた回数から進み、少し待つと「完了」になる。
// 依頼の履歴・リマインド・タスク候補は、起動時刻からの相対の日付で最初から入れておく。人・団体・アドレスはすべて架空。

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const JST_OFFSET = 9 * HOUR;

/** 依頼が「処理中」になるまでと「完了」になるまで（画面は 2.5 秒ごとに読む。2 回読まれれば時間を待たずに完了）。 */
export const DEMO_JOB_RUN_MS = 1_500;
export const DEMO_JOB_DONE_MS = 4_000;
/** タスク候補の抽出を手で始めてから、処理中・終わりになるまで（画面は 10 秒ごとに読む）。 */
const SCREENING_RUN_MS = 3_000;
const SCREENING_DONE_MS = 12_000;
/** 模擬の Bot ホストの宛先。.invalid なので、もし外へ出ても名前が引けない。 */
export const DEMO_BOT_ORIGIN = 'http://bot.demo.invalid';

/** 合成の Discord の ID（19 桁）。委員の一覧の並び順で振る。 */
const DISCORD_ID_HEAD = '91000000000000';
const REMINDER_CHANNEL: AssistantNamed = { id: '9100000000000000901', name: 'リマインド' };

const MOCK_LINE = '-# デモの模擬の回答です（AI には接続していません。合成の定型文です）';

/** 運用の Bot と同じ文書の種類と名前（bot/gateway/assistant_gateway.py の DOC_TYPES）。 */
const DOC_TYPES: readonly AssistantNamed[] = [
  { id: 'request', name: '依頼文(対外)' },
  { id: 'notice', name: 'お知らせ(学内・委員向け)' },
  { id: 'report', name: '報告書' },
  { id: 'minutes', name: '議事録たたき台' },
  { id: 'mail', name: 'メール文面' },
  { id: 'free', name: '自由' },
];

const jstIso = (ms: number) => `${new Date(ms + JST_OFFSET).toISOString().slice(0, 19)}+09:00`;
const jstDay = (ms: number) => new Date(ms + JST_OFFSET).toISOString().slice(0, 10);
/** 日本時間で、ms の日から days 日後の hh:mm。 */
const jstAt = (ms: number, days: number, hhmm: string) => Date.parse(`${jstDay(ms + days * DAY)}T${hhmm}:00+09:00`);
const dayStartOf = (ms: number) => Date.parse(`${jstDay(ms)}T00:00:00+09:00`);
const newJobId = () => `j_${randomBytes(10).toString('hex')}`;

/** 委員（対応表にいるタスクの利用者）。id は合成の Discord の ID、name はアプリの表示名。 */
interface Person {
  taskUser: string;
  id: string;
  name: string;
  /** 役員（Discord のサーバー管理）。デモでは権限管理を持つ人。 */
  admin: boolean;
}

interface DemoJob {
  id: string;
  kind: AssistantJobKind;
  op: string | null;
  /** 頼んだ人（タスクの利用者）。 */
  owner: string;
  input: Record<string, unknown>;
  createdMs: number;
  startedMs: number | null;
  finishedMs: number | null;
  /** GET /jobs/<id> で読まれた回数。 */
  looks: number;
  canceled: boolean;
  /** 終わったときに見せる答え（作るときに決めておく）。error があれば失敗。 */
  result: AssistantJobResult | null;
  error: { code: string; message: string } | null;
  progress: string;
}

interface StoredReminder {
  id: number;
  text: string;
  dueMs: number;
  repeat: ReminderRepeat;
  creator: string;
  target: string;
}

interface StoredCandidate {
  createdMs: number;
  candidate: AssistantCandidate;
}

interface CandidateSeed {
  title: string;
  description: string;
  deadlineDays: number | null;
  departments: string[];
  sources: { label: string; excerpt: string }[];
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** 用途ごとの、1 回あたりの読んだ量・書いた量・額（ドル）、1 日の回数の上限と、使うモデル（実在の名前は出さない）。 */
const DEMO_USES: readonly (readonly [use: string, tokensIn: number, tokensOut: number, usd: number, most: number, model: string])[] = [
  ['/ask', 42_000, 900, 0.06, 5, 'デモのモデル（大）'],
  ['/doc', 30_000, 2_400, 0.14, 3, 'デモのモデル（大）'],
  ['/mail', 12_000, 700, 0.03, 2, 'デモのモデル（大）'],
  ['news', 9_000, 800, 0.04, 2, 'デモのモデル（大）'],
  ['board', 24_000, 1_100, 0.05, 2, 'デモのモデル（小）'],
  ['screening', 38_000, 1_500, 0.11, 3, 'デモのモデル（大）'],
  ['minutes', 55_000, 3_200, 0.2, 1, 'デモのモデル（大）'],
  ['catalog.summary', 7_000, 500, 0.008, 30, 'デモのモデル（小）'],
];

/** AI の使用量（2027-01-01）。日付から決まる合成の数なので、同じ日はいつも同じになる。議事録は途中から数え始めた形にする。 */
function demoUsage(now: number): AiUsageCopy {
  const minutesFrom = jstDay(now - 20 * DAY);
  const rows = Array.from({ length: 90 }, (_, i) => jstDay(now - (89 - i) * DAY)).flatMap((date) =>
    DEMO_USES.flatMap(([use, tokensIn, tokensOut, usd, most, model]): AiUsageRow[] => {
      const calls = createHash('sha256').update(`ai-usage|${date}|${use}`).digest()[0]! % (most + 1);
      if (calls === 0 || (use === 'minutes' && date < minutesFrom)) return [];
      return [{ date, use, model, calls, tokensIn: calls * tokensIn, tokensOut: calls * tokensOut, usd: calls * usd }];
    }),
  );
  const since = jstDay(now - 120 * DAY);
  return { updatedAt: jstIso(now - 2 * MINUTE), usdJpy: 160, sources: { bot: since, screening: since, minutes: minutesFrom, catalog: since }, week: { at: jstIso(now - 40 * MINUTE), used: 0.38, resetsAt: jstIso(now + 3 * DAY) }, rows };
}

export interface DemoBotHostOptions {
  /** この起動の時刻（ISO 8601）。最初から入れるデータの日付はこれからの相対。 */
  now: string;
  /** タスクの本人対応表。委員の一覧と、依頼した人の名前に使う。 */
  bridge: TaskIdentityBridge;
  /** アプリの利用者（いまの一覧）。表示名と役員かどうかを読む。 */
  people: () => readonly User[];
  /** 時計（試験で差し替える）。 */
  clock?: () => number;
}

/**
 * 模擬の Bot ホスト。`fetch` を AssistantServiceClient の fetchImpl に渡す。
 * 答える道：meta・summary・usage・members・jobs（作る・読む・一覧・取り消す）・similar・files・reminders（一覧・登録・完了・削除）・
 * notices・candidates（一覧・操作）・screening/run・ai-model。ほかは 404。
 */
export class DemoBotHost {
  private readonly clock: () => number;
  private readonly jobs = new Map<string, DemoJob>();
  private readonly files = new Map<string, { type: string; body: Buffer }>();
  /** 同じ人の同じ clientOperationId の再送は、同じジョブを返す。 */
  private readonly replays = new Map<string, string>();
  private reminders: StoredReminder[] = [];
  private candidates: StoredCandidate[] = [];
  private screening: AssistantScreeningStatus;
  private run: { requestedMs: number; startedMs: number | null; looks: number } | null = null;
  private readonly runPool: CandidateSeed[] = [...RUN_FINDS];
  private reminderSeq = 401;
  private candidateSeq = 31;
  /** 届いた要求（"METHOD path"、新しい 200 件）。知らせなど「記録だけ」の道を試験で確かめるため。 */
  readonly calls: string[] = [];
  readonly fetch: typeof fetch = (input, init) => this.handle(input, init);

  constructor(private readonly options: DemoBotHostOptions) {
    this.clock = options.clock ?? Date.now;
    const start = Date.parse(options.now);
    this.screening = {
      canRun: true,
      state: 'idle',
      requestedAt: null,
      requestedBy: null,
      lastRun: { startedAt: jstIso(start - 5 * HOUR), finishedAt: jstIso(start - 5 * HOUR + 70_000), status: 'ok', messages: 18, candidates: 3, auto: 1, review: 2 },
      backlog: 4,
      acceptsRoster: true,
      acceptsPosts: true,
    };
    this.seed(Number.isNaN(start) ? this.clock() : start);
  }

  // ---- 入口

  private async handle(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    try {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!url.pathname.startsWith(`${ASSISTANT_API_PREFIX}/`)) throw new Refusal(404, 'NOT_FOUND', 'API が見つかりません。');
      const path = url.pathname.slice(ASSISTANT_API_PREFIX.length);
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const actor = new Headers(init?.headers).get(SVC_HEADERS.actor) ?? '';
      const raw = typeof init?.body === 'string' ? init.body : '';
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      this.calls.push(`${method} ${path}${url.search}`);
      if (this.calls.length > 200) this.calls.splice(0, this.calls.length - 200);
      const people = this.persons();
      const me = people.find((p) => p.taskUser === actor);
      if (!me) throw new Refusal(403, 'FORBIDDEN', 'この操作は委員だけができます。');
      return this.route(method, path, url.searchParams, body, me, people);
    } catch (err) {
      if (err instanceof Refusal) return json(err.status, { error: { code: err.code, message: err.message } });
      return json(500, { error: { code: 'INTERNAL', message: 'デモの Bot で問題が起きました。' } });
    }
  }

  private route(method: string, path: string, query: URLSearchParams, body: Record<string, unknown>, me: Person, people: Person[]): Response {
    const now = this.clock();
    if (method === 'GET') {
      if (path === '/meta') return json(200, this.meta(me, now));
      if (path === '/summary') return json(200, this.summary(me, now));
      if (path === '/usage') return json(200, { usage: demoUsage(now) });
      if (path === '/members') return json(200, { members: people.map(({ id, name }) => ({ id, name })) });
      if (path === '/jobs') return json(200, this.listJobs(me, query, now, people));
      if (path === '/similar') return json(200, this.similar(String(query.get('q') ?? ''), now, people));
      if (path === '/reminders') return json(200, this.listReminders(me, query.get('scope') === 'all' ? 'all' : 'mine', now, people));
      if (path === '/candidates') {
        this.advanceRun(now, true);
        return json(200, { candidates: this.listCandidates(query.get('state') === 'recent' ? 'recent' : 'open', now), screening: this.screening });
      }
      const job = /^\/jobs\/(j_[a-z0-9]{20})$/.exec(path);
      if (job) return json(200, { job: this.readJob(job[1]!, me, now, people) });
      const file = /^\/files\/(j_[a-z0-9]{20})\/([^/]+)$/.exec(path);
      if (file) return this.readFile(file[1]!, decodeURIComponent(file[2]!), me);
    }
    if (method === 'POST') {
      const operation = typeof body.clientOperationId === 'string' ? `${me.taskUser}\u0000${path}\u0000${body.clientOperationId}` : null;
      const replayed = operation ? this.replays.get(operation) : undefined;
      const earlier = replayed ? this.jobs.get(replayed) : undefined;
      if (earlier) return json(200, { job: this.view(earlier, now, people) });
      const answer = this.post(path, body, me, now, people);
      if (operation && answer.job) this.replays.set(operation, answer.job.id);
      return json(answer.status, answer.job ? { job: this.view(answer.job, now, people) } : answer.body);
    }
    throw new Refusal(404, 'NOT_FOUND', 'API が見つかりません。');
  }

  private post(path: string, body: Record<string, unknown>, me: Person, now: number, people: Person[]): { status: number; job?: DemoJob; body?: unknown } {
    if (path === '/jobs') return { status: 202, job: this.createJob(body, me, now) };
    if (path === '/reminders') return { status: 200, job: this.createReminder(body, me, now, people) };
    if (path === '/notices') return { status: 200, job: this.notice(body, me, now, people) };
    if (path === '/screening/run') return { status: 200, job: this.startRun(me, now) };
    if (path === '/ai-model') return { status: 200, body: this.aiModel(body, me) };
    const cancel = /^\/jobs\/(j_[a-z0-9]{20})\/cancel$/.exec(path);
    if (cancel) return { status: 200, job: this.cancel(cancel[1]!, me, now) };
    const reminder = /^\/reminders\/(\d{1,12})\/(done|delete)$/.exec(path);
    if (reminder) return { status: 200, job: this.reminderAction(Number(reminder[1]), reminder[2] as 'done' | 'delete', me, now) };
    const candidate = /^\/candidates\/(\d{1,12})\/(ok|ng|done|undo|return)$/.exec(path);
    if (candidate) return { status: 200, job: this.candidateAction(Number(candidate[1]), candidate[2] as CandidateAction, body, me, now) };
    throw new Refusal(404, 'NOT_FOUND', 'API が見つかりません。');
  }

  // ---- 委員

  private persons(): Person[] {
    const users = this.options.people();
    return this.options.bridge.taskUsers().map((taskUser, i) => {
      const user = users.find((u) => this.options.bridge.taskUserFor(u.id) === taskUser);
      return { taskUser, id: `discord-${DISCORD_ID_HEAD}${String(i + 1).padStart(5, '0')}`, name: user?.displayName ?? '委員', admin: user?.canManageAccess === true };
    });
  }

  private named(taskUser: string, people: Person[]): AssistantNamed {
    const person = people.find((p) => p.taskUser === taskUser);
    return person ? { id: person.id, name: person.name } : { id: `discord-${DISCORD_ID_HEAD}00000`, name: '（いまはいない委員）' };
  }

  // ---- meta・summary

  private meta(me: Person, now: number): AssistantMeta {
    return {
      features: { ask: true, doc: true, image: true, remind: true, screening: true, taskdraft: true },
      // 実在の AI の名前は出さない（meta.ai も無し。AI の行と切り替えは出ない）。
      models: [{ id: 'auto', label: '自動', ask: true, doc: true }],
      docTypes: DOC_TYPES.map(({ id, name }) => ({ id, label: name })),
      reminderChannels: [REMINDER_CHANNEL],
      shareChannel: null,
      isAdmin: me.admin,
      bot: { alive: true, lastSeenAt: jstIso(now - 12_000) },
      mock: true,
    };
  }

  private summary(me: Person, now: number) {
    this.advanceRun(now, false);
    const start = dayStartOf(now);
    const end = start + DAY;
    const counts = { overdue: 0, today: 0, upcoming7d: 0 };
    for (const r of this.reminders) {
      if (r.creator !== me.taskUser && r.target !== me.taskUser) continue;
      if (r.dueMs < now) counts.overdue += 1;
      else if (r.dueMs < end) counts.today += 1;
      else if (r.dueMs <= now + 7 * DAY) counts.upcoming7d += 1;
    }
    // 承認待ちだけを数える（自動で起票したものは一覧には出るが、件数には入れない・2026-12-24。連携口と同じ）。
    return { pendingCandidates: this.listCandidates('open', now).filter((c) => c.state === 'posted').length, reminders: counts };
  }

  // ---- 依頼（ジョブ）

  private stateOf(job: DemoJob): AssistantJobState {
    if (job.canceled) return 'canceled';
    if (job.finishedMs !== null) return job.error ? 'failed' : 'done';
    return job.startedMs !== null ? 'running' : 'queued';
  }

  /** 経過時間と読まれた回数から進める（どちらか進んだ方）。タイマーは持たない。 */
  private advance(job: DemoJob, now: number): void {
    if (job.canceled || job.finishedMs !== null) return;
    const elapsed = now - job.createdMs;
    const step = Math.max(elapsed >= DEMO_JOB_DONE_MS ? 2 : elapsed >= DEMO_JOB_RUN_MS ? 1 : 0, Math.min(job.looks, 2));
    if (step >= 1 && job.startedMs === null) job.startedMs = elapsed >= DEMO_JOB_RUN_MS ? job.createdMs + DEMO_JOB_RUN_MS : now;
    if (step >= 2) job.finishedMs = Math.max(job.startedMs ?? now, elapsed >= DEMO_JOB_DONE_MS ? job.createdMs + DEMO_JOB_DONE_MS : now);
  }

  private view(job: DemoJob, now: number, people: Person[]): AssistantJob {
    this.advance(job, now);
    const state = this.stateOf(job);
    return {
      id: job.id,
      kind: job.kind,
      op: job.op,
      state,
      actor: this.named(job.owner, people),
      input: job.input,
      progress: state === 'running' ? { phase: 'demo', text: job.progress } : null,
      result: state === 'done' ? job.result : null,
      error: state === 'failed' ? job.error : null,
      discordUrl: null,
      createdAt: jstIso(job.createdMs),
      startedAt: job.startedMs !== null ? jstIso(job.startedMs) : null,
      finishedAt: job.finishedMs !== null ? jstIso(job.finishedMs) : null,
    };
  }

  /** ask・doc・image は委員なら誰でも読める（運用では共有のチャンネルに出るため）。ほかは本人だけ。 */
  private visible(job: DemoJob, me: Person): boolean {
    return job.kind === 'ask' || job.kind === 'doc' || job.kind === 'image' || job.owner === me.taskUser;
  }

  private findJob(id: string, me: Person): DemoJob {
    const job = this.jobs.get(id);
    if (!job || !this.visible(job, me)) throw new Refusal(404, 'NOT_FOUND', '依頼が見つかりません。');
    return job;
  }

  /** 1 件を読む。読まれるたびに 1 段進む（画面の 2 回目の読み込みで完了）。 */
  private readJob(id: string, me: Person, now: number, people: Person[]): AssistantJob {
    const job = this.findJob(id, me);
    job.looks += 1;
    return this.view(job, now, people);
  }

  private listJobs(me: Person, query: URLSearchParams, now: number, people: Person[]) {
    const kind = query.get('kind');
    const mine = query.get('mine') === '1';
    const limit = Math.min(50, Math.max(1, Number(query.get('limit') ?? 20) || 20));
    const all = [...this.jobs.values()]
      .filter((j) => this.visible(j, me))
      .filter((j) => (mine ? j.owner === me.taskUser : true))
      .filter((j) => (kind ? j.kind === kind : mine || j.kind === 'ask' || j.kind === 'doc'))
      .sort((a, b) => b.createdMs - a.createdMs);
    const before = query.get('before');
    const from = before ? all.findIndex((j) => j.id === before) + 1 : 0;
    const page = before && from === 0 ? [] : all.slice(from, from + limit);
    const next = from + limit < all.length && page.length > 0 ? page[page.length - 1]!.id : null;
    return { jobs: page.map((j) => this.view(j, now, people)), next };
  }

  /** 完了した質問から、文字の 2-gram の近さ 0.35 以上の上位 5 件（運用の Bot と同じ決まり）。 */
  private similar(q: string, now: number, people: Person[]) {
    const found = [...this.jobs.values()]
      .filter((j) => j.kind === 'ask')
      .map((j) => {
        this.advance(j, now);
        return { job: j, score: similarity(q, String(j.input.question ?? '')) };
      })
      .filter((e) => this.stateOf(e.job) === 'done' && e.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, 5);
    return { jobs: found.map((e) => ({ job: this.view(e.job, now, people), score: Math.round(e.score * 100) / 100 })) };
  }

  private createJob(body: Record<string, unknown>, me: Person, now: number): DemoJob {
    const kind = body.kind;
    const input = body.input && typeof body.input === 'object' ? (body.input as Record<string, unknown>) : {};
    if (kind !== 'ask' && kind !== 'doc' && kind !== 'image' && kind !== 'taskdraft') throw new Refusal(400, 'VALIDATION', '依頼の種類が正しくありません。');
    if ((kind === 'ask' || kind === 'doc') && input.model !== undefined && input.model !== 'auto') throw new Refusal(400, 'MODEL_UNAVAILABLE', 'このモデルは、いまは使えません。');
    return this.addJob(kind, me.taskUser, input, now);
  }

  /** 依頼を作る（答えはここで決めておき、完了したときに見せる）。 */
  private addJob(kind: 'ask' | 'doc' | 'image' | 'taskdraft', owner: string, input: Record<string, unknown>, now: number, done?: { finishedMs: number; error?: { code: string; message: string } }): DemoJob {
    const id = newJobId();
    const made = kind === 'ask' ? askAnswer(input) : kind === 'doc' ? docAnswer(input) : kind === 'image' ? imageAnswer(input) : { result: { text: '', files: [], draft: taskDraftFor(input, now) }, files: [] };
    const files = made.files.map((f) => {
      this.files.set(`${id}/${f.name}`, { type: f.mime, body: f.body });
      return { name: f.name, mime: f.mime, size: f.body.length, url: `${ASSISTANT_API_PREFIX}/files/${id}/${encodeURIComponent(f.name)}` };
    });
    const job: DemoJob = {
      id,
      kind,
      op: null,
      owner,
      input,
      createdMs: now,
      startedMs: done ? now + 2_000 : null,
      finishedMs: done ? done.finishedMs : null,
      looks: 0,
      canceled: false,
      result: done?.error ? null : { ...made.result, files },
      error: done?.error ?? null,
      progress: PROGRESS[kind],
    };
    this.jobs.set(id, job);
    return job;
  }

  /** すぐ終わる依頼（リマインド・候補の操作・抽出の依頼・知らせ）。 */
  private instantJob(kind: 'remind' | 'screening', op: string, owner: string, input: Record<string, unknown>, now: number, outcome: { result: AssistantJobResult } | { error: { code: string; message: string } }): DemoJob {
    const job: DemoJob = {
      id: newJobId(),
      kind,
      op,
      owner,
      input,
      createdMs: now,
      startedMs: now,
      finishedMs: now,
      looks: 0,
      canceled: false,
      result: 'result' in outcome ? outcome.result : null,
      error: 'error' in outcome ? outcome.error : null,
      progress: '',
    };
    this.jobs.set(job.id, job);
    return job;
  }

  private cancel(id: string, me: Person, now: number): DemoJob {
    const job = this.findJob(id, me);
    if (job.owner !== me.taskUser) throw new Refusal(403, 'FORBIDDEN', '自分の依頼だけ取り消せます。');
    this.advance(job, now);
    if (this.stateOf(job) !== 'queued') throw new Refusal(409, 'CONFLICT', 'この依頼はもう取り消せません。');
    job.canceled = true;
    job.finishedMs = now;
    return job;
  }

  private readFile(jobId: string, name: string, me: Person): Response {
    const job = this.findJob(jobId, me);
    const file = this.files.get(`${job.id}/${name}`);
    if (!file || this.stateOf(job) !== 'done') throw new Refusal(404, 'NOT_FOUND', 'ファイルが見つかりません。');
    return new Response(new Uint8Array(file.body), { status: 200, headers: { 'content-type': file.type, 'content-length': String(file.body.length) } });
  }

  // ---- リマインド

  private reminderView(r: StoredReminder, people: Person[]): AssistantReminder {
    return {
      id: r.id,
      text: r.text,
      due: jstIso(r.dueMs),
      repeat: r.repeat,
      creator: this.named(r.creator, people),
      target: this.named(r.target, people),
      channel: REMINDER_CHANNEL,
      // Discord と同じ規則：完了も削除も委員なら誰でも。
      canComplete: true,
      canDelete: true,
    };
  }

  private listReminders(me: Person, scope: 'mine' | 'all', now: number, people: Person[]) {
    const list = this.reminders
      .filter((r) => scope === 'all' || r.creator === me.taskUser || r.target === me.taskUser)
      .sort((a, b) => a.dueMs - b.dueMs)
      .map((r) => this.reminderView(r, people));
    return { reminders: list, snapshotAt: jstIso(now - 20_000) };
  }

  private createReminder(body: Record<string, unknown>, me: Person, now: number, people: Person[]): DemoJob {
    const text = cleanText(String(body.text ?? ''));
    const dueMs = Date.parse(String(body.due ?? ''));
    if (!text) throw new Refusal(400, 'VALIDATION', 'リマインドの内容を入力してください。');
    if (Number.isNaN(dueMs)) throw new Refusal(400, 'VALIDATION', '期限を読み取れませんでした。日付と時刻で指定してください。');
    if (dueMs < now - MINUTE) throw new Refusal(400, 'VALIDATION', '期限が過ぎています。これから先の日時を指定してください。');
    const target = body.targetId === undefined ? me : people.find((p) => p.id === body.targetId);
    if (!target) throw new Refusal(400, 'VALIDATION', '対象の委員が見つかりません。');
    if (body.channelId !== undefined && body.channelId !== REMINDER_CHANNEL.id) throw new Refusal(400, 'VALIDATION', '通知先のチャンネルが見つかりません。');
    const repeat = REMINDER_REPEATS.find((r) => r === body.repeat) ?? 'none';
    const reminder: StoredReminder = { id: this.reminderSeq++, text, dueMs, repeat, creator: me.taskUser, target: target.taskUser };
    this.reminders.push(reminder);
    return this.instantJob('remind', 'create', me.taskUser, body, now, {
      result: { text: '', files: [], message: 'リマインドを登録しました（デモのため、Discord には知らせません）。', reminder: this.reminderView(reminder, people) },
    });
  }

  private reminderAction(id: number, action: 'done' | 'delete', me: Person, now: number): DemoJob {
    const reminder = this.reminders.find((r) => r.id === id);
    if (!reminder) throw new Refusal(404, 'NOT_FOUND', 'リマインドが見つかりません。');
    let message = '削除しました。';
    if (action === 'done' && reminder.repeat !== 'none') {
      // 繰り返しは次の期限へ進める（今より後になるまで）。
      while (reminder.dueMs <= now) reminder.dueMs = nextDue(reminder.dueMs, reminder.repeat);
      message = `完了にしました。次の期限は ${jstIso(reminder.dueMs).slice(5, 16).replace('-', '/').replace('T', ' ')} です。`;
    } else {
      this.reminders = this.reminders.filter((r) => r.id !== id);
      if (action === 'done') message = '完了にしました。';
    }
    return this.instantJob('remind', action, me.taskUser, {}, now, { result: { text: '', files: [], message } });
  }

  /** 個人あての知らせ（メールの承認の知らせ）。記録するだけで、誰にも送らない。 */
  private notice(body: Record<string, unknown>, me: Person, now: number, people: Person[]): DemoJob {
    const ids = Array.isArray(body.targetIds) ? body.targetIds : [];
    const targets = people.filter((p) => ids.includes(p.id));
    const text = cleanText(String(body.text ?? ''));
    if (targets.length === 0 || !text || text.length > 1900) throw new Refusal(400, 'VALIDATION', '知らせを送れる委員がいないか、本文が正しくありません。');
    return this.instantJob('remind', 'notice', me.taskUser, body, now, {
      result: { text: '', files: [], message: `${targets.length} 人に知らせました（デモのため、実際には送っていません）。` },
    });
  }

  // ---- タスク候補

  private addCandidate(seed: CandidateSeed, createdMs: number, over: Partial<AssistantCandidate>, assigneeName: string | null): void {
    this.candidates.push({
      createdMs,
      candidate: {
        id: this.candidateSeq++,
        state: 'posted',
        decision: 'review',
        title: seed.title,
        description: seed.description,
        deadline: seed.deadlineDays === null ? null : jstDay(createdMs + seed.deadlineDays * DAY),
        departments: seed.departments,
        assigneeName,
        sources: seed.sources,
        taskNumber: null,
        discordUrl: null,
        createdAt: jstIso(createdMs),
        actions: ['ok', 'ng', 'done', 'return'],
        closedAs: null,
        ...over,
      },
    });
  }

  private listCandidates(state: 'open' | 'recent', now: number): AssistantCandidate[] {
    return this.candidates
      .filter((c) => (state === 'open' ? c.candidate.actions.length > 0 : c.createdMs >= now - 7 * DAY))
      .sort((a, b) => b.createdMs - a.createdMs)
      .map((c) => c.candidate);
  }

  private candidateAction(id: number, action: CandidateAction, body: Record<string, unknown>, me: Person, now: number): DemoJob {
    const stored = this.candidates.find((c) => c.candidate.id === id);
    if (!stored) throw new Refusal(404, 'NOT_FOUND', '候補が見つかりません。');
    const c = stored.candidate;
    if (!c.actions.includes(action)) throw new Refusal(409, 'CONFLICT', 'この候補には、いまはこの操作ができません。');
    if (action === 'return' && !cleanText(String(body.comment ?? ''))) throw new Refusal(400, 'VALIDATION', '差し戻すときは理由を入力してください。');
    const changes: Record<CandidateAction, { patch: Partial<AssistantCandidate>; message: string }> = {
      ok: { patch: { state: 'created', decision: 'ok' }, message: '起票しました（デモのため、タスクは作っていません）。' },
      ng: { patch: { state: 'rejected', decision: 'ng' }, message: '不要として閉じました。' },
      done: { patch: { state: 'rejected', decision: 'ng', closedAs: 'done' }, message: '完了済みとして閉じました。同じ候補は今後出しません。' },
      undo: { patch: { state: 'undone' }, message: '誤起票として閉じました（デモのため、タスクは変わりません）。' },
      return: { patch: { state: 'returned' }, message: '差し戻しました。' },
    };
    const change = changes[action];
    // RACI の案（2026-12-19）：画面で外さなかったものを入れた、と答える（デモのため、タスクは作らない）
    const kept = action === 'ok' && c.raci ? demoRaciKept(c.raci, body.raci) : [];
    const message = kept.length > 0 ? `${change.message}RACI の案から入れたもの：${kept.join('／')}` : change.message;
    const { raci: _raci, ...rest } = c;
    void _raci;
    stored.candidate = { ...rest, ...change.patch, actions: [] };
    return this.instantJob('screening', action, me.taskUser, body, now, { result: { text: '', files: [], message, taskNumber: null } });
  }

  private startRun(me: Person, now: number): DemoJob {
    this.advanceRun(now, false);
    if (this.run) {
      return this.instantJob('screening', 'run', me.taskUser, {}, now, { error: { code: 'REJECTED', message: 'タスク候補の抽出はもう依頼されています。始まるまでお待ちください。' } });
    }
    this.run = { requestedMs: now, startedMs: null, looks: 0 };
    this.screening = { ...this.screening, state: 'requested', requestedAt: jstIso(now), requestedBy: me.name };
    return this.instantJob('screening', 'run', me.taskUser, {}, now, {
      result: { text: '', files: [], message: 'タスク候補の抽出を依頼しました（デモ：合成の候補を足します）。終わるとこの一覧に出ます。', taskNumber: null },
    });
  }

  /** 手で始めた抽出を、経過時間と一覧を読まれた回数から進める。終わると合成の候補を 1 件足す。 */
  private advanceRun(now: number, look: boolean): void {
    const run = this.run;
    if (!run) return;
    if (look) run.looks += 1;
    const elapsed = now - run.requestedMs;
    const step = Math.max(elapsed >= SCREENING_DONE_MS ? 2 : elapsed >= SCREENING_RUN_MS ? 1 : 0, Math.min(run.looks, 2));
    if (step >= 1 && run.startedMs === null) {
      run.startedMs = now;
      this.screening = { ...this.screening, state: 'running', lastRun: { startedAt: jstIso(now), finishedAt: null, status: 'running', messages: 0, candidates: 0, auto: 0, review: 0 } };
    }
    if (step < 2) return;
    const found = this.runPool.shift();
    if (found) this.addCandidate(found, now, {}, null);
    this.screening = {
      canRun: true,
      state: 'idle',
      requestedAt: null,
      requestedBy: null,
      lastRun: { startedAt: jstIso(run.startedMs ?? now), finishedAt: jstIso(now), status: 'ok', messages: 6, candidates: found ? 1 : 0, auto: 0, review: found ? 1 : 0 },
      backlog: 0,
      acceptsRoster: true,
      acceptsPosts: true,
    };
    this.run = null;
  }

  // ---- AI のモデル（meta に ai が無いので画面からは呼ばれない。来たら記録だけ）

  private aiModel(body: Record<string, unknown>, me: Person) {
    if (!me.admin) throw new Refusal(403, 'FORBIDDEN', '既定のモデルを替えられるのは役員だけです。');
    const model = String(body.model ?? '');
    if (!AI_MODEL_ID.test(model)) throw new Refusal(400, 'VALIDATION', 'モデルの指定が正しくありません。');
    return { change: { id: String(body.clientOperationId ?? ''), state: 'done', model, previous: 'auto' } };
  }

  // ---- 最初から入れておくデータ（起動時刻からの相対）

  private seed(start: number): void {
    const people = this.persons();
    if (people.length === 0) return;
    // 0 番は全権限デモのタスクの利用者（いれば）、ほかは対応表の順。人数が少なければ回して使う。
    const cast = [...people.filter((p) => p.taskUser === TASK_FULL_USER), ...people.filter((p) => p.taskUser !== TASK_FULL_USER)];
    const who = (i: number) => cast[i % cast.length]!;
    const done = (createdMs: number) => ({ finishedMs: createdMs + 40_000 });

    // 依頼の履歴（11 件。質問 5・文書 4・画像 1・タスクの下書き 1、うち 1 件は失敗の例）
    const history: { by: number; at: number; kind: 'ask' | 'doc' | 'image' | 'taskdraft'; input: Record<string, unknown>; failed?: boolean }[] = [
      { by: 1, at: jstAt(start, -3, '10:15'), kind: 'ask', input: { question: '受付は何時から開けますか', model: 'auto', effort: 'auto' } },
      { by: 0, at: jstAt(start, -3, '14:00'), kind: 'doc', input: { docType: 'notice', content: '新しい委員向けの説明会の案内。日時と場所と持ち物を書く。', format: 'md', useSources: true, model: 'auto' } },
      { by: 2, at: jstAt(start, -2, '09:30'), kind: 'ask', input: { question: '物品の貸出はどこで予約しますか', model: 'auto', effort: 'auto' } },
      {
        by: 0,
        at: jstAt(start, -2, '16:20'),
        kind: 'doc',
        input: {
          docType: 'mail',
          content: composeMailRequest({ to: 'サンプル備品レンタル（架空）', sender: '実行委員会 会場課', relation: 'first', purpose: '当日使うテント 4 張りを借りたいので、見積もりをお願いしたい。受け渡しは前日の午後を希望。' }),
          format: 'txt',
          useSources: false,
          model: 'auto',
        },
      },
      { by: 3, at: jstAt(start, -1, '11:00'), kind: 'ask', input: { question: '立て替えた費用の精算はどうすればいいですか', model: 'auto', effort: 'auto' } },
      { by: 1, at: jstAt(start, -1, '18:40'), kind: 'doc', input: { docType: 'minutes', content: '企画課の部会。展示の配置と、当番の決め方を話した。', format: 'md', useSources: true, model: 'auto' } },
      { by: 2, at: start - 20 * HOUR, kind: 'image', input: { prompt: 'ポスターの背景に使う、春らしい淡い色の帯', aspect: '3:4' } },
      { by: 0, at: start - 6 * HOUR, kind: 'taskdraft', input: taskDraftSeedInput(cast) },
      { by: 0, at: start - 3 * HOUR, kind: 'ask', input: { question: '会場の使用許可はいつまでに申請しますか', model: 'auto', effort: 'auto' } },
      { by: 2, at: start - 2 * HOUR, kind: 'doc', input: { docType: 'request', content: '近くの商店会に、ポスターの掲示をお願いする文面。', format: 'docx', useSources: false, model: 'auto' } },
      { by: 1, at: start - 40 * MINUTE, kind: 'ask', input: { question: '雨が降ったときの受付の場所はどこですか', model: 'auto', effort: 'auto' }, failed: true },
    ];
    for (const h of history) {
      const error = h.failed ? { code: 'UNAVAILABLE', message: 'デモの例：Bot が混み合っていたため、処理できませんでした。もう一度依頼してください。' } : undefined;
      this.addJob(h.kind, who(h.by).taskUser, h.input, h.at, { ...done(h.at), ...(error ? { error } : {}) });
    }

    // リマインド（8 件。全権限デモの分は 期限超過 1・今日 1・7 日以内 3・それより先 1）
    const reminders: { text: string; days: number; time: string; repeat: ReminderRepeat; creator: number; target: number }[] = [
      { text: 'ポスターの最終確認を広報課に送る', days: -1, time: '18:00', repeat: 'none', creator: 0, target: 0 },
      { text: '会場の鍵を守衛室で受け取る', days: 0, time: '23:30', repeat: 'weekly', creator: 1, target: 0 },
      { text: '物品の数を数えて記録する', days: 1, time: '12:00', repeat: 'none', creator: 0, target: 1 },
      { text: 'テントの借用書を返送する', days: 2, time: '15:00', repeat: 'none', creator: 2, target: 2 },
      { text: '役員会の資料を共有フォルダに置く', days: 3, time: '19:00', repeat: 'weekly', creator: 0, target: 0 },
      { text: '名札の印刷を頼む', days: 4, time: '12:00', repeat: 'none', creator: 3, target: 1 },
      { text: '出店団体への案内メールを送る', days: 5, time: '10:00', repeat: 'none', creator: 2, target: 0 },
      { text: '会計の中間報告をまとめる', days: 9, time: '17:00', repeat: 'monthly', creator: 0, target: 3 },
    ];
    for (const r of reminders) {
      this.reminders.push({ id: this.reminderSeq++, text: r.text, dueMs: jstAt(start, r.days, r.time), repeat: r.repeat, creator: who(r.creator).taskUser, target: who(r.target).taskUser });
    }

    // タスク候補（7 件。承認待ち 3・自動起票 1・閉じたもの 3）
    const c = CANDIDATE_SEEDS;
    this.addCandidate(c[0]!, start - 26 * HOUR, {}, who(1).name);
    // RACI の案（2026-12-19）：担当が原文にある候補は A・C・I だけ、無い候補は R も
    // 根拠の中身（details）とほかの候補（alternatives）は 2026-12-27
    const person = (i: number, role: string, basis: CandidateRaciBasis[], details: string[], facts: string): CandidateRaciEntry => ({ key: `${role}:user:${who(i).taskUser}`, kind: 'user', id: who(i).taskUser, name: who(i).name, facts, basis, details });
    const dept = (key: string, name: string, role: string): CandidateRaciEntry => ({ key: `${role}:dept:${key}`, kind: 'dept', id: key, name, facts: null, basis: ['scope'], details: ['担当範囲'] });
    this.addCandidate(c[1]!, start - 6 * HOUR, {
      raci: {
        responsible: null,
        // 副担当（R補）は、差し戻しか原文で名前の挙がった人だけ（2026-12-28）
        helpers: [person(1, 'H', ['comment'], ['差し戻しで指定'], '会場課｜主担当 1・副担当 2')],
        accountable: [person(0, 'A', ['post', 'talk', 'raci'], ['内務部長', '根拠で発言（#内務部 09/24 19:20）', 'この部局のタスクで承認 3'], '役員会・内務部｜主担当 3・副担当 1・期限超過 1')],
        consulted: [person(3, 'C', ['task', 'dept'], ['似たタスク #4「テントの借用を申し込む」の主担当'], '内務部｜主担当 1・副担当 0')],
        informed: [],
        alternatives: { responsible: [], accountable: [dept('naimu', '内務部', 'A')], consulted: [], informed: [dept('yakuin', '役員会', 'I')] },
      },
    }, who(2).name);
    this.addCandidate(c[2]!, start - 2 * HOUR, {
      raci: {
        responsible: person(1, 'R', ['task', 'history', 'dept'], ['似たタスク #7「机と椅子の数を数える」の主担当', '担当したタスク 会場課 2'], '会場課｜主担当 1・副担当 2'),
        accountable: [person(0, 'A', ['post', 'raci'], ['内務部長', 'この部局のタスクで承認 2'], '役員会・内務部｜主担当 3・副担当 1・期限超過 1')],
        consulted: [],
        informed: [dept('yakuin', '役員会', 'I')],
        alternatives: {
          responsible: [person(3, 'R', ['dept', 'active'], ['この部局の部屋で直近 30 日に 6 回発言'], '内務部｜主担当 1・副担当 0')],
          accountable: [dept('kaijo', '会場課', 'A')],
          consulted: [person(2, 'C', ['history'], ['担当したタスク 会場課 1'], '広報課｜主担当 2・副担当 0')],
          informed: [],
        },
      },
    }, null);
    this.addCandidate(c[3]!, start - 2 * DAY, { state: 'created', decision: 'auto', actions: ['undo', 'return'] }, who(3).name);
    this.addCandidate(c[4]!, start - 3 * DAY, { state: 'rejected', decision: 'ng', actions: [], closedAs: 'done' }, who(0).name);
    this.addCandidate(c[5]!, start - 4 * DAY, { state: 'rejected', decision: 'ng', actions: [] }, null);
    this.addCandidate(c[6]!, start - 5 * DAY, { state: 'returned', decision: 'review', actions: [] }, who(1).name);
  }
}

/** 全データのデモの Bot タブ：模擬の Bot ホストにつないだクライアント（鍵は起動ごとの乱数。署名は誰も確かめない）。 */
export function demoAssistantRuntime(options: DemoBotHostOptions): AssistantRuntime & { host: DemoBotHost } {
  const host = new DemoBotHost(options);
  return { client: new AssistantServiceClient({ baseUrl: DEMO_BOT_ORIGIN, key: randomBytes(32), fetchImpl: host.fetch }), bridge: options.bridge, host };
}

// ---- 合成の答え

const PROGRESS: Record<'ask' | 'doc' | 'image' | 'taskdraft', string> = {
  ask: '資料を探しています…（デモ）',
  doc: '文書を作成しています…（デモ）',
  image: '画像を作成しています…（デモ）',
  taskdraft: 'タスクの分け方と担当の案を考えています…（デモ）',
};

interface MadeFile {
  name: string;
  mime: string;
  body: Buffer;
}

/** 質問の言葉で選ぶ定型の答え（合成）。 */
const ASK_TOPICS: readonly { match: RegExp; title: string; lines: string[] }[] = [
  { match: /受付|入場|開場|名札/, title: '受付と開場', lines: ['受付は 9:00 に開き、10:00 に一般の入場を始める想定です。', '受付には 2 人を置き、名簿と名札を前日までに用意します。'] },
  { match: /予算|会計|費用|精算|立て替|領収/, title: '費用と精算', lines: ['立て替えた費用は、領収書を添えて会計の画面から申請します。', '1 件 5,000 円を超える買い物は、前もって会計課に相談します。'] },
  { match: /物品|備品|貸出|テント|机|椅子/, title: '物品の貸出', lines: ['物品は「物品貸出」の画面から予約します。', '返すときは数を数えてから、使った日のうちに戻します。'] },
  { match: /会場|教室|部屋|講堂|許可|鍵/, title: '会場', lines: ['会場の使用許可は、使う日の 2 週間前までに申請します。', '鍵の受け取りと返却は、守衛室で記録します。'] },
  { match: /広報|ポスター|告知|チラシ|掲示/, title: '広報', lines: ['告知の文面は、広報課が確かめてから出します。', 'ポスターは、掲示板ごとに許可を取ってから貼ります。'] },
  { match: /期限|締切|いつまで|日程|スケジュール/, title: '期限', lines: ['期限は、カレンダーとタスクの期限で確かめられます。', '近い期限は、ホームの「近づいている予定と期限」に出ます。'] },
  { match: /雨|天気|中止/, title: '雨の日の対応', lines: ['雨のときは、受付を屋根のある入口に移す想定です。', '中止するかどうかは、前日の 18:00 に役員会で決めます。'] },
];

function askAnswer(input: Record<string, unknown>): { result: AssistantJobResult; files: MadeFile[] } {
  const question = cleanText(String(input.question ?? ''));
  const topic = ASK_TOPICS.find((t) => t.match.test(question));
  const lines = topic?.lines ?? ['委員会の資料に、近い内容の申し送りがありました（合成）。', '決まっていない点は、担当の部局に確かめてください。'];
  const text = [MOCK_LINE, `**${topic?.title ?? 'ご質問の件'}について**`, ...lines.map((l) => `- ${l}`), '-# 参照: 申し送りの資料（合成データ）'].join('\n');
  const format = input.format;
  if (format !== 'md' && format !== 'txt' && format !== 'docx') return { result: { text, files: [] }, files: [] };
  const plain = [`# ${topic?.title ?? 'ご質問の件'}について`, '', `質問：${question}`, '', ...lines.map((l) => `- ${l}`), '', '（デモの模擬の回答です。AI には接続していません。）'].join('\n');
  const note = format === 'docx' ? '\n-# デモのため、Word ではなく Markdown で作成しました。' : '';
  return { result: { text: `${text}${note}`, files: [] }, files: [textFile(format === 'txt' ? '回答.txt' : '回答.md', plain)] };
}

const DOC_BODIES: Record<string, (content: string) => string> = {
  request: (c) => ['# ご依頼（たたき台）', '', '【相手先】御中', '', '平素よりお世話になっております。', c, 'つきましては、下記のとおりご協力をお願い申し上げます。', '', '- 日時：【日時】', '- 内容：【内容】', '- 連絡先：【担当者】', '', '以上'].join('\n'),
  notice: (c) => ['# お知らせ（たたき台）', '', c, '', '- 日時：【日時】', '- 場所：【場所】', '- 持ち物：【持ち物】', '', '分からない点は【担当】まで聞いてください。'].join('\n'),
  report: (c) => ['# 報告書（たたき台）', '', '## 概要', c, '', '## 結果', '- 【結果 1】', '- 【結果 2】', '', '## 次に向けて', '- 【直したい点】'].join('\n'),
  minutes: (c) => ['# 議事録（たたき台）', '', '- 日時：【日時】', '- 出席：【出席者】', '', '## 議題', c, '', '## 決まったこと', '- 【決まったこと】', '', '## 宿題', '- 【担当】：【内容】（【期限】まで）'].join('\n'),
  free: (c) => ['# 文書（たたき台）', '', c].join('\n'),
};

function docAnswer(input: Record<string, unknown>): { result: AssistantJobResult; files: MadeFile[] } {
  const docType = String(input.docType ?? 'free');
  const content = cleanText(String(input.content ?? ''));
  if (docType === 'mail') return mailAnswer(content);
  // 送る前の校閲・ファクトチェック（メール・公式LINE の BotReview）。依頼の先頭が【依頼】で、校閲を頼む文。
  if (content.startsWith('【依頼】') && content.includes('校閲')) {
    const text = [
      MOCK_LINE,
      '**校閲・ファクトチェック（デモ）**',
      '1. 誤字・脱字・敬語：なし（模擬の確認です）',
      '2. 事実の確認：日付と曜日が合っているか、カレンダーで確かめてください（資料とは照らしていません）',
      '3. 読みやすさ：最初の 2 行で用件が分かるかを確かめてください',
      '4. 書きかけ・誤解されうる点：【 】が残っていないかを確かめてください',
      '-# 実際の校閲は、運用の Bot（AI）が行います。',
    ].join('\n');
    return { result: { text, files: [] }, files: [] };
  }
  const label = DOC_TYPES.find((t) => t.id === docType)?.name ?? '文書';
  const body = (DOC_BODIES[docType] ?? DOC_BODIES.free!)(content);
  const format = input.format;
  const lines = [MOCK_LINE, `**${label}のたたき台を作成しました。**`, '-# 【 】の部分を書き換えてから使ってください。'];
  if (format === 'docx') lines.push('-# デモのため、Word ではなく Markdown で作成しました。');
  return { result: { text: lines.join('\n'), files: [] }, files: [textFile(format === 'txt' ? '文書.txt' : '文書.md', body)] };
}

/** メールの草案（運用の /mail と同じ形：前置きの小さい行のあと「件名：」の行、本文）。 */
function mailAnswer(content: string): { result: AssistantJobResult; files: MadeFile[] } {
  const request = parseMailRequest(content);
  const to = request?.to || '【相手】';
  const purpose = request?.purpose || content;
  const sender = /【差出人】(.+)/.exec(content)?.[1]?.trim() ?? '';
  const reply = content.includes('【届いたメール');
  const head = cleanText(purpose.split(/[。\n]/)[0] ?? '').slice(0, 30) || 'ご相談';
  const subject = reply ? `Re: ${head}について` : `${head}について`;
  const body = [
    to,
    '',
    reply ? 'ご連絡ありがとうございます。' : 'はじめてご連絡いたします。',
    `${sender || '【差出人】'}の【氏名】です。`,
    '',
    purpose,
    '',
    'ご都合のよい日時をお知らせいただけますと幸いです。',
    'どうぞよろしくお願いいたします。',
    '',
    sender || '【差出人】',
    '【氏名】',
  ].join('\n');
  const text = [`✉️ **${subject}**(メールの草案)`, MOCK_LINE, '-# 要記入: 【氏名】', '', `件名：${subject}`, '', body].join('\n');
  return { result: { text, files: [] }, files: [textFile('メール.txt', `件名：${subject}\n\n${body}`)] };
}

const IMAGE_SIZES: Record<string, [number, number]> = { '1:1': [256, 256], '16:9': [320, 180], '9:16': [180, 320], '4:3': [288, 216], '3:4': [216, 288] };
const PALETTES: readonly [number[], number[]][] = [
  [[250, 214, 222], [255, 244, 214]],
  [[208, 232, 242], [232, 222, 248]],
  [[214, 240, 220], [252, 236, 208]],
  [[255, 226, 204], [222, 214, 246]],
];

function imageAnswer(input: Record<string, unknown>): { result: AssistantJobResult; files: MadeFile[] } {
  const prompt = String(input.prompt ?? '');
  const [width, height] = IMAGE_SIZES[String(input.aspect ?? '1:1')] ?? [256, 256];
  let hash = 0;
  for (const ch of prompt) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
  const [from, to] = PALETTES[hash % PALETTES.length]!;
  const text = [MOCK_LINE, '-# 画像の生成には接続していないため、色の帯だけの画像です。'].join('\n');
  return { result: { text, files: [] }, files: [{ name: '画像.png', mime: 'image/png', body: demoPng(width, height, from, to) }] };
}

const textFile = (name: string, text: string): MadeFile => ({
  name,
  mime: name.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8',
  body: Buffer.from(text, 'utf8'),
});

// ---- タスクの下書き（taskdraft、契約 §9）：概略を区切りで分け、持ちの少ない人から順に担当の案を出す（AI は使わない）

interface RosterLike {
  id: string;
  name: string;
  departments: string[];
  lead: number;
  helper: number;
  overdue: number;
}

const TASK_USER_ID = /^[a-z0-9-]{1,64}$/;
const DEPARTMENT = /^[a-z]{2,16}$/;

function rosterOf(input: Record<string, unknown>): RosterLike[] {
  const raw = Array.isArray(input.roster) ? (input.roster as Partial<RosterLike>[]) : [];
  return raw
    .filter((r) => typeof r.id === 'string' && TASK_USER_ID.test(r.id) && typeof r.name === 'string')
    .map((r) => ({
      id: r.id!,
      name: r.name!,
      departments: Array.isArray(r.departments) ? r.departments.filter((d): d is string => typeof d === 'string') : [],
      lead: Number(r.lead) || 0,
      helper: Number(r.helper) || 0,
      overdue: Number(r.overdue) || 0,
    }));
}

function splitOverview(overview: string): string[] {
  const pieces = overview
    .split(/[\n。．、，,;；]/)
    .map((p) => cleanText(p).replace(/(まで|など)$/, ''))
    .filter((p) => p.length > 0);
  return [...new Set(pieces)];
}

export function taskDraftFor(input: Record<string, unknown>, now: number): TaskDraft {
  const today = jstDay(now);
  const limit = jstDay(now + 5 * 366 * DAY);
  const wanted = typeof input.deadline === 'string' ? input.deadline : null;
  const deadline = wanted && /^\d{4}-\d{2}-\d{2}$/.test(wanted) && wanted >= today && wanted <= limit ? wanted : null;
  const hinted = Array.isArray(input.tags) ? input.tags.filter((t): t is string => typeof t === 'string' && DEPARTMENT.test(t)) : [];
  const parentRaw = input.parent && typeof input.parent === 'object' ? (input.parent as { id?: unknown; title?: unknown }) : null;
  const parentTask = parentRaw && typeof parentRaw.id === 'string' && TASK_USER_ID.test(parentRaw.id) ? { id: parentRaw.id, title: String(parentRaw.title ?? '').slice(0, TASK_LIMITS.titleMax) } : null;
  const pieces = splitOverview(String(input.overview ?? ''));
  const topic = pieces[0] ?? '依頼の内容';
  const steps = pieces.length >= 3 ? pieces.slice(1) : pieces.length === 2 ? pieces : [`${topic}の段取りを決める`, `${topic}に要る物と人をそろえる`, `${topic}のあとの片付けと報告`];

  const roster = rosterOf(input);
  const load = new Map(roster.map((r) => [r.id, r.lead + r.helper]));
  const facts = (r: RosterLike) => `${r.departments.join('・') || '所属なし'}｜主担当 ${r.lead}・副担当 ${r.helper}・期限超過 ${r.overdue}`;
  const ranked = () => [...roster].sort((a, b) => load.get(a.id)! - load.get(b.id)! || a.overdue - b.overdue || a.name.localeCompare(b.name, 'ja'));
  const item = (title: string, withHelper: boolean): TaskDraftItem => {
    const order = ranked();
    const lead = order[0] ?? null;
    if (lead) load.set(lead.id, load.get(lead.id)! + 1);
    const helper = withHelper ? (order[1] ?? null) : null;
    if (helper) load.set(helper.id, load.get(helper.id)! + 1);
    const tags = hinted.length > 0 ? hinted : (lead?.departments.filter((d) => DEPARTMENT.test(d)).slice(0, 1) ?? []);
    const alternatives: TaskDraftPerson[] = order.slice(helper ? 2 : 1, helper ? 4 : 3).map((r) => ({ id: r.id, name: r.name, facts: facts(r) }));
    return {
      title: title.slice(0, TASK_LIMITS.titleMax),
      tags: tags.length > 0 ? tags : ['kikaku'],
      deadline,
      purpose: `${topic}を予定どおりに進めるため。`,
      deliverable: `${title}が済んだことの記録（写真・一覧など）。`,
      completionCriteria: `${title}が終わり、担当の部局に報告したこと。`,
      openQuestions: '予算と人数の上限（デモの例）。',
      assigneeId: lead?.id ?? null,
      assigneeName: lead?.name ?? null,
      assigneeBy: lead ? 'rule' : null,
      assigneeFacts: lead ? facts(lead) : '',
      reason: lead ? 'デモ：持っているタスクの少ない人から順に選びました（AI は使っていません）。' : '',
      helperIds: helper ? [helper.id] : [],
      helperNames: helper ? [helper.name] : [],
      alternatives,
    };
  };
  const parent = !parentTask && steps.length >= 2 ? item(pieces.length >= 3 ? topic : `${topic}（全体）`, false) : null;
  const items = steps.map((s, i) => item(s, i === 0 && roster.length >= 3));
  return {
    parent,
    items,
    notes: 'デモの模擬の下書きです。AI には接続していないため、概略を「、」や「。」で区切ってタスクにし、持っているタスクの少ない人から順に担当の案を出しています。',
    questions: ['予算の上限は決まっていますか。', '当日に動ける人数は何人ですか。'],
    parentTask,
    sources: input.useSources === false ? [] : [{ label: '前年度の申し送り（合成）', excerpt: '準備は 1 週間前から始め、前日に最終確認をした。' }],
    model: 'デモ（AI なし）',
  };
}

/** 最初から入れておく下書きの依頼（全権限デモの分。名簿は委員の一覧から作る）。 */
function taskDraftSeedInput(cast: Person[]): Record<string, unknown> {
  return {
    overview: '前日の準備。会場の設営、受付の名札の印刷、物品の搬入まで。',
    deadline: null,
    tags: [],
    parent: null,
    useSources: true,
    roster: cast.map((p, i) => ({ id: p.taskUser, name: p.name, departments: [], lead: i % 3, helper: 0, overdue: 0, history: [] })),
    openTasks: [],
  };
}

// ---- タスク候補の合成データ

const CANDIDATE_SEEDS: readonly CandidateSeed[] = [
  { title: '受付の名札を用意する', description: '受付で配る名札を人数分用意する。名簿と突き合わせる。', deadlineDays: 6, departments: ['kikaku'], sources: [{ label: '企画課の部会の議事録（合成）', excerpt: '名札は前日までに印刷しておく。' }] },
  { title: '出店団体に搬入の時間を知らせる', description: '搬入の時間帯を決めて、出店団体の窓口に知らせる。', deadlineDays: 4, departments: ['naimu'], sources: [{ label: '#出店 のやり取り（合成）', excerpt: '搬入の時間がまだ決まっていない、という質問が来ている。' }] },
  { title: '救護室の備品を確かめる', description: '救急箱の中身と、担架の数を確かめる。', deadlineDays: null, departments: ['kaijo'], sources: [] },
  { title: '掲示の許可を取り直す', description: '掲示板の使用許可の期限が切れるので、取り直す。', deadlineDays: 7, departments: ['kouhou'], sources: [{ label: '#広報 のやり取り（合成）', excerpt: '掲示板の許可が今月末で切れる。' }] },
  { title: 'ゴミ袋を買い足す', description: '45L のゴミ袋を 2 箱買い足す。', deadlineDays: 3, departments: ['kaijo'], sources: [] },
  { title: '前年度の写真を整理する', description: '前年度の写真をフォルダに分ける。', deadlineDays: null, departments: ['kouhou'], sources: [] },
  { title: '看板の位置を決める', description: '正門と案内所の看板の位置を決める。', deadlineDays: 10, departments: ['kikaku'], sources: [{ label: '役員会の議事録（合成）', excerpt: '看板の位置は会場課と相談する。' }] },
];

/** 手で始めた抽出が見つける候補（順に 1 件ずつ）。 */
const RUN_FINDS: readonly CandidateSeed[] = [
  { title: '当日の連絡先の一覧を更新する', description: '持ち場ごとの連絡先を一覧にして、全員に配る。', deadlineDays: 5, departments: ['soumu'], sources: [{ label: '#全体連絡 のやり取り（合成）', excerpt: '当日の連絡先が去年のままになっている。' }] },
  { title: '雨の日の動線を決める', description: '雨のときの受付と待機の場所を決め、案内の掲示を用意する。', deadlineDays: 8, departments: ['kaijo'], sources: [] },
  { title: '片付けの当番表を作る', description: '最終日の片付けの持ち場と時間を決める。', deadlineDays: 9, departments: ['naimu'], sources: [] },
];

// ---- 小さな道具

/** 起票で入る RACI の案の項目（外した鍵を除き、ほかの候補から選んだ鍵を足す）。デモの答えの文に使う。 */
function demoRaciKept(raci: CandidateRaci, choice: unknown): string[] {
  if (!choice || typeof choice !== 'object') return [];
  const keys = (value: unknown) => new Set(Array.isArray(value) ? value.filter((k) => typeof k === 'string') : []);
  const skip = keys((choice as { skip?: unknown }).skip);
  const pick = keys((choice as { pick?: unknown }).pick);
  const out: string[] = [];
  for (const [role, word] of [['responsible', '主担当'], ['helpers', '副担当'], ['accountable', '承認'], ['consulted', '相談'], ['informed', '報告']] as const) {
    const own = role === 'responsible' ? (raci.responsible ? [raci.responsible] : []) : (raci[role] ?? []);
    const names = [...own.filter((e) => !skip.has(e.key)), ...(raci.alternatives?.[role] ?? []).filter((e) => pick.has(e.key))].map((e) => e.name);
    if (names.length > 0) out.push(`${word} ${names.join('・')}`);
  }
  return out;
}

function nextDue(ms: number, repeat: ReminderRepeat): number {
  if (repeat === 'daily') return ms + DAY;
  if (repeat === 'weekly') return ms + 7 * DAY;
  const d = new Date(ms + JST_OFFSET);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return d.getTime() - JST_OFFSET;
}

function bigrams(text: string): string[] {
  const t = text.replace(/\s+/g, '');
  const out: string[] = [];
  for (let i = 0; i < t.length - 1; i += 1) out.push(t.slice(i, i + 2));
  return out;
}

/** 文字の 2-gram の近さ（Dice 係数、0〜1）。 */
function similarity(a: string, b: string): number {
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.length === 0 || right.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const g of right) counts.set(g, (counts.get(g) ?? 0) + 1);
  let hits = 0;
  for (const g of left) {
    const n = counts.get(g) ?? 0;
    if (n > 0) {
      hits += 1;
      counts.set(g, n - 1);
    }
  }
  return (2 * hits) / (left.length + right.length);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** 上から下へ 2 色がうつる帯の PNG（合成の画像）。真ん中に明るい帯を 1 本入れる。 */
export function demoPng(width: number, height: number, from: number[], to: number[]): Buffer {
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  for (let y = 0; y < height; y += 1) {
    const t = height > 1 ? y / (height - 1) : 0;
    const band = Math.abs(y - height / 2) < height / 12;
    for (let x = 0; x < width; x += 1) {
      for (let k = 0; k < 3; k += 1) {
        const v = Math.round(from[k]! + (to[k]! - from[k]!) * t);
        raw[y * row + 1 + x * 3 + k] = band ? Math.min(255, v + 18) : v;
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // ビット深度
  header[9] = 2; // RGB
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', header), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}
