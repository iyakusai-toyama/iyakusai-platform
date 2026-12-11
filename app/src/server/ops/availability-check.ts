import { normalizeCalendarId } from '../../shared/availability.js';
import { ConfigError } from '../auth.js';
import { checkAvailability } from '../availability/check.js';
import { loadAvailabilityConfig } from '../availability/config.js';
import { GoogleFreeBusy } from '../availability/google.js';

// One free/busy query by hand (2026-11-20), to see that the service account, the Calendar API and a member's sharing
// work before anyone connects on the screen. Run inside the app's container:
//
//   node dist/server/ops/availability-check.js <calendar ID>
//
// It reads availability.json next to SMM_MAIL_CONFIG, asks Google for the next 7 days of that calendar, and prints
// the outcome and how many busy periods came back: never their times, and never anything of Google's answer body.
// Since 2026-12-11 the same check is a button of 設定 › 機能の設定 (availability/check.ts does the query for both).

async function main(): Promise<number> {
  const mailConfig = process.env.SMM_MAIL_CONFIG;
  if (!mailConfig) {
    console.error('SMM_MAIL_CONFIG（受信箱の設定ファイル）がありません。アプリのコンテナの中で実行してください。');
    return 2;
  }
  let calendarId: string;
  try {
    calendarId = normalizeCalendarId(process.argv[2]);
  } catch {
    console.error('使い方: node dist/server/ops/availability-check.js <カレンダー ID（Gmail のアドレスなど）>');
    return 2;
  }
  let config;
  try {
    config = loadAvailabilityConfig(mailConfig);
  } catch (err) {
    console.error(`availability.json を使えません: ${err instanceof ConfigError ? err.message : 'error'}`);
    return 2;
  }
  if (!config) {
    console.error('availability.json がありません（空き具合は無効）。');
    return 2;
  }
  const result = await checkAvailability(new GoogleFreeBusy(config.key), config.key.clientEmail, calendarId, new Date());
  if (result.outcome === 'ok' || result.outcome === 'not_shared' || result.outcome === 'calendar_error') {
    console.log(`サービスアカウント: ${result.serviceAccount}`);
    console.log(result.message);
  } else console.error(result.message);
  return result.outcome === 'ok' ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    console.error('確かめられませんでした。');
    process.exitCode = 1;
  },
);
