import { addDays, todayInTimeZone } from '../../task-service/shared/dates.js';
import { REQUIREMENT_FIELDS, type FieldChange, type Requirements, type Task, type TaskStatus } from '../../task-service/shared/types.js';
import { createSeedState } from '../../task-service/server/domain/seed.js';
import type { AppState } from '../../task-service/server/domain/state.js';
import type { Store } from '../../task-service/server/storage/store.js';

// デモの追加層（タスク）: 既存の種（委員会 2・利用者 8・タスク 7）に、両委員会あわせて 20 件のタスクを足す。
// u-full はタスクでは user-chair-a（管理役 A）に対応する（対応表は runtime 側）。そのため user-chair-a を広報委員会にも
// 管理者として所属させ、担当・作成のタスクを両委員会に入れる。期限・状態・担当はばらけさせ、期限は起動日からの相対。
// 足したかどうかは、追加分の作成履歴に付ける操作 ID（TASK_EXTRAS_MARKER）の有無で決める。題名や状態を画面で直されても
// 履歴は残るので、2 回目からは何も足さない。RACI は in-process のタスクの型に無いので入れない（要件の 4 項目を埋める）。

/** 追加分の作成履歴に付ける操作 ID。これがある保存ファイルには何も足さない。 */
export const TASK_EXTRAS_MARKER = 'demo-extras-tasks';

/** u-full がタスクで名乗る利用者（既存の種の「管理役 A」）。 */
export const TASK_FULL_USER = 'user-chair-a';

const PLANNING = 'ws-planning';
const PUBLICITY = 'ws-publicity';

interface ExtraTask {
  workspaceId: string;
  title: string;
  description?: string;
  assigneeId: string | null;
  /** 起動日からの日数。undefined は期限なし。 */
  deadline?: number;
  status: TaskStatus;
  requirements?: Partial<Requirements>;
  createdBy: string;
  /** 作成した日の、起動時刻からの日数（過去）。 */
  createdDaysAgo: number;
}

const EXTRA_TASKS: ExtraTask[] = [
  // ---- 企画委員会
  {
    workspaceId: PLANNING,
    title: 'ステージ企画の出演団体の一覧を確定する',
    description: '応募のあった団体と持ち時間を一覧にし、時間帯の重なりがないかを確かめる（合成データ）。',
    assigneeId: TASK_FULL_USER,
    deadline: 3,
    status: 'in_progress',
    requirements: {
      purpose: '当日の進行表を作る前提をそろえる',
      deliverable: '出演団体の一覧（時間帯つき）',
      completionCriteria: '各団体の代表に確認の連絡が済んでいる',
    },
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 12,
  },
  {
    workspaceId: PLANNING,
    title: '模擬店の出店申込の締切を告知する',
    assigneeId: 'user-member-a2',
    deadline: -3,
    status: 'todo',
    requirements: { purpose: '出店団体に締切を確実に伝える' },
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 10,
  },
  {
    workspaceId: PLANNING,
    title: '当日の本部シフト表の素案を作る',
    description: '本部・案内所・見回りの 3 つの持ち場について、2 日分の交代の素案を作る。',
    assigneeId: 'user-member-a1',
    deadline: 0,
    status: 'in_progress',
    requirements: { deliverable: 'シフト表の素案（2 日分）', openQuestions: '午後の交代を 13 時と 14 時のどちらにするか未定' },
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 8,
  },
  {
    workspaceId: PLANNING,
    title: '雨天時の会場案を検討する',
    assigneeId: TASK_FULL_USER,
    deadline: 5,
    status: 'blocked',
    requirements: { purpose: '雨天でも屋外の企画を続けられるようにする', openQuestions: '体育館の使用の可否について、学務からの回答待ち' },
    createdBy: 'user-member-a1',
    createdDaysAgo: 9,
  },
  {
    workspaceId: PLANNING,
    title: '前夜祭の進行台本を書く',
    assigneeId: 'user-member-a2',
    deadline: 30,
    status: 'todo',
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 4,
  },
  {
    workspaceId: PLANNING,
    title: '企画書の様式を今年度版に更新する',
    assigneeId: 'user-member-a1',
    deadline: -8,
    status: 'done',
    requirements: { deliverable: '企画書の様式（今年度版）', completionCriteria: '共有フォルダの様式を差し替えた' },
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 20,
  },
  {
    workspaceId: PLANNING,
    title: '協賛のお礼状の文面を考える',
    description: 'Bot が定例ミーティングの会話から起票した下書きです。担当と期限を決めてください（合成データ）。',
    assigneeId: null,
    status: 'unconfirmed',
    createdBy: 'user-member-a1',
    createdDaysAgo: 1,
  },
  {
    workspaceId: PLANNING,
    title: '会場図の最新版を共有フォルダに置く',
    assigneeId: TASK_FULL_USER,
    deadline: -1,
    status: 'todo',
    createdBy: 'user-member-a2',
    createdDaysAgo: 6,
  },
  {
    workspaceId: PLANNING,
    title: '来場者アンケートの設問を見直す',
    assigneeId: 'user-member-a1',
    deadline: 35,
    status: 'todo',
    requirements: { purpose: '昨年度の回答で分かりにくかった設問を直す' },
    createdBy: 'user-member-a2',
    createdDaysAgo: 3,
  },
  {
    workspaceId: PLANNING,
    title: '貸出備品のリストを作る',
    description: 'Bot が物品の相談のスレッドから起票した下書きです（合成データ）。',
    assigneeId: 'user-member-a2',
    deadline: 2,
    status: 'unconfirmed',
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 1,
  },
  {
    workspaceId: PLANNING,
    title: '反省会の日程を調整する',
    assigneeId: TASK_FULL_USER,
    deadline: 40,
    status: 'todo',
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 2,
  },
  // ---- 広報委員会
  {
    workspaceId: PUBLICITY,
    title: 'ポスターの入稿データを仕上げる',
    assigneeId: 'user-member-b1',
    deadline: 1,
    status: 'in_progress',
    requirements: {
      purpose: '印刷所の締切に間に合わせる',
      deliverable: '入稿用の PDF（A2・B3 の 2 種）',
      completionCriteria: '管理役 B が色と文字を確認済み',
    },
    createdBy: 'user-chair-b',
    createdDaysAgo: 11,
  },
  {
    workspaceId: PUBLICITY,
    title: 'SNS の告知の投稿予定表を作る',
    assigneeId: TASK_FULL_USER,
    deadline: 4,
    status: 'todo',
    requirements: { deliverable: '投稿予定表（本番までの 4 週分）' },
    createdBy: 'user-chair-b',
    createdDaysAgo: 5,
  },
  {
    workspaceId: PUBLICITY,
    title: 'パンフレットの校正を依頼する',
    assigneeId: 'user-chair-b',
    deadline: -2,
    status: 'blocked',
    requirements: { openQuestions: 'ステージの出演順が確定していない' },
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 9,
  },
  {
    workspaceId: PUBLICITY,
    title: '学内掲示の許可を申請する',
    assigneeId: 'user-member-b1',
    deadline: -5,
    status: 'done',
    requirements: { completionCriteria: '許可の印をもらった申請書の写しを共有した' },
    createdBy: 'user-chair-b',
    createdDaysAgo: 14,
  },
  {
    workspaceId: PUBLICITY,
    title: '告知動画の構成案をまとめる',
    assigneeId: TASK_FULL_USER,
    deadline: 0,
    status: 'in_progress',
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 7,
  },
  {
    workspaceId: PUBLICITY,
    title: 'チラシの配布先を洗い出す',
    assigneeId: 'user-member-b1',
    deadline: 30,
    status: 'todo',
    createdBy: TASK_FULL_USER,
    createdDaysAgo: 3,
  },
  {
    workspaceId: PUBLICITY,
    title: '告知ページの文言を確認する',
    description: 'Bot が広報のチャンネルの会話から起票した下書きです（合成データ）。',
    assigneeId: null,
    status: 'unconfirmed',
    createdBy: 'user-chair-b',
    createdDaysAgo: 0,
  },
  {
    workspaceId: PUBLICITY,
    title: '協賛団体のロゴの掲載可否を確認する',
    assigneeId: 'user-chair-b',
    deadline: 6,
    status: 'todo',
    requirements: { purpose: 'パンフレットとポスターに載せてよいかを確かめる' },
    createdBy: 'user-chair-b',
    createdDaysAgo: 4,
  },
  {
    workspaceId: PUBLICITY,
    title: '当日配布の案内図を印刷に回す',
    assigneeId: TASK_FULL_USER,
    deadline: 33,
    status: 'todo',
    createdBy: 'user-chair-b',
    createdDaysAgo: 2,
  },
];

/** 追加分の作成履歴が入っているか（＝もう足した）。 */
export function hasTaskDemoExtras(state: AppState): boolean {
  return state.history.some((entry) => entry.operationId === TASK_EXTRAS_MARKER);
}

/** 状態に追加分を足す（印が無いときだけ）。足したら true。 */
export function addTaskDemoExtras(state: AppState, now: Date): boolean {
  if (hasTaskDemoExtras(state)) return false;
  const today = todayInTimeZone(now);

  // user-chair-a（u-full）を広報委員会にも管理者として所属させる。所属の記録が既にあれば（無効にされたものも）触らない。
  if (!state.memberships.some((m) => m.workspaceId === PUBLICITY && m.userId === TASK_FULL_USER)) {
    state.memberships.push({ workspaceId: PUBLICITY, userId: TASK_FULL_USER, role: 'admin', active: true });
  }

  for (const extra of EXTRA_TASKS) {
    const at = new Date(now.getTime() - extra.createdDaysAgo * 86_400_000).toISOString();
    state.counters.task += 1;
    const task: Task = {
      id: `task-${state.counters.task}`,
      workspaceId: extra.workspaceId,
      title: extra.title,
      description: extra.description ?? '',
      assigneeId: extra.assigneeId,
      deadline: extra.deadline === undefined ? null : addDays(today, extra.deadline),
      status: extra.status,
      requirements: {
        purpose: extra.requirements?.purpose ?? '',
        deliverable: extra.requirements?.deliverable ?? '',
        completionCriteria: extra.requirements?.completionCriteria ?? '',
        openQuestions: extra.requirements?.openQuestions ?? '',
      },
      version: 1,
      createdAt: at,
      createdBy: extra.createdBy,
      updatedAt: at,
      updatedBy: extra.createdBy,
    };
    state.tasks.push(task);

    // 作成履歴は TaskService.createTask と同じ形（入っている項目を before: null で並べる）。
    const changes: FieldChange[] = [{ field: 'title', before: null, after: task.title }];
    if (task.description !== '') changes.push({ field: 'description', before: null, after: task.description });
    if (task.assigneeId !== null) changes.push({ field: 'assigneeId', before: null, after: task.assigneeId });
    if (task.deadline !== null) changes.push({ field: 'deadline', before: null, after: task.deadline });
    changes.push({ field: 'status', before: null, after: task.status });
    for (const field of REQUIREMENT_FIELDS) {
      if (task.requirements[field] !== '') changes.push({ field, before: null, after: task.requirements[field] });
    }
    state.counters.history += 1;
    state.history.push({
      id: `hist-${state.counters.history}`,
      taskId: task.id,
      workspaceId: task.workspaceId,
      version: 1,
      action: 'created',
      actorId: extra.createdBy,
      at,
      source: 'system',
      operationId: TASK_EXTRAS_MARKER,
      changes,
    });
  }
  return true;
}

/**
 * タスクの保存ファイルに追加分を足す。TaskService.open の前に、同じ保存先（runtime の TaskFileStore）を渡して呼ぶ（demo のみ）。
 * ファイルが無ければ既存の種（createSeedState）を作ってから足して保存する。あれば読んで、印が無いときだけ足して保存する。
 * 読めない・形式が違うファイルの例外はそのまま投げる（ファイルは変えない）。足したら true。
 */
export async function seedTaskDemoExtras(store: Store, now: Date): Promise<boolean> {
  const state = (await store.load()) ?? createSeedState(now);
  if (!addTaskDemoExtras(state, now)) return false;
  await store.save(state);
  return true;
}
