import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  APP_UPDATE_CI,
  APP_UPDATE_CI_LABELS,
  APP_UPDATE_LIMITS,
  APP_UPDATE_PHASE_LABELS,
  APP_UPDATE_PHASES,
  APP_UPDATE_REAUTH_REQUIRED,
  isActiveAppUpdatePhase,
  shortCommit,
  type AppUpdateAvailable,
  type AppUpdateChange,
  type AppUpdateCi,
  type AppUpdateFile,
  type AppUpdatePhase,
  type AppUpdateRefreshFile,
  type AppUpdateRequestFile,
  type AppUpdateResponse,
  type AppUpdateStatus,
  type AppUpdateVersion,
} from '../../shared/app-update.js';
import { DomainError, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { WatchNotice } from './watch-checks.js';

// 設定 › システムの更新 (2026-12-11, ../../../docs/app-update.md; the contract app-update v1). The app reads the
// host's folder (SMM_APP_UPDATE_DIR, /data/updates/ in the container) and writes request.json there, nothing else:
// it never runs the update, never writes status.json or available.json, and never creates the folder (the host
// does; without it the screen says the feature is not set up). Every condition is checked again on the server, from
// the files read at that moment, and the files are read and the request written without a pause in between (no
// await), so two presses cannot both write. The result of a run is posted to #システム課only through the Bot, once
// (ops/watch.ts adds it to the notices of 期限と見張り).
// 取り消し (2026-12-11, §14 of the contract): a request the host has not taken is withdrawn by removing request.json,
// in one operation. A host whose available.json says cancellable takes a request by renaming it in one operation too,
// so exactly one of the two succeeds. The tools from before it (with or without 今すぐ確かめる) read the file before
// removing it (a withdrawal in between left their state at accepted until their next hourly check), so without the
// key the withdrawal is neither offered nor done.

export const APP_UPDATE_FILES = { request: 'request.json', status: 'status.json', available: 'available.json', refresh: 'refresh.json' } as const;

/** The default folder in the container (the host's ~/app/state/updates/). */
export const DEFAULT_APP_UPDATE_DIR = '/data/updates';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_CHANGES = 1000;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX32 = /^[0-9a-f]{32}$/;
// C0 and C1 controls, line and paragraph separators and the bidirectional controls: never shown or posted as they are.
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isIso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));
/** A string of at most `max` characters, its controls made spaces (a message of the host may break a line). */
const cleanText = (v: unknown, max: number): string | null => (typeof v === 'string' && v.length <= max ? v.replace(CONTROLS, ' ').trim() : null);

class ShapeError extends Error {}
const shape = (what: string): never => {
  throw new ShapeError(what);
};

/** A version; the host writes empty strings for one it could not read (§4・§5). */
function version(v: unknown, what: string): AppUpdateVersion {
  if (!isObject(v)) return shape(what);
  const tag = cleanText(v.tag, 200);
  if (tag === null || typeof v.commit !== 'string' || (v.commit !== '' && !HEX40.test(v.commit))) return shape(what);
  return { tag, commit: v.commit };
}

/** Who asked; in status.json the host copies what it could read of the request (empty strings otherwise). */
function person(v: unknown, required: boolean): { userId: string; name: string } {
  if (!isObject(v)) return shape('requestedBy');
  const userId = cleanText(v.userId, 200);
  const name = cleanText(v.name, 200);
  if (userId === null || name === null || (required && !userId)) return shape('requestedBy');
  return { userId, name };
}

function changes(v: unknown): AppUpdateChange[] {
  if (!Array.isArray(v) || v.length > MAX_CHANGES) return shape('changes');
  return v.map((c) => {
    if (!isObject(c) || typeof c.commit !== 'string' || !HEX40.test(c.commit)) return shape('changes');
    const title = cleanText(c.title, 1000);
    const pr = c.pr === null ? null : typeof c.pr === 'number' && Number.isInteger(c.pr) && c.pr > 0 && c.pr < 10_000_000 ? c.pr : undefined;
    if (title === null || pr === undefined) return shape('changes');
    return { commit: c.commit, pr, title };
  });
}

/** available.json (§5). Its main is what the request names: that commit must be a real one. */
export function parseAvailable(raw: unknown): AppUpdateAvailable {
  if (!isObject(raw) || raw.version !== 1) return shape('version');
  if (!isIso(raw.checkedAt)) return shape('checkedAt');
  const current = version(raw.current, 'current');
  const m = raw.main;
  if (!isObject(m) || typeof m.commit !== 'string' || !HEX40.test(m.commit)) return shape('main');
  if (!isIso(m.committedAt) || !APP_UPDATE_CI.includes(m.ci as AppUpdateCi)) return shape('main');
  if (typeof raw.updatable !== 'boolean' || typeof raw.rentalChanged !== 'boolean' || typeof raw.swChanged !== 'boolean') return shape('updatable・rentalChanged・swChanged');
  // Only read when the host would not take main: absent or null when it would.
  const reason = raw.reason === undefined || raw.reason === null ? '' : cleanText(raw.reason, 500);
  if (reason === null) return shape('reason');
  // A host from before 今すぐ確かめる (§13) does not write it, nor one from before 取り消し (§14) cancellable.
  if (raw.refreshRequests !== undefined && typeof raw.refreshRequests !== 'boolean') return shape('refreshRequests');
  if (raw.cancellable !== undefined && typeof raw.cancellable !== 'boolean') return shape('cancellable');
  return {
    checkedAt: raw.checkedAt,
    current,
    main: { commit: m.commit, committedAt: m.committedAt, ci: m.ci as AppUpdateCi },
    updatable: raw.updatable,
    reason,
    changes: changes(raw.changes),
    rentalChanged: raw.rentalChanged,
    swChanged: raw.swChanged,
    refreshRequests: raw.refreshRequests === true,
    cancellable: raw.cancellable === true,
  };
}

export function parseStatus(raw: unknown): AppUpdateStatus {
  if (!isObject(raw) || raw.version !== 1) return shape('version');
  if (!APP_UPDATE_PHASES.includes(raw.phase as AppUpdatePhase)) return shape('phase');
  // null only for a request refused because its id could not be read (§4).
  const requestId = raw.requestId === null && raw.phase === 'refused' ? null : typeof raw.requestId === 'string' && HEX32.test(raw.requestId) ? raw.requestId : undefined;
  if (requestId === undefined) return shape('requestId');
  const message = cleanText(raw.message, 500);
  if (message === null) return shape('message');
  const from = version(raw.from, 'from');
  const to = raw.to === null ? null : version(raw.to, 'to');
  if (!isIso(raw.startedAt) || !isIso(raw.updatedAt)) return shape('startedAt・updatedAt');
  if (raw.finishedAt !== undefined && raw.finishedAt !== null && !isIso(raw.finishedAt)) return shape('finishedAt');
  return {
    requestId,
    phase: raw.phase as AppUpdatePhase,
    message,
    from,
    to,
    requestedBy: person(raw.requestedBy, false),
    startedAt: raw.startedAt,
    updatedAt: raw.updatedAt,
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : null,
  };
}

export function parseRequest(raw: unknown): AppUpdateRequestFile {
  if (!isObject(raw) || raw.version !== 1 || raw.kind !== 'update') return shape('version・kind');
  if (typeof raw.id !== 'string' || !HEX32.test(raw.id)) return shape('id');
  if (typeof raw.commit !== 'string' || !HEX40.test(raw.commit)) return shape('commit');
  if (!isIso(raw.requestedAt)) return shape('requestedAt');
  if (typeof raw.requestedAt !== 'string' || raw.requestedAt.length > 64) return shape('requestedAt');
  return { version: 1, id: raw.id, kind: 'update', commit: raw.commit, requestedAt: raw.requestedAt, requestedBy: person(raw.requestedBy, true) };
}

/** One file of the folder, read as the contract says; never throws. */
export function readContractFile<T>(file: string, parse: (raw: unknown) => T): AppUpdateFile<T> {
  let buf: Buffer;
  try {
    if (statSync(file).size > MAX_FILE_BYTES) return { state: 'unreadable', reason: 'ファイルが大きすぎます。' };
    buf = readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
    return { state: 'unreadable', reason: 'ファイルを開けません。' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(buf.toString('utf8'));
  } catch {
    return { state: 'unreadable', reason: 'JSON として読めません。' };
  }
  try {
    return { state: 'ok', value: parse(raw) };
  } catch (err) {
    if (err instanceof ShapeError) return { state: 'unreadable', reason: `中身の形が取り決めと違います（${err.message}）。` };
    return { state: 'unreadable', reason: '中身を読めません。' };
  }
}

/** The folder exists as a folder (it is never created here). */
function folderExists(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

/** 「12/11 09:05」 in Japan time. */
function jstClock(iso: string): string {
  const d = new Date(Date.parse(iso) + 9 * HOUR_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

interface Snapshot {
  installed: boolean;
  available: AppUpdateFile<AppUpdateAvailable>;
  status: AppUpdateFile<AppUpdateStatus>;
  request: AppUpdateFile<AppUpdateRequestFile>;
  /** refresh.json is there (whatever it is: the host takes it as it is). */
  refresh: boolean;
}

/** Something is at `file` (a link or a folder too: the host takes it away as it is). */
function present(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why no request may be written now, or null. The order is the one the screen explains in: what the host is doing
 * first, then what is known of main.
 */
export function blockedReason(s: Snapshot, now: number, sent: { id: string; at: number } | null): string | null {
  if (!s.installed) return 'この機能はまだ置かれていません（サーバーに更新の道具が入っていません）。';
  if (s.request.state === 'ok') return '前の依頼を、サーバーの道具がまだ受け付けていません。';
  if (s.request.state === 'unreadable') return `依頼のファイル（request.json）が残っていて読めません（${s.request.reason}）。サーバーの道具を確認してください。`;
  if (s.status.state === 'unreadable') return `更新の状態（status.json）を読めないため、今は依頼できません（${s.status.reason}）。`;
  if (s.status.state === 'ok' && isActiveAppUpdatePhase(s.status.value.phase)) return `更新が進んでいます（${APP_UPDATE_PHASE_LABELS[s.status.value.phase]}）。終わってから依頼できます。`;
  // The host has taken the request (request.json is gone) but not written its state yet.
  if (sent && now - sent.at < 10 * 60_000 && !answered(s.status, sent)) return 'サーバーの道具が依頼を受け付けるのを待っています。';
  if (s.available.state === 'missing') return '新しい版をまだ確かめていません（サーバーの道具が main を一度取ると、新しい版の一覧 available.json ができます）。';
  if (s.available.state === 'unreadable') return `新しい版の一覧（available.json）を読めません（${s.available.reason}）。`;
  const a = s.available.value;
  if (now - Date.parse(a.checkedAt) > APP_UPDATE_LIMITS.expiredHours * HOUR_MS) {
    return `新しい版の確認が ${APP_UPDATE_LIMITS.expiredHours} 時間以上止まっています（最後の確認 ${jstClock(a.checkedAt)}）。サーバーの道具を確認してください。`;
  }
  if (!a.updatable) return a.reason || 'サーバーの道具が、今は更新できないとしています。';
  if (a.main.ci !== 'success') return `main の先頭の CI が成功していません（${APP_UPDATE_CI_LABELS[a.main.ci]}）。`;
  if (sent && now - sent.at < APP_UPDATE_LIMITS.requestGapMs) return '依頼は 1 分に 1 回までです。少し待ってから再読み込みしてください。';
  return null;
}

/**
 * Why 今すぐ確かめる (§13) may not be pressed now, or null. It asks the host to check main again now, not at its next
 * hourly check: nothing of the app changes, so no password is asked; it is kept to once a minute (GitHub answers a
 * host without a key 60 times an hour, and the host skips a check this soon after the last one anyway).
 */
export function refreshBlockedReason(s: Snapshot, now: number, sent: number | null): string | null {
  if (!s.installed) return 'この機能はまだ置かれていません（サーバーに更新の道具が入っていません）。';
  if (s.available.state !== 'ok') return '新しい版の一覧がまだ無いか読めないため、今は確かめる依頼をできません。';
  const a = s.available.value;
  if (!a.refreshRequests) return 'サーバーの道具が「今すぐ確かめる」にまだ対応していません（1 時間ごとに確かめています）。';
  if (s.refresh) return '確かめる依頼を、サーバーの道具がまだ受け取っていません。';
  if (s.request.state !== 'missing' || (s.status.state === 'ok' && isActiveAppUpdatePhase(s.status.value.phase))) {
    return '更新の依頼が進んでいます。終わるとサーバーの道具が確かめ直します。';
  }
  if (sent !== null && now - sent < APP_UPDATE_LIMITS.refreshGapMs) return '確かめる依頼は 1 分に 1 回までです。';
  if (now - Date.parse(a.checkedAt) < APP_UPDATE_LIMITS.refreshGapMs) return '今確かめたばかりです。1 分たってから押せます。';
  return null;
}

/**
 * Why the waiting request cannot be withdrawn now, or null (also when none waits: `request` says whether one does).
 * Not tied to canRequest or to how old available.json is: a request left by a stopped host is the one to withdraw.
 */
export function cancelBlockedReason(s: Snapshot): string | null {
  if (!s.installed || s.request.state === 'missing') return null;
  if (s.request.state === 'unreadable') return '依頼のファイル（request.json）を読めないため、取り消せません。サーバーの道具を確認してください。';
  if (s.status.state === 'unreadable') return `更新の状態（status.json）を読めないため、取り消せません（${s.status.reason}）。`;
  // Never while the host goes on with a run: the app writes nothing in the folder then (§8).
  if (s.status.state === 'ok' && isActiveAppUpdatePhase(s.status.value.phase)) return `更新が進んでいるため、取り消せません（${APP_UPDATE_PHASE_LABELS[s.status.value.phase]}）。`;
  if (s.available.state === 'missing') return 'サーバーの更新の道具が取り消しに対応しているか分かりません（新しい版の一覧 available.json がありません）。';
  if (s.available.state === 'unreadable') return `サーバーの更新の道具が取り消しに対応しているか分かりません（新しい版の一覧 available.json を読めません：${s.available.reason}）。`;
  if (!s.available.value.cancellable) return 'サーバーの更新の道具が取り消しに対応していません（道具を新しい版に入れ替えると取り消せます）。';
  return null;
}

/**
 * status.json is about the request this process wrote: its id, or a refusal without a readable id written after it
 * (the app and the host read the same clock: the container runs on the host).
 */
function answered(status: AppUpdateFile<AppUpdateStatus>, sent: { id: string; at: number }): boolean {
  if (status.state !== 'ok') return false;
  const s = status.value;
  return s.requestId === sent.id || (s.requestId === null && Date.parse(s.updatedAt) >= sent.at - 1000);
}

export interface AppUpdateServiceOptions {
  /** The host's folder (SMM_APP_UPDATE_DIR, else /data/updates). */
  dir: string;
  now?: () => number;
  /** Removes a file of the folder (removeInFolder; the tests take the request as the host would, just before). */
  remove?: (dir: string, name: string) => void;
  /**
   * A request was written (ログ › システムの更新 keeps the changes it brings for its run; ops/update-log.ts). Called after
   * the rename; whatever it does, the request stands.
   */
  onRequested?: (request: { id: string; commit: string; changes: AppUpdateChange[] }) => void;
  /** The screen read status.json (ログ › システムの更新 adds a finished run once). Whatever it does, the screen is answered. */
  onStatus?: (status: AppUpdateFile<AppUpdateStatus>) => void;
}

export class AppUpdateService {
  readonly dir: string;
  private readonly now: () => number;
  private readonly remove: (dir: string, name: string) => void;
  private readonly onRequested: AppUpdateServiceOptions['onRequested'];
  private readonly onStatus: AppUpdateServiceOptions['onStatus'];
  /** The last request this process wrote (the gap between requests, and the host's taking it). */
  private sent: { id: string; at: number } | null = null;
  /** When this process last wrote refresh.json (the gap between them). */
  private refreshSent: number | null = null;
  /** The last request this process withdrew (another screen that is following it is told so for a while). */
  private withdrawn: { id: string; at: number } | null = null;

  constructor(options: AppUpdateServiceOptions) {
    this.dir = options.dir;
    this.now = options.now ?? Date.now;
    this.remove = options.remove ?? removeInFolder;
    this.onRequested = options.onRequested;
    this.onStatus = options.onStatus;
  }

  private file(name: keyof typeof APP_UPDATE_FILES): string {
    return join(this.dir, APP_UPDATE_FILES[name]);
  }

  private snapshot(): Snapshot {
    if (!folderExists(this.dir)) return { installed: false, available: { state: 'missing' }, status: { state: 'missing' }, request: { state: 'missing' }, refresh: false };
    return {
      installed: true,
      request: readContractFile(this.file('request'), parseRequest),
      status: readContractFile(this.file('status'), parseStatus),
      available: readContractFile(this.file('available'), parseAvailable),
      refresh: present(this.file('refresh')),
    };
  }

  private respond(s: Snapshot, now: number): AppUpdateResponse {
    const blocked = blockedReason(s, now, this.sent);
    const refreshBlocked = refreshBlockedReason(s, now, this.refreshSent);
    const cancelBlocked = cancelBlockedReason(s);
    return {
      readAt: new Date(now).toISOString(),
      installed: s.installed,
      available: s.available,
      status: s.status,
      request: s.request,
      stale: s.available.state === 'ok' && now - Date.parse(s.available.value.checkedAt) > APP_UPDATE_LIMITS.staleHours * HOUR_MS,
      canRequest: blocked === null,
      blocked,
      refreshPending: s.refresh,
      canRefresh: refreshBlocked === null,
      refreshBlocked,
      canCancel: s.request.state === 'ok' && cancelBlocked === null,
      cancelBlocked,
      withdrawnId: this.withdrawn && now - this.withdrawn.at < APP_UPDATE_LIMITS.withdrawnShownMs ? this.withdrawn.id : null,
    };
  }

  /** The screen. */
  view(): AppUpdateResponse {
    const s = this.snapshot();
    try {
      this.onStatus?.(s.status);
    } catch {
      // The record is a help; the screen is answered all the same.
    }
    return this.respond(s, this.now());
  }

  /** status.json for the notices (missing when the folder is not there). */
  status(): AppUpdateFile<AppUpdateStatus> {
    return folderExists(this.dir) ? readContractFile(this.file('status'), parseStatus) : { state: 'missing' };
  }

  /**
   * Writes request.json for `commit` by `by`, after checking every condition on the files as they are now. Throws a
   * DomainError (409) with the reason when one does not hold. Synchronous from the reading to the rename.
   */
  request(commit: string, by: { userId: string; name: string }): AppUpdateResponse {
    const now = this.now();
    const s = this.snapshot();
    const blocked = blockedReason(s, now, this.sent);
    if (blocked) throw new DomainError('conflict', blocked);
    if (s.available.state !== 'ok' || s.available.value.main.commit !== commit) {
      throw new DomainError('conflict', 'main の先頭が変わりました。再読み込みしてから、入る変更を確かめ直してください。');
    }
    const id = randomBytes(16).toString('hex');
    const body: AppUpdateRequestFile = { version: 1, id, kind: 'update', commit, requestedAt: new Date(now).toISOString(), requestedBy: by };
    try {
      writeInFolder(this.dir, APP_UPDATE_FILES.request, `${JSON.stringify(body, null, 2)}\n`);
    } catch {
      throw new HttpError(503, { error: 'unavailable', message: '依頼のファイルを書けませんでした。サーバーの更新の置き場（権限）を確認してください。' });
    }
    this.sent = { id, at: now };
    try {
      this.onRequested?.({ id, commit, changes: s.available.value.changes });
    } catch {
      // The record of changes is a help; the request is written.
    }
    return this.respond(this.snapshot(), now);
  }

  /**
   * 今すぐ確かめる (§13): writes refresh.json by `by`, after checking the conditions on the files as they are now.
   * Throws a DomainError (409) with the reason when one does not hold. Synchronous from the reading to the rename.
   */
  refresh(by: { userId: string; name: string }): AppUpdateResponse {
    const now = this.now();
    const s = this.snapshot();
    const blocked = refreshBlockedReason(s, now, this.refreshSent);
    if (blocked) throw new DomainError('conflict', blocked);
    const body: AppUpdateRefreshFile = { version: 1, requestedAt: new Date(now).toISOString(), requestedBy: by };
    try {
      writeInFolder(this.dir, APP_UPDATE_FILES.refresh, `${JSON.stringify(body, null, 2)}\n`);
    } catch {
      throw new HttpError(503, { error: 'unavailable', message: '確かめる依頼のファイルを書けませんでした。サーバーの更新の置き場（権限）を確認してください。' });
    }
    this.refreshSent = now;
    return this.respond(this.snapshot(), now);
  }

  /**
   * Withdraws the waiting request `id` (取り消し, §14): removes request.json after checking, on the files as they are now, that
   * it is still that request, the host may be told so and no run goes on. Synchronous from the reading to the removal,
   * as request(): only this app writes request.json, so what is removed is what was read, unless the host took it
   * first (then nothing is removed, and the answer says the host took it). Throws a DomainError (409) with the reason.
   */
  cancel(id: string): AppUpdateResponse {
    const now = this.now();
    const s = this.snapshot();
    if (!s.installed) throw new DomainError('conflict', 'この機能はまだ置かれていません（サーバーに更新の道具が入っていません）。');
    if (s.request.state === 'missing') {
      throw new DomainError('conflict', '取り消す依頼がありません。サーバーの道具がすでに受け付けたか、取り消し済みです。再読み込みしてください。');
    }
    const blocked = cancelBlockedReason(s);
    if (blocked) throw new DomainError('conflict', blocked);
    if (s.request.state !== 'ok' || s.request.value.id !== id) {
      throw new DomainError('conflict', '待っている依頼が変わりました。再読み込みしてから、取り消すか確かめ直してください。');
    }
    try {
      this.remove(this.dir, APP_UPDATE_FILES.request);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new DomainError('conflict', 'サーバーの道具がすでに受け付けたため、取り消せませんでした。進み具合を確認してください。');
      }
      throw new HttpError(503, { error: 'unavailable', message: '依頼のファイルを削除できませんでした。サーバーの更新の置き場（権限）を確認してください。' });
    }
    // The press it answered no longer holds the button (the gap and the wait for the host are about that request).
    if (this.sent?.id === id) this.sent = null;
    this.withdrawn = { id, at: now };
    return this.respond(this.snapshot(), now);
  }
}

/** Removes `name` in `dir` in one operation (the host's taking is one rename), the removal synced as writeInFolder. */
export function removeInFolder(dir: string, name: string): void {
  unlinkSync(join(dir, name));
  if (process.platform !== 'win32') {
    const dirFd = openSync(dir, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }
}

/**
 * Writes `name` in `dir` as the contract says: a temporary file of the same folder (0600, created exclusively,
 * written and synced) renamed over it. Unlike writeFileDurable it never creates the folder.
 */
export function writeInFolder(dir: string, name: string, text: string): void {
  if (!folderExists(dir)) throw new Error('no folder');
  const tmp = join(dir, `.${name}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  const data = Buffer.from(text, 'utf8');
  const fd = openSync(tmp, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      let offset = 0;
      while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, join(dir, name));
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        unlinkSync(tmp);
      } catch {
        // Already gone.
      }
    }
  }
  if (process.platform !== 'win32') {
    // The rename itself survives a power loss (as writeFileDurable).
    const dirFd = openSync(dir, 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  }
}

// ---- the notices (to #システム課only through the Bot, with those of 期限と見張り)

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * The notice of a finished run: once per request (its id carries the request's), while the run is younger than
 * noticeDays (status.json stays until the next run, and the record of posted notices forgets after 120 days). Posted
 * silently (2026-12-11, 委員長): it stays in #システム課only as the record, but rings no one, since the one who pressed
 * the button sees the result on the screen.
 */
export function appUpdateNotices(status: AppUpdateFile<AppUpdateStatus>, delivered: Readonly<Record<string, string>>, now: number, link: string | null): WatchNotice[] {
  if (status.state !== 'ok') return [];
  const s = status.value;
  if (s.phase !== 'done' && s.phase !== 'failed' && s.phase !== 'refused') return [];
  const ended = Date.parse(s.finishedAt ?? s.updatedAt);
  if (!Number.isFinite(ended) || now - ended > APP_UPDATE_LIMITS.noticeDays * DAY_MS) return [];
  // A request refused without a readable id is told apart by when it ended.
  const id = `upd:${s.requestId ?? `t${ended}`}:${s.phase}`;
  if (delivered[id]) return [];
  const name = clip(s.requestedBy.name, 40) || '不明';
  const why = clip(s.message, 200) || '理由は書かれていません';
  const tail = link ? ` 画面：${link}` : '';
  if (s.phase === 'done') {
    const to = s.to ? shortCommit(s.to.commit) : '不明';
    return [{ id, level: 'ok', text: `【アプリの更新】アプリを更新しました（${shortCommit(s.from.commit)} → ${to}・${name}）。${tail}`, silent: true }];
  }
  if (s.phase === 'failed') {
    // Whether the app was left as it was, went back, or could not be checked is the host's message (§7).
    return [{ id, level: 'alert', text: `【アプリの更新に失敗】アプリの更新に失敗しました（${why}・${name}）。更新前の版は ${shortCommit(s.from.commit)}。${tail}`, silent: true }];
  }
  return [{ id, level: 'warn', text: `【アプリの更新】更新の依頼は断られました（${why}・${name}）。${tail}`, silent: true }];
}

// ---- routes

export interface AppUpdateRouteDeps {
  /** A master administrator (not temporary staff), or null: everyone else is answered 404. */
  viewer: (request: FastifyRequest) => User | null;
  /** When the password was last typed on this session (epoch ms), or null when this sign-in has none. */
  passwordAt: (request: FastifyRequest) => number | null;
  clock: () => string;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
}

const requestBody = z.strictObject({ commit: z.string().max(64) });
const refreshBody = z.strictObject({});
const cancelBody = z.strictObject({ id: z.string().max(64) });

/** GET /api/app-update, POST /api/app-update/request, /refresh and /cancel. Without the service, none exists (404). */
export function registerAppUpdateRoutes(app: FastifyInstance, service: AppUpdateService | null, deps: AppUpdateRouteDeps): void {
  if (!service) return;
  const viewer = (request: FastifyRequest): User => {
    const user = deps.viewer(request);
    if (!user) throw new DomainError('not_found', '対象が見つからないか、閲覧権限がありません。');
    return user;
  };

  app.get('/api/app-update', async (request): Promise<AppUpdateResponse> => {
    viewer(request);
    return service.view();
  });

  app.post('/api/app-update/request', async (request): Promise<AppUpdateResponse> => {
    const user = viewer(request);
    const body = deps.parse(requestBody, request.body);
    // The password typed again just now (POST /api/auth/reauth): the screen asks for it on every press.
    const typedAt = deps.passwordAt(request);
    if (typedAt === null || Date.parse(deps.clock()) - typedAt > APP_UPDATE_LIMITS.passwordFreshMs) {
      throw new HttpError(401, { error: APP_UPDATE_REAUTH_REQUIRED, message: '更新するには、パスワードをもう一度入力してください。' });
    }
    if (!HEX40.test(body.commit)) throw new DomainError('validation', 'コミットの形が正しくありません。再読み込みしてからやり直してください。');
    // The contract's limits (§3): an ID of 1 to 200 characters and a name of up to 200.
    return service.request(body.commit, { userId: user.id.slice(0, 200), name: user.displayName.slice(0, 200) });
  });
  // 今すぐ確かめる (§13): nothing of the app changes, so the password is not asked again (unlike the request).
  app.post('/api/app-update/refresh', async (request): Promise<AppUpdateResponse> => {
    const user = viewer(request);
    deps.parse(refreshBody, request.body ?? {});
    return service.refresh({ userId: user.id.slice(0, 200), name: user.displayName.slice(0, 200) });
  });
  // 取り消し (§14): withdrawing changes nothing on the server (the version running stays), so the password is not asked again.
  app.post('/api/app-update/cancel', async (request): Promise<AppUpdateResponse> => {
    viewer(request);
    const body = deps.parse(cancelBody, request.body);
    if (!HEX32.test(body.id)) throw new DomainError('validation', '依頼の ID の形が正しくありません。再読み込みしてからやり直してください。');
    return service.cancel(body.id);
  });
}
