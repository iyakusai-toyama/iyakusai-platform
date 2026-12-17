import type { AvailabilityStore } from '../availability/store.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層：スケジュールの共有。既存の種（availability/demo.ts：先頭の 3 人をつなぐ）が入ったあとに呼ぶ。
// 既存の 3 人の接続には手を付けない。カレンダー ID は合成の予定が答える `.invalid` で、既存（demo-1〜3）と重ならないもの。

/** 全権限のペルソナがつなぐ合成のカレンダー。 */
export const FULL_USER_CALENDAR_ID = 'demo-full@example.invalid';

/** 公開範囲に名前で入れる人（ctx.users にいる人だけ）。 */
const VIEWERS = ['u-editor-a', 'u-admin'];

/** 「足し済み」の印。availability.sqlite3 の meta に 1 行（u-full が画面で接続を外しても、再起動でつなぎ直さない）。 */
const MARK = 'demo_extras';

/**
 * u-full のカレンダーをつなぐ。見られるのは役員会（部署）と、名前で選んだ 2 人。細かさは時間帯（blocks）。
 * 冪等：meta に印（demo_extras）があるか、u-full の接続があれば何もしない（画面で公開範囲を変えても戻さない）。
 * 既存の種（seedAvailabilityDemo）のあとに呼ぶこと：既存の種は接続が 1 件でもあると何もしないため、先に呼ぶと
 * 先頭の 3 人がつながらない。同じカレンダーをほかの人がつないでいたとき（'taken'）は、印だけ残して false。
 */
export function addAvailabilityDemoExtras(store: AvailabilityStore, ctx: DemoExtrasContext): boolean {
  if (!ctx.users.some((u) => u.id === FULL_USER_ID && !u.disabled)) return false;
  if (store.db.prepare('SELECT 1 AS hit FROM meta WHERE key=?').get(MARK) !== undefined) return false;
  if (store.connection(FULL_USER_ID)) return false;
  store.db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)').run(MARK, ctx.now);
  const present = new Set(ctx.users.filter((u) => !u.disabled).map((u) => u.id));
  store.putChallenge({
    userId: FULL_USER_ID,
    calendarId: FULL_USER_CALENDAR_ID,
    slotStart: ctx.now,
    slotEnd: ctx.now,
    audience: { everyone: false, departments: [FULL_USER.roleLabel], people: VIEWERS.filter((id) => present.has(id)) },
    detail: 'blocks',
    createdAt: ctx.now,
  });
  const out = store.connect(store.challenge(FULL_USER_ID)!, ctx.now);
  if (out === 'taken') {
    store.removeChallenge(FULL_USER_ID);
    return false;
  }
  return true;
}
