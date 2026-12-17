import { addDays, jstDate } from '../../shared/calendar.js';
import type { BulletinInput } from '../../shared/bulletin.js';
import { compareDepartments } from '../../shared/departments.js';
import type { BulletinStore } from '../bulletin/store.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層（掲示板）: 既存の種（4 件）に 10 件足す。掲載中 6（重要 2、部署あて 2）・掲載前 2（1 件は部署あて）・
// 掲載終了 1・取り下げ 1。作成者はデモの利用者からばらけさせ、u-full のものも入れる。部署あては、部署で見える人が
// いるように u-full の部署（役員会）を含める（デモの他の利用者の役割名は部署名にならない。権限管理者と作成者はどれも見える）。
// 足したかどうかは、追加分の client_token（BOARD_TOKEN_PREFIX で始まる）の有無で決める。お知らせは消えず、訂正・
// 取り下げでも token は残るので、2 回目からは何も足さない。

/** 追加分の client_token の頭。 */
export const BOARD_TOKEN_PREFIX = 'demo-extras-board-';

interface ExtraNotice {
  by: string;
  /** 掲示した時刻の、起動時刻からの時間（過去、時間単位）。 */
  hoursAgo: number;
  input: Omit<BulletinInput, 'startsOn' | 'endsOn'>;
  /** 今日からの日数。null は指定なし。 */
  startsIn: number | null;
  endsIn: number | null;
  /** 取り下げる（取り下げた人と、掲示からの時間）。 */
  withdrawn?: { by: string; hoursAfter: number };
}

const EXTRA_NOTICES: ExtraNotice[] = [
  {
    by: FULL_USER_ID,
    hoursAgo: 2,
    input: { title: '出店団体向け説明会の資料を差し替えました', body: '合成データです。\n会場図の版が古かったため、最新の版に差し替えました。印刷済みの人は差し替えをお願いします。', important: true, departments: [] },
    startsIn: null,
    endsIn: 10,
  },
  {
    by: 'u-admin',
    hoursAgo: 5,
    input: { title: '役員会の資料は前日の 20 時までに共有フォルダへ', body: '合成データです。\n当日の印刷はしません。各自で目を通してから参加してください。', important: true, departments: ['役員会'] },
    startsIn: null,
    endsIn: 7,
  },
  {
    by: 'u-editor-a',
    hoursAgo: 26,
    input: { title: '当日スタッフの募集を始めました', body: '合成データです。\n受付・案内・見回りの 3 つの持ち場で募集しています。希望は各部署のまとめ役に伝えてください。', important: false, departments: [] },
    startsIn: null,
    endsIn: 14,
  },
  {
    by: 'u-viewer-b',
    hoursAgo: 30,
    input: { title: '立替金の精算は月末で締めます', body: '合成データです。\n領収書と精算の用紙をまとめて会計課の箱に入れてください。', important: false, departments: ['役員会', '会計課'] },
    startsIn: null,
    endsIn: 12,
  },
  {
    by: 'u-editor-c',
    hoursAgo: 50,
    input: { title: 'ポスター案への意見を募集しています', body: '合成データです。\n候補は 3 案です。共有フォルダの「ポスター案」を見て、気づいたことを広報課まで。', important: false, departments: [] },
    startsIn: null,
    endsIn: 5,
  },
  {
    by: 'u-noaccess-d',
    hoursAgo: 75,
    input: { title: '落とし物の保管場所が変わりました', body: '合成データです。\n今週から、落とし物は本部の棚ではなく、物品の倉庫の入口で預かります。', important: false, departments: [] },
    startsIn: -3,
    endsIn: null,
  },
  {
    by: FULL_USER_ID,
    hoursAgo: 1,
    input: { title: '前夜祭の集合場所と時刻（来週から掲載）', body: '合成データです。\n集合は 16 時、正門の内側の広場です。雨天のときは体育館の入口に変わります。', important: false, departments: [] },
    startsIn: 4,
    endsIn: 12,
  },
  {
    by: 'u-editor-a',
    hoursAgo: 3,
    input: { title: '告知動画の撮影の日程', body: '合成データです。\n撮影は 2 日に分けて行います。出演をお願いする人には個別に連絡します。', important: false, departments: ['役員会', '広報課', '企画課'] },
    startsIn: 2,
    endsIn: 9,
  },
  {
    by: 'u-viewer-b',
    hoursAgo: 20 * 24,
    input: { title: '物品の棚卸しのお礼', body: '合成データです。\n棚卸しにご協力ありがとうございました。不足していた養生テープは追加で用意しました。', important: false, departments: [] },
    startsIn: -20,
    endsIn: -6,
  },
  {
    by: 'u-editor-c',
    hoursAgo: 4 * 24,
    input: { title: '会議室の予約の方法について', body: '合成データです。\n予約の窓口が変わったため、この案内は取り下げました。新しい案内を待ってください。', important: false, departments: [] },
    startsIn: null,
    endsIn: 10,
    withdrawn: { by: FULL_USER_ID, hoursAfter: 20 },
  },
];

const actorOf = (ctx: DemoExtrasContext, id: string): string => (ctx.users.some((u) => u.id === id) ? id : (ctx.users.at(-1)?.id ?? FULL_USER_ID));

/** 追加分の token が掲示板にあるか（＝もう足した）。 */
export function hasBulletinDemoExtras(store: BulletinStore): boolean {
  const row = store.db.prepare('SELECT COUNT(*) AS n FROM posts WHERE substr(client_token, 1, ?) = ?').get(BOARD_TOKEN_PREFIX.length, BOARD_TOKEN_PREFIX) as { n: number };
  return Number(row.n) > 0;
}

/** 既存の種（seedBulletinDemo）の後に呼ぶ（先に呼ぶと既存の種が入らない）。印が無いときだけ足す。足した件数を返す。 */
export function seedBulletinDemoExtras(store: BulletinStore, ctx: DemoExtrasContext): number {
  if (hasBulletinDemoExtras(store)) return 0;
  const nowMs = Date.parse(ctx.now);
  const today = jstDate(new Date(nowMs));
  const day = (n: number | null) => (n === null ? null : addDays(today, n));
  let added = 0;
  EXTRA_NOTICES.forEach((extra, index) => {
    const at = new Date(nowMs - extra.hoursAgo * 3_600_000).toISOString();
    const input: BulletinInput = { ...extra.input, departments: [...extra.input.departments].sort(compareDepartments), startsOn: day(extra.startsIn), endsOn: day(extra.endsIn) };
    const token = `${BOARD_TOKEN_PREFIX}${String(index + 1).padStart(2, '0')}`;
    const { row } = store.create(input, actorOf(ctx, extra.by), at, token);
    added += 1;
    if (extra.withdrawn) {
      const when = new Date(Math.min(nowMs, Date.parse(at) + extra.withdrawn.hoursAfter * 3_600_000)).toISOString();
      store.withdraw(row.id, row.version, actorOf(ctx, extra.withdrawn.by), when);
    }
  });
  return added;
}
