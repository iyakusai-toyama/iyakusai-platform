import { claimHref } from '../../shared/books-claims.js';
import { boardPostHref } from '../../shared/bulletin.js';
import type { PushMessage } from '../../shared/push.js';
import type { ClaimNotice } from '../books/claims/notice.js';
import type { BulletinRow } from '../bulletin/store.js';
import { approvalPath, type ApprovalNotice } from '../mailbox/approval-notice.js';
import type { LineArrival } from '../mailbox/routes.js';
import { pushSubject } from './service.js';

// What each kind shows on the lock screen (2026-12-04): the kind in the title, the subject (or the conversation's
// name) in the text, as the chair chose. Never the mail's or the message's text, an address or a phone number. The
// address it opens is a path of this app, so the notification cannot be pointed elsewhere. The text (`body`) does not
// go through the browser's push service: the device asks the app for it (service.ts, 2027-01-01).

const APPROVAL_TITLE: Record<ApprovalNotice['kind'], string> = {
  requested: 'メールの承認依頼',
  approved: '依頼したメールが承認・送信されました',
  scheduled: '依頼したメールが承認・予約されました',
  returned: '依頼したメールが差し戻されました',
  rescheduled: '予約したメールの送信日時が変わりました',
  unscheduled: '予約したメールが承認待ちに戻りました',
  send_failed: '予約したメールを送信できませんでした',
  send_unknown: '予約したメールが送信できたか確認できません',
  batch_trouble: '差し込み送信に、確認が必要なことがあります',
  connect_waiting: '連携からの依頼が、送信を待っています',
  connect_trouble: '連携からの送信に、確認が必要なことがあります',
  connect_stopped: '連携が停止しています',
  events_trouble: 'GAS に知らせが届いていません',
  events_stopped: 'GAS への知らせが停止しています',
};

/** … of a whole batch (差し込み送信, 2026-12-31). */
const BATCH_TITLE: Partial<Record<ApprovalNotice['kind'], string>> = {
  requested: '差し込み送信の承認依頼',
  approved: '依頼した差し込み送信が承認されました',
  returned: '依頼した差し込み送信が差し戻されました',
};

export function approvalPush(notice: ApprovalNotice): PushMessage {
  return {
    title: (notice.batch && !notice.batch.asked && BATCH_TITLE[notice.kind]) || APPROVAL_TITLE[notice.kind],
    body: notice.batch && !notice.batch.asked ? `${pushSubject(notice.subject, 60)}（${notice.batch.count} 通）` : pushSubject(notice.subject),
    url: approvalPath(notice),
    tag: `approval-${notice.requestId}`,
  };
}

export function linePush(arrival: Pick<LineArrival, 'accountId' | 'conversationId' | 'title' | 'count'>): PushMessage {
  return {
    title: '公式LINE の新着',
    body: arrival.count > 1 ? `${pushSubject(arrival.title, 60)}（${arrival.count} 件）` : pushSubject(arrival.title, 60),
    url: `/#/line/${encodeURIComponent(arrival.accountId)}?conv=${encodeURIComponent(arrival.conversationId)}`,
    // One notification per conversation: a newer one replaces the older.
    tag: `line-${arrival.conversationId}`,
  };
}

const CLAIM_TITLE: Record<ClaimNotice['kind'], string> = {
  returned: '立替が差し戻されました',
  paid: '立替が返金されました',
};

/** What the money was for, never the amount: a lock screen is read by others. */
export function claimPush(notice: ClaimNotice): PushMessage {
  const [first, ...others] = notice.claims as [ClaimNotice['claims'][number], ...ClaimNotice['claims']];
  return {
    title: CLAIM_TITLE[notice.kind],
    body: others.length > 0 ? `${pushSubject(first.purpose, 60)} ほか ${others.length} 件` : pushSubject(first.purpose),
    url: `/${claimHref(others.length > 0 ? null : first.id)}`,
    // One claim keeps one notification: 返金 replaces an earlier 差し戻し.
    tag: `claim-${first.id}`,
  };
}

export function bulletinPush(row: BulletinRow): PushMessage {
  return {
    title: row.input.important ? '掲示板：重要なお知らせ' : '掲示板の新しいお知らせ',
    body: pushSubject(row.input.title),
    url: `/${boardPostHref(row.id)}`,
    tag: `bulletin-${row.id}`,
  };
}
