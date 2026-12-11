/**
 * ログ › システムの更新 (2026-12-12; ../../docs/update-log.md): what changed in production, newest first. Read-only.
 * Two sources: the record of changes the host's tool places (update-log.json; the past and the changes made by hand)
 * and the runs of 設定 › システムの更新's button, which the app records itself (update-runs.json).
 */

export const UPDATE_TARGETS = ['app', 'bot', 'site', 'server'] as const;
export type UpdateTarget = (typeof UPDATE_TARGETS)[number];
export const UPDATE_TARGET_LABELS: Record<UpdateTarget, string> = { app: 'アプリ', bot: 'Bot', site: 'Web サイト', server: 'サーバー' };

export const UPDATE_RESULTS = ['done', 'failed', 'rollback'] as const;
export type UpdateResult = (typeof UPDATE_RESULTS)[number];
export const UPDATE_RESULT_LABELS: Record<UpdateResult, string> = { done: '反映', failed: '失敗', rollback: '前の版に戻した' };

/** minute: the time is measured; approx: about then (ごろ); day: the day only. */
export const UPDATE_PRECISIONS = ['minute', 'approx', 'day'] as const;
export type UpdatePrecision = (typeof UPDATE_PRECISIONS)[number];

/** button: 設定 › システムの更新's button; manual: by the person in charge (a deploy kit, by hand). */
export const UPDATE_HOWS = ['button', 'manual'] as const;
export type UpdateHow = (typeof UPDATE_HOWS)[number];
export const UPDATE_HOW_LABELS: Record<UpdateHow, string> = { button: '画面のボタン', manual: '担当者の作業' };

export const UPDATE_LOG_LIMITS = {
  /** update-log.json larger than this is not read. */
  fileBytes: 4 * 1024 * 1024,
  entries: 5000,
  title: 160,
  detail: 2000,
  version: 80,
  by: 80,
  prs: 300,
  prTitle: 300,
  /** The button's runs kept (the oldest go first). */
  runs: 2000,
  /** A request's list of changes is kept this long for its run to pick up (a request withdrawn or never taken is dropped). */
  pendingDays: 30,
  /** The screen shows this many at a time. */
  page: 100,
} as const;

export interface UpdateLogPr {
  number: number;
  title: string;
}

/** One change in production, as the screen shows it. */
export interface UpdateLogItem {
  /** The record's id, or `run:<request id>` for a run of the button the app recorded. */
  id: string;
  /** ISO 8601 (with the offset as written). */
  at: string;
  precision: UpdatePrecision;
  target: UpdateTarget;
  title: string;
  detail: string | null;
  /** The version before and after (a commit's first digits, or a name), null when not known. */
  from: string | null;
  to: string | null;
  /** iyakusai-platform's pull requests that came in (newest first, as listed). */
  prs: UpdateLogPr[];
  /** Commits that came in without a pull request (the button's runs only). */
  otherCommits: number;
  result: UpdateResult;
  how: UpdateHow;
  /** Who did it or asked for it, as recorded (null when not recorded). */
  by: string | null;
  /** record: update-log.json; button: the app's own record of the button's run. */
  source: 'record' | 'button';
}

export type UpdateLogFileState = 'ok' | 'missing' | 'unreadable';

/** GET /api/update-log (committee members; 404 for everyone else). */
export interface UpdateLogResponse {
  items: UpdateLogItem[];
  /** update-log.json: read, not placed yet, or not readable (why). */
  record: { state: UpdateLogFileState; reason: string | null; count: number; updatedAt: string | null };
  /** This server records the button's runs (システムの更新 is set up). */
  buttonRecorded: boolean;
  /** Why the app's own record of the button's runs (update-runs.json) cannot be read, else null. */
  buttonProblem: string | null;
  /** The pull requests' repository (links). */
  repositoryUrl: string;
}

/** Folds the text for a search: NFKC, lower case (as the chat logs' search). */
export const foldUpdateText = (text: string): string => text.normalize('NFKC').toLowerCase();

/** The words of a search (blank-separated; every one must be in the item). */
export const updateSearchWords = (query: string): string[] => foldUpdateText(query).split(/\s+/).filter(Boolean);

/** Everything a search looks in. */
export function updateSearchText(item: UpdateLogItem): string {
  return foldUpdateText(
    [item.title, item.detail ?? '', item.from ?? '', item.to ?? '', item.by ?? '', UPDATE_TARGET_LABELS[item.target], ...item.prs.map((p) => `#${p.number} ${p.title}`)].join('\n'),
  );
}

export function matchesUpdateSearch(item: UpdateLogItem, words: string[]): boolean {
  if (words.length === 0) return true;
  const text = updateSearchText(item);
  return words.every((w) => text.includes(w));
}
