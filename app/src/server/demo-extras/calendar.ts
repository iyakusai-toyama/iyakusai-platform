import { addDays, jstDate, validateCalendarEvent, type CalendarEventInput } from '../../shared/calendar.js';
import type { CalendarStore } from '../calendar/store.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層（カレンダー）: 既存の種（6 件）に、今日の前後 4 週の予定を 18 件足す。全員向け・部署向け、終日・時刻つき。
// カレンダーの予定は 1 日に 1 件の形（終わりの日の項目が無い）なので、複数日の行事は日ごとの予定（1 日目〜3 日目）で表す。
// 部署はデモの部署の並び（BUILTIN_DEPARTMENT_ORDER）の名前。作成者はデモの利用者からばらけさせ、u-full のものも入れる。
// 足したかどうかは、追加分の題名が予定にあるか、変更・削除の履歴（before_json）に残っているかで決める。題名を直されても、
// 消されても履歴に元の題名が残るので、2 回目からは何も足さない。題名は既存の種と重ならないようにしてある。

interface ExtraEvent {
  /** 作成者（デモの利用者の ID）。 */
  by: string;
  /** 今日からの日数。 */
  day: number;
  event: Omit<CalendarEventInput, 'date'>;
}

const base = (over: Partial<CalendarEventInput> & Pick<CalendarEventInput, 'title' | 'kind'>): Omit<CalendarEventInput, 'date'> => ({
  time: null,
  departments: [],
  memo: '',
  yearly: false,
  remindDays: [],
  ...over,
});

const EXHIBIT_MEMO = '3 日間の行事です。カレンダーには日ごとに 1 件ずつ入れています（合成データ）。';

const EXTRA_EVENTS: ExtraEvent[] = [
  { by: 'u-editor-a', day: -25, event: base({ title: '（例）新しい委員向けの説明会', kind: 'event', time: '15:00', memo: '活動の流れと連絡の手段を説明する（合成データ）。' }) },
  { by: FULL_USER_ID, day: -20, event: base({ title: '（例）役員会（月例）', kind: 'meeting', time: '19:00', departments: ['役員会'] }) },
  { by: 'u-editor-a', day: -14, event: base({ title: '（例）出店団体の説明会', kind: 'event', time: '13:00', departments: ['内務部'], memo: '出店の手続きと当日の注意を説明する。' }) },
  { by: 'u-editor-c', day: -9, event: base({ title: '（例）ポスターの入稿締切', kind: 'deadline', departments: ['広報課'], remindDays: [7, 3] }) },
  { by: 'u-viewer-b', day: -6, event: base({ title: '（例）会計の中間報告', kind: 'meeting', time: '18:30', departments: ['会計課'] }) },
  { by: 'u-admin', day: -2, event: base({ title: '（例）全体ミーティング（臨時）', kind: 'meeting', time: '18:00', memo: '当日の持ち場の割り振りを決める。' }) },
  { by: FULL_USER_ID, day: 0, event: base({ title: '（例）企画課の部会', kind: 'meeting', time: '17:00', departments: ['企画課'] }) },
  { by: 'u-noaccess-d', day: 2, event: base({ title: '（例）物品の搬入', kind: 'other', time: '10:00', departments: ['会場課'], remindDays: [1] }) },
  { by: 'u-editor-c', day: 4, event: base({ title: '（例）作品展示（1 日目）', kind: 'event', departments: ['企画課'], memo: EXHIBIT_MEMO }) },
  { by: 'u-editor-c', day: 5, event: base({ title: '（例）作品展示（2 日目）', kind: 'event', departments: ['企画課'], memo: EXHIBIT_MEMO }) },
  { by: 'u-editor-c', day: 6, event: base({ title: '（例）作品展示（3 日目）', kind: 'event', departments: ['企画課'], memo: EXHIBIT_MEMO }) },
  { by: 'u-editor-a', day: 7, event: base({ title: '（例）協賛のお礼状の発送', kind: 'deadline', departments: ['渉外課'], remindDays: [3, 1] }) },
  { by: 'u-admin', day: 9, event: base({ title: '（例）学務への備品の借用届', kind: 'procedure', departments: ['総務部'], yearly: true, remindDays: [7, 3] }) },
  { by: 'u-viewer-b', day: 10, event: base({ title: '（例）SNS での告知の開始', kind: 'other', time: '12:00', departments: ['広報課'] }) },
  { by: FULL_USER_ID, day: 15, event: base({ title: '（例）システム課の作業日', kind: 'other', departments: ['システム課'], memo: '貸出の端末の設定をまとめて行う。' }) },
  { by: FULL_USER_ID, day: 18, event: base({ title: '（例）当日の通しリハーサル', kind: 'event', time: '13:00', departments: ['企画課', '会場課'], remindDays: [7, 1] }) },
  { by: 'u-viewer-b', day: 21, event: base({ title: '（例）会計の締め', kind: 'deadline', departments: ['会計課'], remindDays: [14, 3] }) },
  { by: FULL_USER_ID, day: 27, event: base({ title: '（例）反省会', kind: 'meeting', time: '18:30', memo: '各部署から 5 分ずつ振り返りを話す。' }) },
];

/** 追加分の題名（印）。 */
export const CALENDAR_EXTRA_TITLES: readonly string[] = EXTRA_EVENTS.map((e) => e.event.title);

/** 追加分の題名が、予定か、変更・削除の履歴に残っているか（＝もう足した）。 */
export function hasCalendarDemoExtras(store: CalendarStore): boolean {
  const marks = CALENDAR_EXTRA_TITLES.map(() => '?').join(',');
  const row = store.db
    .prepare(`SELECT 1 AS x FROM events WHERE title IN (${marks}) UNION ALL SELECT 1 AS x FROM event_history WHERE before_json IS NOT NULL AND json_extract(before_json, '$.title') IN (${marks}) LIMIT 1`)
    .get(...CALENDAR_EXTRA_TITLES, ...CALENDAR_EXTRA_TITLES);
  return row !== undefined;
}

/** ctx の利用者にいればその ID、いなければ並びの最後（u-full）。 */
const actorOf = (ctx: DemoExtrasContext, id: string): string => (ctx.users.some((u) => u.id === id) ? id : (ctx.users.at(-1)?.id ?? FULL_USER_ID));

/** 既存の種（seedCalendarDemo）の後に呼ぶ（先に呼ぶと、空でなくなった予定に既存の種が入らない）。印が無いときだけ足す。足した件数を返す。 */
export function seedCalendarDemoExtras(store: CalendarStore, ctx: DemoExtrasContext): number {
  if (hasCalendarDemoExtras(store)) return 0;
  const today = jstDate(new Date(ctx.now));
  let added = 0;
  for (const extra of EXTRA_EVENTS) {
    const data = validateCalendarEvent({ ...extra.event, date: addDays(today, extra.day) });
    store.create(data, actorOf(ctx, extra.by), ctx.now);
    added += 1;
  }
  return added;
}
