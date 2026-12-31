import { sendAtLabel } from '../../shared/mailSchedule.js';
import type { User } from '../domain/types.js';

// Telling people on Discord about an approval before sending (2026-11-11): a request arrived (to the mailbox's
// reviewers), it was approved and sent, or it was returned (to its author). Since 2026-12-31 also: approved and
// scheduled, a reviewer changed or cancelled the time, and a scheduled mail that did not go out. The Bot delivers the text as a direct
// message (contract: docs/contracts/bot-front.md, POST /assistant/notices). The text never carries an address,
// the subject, the mail's text or a reviewer's words: a person whose direct messages are closed gets it as a mention in a channel.
// A notice that cannot be delivered changes nothing: the counts on the mail screens are the record.

export type ApprovalNoticeKind = 'requested' | 'approved' | 'scheduled' | 'returned' | 'rescheduled' | 'unscheduled' | 'send_failed' | 'send_unknown' | 'batch_trouble' | 'connect_waiting' | 'connect_trouble' | 'connect_stopped' | 'events_trouble' | 'events_stopped';

export interface ApprovalNotice {
  kind: ApprovalNoticeKind;
  requestId: string;
  /** The request's version after the step: with the kind, it names this one notice (a retry is not sent twice). */
  version: number;
  /** Who took the step: the author (requested) or the reviewer (approved, returned); for a send at its time, who approved it. */
  actor: User;
  /** Whom to tell: the reviewers (requested), or the author (and, for a send that failed, who approved it). */
  targets: User[];
  mailboxName: string;
  authorName: string;
  /**
   * The mail's subject, for the push notification only (2026-12-04: the kind and the subject on the lock screen, as the
   * chair chose). The Discord text below never carries it.
   */
  subject: string;
  /** The time it is sent at, or (requested) the author's wish; null: none (2026-12-31). */
  sendAt?: string | null;
  /** The reviewer left words for the author with the approval or the return, or the author for the reviewers with the request (never the words themselves). */
  hasComment?: boolean;
  /** Scheduled mail that needed no approval. */
  direct?: boolean;
  /** One notice for a whole batch (差し込み送信, connect/batches.ts, 2026-12-31). */
  batch?: { kind: 'mail' | 'line'; count: number; boxId: string; /** Asked for by a connection: once returned, it waits with the others of it. */ asked?: boolean; trouble?: string };
  /** What a connection asked for needs a person (設定 › 外部との連携, connect/gas.ts, 2027-01-01). */
  connection?: { kind: 'mail' | 'line'; name: string; boxId: string; waiting: number };
  /** Google Apps Script cannot be told of mail and messages (設定 › 外部との連携, connect/events.ts, 2027-01-01). */
  listener?: { name: string };
}

export type ApprovalNotifier = (notice: ApprovalNotice) => void;

/** How many people one job of the Bot tells (its contract); more people are told in several jobs (http/app.ts). */
export const APPROVAL_NOTICE_MAX_TARGETS = 30;

/** Where the request opens in the app (a path of it). A batch of the official LINE opens on its send screen. */
export function approvalPath(notice: Pick<ApprovalNotice, 'requestId' | 'batch' | 'connection'> & { kind?: ApprovalNoticeKind }): string {
  if (notice.kind === 'connect_stopped' || notice.kind === 'events_trouble' || notice.kind === 'events_stopped') return '/#/settings/connect';
  if (notice.connection) return notice.connection.kind === 'line' ? `/#/line/${encodeURIComponent(notice.connection.boxId)}?broadcast=1` : '/#/all?approval=list';
  if (notice.kind === 'returned' && notice.batch?.asked) return '/#/all?approval=list';
  const id = encodeURIComponent(notice.requestId);
  return notice.batch?.kind === 'line' ? `/#/line/${encodeURIComponent(notice.batch.boxId)}?broadcast=${id}` : `/#/all?approval=${id}`;
}

/** Its whole address, or null when the app's public address is not known. */
export function approvalUrl(publicOrigin: string | null, notice: Parameters<typeof approvalPath>[0]): string | null {
  return publicOrigin ? `${publicOrigin.replace(/\/+$/, '')}${approvalPath(notice)}` : null;
}

function batchNoticeText(notice: ApprovalNotice, batch: NonNullable<ApprovalNotice['batch']>, url: string | null): string {
  const line = batch.kind === 'line';
  const where = `統合アプリの${line ? '「公式LINE › 公式LINEを送信」' : '「メール › 承認待ち・予約」'}${url ? `\n${url}` : ''}`;
  const what = `${batch.asked ? 'メール' : '差し込み送信'}（${batch.asked ? '' : `${batch.count} 通／`}${line ? '公式LINE' : '受信箱'}：${notice.mailboxName}）`;
  const by = `${notice.actor.displayName} さん`;
  const comment = notice.hasComment ? `${by}からの申し送りがあります。` : '';
  switch (notice.kind) {
    case 'requested':
      return `📨 ${what}の承認依頼が届きました（書いた人：${notice.authorName}）。\n${comment}内容を確かめて、承認か差し戻しをしてください。${where}`;
    case 'approved':
      return `✅ 依頼した${what}が ${by}に承認され、送信を始めました。\n${comment}${where}`;
    case 'returned':
      return `↩️ 依頼した${what}が ${by}から差し戻されました。\n${batch.asked ? '「連携からの送信待ち」に戻しました。理由を確かめて、直して送信するか破棄してください。' : '理由を確かめて、直して出し直すか取り下げてください。'}${where}`;
    default:
      return `⚠️ ${what}：${batch.trouble ?? '送信が止まっています。'}\n${where}`;
  }
}

/** The connection's name is what its person in charge called it; whom a message is for is never said. */
function connectionNoticeText(notice: ApprovalNotice, connection: NonNullable<ApprovalNotice['connection']>, url: string | null): string {
  const line = connection.kind === 'line';
  const what = `連携「${connection.name.slice(0, 60)}」（${line ? '公式LINE' : '受信箱'}：${notice.mailboxName}）`;
  const link = url ? `\n${url}` : '';
  const queue = `統合アプリの「${line ? '公式LINE › 公式LINEを送信' : 'メール › 承認待ち・予約'}」${link}`;
  switch (notice.kind) {
    case 'connect_stopped':
      return `⚠️ ${what}に送信の依頼が届きましたが、担当者（${notice.authorName}）に送信する権限がないため、受け付けていません。\n権限のある人が担当を引き継ぐと、また送信できます。統合アプリの「設定 › 外部との連携」${link}`;
    case 'connect_trouble':
      return `⚠️ ${what}からの送信に時間がかかっているか、届いたか確認できないものがあります。\n${queue}`;
    default:
      return `📨 ${what}からの依頼が ${connection.waiting} 件、送信を待っています。\n内容を確かめて、送信か破棄をしてください。${queue}`;
  }
}

/** What the mail or the message is about is never said. */
function listenerNoticeText(notice: ApprovalNotice, listener: NonNullable<ApprovalNotice['listener']>, url: string | null): string {
  const what = `GAS「${listener.name.slice(0, 60)}」`;
  const where = `統合アプリの「設定 › 外部との連携」${url ? `\n${url}` : ''}`;
  return notice.kind === 'events_stopped'
    ? `⚠️ ${what}への知らせを止めています。担当者（${notice.authorName}）が、メールか公式LINE を見られなくなったためです。\n見られる人が担当を引き継ぐか、要らなければ削除してください。${where}`
    : `⚠️ ${what}に、メールか公式LINE の知らせが届いていません。\n理由を確かめてください。届くまで、しばらくは自動で送り直します。${where}`;
}

export function approvalNoticeText(notice: ApprovalNotice, publicOrigin: string | null, now: Date = new Date()): string {
  const url = approvalUrl(publicOrigin, notice);
  if (notice.connection) return connectionNoticeText(notice, notice.connection, url).slice(0, 500);
  if (notice.listener) return listenerNoticeText(notice, notice.listener, url).slice(0, 500);
  if (notice.batch) return batchNoticeText(notice, notice.batch, url).slice(0, 500);
  const where = `統合アプリの「メール › 承認待ち・予約」${url ? `\n${url}` : ''}`;
  const box = `受信箱：${notice.mailboxName}`;
  const by = `${notice.actor.displayName} さん`;
  const at = notice.sendAt ? sendAtLabel(notice.sendAt, now) : null;
  const comment = notice.hasComment ? `${by}からの申し送りがあります。` : '';
  const text: Record<ApprovalNoticeKind, () => string[]> = {
    requested: () => [`📨 メールの承認依頼が届きました（書いた人：${notice.authorName}／${box}）。`, ...(at ? [`希望の送信日時：${at}`] : []), `${comment}内容を確かめて、承認か差し戻しをしてください。${where}`],
    approved: () => [`✅ 依頼したメール（${box}）が ${by}に承認され、送信されました。`, `${comment}${where}`],
    scheduled: () => [`✅ 依頼したメール（${box}）が ${by}に承認されました。${at} に送信します。`, `${comment}${where}`],
    returned: () => [`↩️ 依頼したメール（${box}）が ${by}から差し戻されました。`, `${notice.hasComment ? '理由を確かめて、' : ''}直して出し直すか取り下げてください。${where}`],
    rescheduled: () => [at ? `🕒 予約したメール（${box}）の送信日時を、${by}が ${at} に変えました。` : `✅ 予約したメール（${box}）を、${by}が送信しました。`, where],
    unscheduled: () => [`↩️ 予約したメール（${box}）の予約を ${by}が取り消し、承認待ちに戻しました。`, where],
    send_failed: () => [`⚠️ 予約したメール（書いた人：${notice.authorName}／${box}）を送信できませんでした。`, `${notice.direct ? '理由を確かめて、直して送り直すか取り下げてください。' : '承認待ちに戻しました。校閲者が内容を確かめて、もう一度承認すると送信できます。'}${where}`],
    send_unknown: () => [`⚠️ 予約したメール（書いた人：${notice.authorName}／${box}）が送信できたか確認できませんでした。`, `届いている可能性があるため、再送信せず、委員会の Gmail の送信済みか相手に確認してください。${where}`],
    // Always about a batch (above).
    batch_trouble: () => [where],
    // Always about a connection (above).
    connect_waiting: () => [where],
    connect_trouble: () => [where],
    connect_stopped: () => [where],
    // Always about a listener (above).
    events_trouble: () => [where],
    events_stopped: () => [where],
  };
  return text[notice.kind]().join('\n').slice(0, 500);
}
