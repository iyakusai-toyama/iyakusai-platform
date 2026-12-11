import { addDays, jstDate } from '../../shared/calendar.js';
import { jstMidnight } from '../../shared/availability.js';
import type { AvailabilityCheckOutcome, AvailabilityCheckResult } from '../../shared/feature-settings.js';
import { FreeBusyError, type FreeBusySource } from './google.js';

// One free/busy query by hand (2026-11-20; on the settings screen since 2026-12-11), to see that the service account,
// the Calendar API and a member's sharing work: the next 7 days of one calendar. The outcome and how many busy periods
// came back, never their times and never anything of Google's answer body. Used by the command
// (ops/availability-check.ts) and by 設定 › 機能の設定 (ops/feature-settings-routes.ts).

const FAILURES: Record<Exclude<AvailabilityCheckOutcome, 'ok' | 'not_shared' | 'calendar_error'>, string> = {
  credential: '鍵で署名できませんでした（鍵のファイルを確認してください）',
  token: 'Google が鍵を受け付けませんでした（鍵が無効か削除されています）',
  forbidden: '拒否されました（プロジェクトで Google Calendar API が有効か確認してください）',
  rate_limited: '回数の上限です（しばらく待ってください）',
  server: 'Google 側のエラーです',
  network: 'Google に接続できませんでした（外への通信を確認してください）',
  timeout: 'Google の応答が時間内にありませんでした',
  invalid: 'Google の応答が想定と違いました',
  error: '確認できませんでした',
};

export async function checkAvailability(source: FreeBusySource, serviceAccount: string, calendarId: string, now: Date): Promise<AvailabilityCheckResult> {
  const today = jstDate(now);
  try {
    const answer = (await source.query([calendarId], jstMidnight(today), jstMidnight(addDays(today, 7)))).get(calendarId);
    if (answer?.kind === 'ok') return { outcome: 'ok', busyCount: answer.busy.length, message: `読めました。今日から 7 日の「予定あり」は ${answer.busy.length} 件です（時刻は表示しません）。`, serviceAccount };
    if (answer?.kind === 'not_shared') return { outcome: 'not_shared', busyCount: null, message: 'Google の答え: このカレンダーはサービスアカウントに共有されていません。', serviceAccount };
    return { outcome: 'calendar_error', busyCount: null, message: 'Google の答え: このカレンダーについてエラーが返りました。', serviceAccount };
  } catch (err) {
    const outcome = err instanceof FreeBusyError ? err.failure : 'error';
    return { outcome, busyCount: null, message: `失敗: ${outcome}（${FAILURES[outcome]}）`, serviceAccount };
  }
}
