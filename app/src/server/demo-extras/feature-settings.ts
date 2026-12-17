import type { MinutesStore } from '../minutes/store.js';
import { FeatureSettings, type FeatureSettingsBase } from '../ops/feature-settings.js';
import { DEMO_MINUTES_RETENTION_DAYS } from './context.js';

// デモの追加層（設定 › 機能の設定、2026-12-16）。本番では委員会の受信箱の設定ファイル（line.json・minutes.json・mailbox.json）の値が
// 最初の値になるが、デモにはそれが無いので、合成の値で同じ画面を開く。保存はデモのデータのフォルダの feature-settings.json に
// 残る。効くのは議事録の録音を残す日数だけ（デモの議事録 minutes.ts が読む）で、ほかの値は記録されるだけ（模擬の公式LINE は
// 送信の上限を見ない）。画面はそう書く（FeatureSettingsPanel）。

/** The demo's first values: the official LINE's sending, the minutes' recordings, and the senders shown to administrators. */
export const DEMO_FEATURE_SETTINGS_BASE: FeatureSettingsBase = {
  line: { monthlyLimit: 1000, allowGroups: true },
  minutes: { audioRetentionDays: DEMO_MINUTES_RETENTION_DAYS },
  restrictedSenderDomains: ['signin-notice.example'],
  ownDomains: ['shared-mail.example'],
};

const DAY_MS = 86_400_000;

/**
 * 機能の設定 for the demo, beside its data file. With the demo's minutes (demo-extras/minutes.ts), the preview counts their
 * recordings that the number of days chosen would delete, as in production; without them, the minutes' part is not there.
 * Throws as FeatureSettings does on an unwritable folder.
 */
export function demoFeatureSettings(dir: string, minutes: MinutesStore | null): FeatureSettings {
  const settings = new FeatureSettings(dir, minutes ? DEMO_FEATURE_SETTINGS_BASE : { ...DEMO_FEATURE_SETTINGS_BASE, minutes: null });
  if (minutes) settings.minutesAudioDue = (days) => minutes.audioDue(new Date(Date.now() - days * DAY_MS).toISOString()).length;
  return settings;
}
