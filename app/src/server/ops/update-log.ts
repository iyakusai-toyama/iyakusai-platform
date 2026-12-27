import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { shortCommit, type AppUpdateChange, type AppUpdateFile, type AppUpdateStatus, type AppUpdateVersion } from '../../shared/app-update.js';
import {
  UPDATE_HOWS,
  UPDATE_LOG_LIMITS,
  UPDATE_PRECISIONS,
  UPDATE_RESULTS,
  UPDATE_TARGETS,
  type UpdateLogFileState,
  type UpdateLogItem,
  type UpdateLogResponse,
} from '../../shared/update-log.js';
import { DomainError, type User } from '../domain/types.js';
import { writeFileDurable } from '../durable-file.js';

// ログ › システムの更新 (2026-12-12; ../../../docs/update-log.md). Two files in the mail folder, one writer each:
//  - update-log.json: the record of changes (the past, and what the person in charge changed by hand: the Bot, the
//    website, a deploy kit). The host's tool places it whole (ops/update-log/, holding the deploy lock); the app only
//    reads it, again whenever it changed (no restart). A file that cannot be read is not used in part: the screen says
//    why and shows the button's runs alone.
//  - update-runs.json: the runs of 設定 › システムの更新's button, recorded by the app itself (the host's history.jsonl is
//    outside the container: docs/contracts/app-update.md "ホストの記録とは別物"). A finished run (done or failed) of
//    status.json is added once, by its request id; the changes it brought are the list available.json showed when the
//    request was written (kept with the request, since available.json moves on and the app is replaced by the run).
// Both are small JSON files the app's backup keeps. Neither holds a secret: dates, versions, pull requests' numbers and
// titles (public on GitHub), the result and who pressed the button.

export const UPDATE_LOG_FILE = 'update-log.json';
export const UPDATE_RUNS_FILE = 'update-runs.json';

const ID = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const REQUEST_ID = /^[0-9a-f]{32}$/;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const text = (max: number) => z.string().max(max).refine((s) => !CONTROLS.test(s), '制御文字が入っています');
const line = (max: number) => text(max).refine((s) => !/[\r\n]/.test(s), '改行が入っています');

const entrySchema = z.strictObject({
  id: z.string().regex(ID, 'id は英小文字・数字・「.」「_」「-」の 80 字まで（先頭は英数字）'),
  at: z.iso.datetime({ offset: true, message: 'at は時差つきの日時（例 2026-12-12T09:30:00+09:00）' }),
  precision: z.enum(UPDATE_PRECISIONS).optional(),
  target: z.enum(UPDATE_TARGETS),
  title: line(UPDATE_LOG_LIMITS.title).refine((s) => s.trim().length > 0, '題が空です'),
  detail: text(UPDATE_LOG_LIMITS.detail).optional(),
  from: line(UPDATE_LOG_LIMITS.version).optional(),
  to: line(UPDATE_LOG_LIMITS.version).optional(),
  prs: z
    .array(z.strictObject({ number: z.number().int().min(1).max(1_000_000), title: line(UPDATE_LOG_LIMITS.prTitle) }))
    .max(UPDATE_LOG_LIMITS.prs)
    .optional(),
  result: z.enum(UPDATE_RESULTS).optional(),
  how: z.enum(UPDATE_HOWS).optional(),
  by: line(UPDATE_LOG_LIMITS.by).optional(),
  /** The button's request this record is about (its run recorded by the app is then not shown twice). */
  requestId: z.string().regex(REQUEST_ID).optional(),
});
export type UpdateLogEntry = z.infer<typeof entrySchema>;

const fileSchema = z.strictObject({
  version: z.literal(1),
  updatedAt: z.iso.datetime({ offset: true }).optional(),
  entries: z.array(entrySchema).max(UPDATE_LOG_LIMITS.entries),
});
export type UpdateLogFile = z.infer<typeof fileSchema>;

/** Where in the file a problem is, in words (entries[3].at). */
function wherePath(path: PropertyKey[]): string {
  return path.map((p, i) => (typeof p === 'number' ? `[${p}]` : `${i > 0 ? '.' : ''}${String(p)}`)).join('');
}

/** Reads update-log.json's text: the file, or why it cannot be used (one sentence, the first problem). */
export function parseUpdateLog(raw: string): { ok: true; file: UpdateLogFile } | { ok: false; reason: string } {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'JSON として読めません。' };
  }
  const parsed = fileSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue ? wherePath(issue.path) : '';
    return { ok: false, reason: `形が正しくありません（${where ? `${where}：` : ''}${issue?.message ?? '不明'}）。` };
  }
  const seen = new Set<string>();
  for (const e of parsed.data.entries) {
    if (seen.has(e.id)) return { ok: false, reason: `同じ id が 2 回あります（${e.id}）。` };
    seen.add(e.id);
  }
  return { ok: true, file: parsed.data };
}

export function entryItem(e: UpdateLogEntry): UpdateLogItem {
  return {
    id: e.id,
    at: e.at,
    precision: e.precision ?? 'minute',
    target: e.target,
    title: e.title.trim(),
    detail: e.detail?.trim() || null,
    from: e.from?.trim() || null,
    to: e.to?.trim() || null,
    prs: e.prs ?? [],
    otherCommits: 0,
    result: e.result ?? 'done',
    how: e.how ?? 'manual',
    by: e.by?.trim() || null,
    source: 'record',
  };
}

// ---- update-runs.json (the app's own record of the button's runs)

interface StoredRun {
  requestId: string;
  phase: 'done' | 'failed';
  message: string;
  from: AppUpdateVersion;
  to: AppUpdateVersion | null;
  requestedBy: string;
  startedAt: string;
  finishedAt: string | null;
  /** The changes available.json listed when the request was written; null when this app did not write it. */
  changes: AppUpdateChange[] | null;
}

interface StoredPending {
  requestId: string;
  commit: string;
  at: string;
  changes: AppUpdateChange[];
}

interface StoredRuns {
  version: 1;
  runs: StoredRun[];
  pending: StoredPending[];
}

const versionSchema = z.object({ tag: z.string().max(300), commit: z.string().max(64) });
const changeSchema = z.object({ commit: z.string().max(64), pr: z.number().int().nullable(), title: z.string().max(500) });
const runsSchema = z.object({
  version: z.literal(1),
  runs: z.array(
    z.object({
      requestId: z.string().regex(REQUEST_ID),
      phase: z.enum(['done', 'failed']),
      message: z.string().max(2000),
      from: versionSchema,
      to: versionSchema.nullable(),
      requestedBy: z.string().max(200),
      startedAt: z.string().max(40),
      finishedAt: z.string().max(40).nullable(),
      changes: z.array(changeSchema).nullable(),
    }),
  ),
  pending: z.array(z.object({ requestId: z.string().regex(REQUEST_ID), commit: z.string().max(64), at: z.string().max(40), changes: z.array(changeSchema) })),
});

export function runItem(run: StoredRun): UpdateLogItem {
  const changes = run.changes ?? [];
  const prs = changes.filter((c): c is AppUpdateChange & { pr: number } => c.pr !== null).map((c) => ({ number: c.pr, title: c.title }));
  const done = run.phase === 'done';
  return {
    id: `run:${run.requestId}`,
    at: run.finishedAt ?? run.startedAt,
    precision: 'minute',
    target: 'app',
    title: done ? 'アプリを更新しました' : 'アプリの更新に失敗しました',
    detail: done ? (run.changes === null ? '入った変更の一覧は記録されていません（この記録の機能より前の版が出した依頼です）。' : null) : run.message || null,
    from: run.from.commit ? shortCommit(run.from.commit) : null,
    to: run.to?.commit ? shortCommit(run.to.commit) : null,
    prs,
    otherCommits: changes.length - prs.length,
    result: done ? 'done' : 'failed',
    how: 'button',
    by: run.requestedBy || null,
    source: 'button',
  };
}

// ---- the service

export interface UpdateLogServiceOptions {
  /** The mail folder (update-log.json and update-runs.json). */
  dir: string;
  clock?: () => string;
  /** The demo: a synthetic record in memory instead of update-log.json (nothing real in the repository). */
  seed?: UpdateLogFile | null;
  /** システムの更新's status.json (null where it is not set up). */
  status?: (() => AppUpdateFile<AppUpdateStatus>) | null;
}

type CuratedRead = { state: UpdateLogFileState; reason: string | null; file: UpdateLogFile | null };

export class UpdateLogService {
  private readonly dir: string;
  private readonly clock: () => string;
  private readonly seed: UpdateLogFile | null;
  private readonly status: (() => AppUpdateFile<AppUpdateStatus>) | null;
  private cache: { key: string; read: CuratedRead } | null = null;

  constructor(options: UpdateLogServiceOptions) {
    this.dir = options.dir;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.seed = options.seed ?? null;
    this.status = options.status ?? null;
  }

  private get curatedFile(): string {
    return join(this.dir, UPDATE_LOG_FILE);
  }

  private get runsFile(): string {
    return join(this.dir, UPDATE_RUNS_FILE);
  }

  /** update-log.json, read again only when it changed (its size and time). */
  curated(): CuratedRead {
    if (this.seed) return { state: 'ok', reason: null, file: this.seed };
    let key: string;
    try {
      const st = statSync(this.curatedFile);
      if (!st.isFile()) return { state: 'unreadable', reason: 'ファイルではありません。', file: null };
      if (st.size > UPDATE_LOG_LIMITS.fileBytes) return { state: 'unreadable', reason: `大きすぎます（${UPDATE_LOG_LIMITS.fileBytes / 1024 / 1024}MB まで）。`, file: null };
      key = `${st.size}:${st.mtimeMs}:${st.ino}`;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing', reason: null, file: null };
      return { state: 'unreadable', reason: '開けません。', file: null };
    }
    if (this.cache?.key === key) return this.cache.read;
    let read: CuratedRead;
    try {
      const parsed = parseUpdateLog(readFileSync(this.curatedFile, 'utf8'));
      read = parsed.ok ? { state: 'ok', reason: null, file: parsed.file } : { state: 'unreadable', reason: parsed.reason, file: null };
    } catch {
      read = { state: 'unreadable', reason: '開けません。', file: null };
    }
    if (read.state === 'unreadable') console.error(`${UPDATE_LOG_FILE} を読めないため、ログの「システムの更新」は画面のボタンでの更新だけを出します（${read.reason}）。`);
    this.cache = { key, read };
    return read;
  }

  private readRuns(): StoredRuns {
    if (!existsSync(this.runsFile)) return { version: 1, runs: [], pending: [] };
    try {
      return runsSchema.parse(JSON.parse(readFileSync(this.runsFile, 'utf8'))) as StoredRuns;
    } catch {
      // Not overwritten: a run is recorded again from status.json while it is the last one, and the file is kept as it is.
      throw new Error(`${UPDATE_RUNS_FILE} を読めません。`);
    }
  }

  private writeRuns(next: StoredRuns): void {
    writeFileDurable(this.runsFile, `${JSON.stringify(next, null, 2)}\n`);
  }

  /**
   * システムの更新 wrote a request (ops/app-update.ts): keeps the changes it brings, for its run. Never throws (the
   * request is written already; the record is a help).
   */
  rememberRequest(request: { id: string; commit: string; changes: AppUpdateChange[] }): void {
    try {
      const runs = this.readRuns();
      const now = this.clock();
      const keep = Date.parse(now) - UPDATE_LOG_LIMITS.pendingDays * 86_400_000;
      const pending = runs.pending.filter((p) => p.requestId !== request.id && Date.parse(p.at) >= keep);
      pending.push({ requestId: request.id, commit: request.commit, at: now, changes: request.changes.slice(0, 500) });
      this.writeRuns({ ...runs, pending });
    } catch (err) {
      console.error(`更新の依頼の「入る変更」を記録できませんでした（${err instanceof Error ? err.message : String(err)}）。更新は進みます。`);
    }
  }

  /** Adds the run status.json tells of, once, when it finished (done or failed). Never throws. */
  observe(status: AppUpdateFile<AppUpdateStatus>): void {
    if (status.state !== 'ok') return;
    const s = status.value;
    if ((s.phase !== 'done' && s.phase !== 'failed') || !s.requestId) return;
    try {
      const runs = this.readRuns();
      if (runs.runs.some((r) => r.requestId === s.requestId)) return;
      const pending = runs.pending.find((p) => p.requestId === s.requestId) ?? null;
      const run: StoredRun = {
        requestId: s.requestId,
        phase: s.phase,
        message: s.message.slice(0, 2000),
        from: s.from,
        to: s.to,
        requestedBy: s.requestedBy.name.slice(0, 200),
        startedAt: s.startedAt,
        finishedAt: s.finishedAt,
        changes: pending ? pending.changes : null,
      };
      const all = [...runs.runs, run].slice(-UPDATE_LOG_LIMITS.runs);
      this.writeRuns({ version: 1, runs: all, pending: runs.pending.filter((p) => p.requestId !== s.requestId) });
    } catch (err) {
      console.error(`画面のボタンでの更新を記録できませんでした（${err instanceof Error ? err.message : String(err)}）。`);
    }
  }

  /** The id a record's change had as a run of the button before the record took it over (掲示板 › News, 2026-12-28), or null. */
  aliasOf(id: string): string | null {
    const requestId = this.curated().file?.entries.find((e) => e.id === id)?.requestId;
    return requestId ? `run:${requestId}` : null;
  }

  /** The screen: the record and the button's runs, newest first. */
  view(): UpdateLogResponse {
    if (this.status) this.observe(this.status());
    const curated = this.curated();
    const entries = curated.file?.entries ?? [];
    const covered = new Set(entries.map((e) => e.requestId).filter((v): v is string => !!v));
    let runs: StoredRun[] = [];
    let buttonProblem: string | null = null;
    try {
      runs = this.readRuns().runs;
    } catch (err) {
      buttonProblem = err instanceof Error ? err.message : String(err);
      console.error(buttonProblem);
    }
    const items = [...entries.map(entryItem), ...runs.filter((r) => !covered.has(r.requestId)).map(runItem)];
    items.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return {
      items,
      record: { state: curated.state, reason: curated.reason, count: entries.length, updatedAt: curated.file?.updatedAt ?? null },
      buttonRecorded: this.status !== null,
      buttonProblem,
    };
  }
}

// ---- routes

export interface UpdateLogRouteDeps {
  /** A committee member (not temporary staff, with the Discord account where the Discord login is on), or null: 404. */
  viewer: (request: FastifyRequest) => User | null;
}

/** GET /api/update-log. Without the service (no mail folder), none exists (404). */
export function registerUpdateLogRoutes(app: FastifyInstance, service: UpdateLogService | null, deps: UpdateLogRouteDeps): void {
  if (!service) return;
  app.get('/api/update-log', async (request): Promise<UpdateLogResponse> => {
    if (!deps.viewer(request)) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return service.view();
  });
}
