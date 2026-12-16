import { FeatureSettings, type FeatureSettingsBase } from '../ops/feature-settings.js';

// デモの追加層（設定 › 機能の設定、2026-12-16）。本番では委員会の受信箱の設定ファイル（line.json・minutes.json・mailbox.json）の値が
// 最初の値になるが、デモにはそれが無いので、合成の値で同じ画面を開く。保存はデモのデータのフォルダの feature-settings.json に
// 残るだけで、ほかの機能には効かない（模擬の公式LINE は送信の上限を見ず、議事録はデモに無い）。画面はそう書く（SettingsView）。

/** The demo's first values: the official LINE's sending, the minutes' recordings, and the senders shown to administrators. */
export const DEMO_FEATURE_SETTINGS_BASE: FeatureSettingsBase = {
  line: { monthlyLimit: 1000, allowGroups: true },
  minutes: { audioRetentionDays: 90 },
  restrictedSenderDomains: ['signin-notice.example'],
  ownDomains: ['shared-mail.example'],
};

/** Ages in days of the synthetic recordings the minutes would keep (the preview counts those older than the days chosen). */
const DEMO_RECORDING_AGES = [2, 5, 9, 14, 21, 30, 38, 45, 60, 75, 88];

/** 機能の設定 for the demo, beside its data file. Throws as FeatureSettings does on an unwritable folder. */
export function demoFeatureSettings(dir: string): FeatureSettings {
  const settings = new FeatureSettings(dir, DEMO_FEATURE_SETTINGS_BASE);
  settings.minutesAudioDue = (days) => DEMO_RECORDING_AGES.filter((age) => age > days).length;
  return settings;
}
