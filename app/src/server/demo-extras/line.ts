import { randomBytes, randomUUID } from 'node:crypto';
import { STATUS_LABELS, type HandlingStatus } from '../../shared/api.js';
import type { User } from '../domain/types.js';
import { BOT, LINE_LEGACY, LINE_SHOP, LINE_SUPPORT, mockLineId } from '../line/fixtures.js';
import { applyEventBatch, conversationIdFor, SYSTEM_ACTOR } from '../line/ingest.js';
import { beginSend, previewReply, recordAttempt, saveDraft } from '../line/reply.js';
import { nextLineId, type LineState, type MessagingTarget } from '../line/types.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層: 公式LINE（模擬）に足す会話 9 件（サポート 6・店舗 3）と、u-full の付与（3 アカウントの編集と返信）。
// 会話は既存の取り込み（applyEventBatch、受信側が検証済みのイベントの形）で入れ、返信済みの会話は実際の返信の流れ
// （下書き → 確認 → 送信 → 模擬の受付）を過去の時刻で通して作る。日付はすべて ctx.now からの相対。
// 冪等: 追加のイベントの最初の webhookEventId が処理済みなら、何もしない（付与も含めて足さない）。
// 利用者 ID・グループ ID・イベント ID・メッセージ ID は既存の種（fixtures.ts）と重ならない帯を使う。

const BATCH_ID = 'demo-extras-line';
const EDITOR_C = 'u-editor-c';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** 26 文字の英大文字・数字（既存の種は 01MOCKEVENT…）。 */
const eventId = (n: number): string => `01DEMOEXTRA${String(n).padStart(15, '0')}`;
/** 既存の種は 9000000000xx 帯。 */
const messageId = (n: number): string => String(910_000_000_000 + n);

const FRIEND = {
  f1: mockLineId('U', 'f101'),
  f2: mockLineId('U', 'f102'),
  f3: mockLineId('U', 'f103'),
  f4: mockLineId('U', 'f104'),
  f5: mockLineId('U', 'f105'),
  f6: mockLineId('U', 'f106'),
  f7: mockLineId('U', 'f107'),
  f8: mockLineId('U', 'f108'),
  f9: mockLineId('U', 'f109'),
  f10: mockLineId('U', 'f10a'),
};
const VOLUNTEER_GROUP = mockLineId('C', 'f201');

type Account = 'support' | 'shop';
const ACCOUNT_ID: Record<Account, string> = { support: LINE_SUPPORT, shop: LINE_SHOP };
const DESTINATION: Record<Account, string> = { support: BOT.support, shop: BOT.shop };

type Source = { type: 'user'; userId: string } | { type: 'group'; groupId: string; userId?: string };
type Body = { type: 'follow' } | { type: 'join' } | { type: 'member_count'; memberCount: number } | { type: 'text'; text: string } | { type: 'image' };

interface ExtraEvent {
  n: number;
  account: Account;
  daysAgo: number;
  source: Source;
  body: Body;
  senderLabel?: string;
  targetLabel: string;
}

const user = (userId: string): Source => ({ type: 'user', userId });
const inGroup = (userId?: string): Source => (userId ? { type: 'group', groupId: VOLUNTEER_GROUP, userId } : { type: 'group', groupId: VOLUNTEER_GROUP });
const said = (text: string): Body => ({ type: 'text', text });
const GROUP_LABEL = 'ボランティア連絡グループ（模擬）';

/** 追加のイベント（番号順に適用）。相手はすべて架空の役割名。 */
const EXTRA_EVENTS: ExtraEvent[] = [
  // ---- サポート: 開催時間の問い合わせ（返信済み・完了）
  { n: 101, account: 'support', daysAgo: 18.5, source: user(FRIEND.f1), body: { type: 'follow' }, targetLabel: '来場予定者サンプルF1' },
  { n: 102, account: 'support', daysAgo: 18.4, source: user(FRIEND.f1), body: said('学園祭の開催時間を教えてください。両日とも同じですか？'), senderLabel: '来場予定者サンプルF1', targetLabel: '来場予定者サンプルF1' },
  // ---- サポート: ペット同伴の可否（対応中・担当 C）
  { n: 111, account: 'support', daysAgo: 12.6, source: user(FRIEND.f2), body: { type: 'follow' }, targetLabel: '来場予定者サンプルF2' },
  { n: 112, account: 'support', daysAgo: 12.5, source: user(FRIEND.f2), body: said('ペットを連れて入場できますか？小型犬です。'), senderLabel: '来場予定者サンプルF2', targetLabel: '来場予定者サンプルF2' },
  // ---- サポート: 出展者の搬入口（対応中・担当 u-full、画像つき）
  { n: 121, account: 'support', daysAgo: 10.2, source: user(FRIEND.f3), body: { type: 'follow' }, targetLabel: '出展者サンプルF3' },
  { n: 122, account: 'support', daysAgo: 9.8, source: user(FRIEND.f3), body: said('出展者用の搬入口と、搬入できる時間を教えてください。台車を使う予定です。'), senderLabel: '出展者サンプルF3', targetLabel: '出展者サンプルF3' },
  { n: 123, account: 'support', daysAgo: 9.79, source: user(FRIEND.f3), body: { type: 'image' }, senderLabel: '出展者サンプルF3', targetLabel: '出展者サンプルF3' },
  // ---- サポート: 落とし物（返信済み・相手から続きあり・対応中・担当 u-full）。友だち追加の記録はない
  { n: 131, account: 'support', daysAgo: 5.3, source: user(FRIEND.f4), body: said('昨日の公開リハーサルで黒い手帳を落としたかもしれません。届いていませんか？'), senderLabel: '来場者サンプルF4', targetLabel: '来場者サンプルF4' },
  { n: 132, account: 'support', daysAgo: 4.9, source: user(FRIEND.f4), body: said('表紙に星のシールが貼ってあります。'), senderLabel: '来場者サンプルF4', targetLabel: '来場者サンプルF4' },
  // ---- サポート: 整理券の問い合わせ（未対応・直近）
  { n: 141, account: 'support', daysAgo: 2.2, source: user(FRIEND.f5), body: { type: 'follow' }, targetLabel: '来場予定者サンプルF5' },
  { n: 142, account: 'support', daysAgo: 0.8, source: user(FRIEND.f5), body: said('入場に整理券は必要ですか？小学生の子どもも一緒です。'), senderLabel: '来場予定者サンプルF5', targetLabel: '来場予定者サンプルF5' },
  // ---- サポート: ボランティアのグループ（保留・担当 u-full）
  { n: 151, account: 'support', daysAgo: 16.0, source: inGroup(), body: { type: 'join' }, targetLabel: GROUP_LABEL },
  { n: 152, account: 'support', daysAgo: 15.99, source: inGroup(), body: { type: 'member_count', memberCount: 6 }, targetLabel: GROUP_LABEL },
  { n: 153, account: 'support', daysAgo: 3.2, source: inGroup(FRIEND.f6), body: said('当日の集合時間と集合場所を教えてください。'), senderLabel: '参加者サンプルF6', targetLabel: GROUP_LABEL },
  { n: 154, account: 'support', daysAgo: 3.1, source: inGroup(FRIEND.f7), body: said('腕章はどこで受け取れますか？'), senderLabel: '参加者サンプルF7', targetLabel: GROUP_LABEL },
  // ---- 店舗: 記念グッズの通信販売（返信済み・完了・担当 u-full）
  { n: 161, account: 'shop', daysAgo: 14.3, source: user(FRIEND.f8), body: { type: 'follow' }, targetLabel: '購入希望者サンプルF8' },
  { n: 162, account: 'shop', daysAgo: 14.2, source: user(FRIEND.f8), body: said('記念グッズの通信販売はありますか？'), senderLabel: '購入希望者サンプルF8', targetLabel: '購入希望者サンプルF8' },
  // ---- 店舗: Tシャツの在庫（対応中・担当 C）
  { n: 171, account: 'shop', daysAgo: 7.4, source: user(FRIEND.f9), body: { type: 'follow' }, targetLabel: '購入希望者サンプルF9' },
  { n: 172, account: 'shop', daysAgo: 6.8, source: user(FRIEND.f9), body: said('Tシャツのサイズ展開を教えてください。'), senderLabel: '購入希望者サンプルF9', targetLabel: '購入希望者サンプルF9' },
  { n: 173, account: 'shop', daysAgo: 6.79, source: user(FRIEND.f9), body: said('L サイズの在庫はまだありますか？'), senderLabel: '購入希望者サンプルF9', targetLabel: '購入希望者サンプルF9' },
  // ---- 店舗: 予約品の受け取り場所（未対応・直近）
  { n: 181, account: 'shop', daysAgo: 1.3, source: user(FRIEND.f10), body: { type: 'follow' }, targetLabel: '購入希望者サンプルF10' },
  { n: 182, account: 'shop', daysAgo: 0.15, source: user(FRIEND.f10), body: said('予約した商品の受け取り場所はどこですか？'), senderLabel: '購入希望者サンプルF10', targetLabel: '購入希望者サンプルF10' },
];

interface ExtraHandling {
  account: Account;
  target: MessagingTarget;
  /** 操作した人（その LINE アカウントの編集の付与がある人）。 */
  actorId: string;
  assigneeId?: string;
  labels?: string[];
  note?: string;
  /** 担当・ラベル・メモを付けた時刻（now からの日数）。 */
  daysAgo: number;
  /** u-full が返信した時刻と本文。返信は実際の流れ（模擬の受付）で作る。 */
  reply?: { daysAgo: number; body: string };
  /** 最後の状態。返信があれば返信のあと、なければ担当と同じ時刻に変える。 */
  status?: HandlingStatus;
}

const userTarget = (id: string): MessagingTarget => ({ kind: 'messaging_api', type: 'user', id });

const EXTRA_HANDLING: ExtraHandling[] = [
  {
    account: 'support', target: userTarget(FRIEND.f1), actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, labels: ['来場案内'], daysAgo: 18.35,
    reply: { daysAgo: 18.3, body: 'お問い合わせありがとうございます。開催時間は両日とも 10 時から 17 時です（最終入場は 16 時 30 分）。気をつけてお越しください。' },
    status: 'done',
  },
  { account: 'support', target: userTarget(FRIEND.f2), actorId: EDITOR_C, assigneeId: EDITOR_C, labels: ['来場案内', '要確認'], note: 'サンプルメモ: 会場の規定を施設担当に確認中です（LINE）。', daysAgo: 12.3, status: 'in_progress' },
  { account: 'support', target: userTarget(FRIEND.f3), actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, labels: ['出展'], note: 'サンプルメモ: 搬入経路の図を用意中です。届いた写真は台車の大きさの確認用です。', daysAgo: 9.5, status: 'in_progress' },
  {
    account: 'support', target: userTarget(FRIEND.f4), actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, labels: ['落とし物'], daysAgo: 5.1,
    reply: { daysAgo: 5.05, body: '本部で黒い手帳を 1 冊お預かりしています。表紙などの特徴を教えていただければ照合します。' },
    status: 'in_progress',
  },
  {
    account: 'support', target: { kind: 'messaging_api', type: 'group', id: VOLUNTEER_GROUP }, actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, labels: ['ボランティア'],
    note: 'サンプルメモ: 集合時間と腕章の受け取り場所は、シフト表が固まってからまとめて案内します。', daysAgo: 2.9, status: 'on_hold',
  },
  {
    account: 'shop', target: userTarget(FRIEND.f8), actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, labels: ['グッズ'], daysAgo: 14.05,
    reply: { daysAgo: 14.0, body: '今年は会場の物販ブースでの販売のみで、通信販売の予定はありません。ご来場の際にぜひお立ち寄りください。' },
    status: 'done',
  },
  { account: 'shop', target: userTarget(FRIEND.f9), actorId: EDITOR_C, assigneeId: EDITOR_C, labels: ['グッズ', '在庫確認'], note: 'サンプルメモ: 物販係に在庫の数を確認中です（LINE）。', daysAgo: 6.5, status: 'in_progress' },
];

function msOf(now: string): number {
  const ms = Date.parse(now);
  if (!Number.isFinite(ms)) throw new Error('demo extras: ctx.now is not a valid time');
  return ms;
}

/** 追加のイベントを、受信側が書き出す形（line-event/v1）で作る。日付は now からの相対。 */
export function buildLineExtraEvents(now: string): unknown[] {
  const nowMs = msOf(now);
  return EXTRA_EVENTS.map((e) => {
    const body: Record<string, unknown> =
      e.body.type === 'text' ? { type: 'message', message: { id: messageId(e.n), type: 'text', text: e.body.text } }
      : e.body.type === 'image' ? { type: 'message', message: { id: messageId(e.n), type: 'image' } }
      : e.body.type === 'member_count' ? { type: 'member_count', memberCount: e.body.memberCount }
      : { type: e.body.type };
    return {
      schema: 'line-event/v1',
      accountId: ACCOUNT_ID[e.account],
      destination: DESTINATION[e.account],
      webhookEventId: eventId(e.n),
      isRedelivery: false,
      timestamp: new Date(nowMs - e.daysAgo * DAY_MS).toISOString(),
      source: { ...e.source },
      cursor: `demo-extra-${String(e.n).padStart(4, '0')}`,
      ...(e.senderLabel ? { senderLabel: e.senderLabel } : {}),
      targetLabel: e.targetLabel,
      ...body,
    };
  });
}

/** 印: 追加の最初のイベントが処理済みか。 */
function alreadyAdded(state: LineState): boolean {
  const first = EXTRA_EVENTS[0]!;
  return state.processedEvents.some((p) => p.accountId === ACCOUNT_ID[first.account] && p.webhookEventId === eventId(first.n));
}

/** 追加の会話を入れられる状態か（模擬のサポート・店舗の公式アカウントが、種と同じ宛先で揃っている）。 */
function accountsReady(state: LineState): boolean {
  return (Object.keys(ACCOUNT_ID) as Account[]).every((a) =>
    state.accounts.some((x) => x.id === ACCOUNT_ID[a] && x.kind === 'official_account' && x.destination === DESTINATION[a] && x.outbound === 'push_mock'),
  );
}

/**
 * u-full に 3 アカウントの編集と返信を付与し、会話を 9 件足す（返信済み 3 件・担当 u-full 5 件を含む）。
 * 2 回目からは何も変えない。模擬のアカウントが揃っていない状態（committee の LINE など）にも何もしない。
 */
export function addLineDemoExtras(state: LineState, ctx: DemoExtrasContext): void {
  const nowMs = msOf(ctx.now);
  if (alreadyAdded(state) || !accountsReady(state)) return;
  const at = (daysAgo: number) => new Date(Math.min(nowMs - daysAgo * DAY_MS, nowMs - 60_000)).toISOString();
  const people: readonly User[] = ctx.users;
  const nameOf = (id: string) => people.find((u) => u.id === id)?.displayName ?? (id === FULL_USER_ID ? FULL_USER.displayName : '（不明な利用者）');
  const full: User = people.find((u) => u.id === FULL_USER_ID) ?? FULL_USER;

  // 1. 付与: 3 アカウントすべての編集と返信。
  let granted = 0;
  for (const accountId of [LINE_SUPPORT, LINE_SHOP, LINE_LEGACY]) {
    if (!state.accounts.some((a) => a.id === accountId)) continue;
    const grant = state.grants.find((g) => g.userId === FULL_USER_ID && g.accountId === accountId);
    if (grant?.level === 'edit' && grant.reply) continue;
    state.grants = state.grants.filter((g) => !(g.userId === FULL_USER_ID && g.accountId === accountId));
    state.grants.push({ userId: FULL_USER_ID, accountId, level: 'edit', reply: true });
    granted += 1;
  }
  if (granted > 0) {
    state.accessVersion += 1;
    state.audit.push({ id: nextLineId(state, 'laudit'), at: ctx.now, actorId: SYSTEM_ACTOR, action: 'line_grant_changed', detail: `デモの追加データ: ${nameOf(FULL_USER_ID)} に ${granted} アカウントの編集と返信を付与` });
  }

  // 2. 会話: 既存の取り込みで入れる。模擬フィードのカーソル（LINE_FEED の位置の記録）は変えない。
  const before = new Set(state.conversations.map((c) => c.id));
  const cursors = { ...state.feed.cursors };
  applyEventBatch(state, BATCH_ID, buildLineExtraEvents(ctx.now), ctx.now);
  state.feed.cursors = cursors;

  // 3. 対応状況と返信: この呼び出しで新しくできた会話にだけ付ける。
  for (const h of EXTRA_HANDLING) {
    const conv = state.conversations.find((c) => c.id === conversationIdFor(ACCOUNT_ID[h.account], h.target));
    if (!conv || before.has(conv.id)) continue;
    const when = at(h.daysAgo);
    const push = (action: 'assignee' | 'status' | 'labels' | 'note_added', from: string | null, to: string | null, time = when) =>
      conv.history.push({ id: nextLineId(state, 'lhist'), at: time, actorId: h.actorId, action, from, to });
    if (h.assigneeId) {
      conv.triage.assigneeId = h.assigneeId;
      push('assignee', null, nameOf(h.assigneeId));
    }
    if (h.labels) {
      conv.triage.labels = [...h.labels];
      push('labels', null, h.labels.join(', '));
    }
    if (h.note) {
      conv.notes.push({ id: nextLineId(state, 'lnote'), authorId: h.actorId, createdAt: when, body: h.note });
      push('note_added', null, null);
    }
    let statusAt = when;
    if (h.reply) {
      const sentAt = at(h.reply.daysAgo);
      const draft = saveDraft(state, full, conv.id, { body: h.reply.body, expectedVersion: null }, sentAt);
      const preview = previewReply(state, full, conv.id, { draftId: draft.id, draftVersion: draft.version }, sentAt);
      const sent = beginSend(state, full, conv.id, { consentId: preview.consentId, operationId: randomUUID(), draftId: draft.id, draftVersion: draft.version, body: preview.body }, sentAt);
      const finishedAt = new Date(Date.parse(sentAt) + 1000).toISOString();
      recordAttempt(state, sent.intentId, sent.attemptNo, { kind: 'accepted', requestId: `mock-req-${randomBytes(6).toString('hex')}` }, finishedAt);
      statusAt = new Date(Date.parse(sentAt) + 60_000).toISOString();
    }
    if (h.status && h.status !== conv.triage.status) {
      push('status', STATUS_LABELS[conv.triage.status], STATUS_LABELS[h.status], statusAt);
      conv.triage.status = h.status;
    }
  }
}
