import { addDays, jstDate } from '../../shared/calendar.js';
import type { DecisionInput, DecisionSource } from '../../shared/decisions.js';
import type { DecisionsStore } from '../decisions/store.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層（決定事項）: 既存の種（5 行）に 10 行足す。有効 8・変更で置き換えられた 1（置き換えた新しい決定は有効に
// 数える）・取り消し 1。決めた日は今日から 24 日前〜1 日前。部署はタスク側の部署キー（BOT_DEPARTMENT_KEYS の値）。
// デモのタスクの委員会は部署の形（dept-）でないので、画面ではキーのまま出る（既存の種の planning なども同じ）。
// 出典は手入力・議事録・メールの合成のもので、リンクは付けない（デモに無い記録を指さないため）。作成者はデモの利用者から
// ばらけさせ、u-full のものも入れる。足したかどうかは、追加分の client_token（DECISIONS_TOKEN_PREFIX で始まる）の有無で
// 決める（countByTokenPrefix）。決定は消えず、編集・変更・取り消しでも token は残るので、2 回目からは何も足さない。

/** 追加分の client_token の頭。 */
export const DECISIONS_TOKEN_PREFIX = 'demo-extras-decisions-';

const MANUAL: DecisionSource[] = [{ kind: 'manual', refId: null, label: '合成データ（手入力）', link: null }];
const MINUTES: DecisionSource[] = [{ kind: 'minutes', refId: null, label: '合成の定例ミーティングの議事録', link: null }];
const MAIL: DecisionSource[] = [{ kind: 'mail', refId: null, label: '合成の連絡メール（協賛の窓口あて）', link: null }];

interface ExtraDecision {
  by: string;
  /** 決めた日の、今日からの日数（過去）。 */
  daysAgo: number;
  input: Omit<DecisionInput, 'decidedOn' | 'venueOther' | 'taskIds'> & { venueOther?: string };
  /** 後で変更（置き換え）する。 */
  changedTo?: { by: string; daysAgo: number; input: Omit<DecisionInput, 'decidedOn' | 'venueOther' | 'taskIds'>; note: string };
  /** 後で取り消す。 */
  revoked?: { by: string; daysAgo: number; note: string };
}

const EXTRA_DECISIONS: ExtraDecision[] = [
  {
    by: FULL_USER_ID,
    daysAgo: 24,
    input: { title: '当日の本部は 2 号館の 1 階に置く', body: '救護と落とし物の窓口も本部にまとめる。', departments: ['yakuin', 'soumu'], venue: 'board', sources: MANUAL },
  },
  {
    by: 'u-editor-a',
    daysAgo: 21,
    input: { title: '模擬店の出店料は 1 団体 3,000 円とする', body: '', departments: ['kaikei', 'naimu'], venue: 'regular', sources: MINUTES },
    changedTo: {
      by: FULL_USER_ID,
      daysAgo: 7,
      input: { title: '模擬店の出店料は 1 団体 2,500 円とする', body: '協賛が増えたため、前回の 3,000 円から下げる。', departments: ['kaikei', 'naimu'], venue: 'board', sources: MANUAL },
      note: '協賛が増えたため、出店料を 500 円下げた（合成データ）',
    },
  },
  {
    by: 'u-editor-c',
    daysAgo: 18,
    input: { title: 'ステージの持ち時間は 1 団体 20 分までとする', body: '入れ替えの時間 5 分を含む。', departments: ['kikaku'], venue: 'subcommittee', sources: MINUTES },
  },
  {
    by: 'u-editor-c',
    daysAgo: 15,
    input: { title: 'ポスターは A2 と B3 の 2 種類を刷る', body: '', departments: ['koho'], venue: 'subcommittee', sources: MANUAL },
  },
  {
    by: FULL_USER_ID,
    daysAgo: 12,
    input: { title: '雨天のときは屋外ステージの企画を体育館に移す', body: '判断は当日の朝 8 時に本部が行う。', departments: ['kikaku', 'kaijo'], venue: 'board', sources: MANUAL },
  },
  {
    by: 'u-viewer-b',
    daysAgo: 10,
    input: { title: '協賛団体への報告書は終了後 2 週間以内に送る', body: '', departments: ['shogai'], venue: 'mail', sources: MAIL },
  },
  {
    by: 'u-admin',
    daysAgo: 9,
    input: { title: '打ち合わせの議事録はチャットにだけ残す', body: '', departments: ['soumu'], venue: 'other', venueOther: '合成の部長会', sources: MANUAL },
    revoked: { by: 'u-admin', daysAgo: 3, note: '共有フォルダにも残すことになったため取り消した（合成データ）' },
  },
  {
    by: 'u-noaccess-d',
    daysAgo: 5,
    input: { title: '当日の見回りは 2 人 1 組で行う', body: '', departments: ['naimu'], venue: 'regular', sources: MINUTES },
  },
  {
    by: FULL_USER_ID,
    daysAgo: 1,
    input: { title: '貸出の端末は前日の夕方までに設定を終える', body: '', departments: ['system'], venue: 'subcommittee', sources: MANUAL },
  },
];

const actorOf = (ctx: DemoExtrasContext, id: string): string => (ctx.users.some((u) => u.id === id) ? id : (ctx.users.at(-1)?.id ?? FULL_USER_ID));

/** 追加分の token が決定事項にあるか（＝もう足した）。 */
export function hasDecisionsDemoExtras(store: DecisionsStore): boolean {
  return store.countByTokenPrefix(DECISIONS_TOKEN_PREFIX) > 0;
}

/**
 * 既存の種（seedDecisionsDemo）の後に呼ぶ（先に呼ぶと既存の種が入らない）。印が無いときだけ足す。足した行の数を返す
 * （変更は新しい行を 1 つ作るので 1 と数える）。
 */
export function seedDecisionsDemoExtras(store: DecisionsStore, ctx: DemoExtrasContext): number {
  if (hasDecisionsDemoExtras(store)) return 0;
  const nowMs = Date.parse(ctx.now);
  const today = jstDate(new Date(nowMs));
  const at = (daysAgo: number) => new Date(nowMs - daysAgo * 86_400_000).toISOString();
  let added = 0;
  EXTRA_DECISIONS.forEach((extra, index) => {
    const input: DecisionInput = { ...extra.input, venueOther: extra.input.venueOther ?? '', decidedOn: addDays(today, -extra.daysAgo), taskIds: [] };
    const token = `${DECISIONS_TOKEN_PREFIX}${String(index + 1).padStart(2, '0')}`;
    const { row } = store.create(input, actorOf(ctx, extra.by), at(extra.daysAgo), token);
    added += 1;
    if (extra.changedTo) {
      const next: DecisionInput = { ...extra.changedTo.input, venueOther: '', decidedOn: addDays(today, -extra.changedTo.daysAgo), taskIds: [] };
      const changed = store.supersede(row.id, row.version, next, extra.changedTo.note, actorOf(ctx, extra.changedTo.by), at(extra.changedTo.daysAgo));
      if (changed === null || typeof changed === 'string') throw new Error('demo extras: decision change refused');
      added += 1;
    }
    if (extra.revoked) {
      const revoked = store.revoke(row.id, row.version, extra.revoked.note, actorOf(ctx, extra.revoked.by), at(extra.revoked.daysAgo));
      if (revoked === null || typeof revoked === 'string') throw new Error('demo extras: decision revoke refused');
    }
  });
  return added;
}
