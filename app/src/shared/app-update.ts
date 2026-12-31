/**
 * 設定 › システムの更新 (2026-12-11, ../../docs/app-update.md): a master administrator updates this app to a newer
 * version of main from the screen. The app never runs the update: it writes a request file and reads the host's
 * state and its list of new versions, in the folder the host prepares (/data/updates/ in the container). The files
 * and their shapes are the contract app-update v1 (docs/contracts/app-update.md, written with the host's updater):
 * - request.json   written by the app only: which commit, by whom, when.
 * - status.json    written by the host only: how the last request went.
 * - available.json written by the host only (hourly and after each run): the version running, main's head, the
 *                  changes in between and whether the host would take it.
 * - refresh.json   written by the app only (2026-12-11, §13): 今すぐ確かめる, a request that the host check main again
 *                  now rather than at its next hourly check. The host takes it (and rewrites available.json); it
 *                  changes nothing of the app. Only a host whose available.json says refreshRequests takes it.
 * A file that is missing (other than status.json before the first request), broken or of another shape counts as
 * 分からない: the button is not shown, and nothing is guessed to be fine.
 *
 * 取り消し (2026-12-11, §14): a request the host has not taken yet may be withdrawn by removing request.json, when the
 * host says in available.json (cancellable) that it takes requests by one rename; with a host from before it the
 * withdrawal is neither offered nor done. The files keep `version: 1`: each side ignores keys it does not know, and
 * what a host can do is told by such keys (§12).
 */

/** The phases of status.json. The first four are a run going on (no new request then). */
export const APP_UPDATE_PHASES = ['accepted', 'waiting', 'building', 'deploying', 'done', 'failed', 'refused'] as const;
export type AppUpdatePhase = (typeof APP_UPDATE_PHASES)[number];

export const ACTIVE_APP_UPDATE_PHASES: readonly AppUpdatePhase[] = ['accepted', 'waiting', 'building', 'deploying'];

export const isActiveAppUpdatePhase = (phase: AppUpdatePhase): boolean => ACTIVE_APP_UPDATE_PHASES.includes(phase);

/**
 * The phases in words. A failed run may have left the app as it was, gone back to it, or not been able to tell
 * (docs/contracts/app-update.md §7): the words say no more than 失敗; the host's message says which.
 */
export const APP_UPDATE_PHASE_LABELS: Record<AppUpdatePhase, string> = {
  accepted: '受け付けました',
  waiting: '議事録の処理が終わるのを待っています',
  building: '新しい版を作っています',
  deploying: '入れ替えています',
  done: '更新が終わりました',
  failed: '失敗しました',
  refused: '断られました',
};

export const APP_UPDATE_CI = ['success', 'pending', 'failure', 'unknown'] as const;
export type AppUpdateCi = (typeof APP_UPDATE_CI)[number];

export const APP_UPDATE_CI_LABELS: Record<AppUpdateCi, string> = { success: '成功', pending: '実行中', failure: '失敗', unknown: '分からない' };

/** The repository whose main the host builds from (the links of the changes). */
export const APP_UPDATE_REPOSITORY_URL = 'https://github.com/iyakusai-toyama/iyakusai-platform';

export const APP_UPDATE_LIMITS = {
  /** available.json's check older than this is shown with a warning. */
  staleHours: 3,
  /** ...and older than this, the button is not shown (the host's hourly check has stopped: nothing new is known). */
  expiredHours: 24,
  /** A request is written at most once in this long. */
  requestGapMs: 60_000,
  /** The password typed again (POST /api/auth/reauth) counts for this long. */
  passwordFreshMs: 2 * 60_000,
  /** The screen asks again this often while a request waits or a run goes on. */
  pollMs: 10_000,
  /** The result of a run is posted to Discord while it is younger than this (status.json stays until the next run). */
  noticeDays: 7,
  /** 今すぐ確かめる: not this soon after the host's last check (the host's tool answers such a request without looking at main). */
  refreshGapMs: 60_000,
  /** ...and the screen follows a check asked for this long (asking again every pollMs) before it gives up. */
  refreshFollowMs: 3 * 60_000,
  /** A withdrawn request is told to the other screens this long (as long as a screen follows a request it wrote). */
  withdrawnShownMs: 15 * 60_000,
} as const;

export interface AppUpdateVersion {
  /** Empty when the host could not read it. */
  tag: string;
  /** 40 hex digits, or empty when the host could not read it. */
  commit: string;
}

export interface AppUpdateChange {
  commit: string;
  /** The pull request's number, null for a commit without one. */
  pr: number | null;
  title: string;
}

/** available.json as read (its version field left out). */
export interface AppUpdateAvailable {
  checkedAt: string;
  current: AppUpdateVersion;
  main: { commit: string; committedAt: string; ci: AppUpdateCi };
  updatable: boolean;
  /** Why not, when not updatable (empty otherwise). */
  reason: string;
  changes: AppUpdateChange[];
  /** The rental screen changes (app/src/rental-web/): avoid a day of lending and returns. */
  rentalChanged: boolean;
  /** The service worker changes (sw.js or server/pwa/): a phone may keep the old screen until it is opened again. */
  swChanged: boolean;
  /** The host takes refresh.json (今すぐ確かめる, §13). false for a host from before it (the key absent). */
  refreshRequests: boolean;
  /**
   * The host takes a request by one rename, so the app may withdraw one the host has not taken (取り消し, §14).
   * false for a host from before it (the key absent), which read the request before removing it.
   */
  cancellable: boolean;
}

/** status.json as read (its version field left out). */
export interface AppUpdateStatus {
  /** The request's id; null when the host refused a request whose id it could not read (phase refused). */
  requestId: string | null;
  phase: AppUpdatePhase;
  message: string;
  from: AppUpdateVersion;
  to: AppUpdateVersion | null;
  requestedBy: { userId: string; name: string };
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

/** request.json as the app writes it. */
export interface AppUpdateRequestFile {
  version: 1;
  id: string;
  kind: 'update';
  commit: string;
  requestedAt: string;
  requestedBy: { userId: string; name: string };
}

/** refresh.json as the app writes it (§13). The host reads nothing of it but that it is there (and the name for its log). */
export interface AppUpdateRefreshFile {
  version: 1;
  requestedAt: string;
  requestedBy: { userId: string; name: string };
}

/** One of the three files: read, missing, or not readable as the contract says (with why). */
export type AppUpdateFile<T> = { state: 'ok'; value: T } | { state: 'missing' } | { state: 'unreadable'; reason: string };

/** GET /api/app-update (master administrators only; 404 for everyone else and without the Discord login). */
export interface AppUpdateResponse {
  /** When the server read the files. */
  readAt: string;
  /** The host's folder exists. false: the feature is not set up on this server, and nothing else is read. */
  installed: boolean;
  available: AppUpdateFile<AppUpdateAvailable>;
  status: AppUpdateFile<AppUpdateStatus>;
  /** A request.json the host has not taken yet. */
  request: AppUpdateFile<AppUpdateRequestFile>;
  /** available.json's check is older than staleHours. */
  stale: boolean;
  /** The button may be shown: every condition below holds (the password is asked on pressing). */
  canRequest: boolean;
  /** Why the button is not shown, in one sentence (null when it is). */
  blocked: string | null;
  /** A refresh.json the host has not taken yet (今すぐ確かめる asked, the check not begun). */
  refreshPending: boolean;
  /** 今すぐ確かめる may be pressed now (the host takes it, and none of the reasons below holds). */
  canRefresh: boolean;
  /** Why it may not, in one sentence (null when it may). */
  refreshBlocked: string | null;
  /** The request waiting for the host (request) may be withdrawn now (取り消し, §14 of the contract). */
  canCancel: boolean;
  /** Why a waiting request cannot be withdrawn, in one sentence (null when it can, or when none waits). */
  cancelBlocked: string | null;
  /**
   * The id of the request this server withdrew in the last withdrawnShownMs (取り消し, §14), else null: a screen that
   * follows that request (pressed on another device or tab) stops waiting for it and says it was withdrawn.
   */
  withdrawnId: string | null;
}

/** POST /api/app-update/request: the commit the screen showed as main's head (the server checks it is still so). */
export interface AppUpdateRequestBody {
  commit: string;
}

/** POST /api/app-update/cancel: the id of the waiting request the screen showed (the server checks it still waits). */
export interface AppUpdateCancelBody {
  id: string;
}

/** The first 7 digits of a commit, or 不明 for one the host could not read. */
export const shortCommit = (commit: string): string => (commit ? commit.slice(0, 7) : '不明');

/** The error of POST /api/app-update/request when the password was not typed again just now (401). */
export const APP_UPDATE_REAUTH_REQUIRED = 'app_update_reauth_required';
