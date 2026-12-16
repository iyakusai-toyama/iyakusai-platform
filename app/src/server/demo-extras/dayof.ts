import { jstDate } from '../../shared/calendar.js';
import { dayOfPeriodDay, jstDayStartIso, type DayOfPostInput } from '../../shared/dayof.js';
import type { DayOfStore } from '../dayof/store.js';
import { DAYOF_DEMO_POSTER } from '../dayof/seed.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層（当日の連絡板）: 既存の種（連絡 4 件）に 8 件足す。至急 2・重要 2・通常 4、うち 3 件は解決済み。部署あて
// （部署名、最大 5）と臨時スタッフにも見せるものを混ぜる。投稿できるのは権限管理者（u-admin・u-full）と既存の種が許可した
// u-editor-a だけなので、作成者・解決した人はこの 3 人からばらけさせる。
// 期間の扱いは既存の seedDayOfDemo に合わせる: 連絡板は期間の初日 00:00 JST より前に書かれた連絡を出さず、解決済みは今日
// 解決したものだけを出す。そこで、今日が期間内のときだけ足し、時刻は「N 分前」を今日の 00:00 JST で切り上げる。期間外
// （未設定・未来）なら何も足さない。足したかどうかは、追加分の client_token（DAYOF_TOKEN_PREFIX で始まる）を持つ連絡が
// 期間の初日以降に書かれているかで、期間ごとに決める。期間切れで seedDayOfDemo が期間を今日に動かしたときは、前の分が
// 期間の外になるので、新しい期間にもう一度足す。

/** 追加分の client_token の頭（この後に期間の初日と番号が付く）。 */
export const DAYOF_TOKEN_PREFIX = 'demo-extras-dayof-';

interface ExtraPost {
  by: string;
  minutesAgo: number;
  input: DayOfPostInput;
  resolved?: { by: string; minutesAgo: number };
}

const EXTRA_POSTS: ExtraPost[] = [
  {
    by: FULL_USER_ID,
    minutesAgo: 10,
    input: { body: '第 2 体育館の非常口の前に荷物が置かれています。すぐに移してください（合成データ）。', priority: 'urgent', place: '第 2 体育館', departments: ['会場課'], staffVisible: true },
  },
  {
    by: 'u-admin',
    minutesAgo: 25,
    input: { body: '13 時から屋外ステージの音響の点検を行います。近くの模擬店は音量に気をつけてください。', priority: 'important', place: '屋外ステージ', departments: ['企画課'], staffVisible: false },
  },
  {
    by: DAYOF_DEMO_POSTER,
    minutesAgo: 35,
    input: { body: '迷子の呼び出しの用紙は本部の受付で配っています。', priority: 'normal', place: '本部テント', departments: [], staffVisible: true },
  },
  {
    by: FULL_USER_ID,
    minutesAgo: 50,
    input: { body: '駐輪場が満車に近づいています。案内係は第 2 駐輪場へ誘導してください。', priority: 'important', place: '駐輪場', departments: ['外務部', '渉外課'], staffVisible: true },
  },
  {
    by: DAYOF_DEMO_POSTER,
    minutesAgo: 65,
    input: { body: 'ごみの回収は 15 時と 18 時の 2 回です。分別の袋は本部にあります。', priority: 'normal', place: '本部テント', departments: [], staffVisible: true },
  },
  {
    by: DAYOF_DEMO_POSTER,
    minutesAgo: 90,
    input: { body: '中庭の模擬店のテントの杭が抜けかけています。会場課は確認してください。', priority: 'normal', place: '中庭', departments: ['会場課'], staffVisible: false },
    resolved: { by: FULL_USER_ID, minutesAgo: 60 },
  },
  {
    by: FULL_USER_ID,
    minutesAgo: 100,
    input: { body: '正門の前で体調の悪い来場者がいます。救護の担当は向かってください（合成データ）。', priority: 'urgent', place: '正門', departments: [], staffVisible: true },
    resolved: { by: 'u-admin', minutesAgo: 80 },
  },
  {
    by: 'u-admin',
    minutesAgo: 110,
    input: { body: '釣り銭の両替は会計課の窓口で受け付けます。', priority: 'normal', place: '会計課の窓口', departments: ['会計課'], staffVisible: false },
    resolved: { by: FULL_USER_ID, minutesAgo: 45 },
  },
];

const actorOf = (ctx: DemoExtrasContext, id: string): string => (ctx.users.some((u) => u.id === id) ? id : (ctx.users.at(-1)?.id ?? FULL_USER_ID));

/** この期間（初日）の追加分の token の頭（token を一意にするため初日を入れる）。 */
export const dayofTokenPrefix = (startDate: string): string => `${DAYOF_TOKEN_PREFIX}${startDate}-`;

/**
 * この期間に追加分を足したか: 追加分の token を持ち、期間の初日 00:00 JST 以降に書かれた連絡があるか。初日の日付ではなく
 * 書いた時刻で見るので、画面で初日を前にずらしても、前に足した分（連絡板に出ている分）を数えて二重に足さない。
 */
export function hasDayOfDemoExtras(store: DayOfStore, startDate: string): boolean {
  const row = store.db
    .prepare('SELECT COUNT(*) AS n FROM posts WHERE substr(client_token, 1, ?) = ? AND created_at >= ?')
    .get(DAYOF_TOKEN_PREFIX.length, DAYOF_TOKEN_PREFIX, jstDayStartIso(startDate)) as { n: number };
  return Number(row.n) > 0;
}

/**
 * 既存の種（seedDayOfDemo）の後に呼ぶ（期間を決め直すのは既存の種）。今日が期間内で、この期間にまだ足していないときだけ
 * 足す。足した件数を返す。
 */
export function seedDayOfDemoExtras(store: DayOfStore, ctx: DemoExtrasContext): number {
  const nowMs = Date.parse(ctx.now);
  const today = jstDate(new Date(nowMs));
  const { startDate, endDate } = store.settings();
  if (!startDate || !endDate || dayOfPeriodDay(today, { startDate, endDate }) === null) return 0;
  if (hasDayOfDemoExtras(store, startDate)) return 0;

  // 今日の 00:00 JST より前にはしない（連絡板は期間の初日より前の連絡と、今日より前に解決した連絡を出さない）。
  const dayStart = Date.parse(jstDayStartIso(today));
  const minutesAgo = (m: number) => Math.min(nowMs, Math.max(nowMs - m * 60_000, dayStart));
  const prefix = dayofTokenPrefix(startDate);
  let added = 0;
  EXTRA_POSTS.forEach((extra, index) => {
    const createdMs = minutesAgo(extra.minutesAgo);
    const token = `${prefix}${String(index + 1).padStart(2, '0')}`;
    const { row } = store.create(extra.input, actorOf(ctx, extra.by), new Date(createdMs).toISOString(), token);
    added += 1;
    if (extra.resolved) {
      const resolvedAt = new Date(Math.max(createdMs, minutesAgo(extra.resolved.minutesAgo))).toISOString();
      const outcome = store.changeStatus(row.id, 'resolve', row.version, actorOf(ctx, extra.resolved.by), resolvedAt);
      if (outcome === null || typeof outcome === 'string') throw new Error('demo extras: resolving a notice refused');
    }
  });
  return added;
}
