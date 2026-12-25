import { STATUS_LABELS, type HandlingStatus } from '../../shared/api.js';
import { demoInvoicePdf } from '../books/filebox/demo.js';
import { SYNTHETIC_NOTICE } from '../connector/fixtures.js';
import type { RawAddress, RawInboundMessage } from '../connector/types.js';
import { SYSTEM_ACTOR } from '../domain/seed.js';
import { approvedSharedMailTarget } from '../domain/shared-mail-policy.js';
import { applyFetchedItems, receiptIdFor } from '../domain/sync.js';
import { nextId, type AppState } from '../domain/types.js';
import { FULL_USER_ID, type DemoExtrasContext } from './context.js';

// デモの追加層: 合成の共有受信箱 3 つ（サポート・営業・請求）に足すメール 23 通と、その対応状況 11 件。
// 取り込みは既存のモックと同じコネクター ID（mock-inbound）と配送の印（Delivered-To が受信箱のアドレス）で、
// applyFetchedItems を直接呼ぶ。fetchAll・applyBatches は通さない。モックのカーソルは MOCK_FEED の中の位置なので、
// 追加分で進めると「新着を模擬配信」のあとの差分同期がバッチ 2 を取りこぼすため。追加分はモックのフィードに
// 無いので、モック同期（差分・全件）をしても二重にならず、受信は同期で消えない（同期は受信を消さない）。
// 冪等: 受信 ID（コネクター・受信箱・providerMessageId から決まる）で判定する。providerMessageId と Message-ID は
// 固定の文字列で、日付だけを ctx.now からの相対にする。対応状況は、この呼び出しで新しく取り込めた受信にだけ付ける。

/** 既存のモックの取り込みと同じコネクター ID（MockInboundConnector.id、seed の取得対象と同じ）。 */
const MOCK_CONNECTOR_ID = 'mock-inbound';
const PROVIDER_PREFIX = 'demo-extra-';

/** 合成の共有受信箱 3 つ。 */
export type MailExtraBox = 'support' | 'sales' | 'billing';
type Box = MailExtraBox;

const SOURCE_KEY: Record<Box, string> = { support: 'mock-src-support', sales: 'mock-src-sales', billing: 'mock-src-billing' };
const BOX_ADDRESS: Record<Box, RawAddress> = {
  support: { name: 'サポート窓口', address: 'support@shared-mail.example' },
  sales: { name: '営業窓口', address: 'sales@shared-mail.example' },
  billing: { name: '請求窓口', address: 'billing@shared-mail.example' },
};

// 送り手はすべて架空の役割名。アドレスは予約ドメイン（.example）だけ。
const VISITOR = (n: number): RawAddress => ({ name: `来場予定者サンプル${n}`, address: `visitor${n}@visitor.example` });
const VOLUNTEER: RawAddress = { name: 'ボランティア希望者サンプル', address: 'volunteer1@volunteer.example' };
const SPONSOR_A: RawAddress = { name: '協賛企業サンプルA 広報担当', address: 'pr@sponsor-a.example' };
const SPONSOR_B: RawAddress = { name: '協賛企業サンプルB', address: 'ad@sponsor-b.example' };
const EXHIBITOR = (n: number): RawAddress => ({ name: `出展団体サンプル${n}`, address: `booth${n}@exhibitor.example` });
const PERFORMER: RawAddress = { name: 'ステージ出演団体サンプル', address: 'stage@performer.example' };
const RENTAL: RawAddress = { name: '備品レンタル業者サンプル', address: 'billing@rental-vendor.example' };
const SOUND: RawAddress = { name: '音響機材業者サンプル', address: 'sales@sound-vendor.example' };
const PRINT: RawAddress = { name: '印刷会社サンプル', address: 'invoice@print-vendor.example' };

interface ExtraMail {
  /** providerMessageId は `demo-extra-<箱>-<id>`。 */
  id: string;
  /** 配送先の受信箱。2 つあれば同じメールを両方に配送する（1 通のメール・2 件の受信）。 */
  boxes: Box[];
  /** 受信日時は now からこの日数だけ前（2 つ目の受信箱は 1 分あと）。 */
  daysAgo: number;
  messageId: string;
  subject: string;
  from: RawAddress;
  cc?: RawAddress[];
  /** 返信のつながり。references の先頭はスレッドの最初のメール。 */
  replyTo?: { inReplyTo: string; references: string[] };
  body: string;
  attachments?: { filename: string; contentType: string; content: string }[];
}

const mid = (local: string, domain: string) => `<${local}@${domain}>`;
const M = {
  parking: mid('demo-parking-001', 'visitor.example'),
  lostUmbrella: mid('demo-lost-001', 'visitor.example'),
  sponsorA: mid('demo-sponsor-a-001', 'sponsor-a.example'),
  sponsorA2: mid('demo-sponsor-a-002', 'sponsor-a.example'),
  booth1: mid('demo-booth1-001', 'exhibitor.example'),
  rental: mid('demo-rental-001', 'rental-vendor.example'),
};

const EXTRA_MAILS: ExtraMail[] = [
  // ---- サポート窓口: 来場者・参加希望者からの問い合わせ
  {
    id: '0001', boxes: ['support'], daysAgo: 19.2, messageId: M.parking, subject: '駐車場はありますか', from: VISITOR(1),
    body: '学園祭実行委員会 ご担当者様\n\n今年の学園祭に家族で伺う予定です。来場者用の駐車場はありますか。ない場合は、近くの駐車場の探し方を教えていただけると助かります。\n\n来場予定者サンプル1',
  },
  {
    id: '0002', boxes: ['support'], daysAgo: 19.0, messageId: mid('demo-parking-002', 'visitor.example'), subject: 'Re: 駐車場はありますか', from: VISITOR(1),
    replyTo: { inReplyTo: M.parking, references: [M.parking] },
    body: '追記です。小さな子ども連れなので、ベビーカーのまま入れる入口があれば知りたいです。よろしくお願いします。\n\n来場予定者サンプル1',
  },
  {
    id: '0003', boxes: ['support'], daysAgo: 15.4, messageId: mid('demo-access-001', 'visitor.example'), subject: '車いすでの来場について', from: VISITOR(2),
    body: '実行委員会 ご担当者様\n\n車いすを使っている家族と一緒に来場したいと考えています。段差のない経路と、車いすで使えるお手洗いの場所を教えてください。当日、介助をお願いできる窓口があるかも知りたいです。\n\n来場予定者サンプル2',
  },
  {
    id: '0004', boxes: ['support'], daysAgo: 9.3, messageId: M.lostUmbrella, subject: '落とし物の問い合わせ（青い折りたたみ傘）', from: VISITOR(3),
    body: 'ご担当者様\n\n先週の公開リハーサルを見学した際に、会場に青い折りたたみ傘を置き忘れてしまいました。届いていないでしょうか。\n\n来場予定者サンプル3',
  },
  {
    id: '0005', boxes: ['support'], daysAgo: 9.1, messageId: mid('demo-lost-002', 'visitor.example'), subject: 'Re: 落とし物の問い合わせ（青い折りたたみ傘）', from: VISITOR(3),
    replyTo: { inReplyTo: M.lostUmbrella, references: [M.lostUmbrella] },
    body: '傘の特徴をまとめたメモを添付します。お手数をおかけしますが、ご確認をお願いします。\n\n来場予定者サンプル3',
    attachments: [{ filename: 'kasa-tokucho.txt', contentType: 'text/plain', content: '落とし物の特徴（合成データ）\n- 色: 青\n- 種類: 折りたたみ傘\n- 持ち手: 黒、白いタグ付き\n- 置き忘れた場所: 講堂の後方の座席付近\n' }],
  },
  {
    id: '0006', boxes: ['support'], daysAgo: 4.2, messageId: mid('demo-pamphlet-001', 'visitor.example'), subject: '当日のパンフレットの配布場所', from: VISITOR(4),
    body: 'ご担当者様\n\n当日のパンフレットはどこで受け取れますか。事前にウェブで見られる版があれば、その場所も教えてください。\n\n来場予定者サンプル4',
  },
  {
    id: '0007', boxes: ['support'], daysAgo: 1.6, messageId: mid('demo-volunteer-001', 'volunteer.example'), subject: 'ボランティアに参加したいです', from: VOLUNTEER,
    body: '学園祭実行委員会 ご担当者様\n\n当日の運営ボランティアに参加したいと考えています。申し込み方法と、参加できる時間帯を教えてください。高校生でも参加できますか。\n\nボランティア希望者サンプル',
  },
  {
    id: '0008', boxes: ['support'], daysAgo: 0.25, messageId: mid('demo-rain-001', 'visitor.example'), subject: '雨天時の開催について', from: VISITOR(5),
    body: 'ご担当者様\n\n週末の天気予報が雨のようですが、屋外の企画は予定どおり行われますか。中止や変更がある場合、どこで案内されるかも教えてください。\n\n来場予定者サンプル5',
  },
  // ---- 営業窓口: 協賛・出展・出演の相談
  {
    id: '0001', boxes: ['sales'], daysAgo: 20.1, messageId: M.sponsorA, subject: '協賛についてのご相談', from: SPONSOR_A,
    body: '営業窓口 ご担当者様\n\n協賛企業サンプルAの広報担当です。今年の学園祭への協賛を検討しています。協賛プランの内容と金額、申込の締切を教えていただけますでしょうか。\n\n協賛企業サンプルA 広報担当',
  },
  {
    id: '0002', boxes: ['sales'], daysAgo: 16.3, messageId: M.sponsorA2, subject: 'Re: 協賛についてのご相談', from: SPONSOR_A,
    replyTo: { inReplyTo: M.sponsorA, references: [M.sponsorA] },
    body: '先日は協賛プランの資料をお送りいただき、ありがとうございました。社内では B プラン（パンフレット広告と会場掲示）を中心に検討しています。ロゴの掲載サイズについて、追ってご相談させてください。\n\n協賛企業サンプルA 広報担当',
  },
  {
    id: '0003', boxes: ['sales'], daysAgo: 12.2, messageId: mid('demo-sponsor-a-003', 'sponsor-a.example'), subject: 'Re: 協賛についてのご相談', from: SPONSOR_A,
    replyTo: { inReplyTo: M.sponsorA2, references: [M.sponsorA, M.sponsorA2] },
    body: '社内の決裁が下りましたので、B プランで申し込みます。申込内容を添付しますので、ご確認ください。請求書については請求窓口にご相談すればよろしいでしょうか。\n\n協賛企業サンプルA 広報担当',
    attachments: [{
      filename: 'kyosan-moushikomi.csv', contentType: 'text/csv',
      content: '項目,内容\n企業名,協賛企業サンプルA\nプラン,B（パンフレット広告と会場掲示）\n掲載名,協賛企業サンプルA\n連絡先,pr@sponsor-a.example\n備考,合成データ\n',
    }],
  },
  {
    id: '0004', boxes: ['sales'], daysAgo: 14.1, messageId: M.booth1, subject: '模擬店の出展申込', from: EXHIBITOR(1),
    body: '営業窓口 ご担当者様\n\n模擬店の出展を申し込みます。申込書の内容を添付しました。焼きそばの販売を予定しています。\n\n出展団体サンプル1',
    attachments: [{
      filename: 'shutten-moushikomi.csv', contentType: 'text/csv',
      content: '項目,内容\n団体名,出展団体サンプル1\n区分,模擬店（飲食）\n販売品目,焼きそば\n希望区画,屋外 A 列\n参加人数,8\n火気使用,（未記入）\n備考,合成データ\n',
    }],
  },
  {
    id: '0005', boxes: ['sales'], daysAgo: 13.0, messageId: mid('demo-booth1-002', 'exhibitor.example'), subject: 'Re: 模擬店の出展申込', from: EXHIBITOR(1),
    replyTo: { inReplyTo: M.booth1, references: [M.booth1] },
    body: '申込書の火気使用の欄が空欄のままでした。鉄板を使うため、火気使用は「あり」です。消火器は団体で用意します。\n\n出展団体サンプル1',
  },
  {
    id: '0006', boxes: ['sales'], daysAgo: 10.4, messageId: mid('demo-booth2-001', 'exhibitor.example'), subject: '出展区画の変更希望', from: EXHIBITOR(2),
    body: '営業窓口 ご担当者様\n\n展示企画で出展予定の出展団体サンプル2です。電源が必要になったため、屋内の区画に変更できないでしょうか。難しければ、延長コードの貸し出しがあるかも教えてください。\n\n出展団体サンプル2',
  },
  {
    id: '0007', boxes: ['sales'], daysAgo: 6.2, messageId: mid('demo-stage-001', 'performer.example'), subject: 'ステージ企画への出演について', from: PERFORMER,
    body: '営業窓口 ご担当者様\n\nステージ企画の出演募集を拝見しました。軽音楽の団体で、持ち時間 20 分での出演を希望します。リハーサルの日程と、機材の持ち込みの条件を教えてください。\n\nステージ出演団体サンプル',
  },
  // 営業と請求の両方に届く 1 通（1 通のメール・2 件の受信）
  {
    id: '0008', boxes: ['sales', 'billing'], daysAgo: 3.1, messageId: mid('demo-ad-b-001', 'sponsor-b.example'), subject: 'パンフレット広告の掲載と請求書の宛名について', from: SPONSOR_B,
    body: '営業窓口・請求窓口 ご担当者様\n\nパンフレットへの広告掲載を申し込みたいと考えています。掲載料の請求書は、本社の経理担当宛てでお願いできますでしょうか。入稿の締切もあわせて教えてください。\n\n協賛企業サンプルB',
  },
  // ---- 請求窓口: 備品・機材・印刷の請求、協賛金・出展料
  {
    id: '0001', boxes: ['billing'], daysAgo: 17.2, messageId: M.rental, subject: 'テント・長机のレンタル料のご請求', from: RENTAL,
    body: '請求窓口 ご担当者様\n\nいつもお世話になっております。学園祭でご利用予定のテント・長机のレンタル料について、請求書の明細をお送りします。内容をご確認ください。\n\n備品レンタル業者サンプル',
    attachments: [{
      filename: 'seikyu-rental.csv', contentType: 'text/csv',
      content: '品目,数量,単価,金額\nテント,6,12000,72000\n長机,40,800,32000\nパイプ椅子,120,150,18000\n合計,,,122000\n備考,合成データ（実在の取引ではありません）\n',
    }],
  },
  {
    id: '0002', boxes: ['billing'], daysAgo: 7.3, messageId: mid('demo-rental-002', 'rental-vendor.example'), subject: 'Re: テント・長机のレンタル料のご請求', from: RENTAL,
    replyTo: { inReplyTo: M.rental, references: [M.rental] },
    body: '先日お送りした請求書のお支払い期日は、学園祭の翌月末です。期日の変更が必要でしたらご連絡ください。\n\n備品レンタル業者サンプル',
  },
  {
    id: '0003', boxes: ['billing'], daysAgo: 11.1, messageId: mid('demo-sound-001', 'sound-vendor.example'), subject: '音響機材のお見積りとご請求の流れ', from: SOUND,
    body: '請求窓口 ご担当者様\n\nステージ用の音響機材一式のお見積りを添付します。正式なご発注のあと、当日の設営が終わってから請求書をお送りする流れです。\n\n音響機材業者サンプル',
    attachments: [{
      filename: 'mitsumori-onkyo.txt', contentType: 'text/plain',
      content: 'お見積り（合成データ）\n- ミキサー 1 式\n- スピーカー 4 台\n- ワイヤレスマイク 6 本\n- 設営・撤去の作業費\n合計: 186,000 円（税込）\n有効期限: 発行から 30 日\n',
    }],
  },
  {
    id: '0004', boxes: ['billing'], daysAgo: 11.6, messageId: mid('demo-sponsor-a-004', 'sponsor-a.example'), subject: '協賛金の請求書の宛名について', from: SPONSOR_A, cc: [BOX_ADDRESS.sales],
    body: '請求窓口 ご担当者様\n\n協賛（B プラン）の協賛金について、請求書の宛名は「協賛企業サンプルA 経理担当」でお願いします。郵送ではなく、メールでの送付を希望します。\n\n協賛企業サンプルA 広報担当',
  },
  {
    id: '0005', boxes: ['billing'], daysAgo: 4.9, messageId: mid('demo-print-001', 'print-vendor.example'), subject: 'パンフレット印刷代のご請求', from: PRINT,
    body: '請求窓口 ご担当者様\n\nパンフレットの印刷代の請求書明細をお送りします。増刷分も含めています。\n\n印刷会社サンプル',
    attachments: [{
      filename: 'seikyu-insatsu.csv', contentType: 'text/csv',
      content: '品目,数量,単価,金額\nパンフレット（A5・16 ページ）,3000,45,135000\n増刷分,500,45,22500\n合計,,,157500\n備考,合成データ（実在の取引ではありません）\n',
    }, {
      // 会計に渡せる添付（2026-12-26）。中身は ASCII だけの PDF なので、文字列のまま持てる
      filename: 'seikyusho-insatsu.pdf', contentType: 'application/pdf',
      content: demoInvoicePdf(['INVOICE', 'Insatsu Gaisha Sample', 'Pamphlets A5 x 3,500', 'Total 157,500 JPY']).toString('latin1'),
    }],
  },
  {
    id: '0006', boxes: ['billing'], daysAgo: 0.9, messageId: mid('demo-booth2-002', 'exhibitor.example'), subject: '出展料のお振り込みについて', from: EXHIBITOR(2),
    body: '請求窓口 ご担当者様\n\n出展料のお振り込みを本日済ませました。念のためご確認をお願いします。領収書が必要な場合の手続きも教えてください。\n\n出展団体サンプル2',
  },
];

interface ExtraTriage {
  box: Box;
  id: string;
  /** 操作した人（その受信箱の編集の付与がある人）。 */
  actorId: string;
  assigneeId?: string;
  status?: HandlingStatus;
  labels?: string[];
  note?: string;
  /** 受信からこの時間（時）のあとに操作した（now を超えない）。 */
  afterHours: number;
}

const EDITOR_A = 'u-editor-a';
const VIEWER_B = 'u-viewer-b';
const EDITOR_C = 'u-editor-c';

/** 取り込み後の対応状況。担当は、その受信箱の付与がある人だけ（A: サポート・営業、B: サポート・請求、C: 請求・営業、u-full: 3 箱）。 */
const EXTRA_TRIAGE: ExtraTriage[] = [
  { box: 'support', id: '0001', actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, status: 'done', labels: ['来場案内'], note: 'サンプルメモ: 公共交通での来場をおすすめし、ベビーカーで入れる入口を案内しました。', afterHours: 20 },
  { box: 'support', id: '0003', actorId: EDITOR_A, assigneeId: EDITOR_A, status: 'in_progress', labels: ['来場案内', '要確認'], note: 'サンプルメモ: 段差のない経路を会場係に確認中です。', afterHours: 6 },
  { box: 'support', id: '0004', actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, status: 'in_progress', labels: ['落とし物'], note: 'サンプルメモ: 本部の保管品に青い傘が 2 本あり、特徴を照合中です。', afterHours: 12 },
  { box: 'support', id: '0006', actorId: EDITOR_A, assigneeId: VIEWER_B, status: 'done', labels: ['来場案内'], afterHours: 3 },
  { box: 'sales', id: '0001', actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, status: 'in_progress', labels: ['協賛'], note: 'サンプルメモ: B プランで申込済み。請求書の宛名は請求窓口と調整します。', afterHours: 8 * 24 },
  { box: 'sales', id: '0004', actorId: EDITOR_A, assigneeId: EDITOR_A, status: 'on_hold', labels: ['出展', '書類確認'], note: 'サンプルメモ: 火気使用ありのため、消火器の配置を安全担当に確認待ちです。', afterHours: 30 },
  { box: 'sales', id: '0007', actorId: EDITOR_A, labels: ['ステージ'], afterHours: 2 },
  { box: 'billing', id: '0001', actorId: EDITOR_C, assigneeId: EDITOR_C, status: 'in_progress', labels: ['請求書', '備品'], note: 'サンプルメモ: 数量を備品係の発注記録と照合中です。', afterHours: 10 * 24 },
  { box: 'billing', id: '0003', actorId: FULL_USER_ID, assigneeId: FULL_USER_ID, status: 'on_hold', labels: ['見積'], note: 'サンプルメモ: ステージ担当の機材リストが固まるまで保留します。', afterHours: 8 },
  { box: 'billing', id: '0004', actorId: EDITOR_C, assigneeId: EDITOR_C, status: 'done', labels: ['協賛'], afterHours: 5 },
  { box: 'billing', id: '0005', actorId: EDITOR_C, assigneeId: EDITOR_C, status: 'done', labels: ['請求書'], afterHours: 20 },
];

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function msOf(now: string): number {
  const ms = Date.parse(now);
  if (!Number.isFinite(ms)) throw new Error('demo extras: ctx.now is not a valid time');
  return ms;
}

const providerIdOf = (box: Box, id: string) => `${PROVIDER_PREFIX}${box}-${id}`;
const extraReceiptId = (box: Box, id: string) => receiptIdFor(MOCK_CONNECTOR_ID, SOURCE_KEY[box], providerIdOf(box, id));

/** 追加のメールを、受信箱ごとのモックの受信形式（RawInboundMessage）で作る。日付は now からの相対。 */
export function buildMailExtraFeed(now: string): { box: Box; sourceKey: string; raw: RawInboundMessage }[] {
  const nowMs = msOf(now);
  const out: { box: Box; sourceKey: string; raw: RawInboundMessage }[] = [];
  for (const mail of EXTRA_MAILS) {
    const sentMs = nowMs - mail.daysAgo * DAY_MS - 60_000;
    const to = mail.boxes.map((b) => BOX_ADDRESS[b]);
    mail.boxes.forEach((box, i) => {
      const address = BOX_ADDRESS[box].address;
      out.push({
        box,
        sourceKey: SOURCE_KEY[box],
        raw: {
          providerMessageId: providerIdOf(box, mail.id),
          receivedAt: new Date(nowMs - mail.daysAgo * DAY_MS + i * 60_000).toISOString(),
          deliveredTo: address,
          headers: {
            messageId: mail.messageId,
            subject: mail.subject,
            from: mail.from,
            to,
            ...(mail.cc ? { cc: mail.cc } : {}),
            date: new Date(sentMs).toISOString(),
            ...(mail.replyTo ? { inReplyTo: mail.replyTo.inReplyTo, references: [...mail.replyTo.references] } : {}),
          },
          rawHeaders: { 'Delivered-To': address },
          text: `${mail.body}\n${SYNTHETIC_NOTICE}`,
          ...(mail.attachments ? { attachments: mail.attachments.map((a) => ({ ...a })) } : {}),
        },
      });
    });
  }
  return out;
}

/**
 * 合成の共有受信箱に追加のメールを取り込み、新しく取り込めた受信に対応状況（担当・状態・ラベル・メモ）を付ける。
 * u-full の利用者・現役委員の印・3 箱の編集の付与は、呼ぶ前に入れておく（担当や操作者の名前を引くため）。
 * 取得対象が承認されていない受信箱（取得対象の一覧が無い状態など）には何も足さない。2 回目からは何も変えない。
 */
export async function addMailDemoExtras(state: AppState, ctx: DemoExtrasContext): Promise<void> {
  await Promise.resolve();
  const nowMs = msOf(ctx.now);
  const feed = buildMailExtraFeed(ctx.now);
  const existing = new Set(state.receipts.map((r) => r.id));
  if (feed.every((f) => existing.has(receiptIdFor(MOCK_CONNECTOR_ID, f.sourceKey, f.raw.providerMessageId)))) return;

  let imported = 0;
  for (const box of Object.keys(SOURCE_KEY) as Box[]) {
    const mailbox = state.mailboxes.find((m) => m.sourceKey === SOURCE_KEY[box]);
    if (!mailbox || !approvedSharedMailTarget(state, mailbox, MOCK_CONNECTOR_ID)) continue;
    const items = feed.filter((f) => f.box === box).map((f) => f.raw);
    imported += applyFetchedItems(state, MOCK_CONNECTOR_ID, mailbox, items).imported;
  }
  if (imported === 0) return;

  const nameOf = (id: string) => ctx.users.find((u) => u.id === id)?.displayName ?? state.users.find((u) => u.id === id)?.displayName ?? '（不明な利用者）';
  for (const t of EXTRA_TRIAGE) {
    const receiptId = extraReceiptId(t.box, t.id);
    if (existing.has(receiptId)) continue;
    const receipt = state.receipts.find((r) => r.id === receiptId);
    if (!receipt) continue;
    const at = new Date(Math.min(Date.parse(receipt.receivedAt) + t.afterHours * HOUR_MS, nowMs - 5 * 60_000)).toISOString();
    const push = (action: 'assignee' | 'status' | 'labels' | 'note_added', from: string | null, to: string | null) =>
      receipt.history.push({ id: nextId(state, 'hist'), at, actorId: t.actorId, action, from, to });
    if (t.assigneeId) {
      receipt.triage.assigneeId = t.assigneeId;
      push('assignee', null, nameOf(t.assigneeId));
    }
    if (t.status) {
      push('status', STATUS_LABELS[receipt.triage.status], STATUS_LABELS[t.status]);
      receipt.triage.status = t.status;
    }
    if (t.labels) {
      receipt.triage.labels = [...t.labels];
      push('labels', null, t.labels.join(', '));
    }
    if (t.note) {
      receipt.notes.push({ id: nextId(state, 'note'), authorId: t.actorId, createdAt: at, body: t.note });
      push('note_added', null, null);
    }
  }
  state.audit.push({ id: nextId(state, 'audit'), at: ctx.now, actorId: SYSTEM_ACTOR, action: 'sync', detail: `デモの追加データを取り込み: ${imported} 件` });
}
