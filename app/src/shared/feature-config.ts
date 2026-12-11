// 設定 › 期限と見張り › 任意の機能の設定 (2026-12-11, ../../docs/watch.md): whether each feature that is on only with its
// own file next to the mail configuration (mailbox.json) is working, is not set up, or stopped — and why, in words a
// maintainer can act on (the file, the key, the form it should have). The server reads these files once when it starts
// (mailbox/config.ts); before, a file that could not be used turned its feature off with one line in the log, and the
// screens only said 「設定されていません」. Nothing here names a value, a key, a token, a host or a path.

import type { WatchLevel } from './watch.js';

/** In the order of the screen. */
export const FEATURE_CONFIG_KEYS = ['line', 'minutes', 'booksSheets', 'booksRefund', 'booksFileboxIngest', 'bank', 'availability', 'vault', 'siteEditor', 'push', 'tagManager'] as const;
export type FeatureConfigKey = (typeof FEATURE_CONFIG_KEYS)[number];

/** The feature's name on the screen and its file (the same names as the server's *_CONFIG_FILE, checked by a test). */
export const FEATURE_CONFIG_INFO: Record<FeatureConfigKey, { label: string; file: string }> = {
  line: { label: '公式LINE', file: 'line.json' },
  minutes: { label: '議事録', file: 'minutes.json' },
  booksSheets: { label: '会計のスプレッドシート', file: 'books-sheets.json' },
  booksRefund: { label: '立替精算の返金先', file: 'books-refund.json' },
  booksFileboxIngest: { label: '証憑の取り込み（API）', file: 'books-filebox-ingest.json' },
  bank: { label: '銀行の連携', file: 'bank.json' },
  availability: { label: 'スケジュールの共有（Google カレンダー）', file: 'availability.json' },
  vault: { label: 'パスワード帳', file: 'vault.json' },
  siteEditor: { label: 'Webサイトの編集', file: 'site-editor.json' },
  push: { label: '通知（プッシュ）', file: 'push.json' },
  tagManager: { label: 'アクセス解析（Google タグ マネージャー）', file: 'tag-manager.json' },
};

/**
 * on: started. off: its file is not there (not used on this server). config_error: its file could not be used.
 * start_error: its file was read, but the feature could not start (a storage file, the public address).
 * unknown: its file was read, and nothing said whether it started (never shown as working).
 */
export type FeatureConfigState = 'on' | 'off' | 'config_error' | 'start_error' | 'unknown';

/** ../../docs/ui-guidelines.md §14: 有効・無効 for a feature, 停止 for stopping. */
export const FEATURE_CONFIG_STATE_LABELS: Record<FeatureConfigState, string> = {
  on: '有効',
  off: '設定なし',
  config_error: '設定の誤りで停止中',
  start_error: '起動できずに停止中',
  unknown: '分からない',
};

export interface FeatureConfigItem {
  key: FeatureConfigKey;
  label: string;
  file: string;
  state: FeatureConfigState;
  /** config_error and start_error: why, in one line (the key and the form it should have; no value or path). */
  reason: string | null;
}

/** GET /api/system/watch's `features`: null on a server without the mail configuration (the demo). */
export interface FeatureConfigView {
  /** When the server read the files (it started). */
  readAt: string;
  items: FeatureConfigItem[];
}

/** For the line at the top of 期限と見張り: a stopped feature is 警告; one not set up is left out (it is not wrong). */
export function featureWatchLevel(state: FeatureConfigState): WatchLevel | null {
  if (state === 'off') return null;
  if (state === 'on') return 'ok';
  return state === 'unknown' ? 'unknown' : 'alert';
}

/** The levels of the features that count at the top. */
export function featureWatchLevels(view: FeatureConfigView | null | undefined): WatchLevel[] {
  return (view?.items ?? []).flatMap((i) => {
    const level = featureWatchLevel(i.state);
    return level ? [level] : [];
  });
}

/** What to do, and who can, in one line; null when nothing is to be done. */
export function featureConfigFix(item: Pick<FeatureConfigItem, 'state' | 'file'>): string | null {
  switch (item.state) {
    case 'config_error':
      return `サーバーの設定のフォルダ（mailbox.json と同じ所）にある ${item.file} を修正して、アプリを再起動してください。修正できるのは、サーバーの設定ファイルを変更できる保守の担当です。`;
    case 'start_error':
      return `${item.file} は読み込めましたが、上の理由で起動できませんでした。原因を取り除いてから、アプリを再起動してください。`;
    case 'unknown':
      return `${item.file} は読み込めましたが、起動したかどうかを確認できていません。`;
    case 'off':
      return `このサーバーでは使っていません（${item.file} がありません）。使うときは ${item.file} を置いて、アプリを再起動します。`;
    default:
      return null;
  }
}

/** 「停止中の機能が 2 件あります（公式LINE・議事録）。」, or null when none is stopped. */
export function featureConfigSummary(view: FeatureConfigView | null | undefined): string | null {
  const stopped = (view?.items ?? []).filter((i) => i.state === 'config_error' || i.state === 'start_error');
  return stopped.length > 0 ? `停止中の機能が ${stopped.length} 件あります（${stopped.map((i) => i.label).join('・')}）。` : null;
}
