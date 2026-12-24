import { createHash, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { carryOverAttendees, draftToMarkdown, MINUTES_LIMITS, suggestTargets, unclearTimes, type MinutesVisibility, type SegmentConfidence } from '../../shared/minutes.js';
import type { DecisionsStore } from '../decisions/store.js';
import { notFound, type User } from '../domain/types.js';
import type { MailSession } from '../mailbox/routes.js';
import type { MinutesConfig } from '../minutes/config.js';
import { fixedSegment, fixTranscriptText } from '../minutes/fixes.js';
import { registerMinutesRoutes } from '../minutes/routes.js';
import { MinutesStore, type ClaimedJob, type ClaimedSuggestion, type MeetingRow, type StoredSegment } from '../minutes/store.js';
import { checkedDraft } from '../minutes/validate.js';
import type { FeatureSettings } from '../ops/feature-settings.js';
import { DEMO_MINUTES_RETENTION_DAYS, FULL_USER_ID } from './context.js';

// デモの全データの議事録（2026-12-16）: Bot タブの議事録を、デモのデータのフォルダの下の demo-minutes/ で動かす。本番と同じ
// 保存（MinutesStore）と同じ道（minutes/routes.ts の registerMinutesRoutes）を使い、違うのは次の点だけ。
// - 処理役（録音の文字起こしと下書き、AI の案、差し戻しの手直し）は、このプロセスの中の模擬。AI にも音声認識にもつながず、
//   答えは合成の定型文（録音の中身は読まない）。画面が一覧か会議を読むたびに 1 段ずつ進むので、画面を開いていれば数秒で
//   下書きになる。結果は本番の処理役の答えと同じ関数（fixedSegment・checkedDraft・draftToMarkdown・suggestTargets・
//   carryOverAttendees）を通してから保存する。署名つきの処理役の道（/v1/minutes/worker/*）は登録しない。
// - 外へは何も出ない。グローバルの fetch も使わない。録音は demo-minutes/minutes-audio/ に置くだけ。
// - 入れるのは合成の現役委員（syntheticCurrentMemberIds と全権限デモ）だけ。権限管理だけのデモ管理者（u-admin）には、
//   議事録が無いのと同じ 404 で答える（メールの送信のデモと同じ）。
// - 録音を残す日数は 設定 › 機能の設定 の値（最初は DEMO_MINUTES_RETENTION_DAYS）。確定からその日数を過ぎた録音は、
//   本番と同じ見回り（起動時と 1 時間ごと）で消える。
// 最初から入っている会議は 6 件（確定・訂正あり・下書き・失敗・音声の消去済み）。日付は起動時刻からの相対。録音は短い無音。
// 「サンプルをリセット」では戻らない（送りかけの録音の一覧は道の中にあり外から戻せない）。最初の状態は app/data/ を消して起動。
// 人・団体はすべて架空。

export { DEMO_MINUTES_DIR, DEMO_MINUTES_RETENTION_DAYS } from './context.js';

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const JST_OFFSET_MS = 9 * 3_600_000;
/** 模擬の文字起こしの「音声認識のモデル」の名前（画面に出る）。 */
const DEMO_MODEL = 'デモの模擬（定型文）';
/** 種を入れ終えた印（minutes.sqlite3 の meta）。消した種を次の起動で入れ直さないため。 */
const SEEDED_KEY = 'demo-seed';

type RawDraft = Parameters<typeof checkedDraft>[1];

/** 合成の会議の中身: 文字起こし、AI の下書き、聞き直す所への AI の案（発言の番号ごと）、最初の差し戻しへの手直し。 */
interface DemoMeetingContent {
  durationSec: number;
  segments: StoredSegment[];
  draft: RawDraft;
  /** 無い番号は、聞こえたとおりで直す所なし。 */
  guesses?: Record<number, string>;
  /** 最初の差し戻しへの手直し。無ければ（2 回目からも）決まった形の手直し。 */
  revision?: { draft: RawDraft; reply: string };
}

/** はっきり聞き取れた発言。 */
const SURE: SegmentConfidence = { logprob: -0.18, noSpeech: 0.02, compression: 1.35 };
/** 聞き取りの自信が低い発言（画面の「聞き直す所」に出る）。 */
const UNSURE: SegmentConfidence = { logprob: -0.86, noSpeech: 0.08, compression: 1.3 };
/** はっきりしない言葉が 1 つある発言（同じく「聞き直す所」に出る）。 */
const weakWord = (start: number, end: number, word: string): SegmentConfidence => ({ logprob: -0.42, noSpeech: 0.04, compression: 1.4, weak: [{ start, end, word, p: 0.13 }] });
const seg = (start: number, end: number, text: string, confidence: SegmentConfidence = SURE): StoredSegment => ({ start, end, text, confidence });
const ev = (at: number, quote: string) => [{ at, quote }];

/** 取り込んだ録音と、種の「全体会議」「やり直した会議」の中身。録音の中身によらず、いつもこれ。 */
const GENERIC: DemoMeetingContent = {
  durationSec: 96,
  segments: [
    seg(0, 7, 'それでは始めます。今日は来場者の案内と、物品の貸出の二つです。'),
    seg(7, 16, 'まず来場者の案内です。正門と東門の二か所に案内係を置く案で進めたいと思います。'),
    seg(16, 25, '案内係は各時間帯に二人ずつで、交代は一時間ごとにします。'),
    seg(25, 33, '雨の日は東門のテントを先に張るので、設営を三十分早めます。'),
    seg(33, 41, 'それで決めましょう。案内の看板は広報で作ってもらえますか。'),
    seg(41, 50, '広報で作ります。来週の金曜日までに案を出します。'),
    seg(50, 59, '次に物品の貸出です。机と椅子の数を、出展団体の申込みと照らし合わせました。'),
    seg(59, 68, '机が八台足りません。学内の倉庫からさらに借りられるか確認します。', UNSURE),
    seg(68, 77, '倉庫の鍵の受け取りは、ええと、たぶん事務室で、時間はまだ分かりません。', weakWord(71, 72.5, '事務室')),
    seg(77, 87, '鍵のことは次回までに確認して、また報告してください。'),
    seg(87, 96, '以上です。お疲れさまでした。'),
  ],
  draft: {
    summary: '来場者の案内は、正門と東門に案内係を置く案で進めることにした。物品の貸出は机が八台足りず、学内の倉庫から借りられるかを確認する。',
    topics: [
      {
        title: '来場者の案内',
        points: ['正門と東門の二か所に案内係を置く', '各時間帯に二人ずつ、一時間ごとに交代する', '雨の日は東門のテントを先に張り、設営を三十分早める'],
        // 2 つめの抜粋は文字起こしに無い言い回し（画面では「要確認」になる）。
        evidence: [...ev(7, '正門と東門の二か所に案内係を置く'), ...ev(25, '雨天時は設営を早める')],
      },
      { title: '物品の貸出', points: ['机と椅子の数を出展団体の申込みと照らし合わせた', '机が八台足りない'], evidence: ev(59, '机が八台足りません') },
    ],
    decisions: [{ text: '来場者の案内係は正門と東門の二か所に置き、各時間帯に二人ずつ、一時間ごとに交代する。', evidence: ev(16, '各時間帯に二人ずつで') }],
    todos: [
      { text: '案内の看板の案を出す', assignee: '', due: '来週の金曜日', department: '広報', evidence: ev(41, '来週の金曜日までに案を出します') },
      { text: '学内の倉庫から机を借りられるか確認する', assignee: '', due: '', department: '', evidence: ev(59, '学内の倉庫からさらに借りられるか確認します') },
    ],
    carryOver: [{ text: '倉庫の鍵の受け取りの場所と時間', evidence: ev(77, '鍵のことは次回までに確認して') }],
    unclear: [{ text: '倉庫の鍵を受け取る場所が聞き取れない（事務室？）', at: 70 }],
  },
  guesses: { 8: '倉庫の鍵の受け取りは、たぶん事務室で、時間はまだ分かりません。' },
};

/** 役員会（下書き・選んだ人だけ）。 */
const BOARD: DemoMeetingContent = {
  durationSec: 92,
  segments: [
    seg(0, 6, '役員会を始めます。議題は協賛の進み具合と、当日の人員配置です。'),
    seg(6, 15, '協賛は、協賛企業サンプルA から内諾をいただきました。正式な申込書は今月中に届く予定です。'),
    seg(15, 24, 'ほかに三社に依頼していて、二社は返事待ち、一社は今年は見送りとのことでした。'),
    seg(24, 33, '返事待ちの二社には、来週の月曜日にもう一度連絡します。'),
    seg(33, 41, 'お礼のメールの文面は、送る前に役員会で確認させてください。'),
    seg(41, 50, '分かりました。下書きができたら共有します。'),
    seg(50, 59, '次に当日の人員です。受付に四人、本部に二人、巡回に四人の案です。'),
    seg(59, 68, '巡回は午前と午後で入れ替えて、昼の時間帯だけ、えー、五人にします。', weakWord(64, 65, '五人')),
    seg(68, 76, '救護の担当は、まだ決まっていません。', UNSURE),
    seg(76, 85, '救護は次回の役員会までに候補を出すことにしましょう。'),
    seg(85, 92, 'では今日はここまでにします。'),
  ],
  draft: {
    summary: '協賛は協賛企業サンプルA から内諾を得た。返事待ちの二社には来週の月曜日にもう一度連絡する。当日の人員は、受付四人・本部二人・巡回四人の案で進める。',
    topics: [
      { title: '協賛の進み具合', points: ['協賛企業サンプルA から内諾（正式な申込書は今月中）', '三社に依頼中：二社は返事待ち、一社は今年は見送り'], evidence: ev(6, '協賛企業サンプルA から内諾をいただきました') },
      { title: '当日の人員配置', points: ['受付四人・本部二人・巡回四人の案', '巡回は午前と午後で入れ替える'], evidence: ev(50, '受付に四人、本部に二人、巡回に四人の案です') },
    ],
    decisions: [
      { text: '当日の人員は、受付四人・本部二人・巡回四人の案で進める。', evidence: ev(50, '受付に四人、本部に二人、巡回に四人') },
      { text: '協賛企業へのお礼のメールは、送る前に役員会で文面を確認する。', evidence: ev(33, '送る前に役員会で確認させてください') },
    ],
    todos: [
      { text: '返事待ちの二社にもう一度連絡する', assignee: '', due: '来週の月曜日', department: '渉外課', evidence: ev(24, '来週の月曜日にもう一度連絡します') },
      { text: '救護の担当の候補を出す', assignee: '', due: '次回の役員会', department: '', evidence: ev(76, '次回の役員会までに候補を出す') },
    ],
    carryOver: [{ text: '救護の担当', evidence: ev(68, '救護の担当は、まだ決まっていません') }],
    unclear: [{ text: '昼の時間帯の巡回の人数（五人？）', at: 63 }],
  },
  guesses: { 7: '巡回は午前と午後で入れ替えて、昼の時間帯だけ五人にします。' },
  revision: {
    draft: {
      summary: '協賛は協賛企業サンプルA から内諾を得て、正式な申込書は今月中に届く。返事待ちの二社には来週の月曜日にもう一度連絡する。当日の人員は、受付四人・本部二人・巡回四人の案で進める。',
      topics: [
        { title: '協賛の進み具合', points: ['協賛企業サンプルA から内諾（正式な申込書は今月中）', '三社に依頼中：二社は返事待ち、一社は今年は見送り'], evidence: ev(6, '協賛企業サンプルA から内諾をいただきました') },
        { title: '当日の人員配置', points: ['受付四人・本部二人・巡回四人の案', '巡回は午前と午後で入れ替える'], evidence: ev(50, '受付に四人、本部に二人、巡回に四人の案です') },
      ],
      decisions: [
        { text: '当日の人員は、受付四人・本部二人・巡回四人の案で進める。', evidence: ev(50, '受付に四人、本部に二人、巡回に四人') },
        { text: '協賛企業へのお礼のメールは、送る前に役員会で文面を確認する。', evidence: ev(33, '送る前に役員会で確認させてください') },
        { text: '協賛企業サンプルA の正式な申込書は、今月中に受け取る。', evidence: ev(6, '正式な申込書は今月中に届く予定です') },
      ],
      todos: [
        { text: '返事待ちの二社にもう一度連絡する', assignee: '', due: '来週の月曜日', department: '渉外課', evidence: ev(24, '来週の月曜日にもう一度連絡します') },
        { text: '救護の担当の候補を出す', assignee: '', due: '次回の役員会', department: '', evidence: ev(76, '次回の役員会までに候補を出す') },
      ],
      carryOver: [{ text: '救護の担当', evidence: ev(68, '救護の担当は、まだ決まっていません') }],
      unclear: [{ text: '昼の時間帯の巡回の人数（五人？）', at: 63 }],
    },
    reply: '決定事項に、協賛企業サンプルA の正式な申込書を今月中に受け取ることを足しました（デモの模擬の手直しです）。',
  },
};

/** 定例ミーティング（確定・委員全員）。 */
const REGULAR: DemoMeetingContent = {
  durationSec: 84,
  segments: [
    seg(0, 7, '定例ミーティングを始めます。各部から準備の進み具合をお願いします。'),
    seg(7, 16, '企画部です。ステージの出演団体は十二団体で確定しました。タイムテーブルは来週出します。'),
    seg(16, 25, '広報部です。ポスターの初稿ができたので、今週中に回覧します。'),
    seg(25, 34, '出展団体の募集は、締め切りを一週間延ばしてほしいという声があります。'),
    seg(34, 43, '申込みがまだ少ないので、締め切りは一週間延ばすことにします。'),
    seg(43, 52, '延ばした締め切りは、ホームページと公式LINE でお知らせします。'),
    seg(52, 61, '会計からです。立替の精算は、領収書を月末までに出してください。'),
    seg(61, 70, '領収書をなくした場合はどうすればいいですか。'),
    seg(70, 78, 'その場合は会計に相談してください。次回までに手順をまとめます。'),
    seg(78, 84, 'では次回は来週の同じ時間です。'),
  ],
  draft: {
    summary: 'ステージの出演団体は十二団体で確定した。出展団体の募集の締め切りを一週間延ばし、ホームページと公式LINE で知らせる。立替の精算の領収書は月末までに出す。',
    topics: [
      { title: '各部の進み具合', points: ['企画部：ステージの出演団体は十二団体で確定、タイムテーブルは来週', '広報部：ポスターの初稿を今週中に回覧'], evidence: ev(7, '出演団体は十二団体で確定しました') },
      { title: '出展団体の募集', points: ['締め切りを一週間延ばす', 'ホームページと公式LINE で知らせる'], evidence: ev(34, '締め切りは一週間延ばすことにします') },
      { title: '立替の精算', points: ['領収書は月末までに出す', 'なくした場合は会計に相談する'], evidence: ev(52, '領収書を月末までに出してください') },
    ],
    decisions: [
      { text: '出展団体の募集の締め切りを一週間延ばす。', evidence: ev(34, '締め切りは一週間延ばすことにします') },
      { text: '立替の精算の領収書は、月末までに出す。', evidence: ev(52, '領収書を月末までに出してください') },
    ],
    todos: [
      { text: 'ステージのタイムテーブルを出す', assignee: '', due: '来週', department: '企画部', evidence: ev(7, 'タイムテーブルは来週出します') },
      { text: '延ばした締め切りをホームページと公式LINE で知らせる', assignee: '', due: '', department: '広報部', evidence: ev(43, 'ホームページと公式LINE でお知らせします') },
      { text: '領収書をなくしたときの手順をまとめる', assignee: '', due: '次回', department: '会計', evidence: ev(70, '次回までに手順をまとめます') },
    ],
    carryOver: [],
    unclear: [],
  },
};

/** 渉外課の打ち合わせ（確定のあと訂正・委員全員）。 */
const RELATIONS: DemoMeetingContent = {
  durationSec: 78,
  segments: [
    seg(0, 7, '渉外課の打ち合わせです。協賛のお願いに回る企業の分担を決めます。'),
    seg(7, 16, '去年協賛していただいた企業は十社で、今年も同じ担当者が伺います。'),
    seg(16, 25, '新しくお願いする企業は五社で、二人ずつに分かれて回ります。'),
    seg(25, 34, '依頼書の日付と金額の欄は、渉外課長が最後に確認します。'),
    seg(34, 43, '協賛の特典は、パンフレットへの広告と、会場の看板への社名の掲載です。'),
    seg(43, 52, '看板の大きさは、協賛の金額で三つに分けることにします。'),
    seg(52, 61, '訪問の結果は、その日のうちに共有のシートに書いてください。'),
    seg(61, 70, '今月の末までに、全部の企業に一度は伺いましょう。'),
    seg(70, 78, '以上で終わります。'),
  ],
  draft: {
    summary: '協賛のお願いに回る企業の分担を決めた。去年の協賛企業十社は同じ担当者が、新しい五社は二人ずつで回る。看板の大きさは協賛の金額で三つに分ける。',
    topics: [
      { title: '訪問の分担', points: ['去年の協賛企業十社は同じ担当者', '新しい五社は二人ずつで回る'], evidence: ev(7, '今年も同じ担当者が伺います') },
      { title: '協賛の特典', points: ['パンフレットへの広告', '会場の看板への社名の掲載（大きさは金額で三段階）'], evidence: ev(34, 'パンフレットへの広告と、会場の看板への社名の掲載') },
    ],
    decisions: [
      { text: '会場の看板の大きさは、協賛の金額で三つに分ける。', evidence: ev(43, '協賛の金額で三つに分けることにします') },
      { text: '今月の末までに、全部の企業に一度は訪問する。', evidence: ev(61, '全部の企業に一度は伺いましょう') },
    ],
    todos: [
      { text: '依頼書の日付と金額の欄を確認する', assignee: '', due: '', department: '渉外課', evidence: ev(25, '渉外課長が最後に確認します') },
      { text: '訪問の結果を共有のシートに書く', assignee: '', due: '訪問の当日', department: '渉外課', evidence: ev(52, 'その日のうちに共有のシートに書いてください') },
    ],
    carryOver: [],
    unclear: [],
  },
};

/** 広報部の打ち合わせ（確定・委員全員）。 */
const PUBLICITY: DemoMeetingContent = {
  durationSec: 72,
  segments: [
    seg(0, 7, '広報部の打ち合わせを始めます。ポスターと SNS の予定です。'),
    seg(7, 16, 'ポスターは三案から、青を基調にした二案目にします。'),
    seg(16, 25, '印刷は印刷会社サンプルに頼んで、三百部にします。'),
    seg(25, 34, 'SNS は、毎週火曜日と金曜日に準備の様子を載せます。'),
    seg(34, 43, '写真に写る人には、載せる前に必ず確認を取ってください。'),
    seg(43, 52, '投稿の文面は、二人で読んでから載せることにします。'),
    seg(52, 62, '来月の頭に、ポスターを学内の掲示板に貼ります。'),
    seg(62, 72, 'では、ポスターの入稿を急ぎましょう。終わります。'),
  ],
  draft: {
    summary: 'ポスターは青を基調にした二案目に決め、三百部を印刷する。SNS は毎週火曜日と金曜日に準備の様子を載せる。',
    topics: [
      { title: 'ポスター', points: ['青を基調にした二案目', '印刷会社サンプルに三百部', '来月の頭に学内の掲示板に貼る'], evidence: ev(7, '青を基調にした二案目にします') },
      { title: 'SNS', points: ['毎週火曜日と金曜日に投稿する', '写真に写る人には載せる前に確認を取る', '文面は二人で読んでから載せる'], evidence: ev(25, '毎週火曜日と金曜日に準備の様子を載せます') },
    ],
    decisions: [
      { text: 'ポスターは青を基調にした二案目にする。', evidence: ev(7, '青を基調にした二案目にします') },
      { text: 'SNS の投稿は、二人で文面を読んでから載せる。', evidence: ev(43, '二人で読んでから載せることにします') },
    ],
    todos: [{ text: 'ポスターを印刷会社サンプルに入稿する（三百部）', assignee: '', due: '', department: '広報部', evidence: ev(16, '印刷会社サンプルに頼んで、三百部にします') }],
    carryOver: [],
    unclear: [],
  },
};

/** 最初から入っている会議の ID（公開デモの巡回の起点 scripts/pages-demo/record.mjs も同じ値を使う）。 */
export const DEMO_MINUTES_IDS = {
  assembly: 'mt_d0d0000000000001',
  publicity: 'mt_d0d0000000000002',
  relations: 'mt_d0d0000000000003',
  regular: 'mt_d0d0000000000004',
  board: 'mt_d0d0000000000005',
  failed: 'mt_d0d0000000000006',
} as const;

const CONTENT: Record<string, DemoMeetingContent> = {
  [DEMO_MINUTES_IDS.board]: BOARD,
  [DEMO_MINUTES_IDS.regular]: REGULAR,
  [DEMO_MINUTES_IDS.relations]: RELATIONS,
  [DEMO_MINUTES_IDS.publicity]: PUBLICITY,
};
const contentOf = (meetingId: string): DemoMeetingContent => CONTENT[meetingId] ?? GENERIC;

/** 失敗した会議の理由（「やり直す」で、決まった形の文字起こしから続く）。 */
const DEMO_FAILURE = 'デモの模擬の失敗です。録音の形式を読み取れなかった、という想定です。「やり直す」を押すと、定型文の文字起こしで続きます。';
/** 2 回目からの差し戻しと、取り込んだ録音の差し戻しへの手直しの印。 */
const REWORK_MARK = '（デモの模擬の手直し）';

const short = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** 差し戻しへの手直し: 種の最初の差し戻しは用意した手直し、それ以外は要約の頭に印を付けるだけ（本文は書き直さない）。 */
function reworked(row: MeetingRow, content: DemoMeetingContent, comment: string): { draft: RawDraft; reply: string } {
  if (content.revision && row.draftRound === 0) return content.revision;
  const base = row.draft ?? content.draft;
  return {
    draft: { ...base, summary: base.summary.startsWith(REWORK_MARK) ? base.summary : `${REWORK_MARK}${base.summary}` },
    reply: `デモの模擬の手直しです（AI には接続していません）。コメント「${short(comment.replace(/\s+/g, ' ').trim(), 60)}」は受け取りましたが、本文は書き直さず、要約の頭に印を付けただけです。`,
  };
}

/**
 * 模擬の処理役が 1 つの段を終える: 文字起こし、最初の下書き、差し戻しへの手直し。結果は本番の処理役の答えと同じ関数を
 * 通してから保存する（minutes/routes.ts の結果の道と同じ）。思わぬ失敗は、その会議の失敗にする（処理中のまま残さない）。
 */
function finishMeetingStage(store: MinutesStore, job: ClaimedJob, at: string): void {
  const { row, leaseToken, stage } = job;
  const content = contentOf(row.id);
  try {
    if (stage === 'transcribe') {
      const segments = content.segments.map((s) => fixedSegment(s));
      store.completeTranscript(row.id, leaseToken, { segments, durationSec: content.durationSec, model: DEMO_MODEL }, at);
      return;
    }
    const transcript = row.transcript;
    if (!transcript) throw new Error('no transcript');
    const pending = store.pendingReview(row.id);
    if (!pending) {
      const draft = checkedDraft(transcript, content.draft);
      store.completeDraft(row.id, leaseToken, draft, draftToMarkdown(row.title, row.heldOn, draft), at, suggestTargets(transcript.segments, unclearTimes(draft)));
      return;
    }
    const rework = reworked(row, content, pending.comment);
    const draft = checkedDraft(transcript, rework.draft);
    const body = carryOverAttendees(row.body, draftToMarkdown(row.title, row.heldOn, draft));
    store.completeRevision(row.id, leaseToken, pending.id, draft, body, rework.reply.slice(0, MINUTES_LIMITS.reply), at);
  } catch {
    store.fail(row.id, leaseToken, stage, 'デモの模擬の処理に失敗しました。「やり直す」を押してください。', at);
  }
}

/** 模擬の処理役が AI の案の 1 区切りを終える（用意した案が無い発言は、聞こえたとおりで直す所なし）。 */
function finishSuggestions(store: MinutesStore, part: ClaimedSuggestion, at: string): void {
  const guesses = contentOf(part.row.id).guesses ?? {};
  const segments = part.row.transcript?.segments ?? [];
  const items = part.targets.flatMap((index) => {
    const heard = segments[index]?.text;
    if (heard === undefined) return [];
    return [{ index, heard, text: fixTranscriptText(guesses[index] ?? heard).slice(0, MINUTES_LIMITS.segmentText) }];
  });
  store.completeSuggestions(part.row.id, part.leaseToken, items, at);
}

/**
 * 模擬の処理役の 1 歩: いちばん古い待ちの会議の 1 段と、待っている AI の案の 1 区切り。受け取った段は同じ歩のうちに
 * 終えるので、処理中のまま止まることはない。何かしたら true。
 */
function step(store: MinutesStore, at: string): boolean {
  const nowMs = Date.parse(at);
  const job = store.claim(['transcribe', 'summarize'], nowMs, at);
  if (job) finishMeetingStage(store, job, at);
  const part = store.claimSuggestion(nowMs, at);
  if (part) finishSuggestions(store, part, at);
  return !!job || !!part;
}

/** 前の起動が処理の途中で止まっていたら、その段を待ちに戻す（本番なら処理役の持ち時間が切れて戻る）。 */
function releaseHeld(store: MinutesStore): void {
  store.db.exec(
    "UPDATE meetings SET stage = CASE stage WHEN 'transcribe_run' THEN 'transcribe_wait' ELSE 'summarize_wait' END, lease_token = NULL, lease_until = NULL WHERE stage IN ('transcribe_run', 'summarize_run')",
  );
  store.db.exec("UPDATE meeting_suggestions SET status = 'wait', lease_token = NULL, lease_until = NULL, part_end = NULL WHERE status = 'run'");
}

/** 無音の WAV（8 kHz・8 ビット・モノラル）。最初から入っている会議の録音にする。 */
function silentWav(seconds: number): Buffer {
  const rate = 8000;
  const samples = Math.round(seconds * rate);
  const wav = Buffer.alloc(44 + samples, 0x80);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + samples, 4);
  wav.write('WAVEfmt ', 8, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate, 28);
  wav.writeUInt16LE(1, 32);
  wav.writeUInt16LE(8, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(samples, 40);
  return wav;
}

interface SeedMeeting {
  id: string;
  title: string;
  daysAgo: number;
  recorder: string;
  visibility: MinutesVisibility;
  viewers: string[];
  /** 録音を置かない（確定から日数が過ぎて消えたもの）。 */
  audioGone?: boolean;
}

/**
 * 最初から入っている会議（2026-12-16）。本番と同じ手順（録音 → 文字起こし → 下書き → 修正・確定）を、起動時刻からの
 * 相対の時刻で踏む。録音を残す日数（90 日）で見ると、確定から 8・27・60 日の録音は残り、118 日の録音は消えている。
 * 種を入れ終えたら印を付け、消された種を次の起動で入れ直さない。
 */
function seed(store: MinutesStore, now: string): void {
  if (store.db.prepare('SELECT value FROM meta WHERE key = ?').get(SEEDED_KEY)) return;
  const base = Date.parse(now);
  const t = (daysAgo: number, minutes = 0) => new Date(base - daysAgo * DAY_MS + minutes * MINUTE_MS).toISOString();
  const dayOf = (daysAgo: number) => new Date(base - daysAgo * DAY_MS + JST_OFFSET_MS).toISOString().slice(0, 10);

  /** 会議を作る（まだ無ければ）。作ったら true。 */
  const record = (m: SeedMeeting): boolean => {
    if (store.get(m.id)) return false;
    const wav = silentWav(contentOf(m.id).durationSec);
    if (!m.audioGone) writeFileSync(store.audioPath({ id: m.id, audioExt: 'wav' }), wav, { mode: 0o600 });
    const sha = createHash('sha256').update(wav).digest('hex');
    store.create(m.id, { title: m.title, heldOn: dayOf(m.daysAgo), visibility: m.visibility, viewers: m.viewers, audioExt: 'wav', audioBytes: wav.length, audioSha256: sha }, m.recorder, t(m.daysAgo));
    return true;
  };
  /** 模擬の処理役で、下書き（と AI の案）まで進める。 */
  const drive = (id: string, at: string) => {
    for (let i = 0; i < 6; i++) {
      const row = store.get(id);
      const guessing = ['wait', 'run'].includes(store.suggestion(id)?.status ?? '');
      if (!row || (['draft', 'confirmed', 'failed'].includes(row.stage) && !guessing)) return;
      if (!step(store, at)) return;
    }
  };
  const edit = (id: string, actor: string, at: string, change: (body: string) => string) => {
    const row = store.get(id);
    if (row) store.updateBody(id, row.version, change(row.body), actor, at);
  };
  const confirm = (id: string, actor: string, at: string, note = '') => {
    const row = store.get(id);
    if (row) store.confirm(id, row.version, note, actor, at);
  };
  const attendees = (names: string) => (body: string) => body.replace('- 出席者: （記入してください）', `- 出席者: ${names}`);
  const ids = DEMO_MINUTES_IDS;

  // 全体会議（120 日前）: 確定から 90 日を過ぎて、録音は消えている。
  if (record({ id: ids.assembly, title: '全体会議', daysAgo: 120, recorder: FULL_USER_ID, visibility: 'members', viewers: [], audioGone: true })) {
    drive(ids.assembly, t(120, 10));
    edit(ids.assembly, FULL_USER_ID, t(119), attendees('全権限デモ、編集担当A、閲覧担当B、編集担当C、委員D'));
    confirm(ids.assembly, FULL_USER_ID, t(118));
    store.markAudioDeleted(ids.assembly, t(118 - 90));
  }
  // 広報部の打ち合わせ（61 日前）: 確定。
  if (record({ id: ids.publicity, title: '広報部 打ち合わせ', daysAgo: 61, recorder: 'u-editor-c', visibility: 'members', viewers: [] })) {
    drive(ids.publicity, t(61, 10));
    edit(ids.publicity, 'u-editor-c', t(60.5), attendees('編集担当C、閲覧担当B'));
    confirm(ids.publicity, 'u-editor-c', t(60));
  }
  // 渉外課の打ち合わせ（30 日前）: 確定のあと、訂正して第 2 版。
  if (record({ id: ids.relations, title: '渉外課 打ち合わせ', daysAgo: 30, recorder: FULL_USER_ID, visibility: 'members', viewers: [] })) {
    drive(ids.relations, t(30, 10));
    edit(ids.relations, FULL_USER_ID, t(29), attendees('全権限デモ、編集担当A'));
    confirm(ids.relations, FULL_USER_ID, t(27));
    const row = store.get(ids.relations);
    if (row) store.reopen(ids.relations, row.version, FULL_USER_ID, t(25));
    edit(ids.relations, FULL_USER_ID, t(25, 5), (body) =>
      body.replace('- 会場の看板の大きさは、協賛の金額で三つに分ける。', '- 会場の看板の大きさは、協賛の金額で三つに分ける。金額の目安は渉外課で別に決める。'),
    );
    confirm(ids.relations, FULL_USER_ID, t(25, 10), '看板の大きさの決定に、金額の目安は渉外課で別に決めることを書き足した。');
  }
  // 定例ミーティング（9 日前）: 確定（決定事項を台帳に登録できる）。
  if (record({ id: ids.regular, title: '定例ミーティング', daysAgo: 9, recorder: 'u-editor-a', visibility: 'members', viewers: [] })) {
    drive(ids.regular, t(9, 10));
    edit(ids.regular, 'u-editor-a', t(8.5), attendees('全権限デモ、編集担当A、閲覧担当B、編集担当C、委員D'));
    confirm(ids.regular, 'u-editor-a', t(8));
  }
  // 役員会（2 日前）: 下書き。AI の案と、差し戻し 1 回（手直し済み）。選んだ人だけが読める。
  if (record({ id: ids.board, title: '役員会', daysAgo: 2, recorder: FULL_USER_ID, visibility: 'selected', viewers: ['u-editor-a', 'u-editor-c'] })) {
    drive(ids.board, t(2, 10));
    const row = store.get(ids.board);
    if (row) store.sendBack(ids.board, row.version, '決定事項に、協賛の申込書を受け取る時期も入れてください。', MINUTES_LIMITS.reviews, 'u-editor-a', t(1));
    drive(ids.board, t(1, 3));
    const checked = store.get(ids.board)?.transcript?.segments[8];
    if (checked) store.checkSegment(ids.board, 8, checked.text, checked.text, FULL_USER_ID, t(0.5));
  }
  // 企画部の打ち合わせ（1 日前）: 文字起こしで失敗（「やり直す」で続く）。選んだ人だけが読める。
  if (record({ id: ids.failed, title: '企画部 打ち合わせ', daysAgo: 1, recorder: 'u-editor-c', visibility: 'selected', viewers: ['u-viewer-b'] })) {
    const job = store.claim(['transcribe'], Date.parse(t(1, 5)), t(1, 5));
    if (job?.row.id === ids.failed) store.fail(ids.failed, job.leaseToken, 'transcribe', DEMO_FAILURE, t(1, 5));
    else if (job) finishMeetingStage(store, job, t(1, 5));
  }
  store.db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)').run(SEEDED_KEY, now);
}

/** デモの議事録の部品。 */
export interface DemoMinutes {
  store: MinutesStore;
  /** 本番の minutes.json にあたる値。処理役の鍵はこのプロセスの中だけの乱数で、どこにも使わない（処理役の道を登録しない）。 */
  config: MinutesConfig;
  /** 模擬の処理役の 1 歩（画面が一覧か会議を読むたびに呼ばれる）。何かしたら true。 */
  step(at: string): boolean;
  close(): void;
}

/**
 * デモの議事録を `dir`（デモのデータのフォルダの下の demo-minutes/）で開き、種を入れる。開けないときは投げる（runtime.ts が
 * tryDemoExtra で包み、ほかの機能は動く）。
 */
export function openDemoMinutes(dir: string, now: string): DemoMinutes {
  const store = new MinutesStore(dir);
  try {
    releaseHeld(store);
    seed(store, now);
  } catch (err) {
    store.close();
    throw err;
  }
  return {
    store,
    config: { workerKey: randomBytes(32), audioRetentionDays: DEMO_MINUTES_RETENTION_DAYS, dataDir: dir },
    step: (at) => step(store, at),
    close: () => store.close(),
  };
}

/** registerDemoMinutes に渡すもの。 */
export interface DemoMinutesDeps {
  requireUser: (request: FastifyRequest) => User;
  /** 合成の現役委員（全権限デモを含む）として確かめられた人か。今の state.json で判定する。 */
  isMember: (user: User) => boolean;
  /** デモの利用者（state.json の今の値）。 */
  listUsers: () => User[];
  /** デモのペルソナのクッキーの名前（録音の送信の道が、本文を読む前に確かめる）。 */
  sessionCookie: string;
  /** 設定 › 機能の設定（録音を残す日数）。無ければ DEMO_MINUTES_RETENTION_DAYS。 */
  settings: FeatureSettings | null;
  /** 決定事項の台帳（確定した議事録から登録する）。 */
  decisions: DecisionsStore | null;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
  clock: () => string;
}

/** 議事録の道に渡すログインの代わり（委員であることは isMember で確かめる。臨時スタッフの印は付けない）。 */
const DEMO_SESSION: MailSession = { sessionKey: 'demo', confirmedAt: 0, discordUserId: 'demo' };

/**
 * デモの議事録の道: 本番と同じ registerMinutesRoutes（処理役の道なし・meta に mock の印）。合成の現役委員でない人には、
 * どれも無いのと同じ 404 で答える。一覧か会議を読む前に、模擬の処理役を 1 歩進める。
 */
export function registerDemoMinutes(app: FastifyInstance, rt: DemoMinutes, deps: DemoMinutesDeps): void {
  const findUser = (userId: string) => deps.listUsers().find((u) => u.id === userId);
  const member = (request: FastifyRequest): User => {
    const user = deps.requireUser(request);
    if (user.disabled || !deps.isMember(user)) throw notFound();
    return user;
  };
  // 道より先に足す（あとから登録される議事録の道にも効く）。読むのは GET だけで、書き込みの答えは変えない。
  app.addHook('onRequest', async (request) => {
    if (request.method !== 'GET') return;
    const route = request.routeOptions.url;
    if (route !== '/api/minutes' && route !== '/api/minutes/:meetingId') return;
    try {
      rt.step(deps.clock());
    } catch (err) {
      console.error(`デモの議事録の模擬の処理役が止まりました（${err instanceof Error ? err.name : 'Error'}）。`);
    }
  });
  registerMinutesRoutes(app, rt.config, rt.store, {
    requireUser: member,
    session: () => DEMO_SESSION,
    people: { lookup: findUser, list: () => deps.listUsers() },
    discordUserIdOf: (userId) => {
      const user = findUser(userId);
      return user && !user.disabled && deps.isMember(user) ? `demo-${userId}` : null;
    },
    clock: deps.clock,
    parse: deps.parse,
    decisions: deps.decisions,
    retentionDays: () => deps.settings?.effective().minutes?.audioRetentionDays ?? DEMO_MINUTES_RETENTION_DAYS,
    sessionCookie: deps.sessionCookie,
    workerRoutes: false,
    mock: true,
  });
}
