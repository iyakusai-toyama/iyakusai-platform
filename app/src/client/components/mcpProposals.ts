import { bulletinAudienceLabel, bulletinPeriodLabel, type BulletinInput } from '../../shared/bulletin.js';
import { parseRecipient, type MailApprovalDetail } from '../../shared/mailbox.js';
import { sendAtLabel } from '../../shared/mailSchedule.js';
import { screenMail } from '../../shared/mailScreen.js';
import type { McpProposalBody } from '../../shared/mcpProposals.js';

// What the member reads before they press an AI からの確認待ち (2027-01-01, McpProposalsPanel.tsx): whom it reaches first,
// then the rest, whole. Apart from React for the unit tests.

export interface ShownProposal {
  /** `strong`: what decides (whom it reaches, when). */
  rows: { label: string; value: string; strong?: true }[];
  text: string;
  /** What the mail screen's own checks would point out. */
  warnings: string[];
  /** Why it cannot be pressed here; null when it can. */
  blocked: string | null;
  /** What is ticked before the press. */
  says: string;
  press: string;
}

export function shownNotice(n: BulletinInput): ShownProposal {
  const audience = bulletinAudienceLabel(n.departments);
  return {
    rows: [
      { label: 'あて先', value: audience, strong: true },
      { label: '件名', value: `${n.title}${n.important ? '（重要）' : ''}` },
      { label: '掲載', value: bulletinPeriodLabel(n.startsOn, n.endsOn) },
    ],
    text: n.body || '（本文なし）',
    warnings: [],
    blocked: null,
    says: `この内容で、${audience}に向けて掲示板に出します。出すと、委員に知らせが届きます`,
    press: '掲示板に出す',
  };
}

/** `detail`: the mail as the server has it now, never as the AI told it. */
export function shownMail(b: Exclude<McpProposalBody, { kind: 'board_post' }>, detail: MailApprovalDetail, now: Date = new Date()): ShownProposal {
  const m = detail.message;
  const list = (label: string, values: string[]) => (values.length > 0 ? [{ label, value: values.join('、') }] : []);
  const rows: ShownProposal['rows'] = [{ label: '宛先', value: m.to.join('、'), strong: true }, ...list('CC', m.cc), ...list('BCC', m.bcc), { label: '差出人', value: `${detail.mailbox.name}（書いた人：${detail.authorName}）` }, { label: '件名', value: m.subject || '（件名なし）' }];
  const files = list('添付', detail.attachments.map((a) => a.filename));
  const stale = detail.version !== b.expectedVersion || detail.state !== 'pending' || !detail.canReview;
  const changed = 'このメールは、AI が用意したあとに変わったか、もう承認待ちではありません。ここからは実行できません。メールの画面で確かめるか、AI に用意し直すよう頼んでください。';
  if (b.kind === 'mail_return') {
    return {
      rows: [...rows, ...files, { label: '理由', value: b.comment, strong: true }],
      text: m.body,
      warnings: [],
      blocked: stale ? changed : null,
      says: 'この理由を付けて、書いた人に差し戻します。相手には届きません',
      press: '差し戻す',
    };
  }
  const when = b.sendAt ? sendAtLabel(b.sendAt, now) : null;
  const parsed = (values: string[]) => values.flatMap((v) => parseRecipient(v) ?? []);
  const warnings = stale
    ? []
    : screenMail({ subject: m.subject, body: m.body, to: parsed(m.to), cc: parsed(m.cc), replyTo: m.replyTo ? parseRecipient(m.replyTo) : null, fromAddress: detail.mailbox.address, fromName: '', attachments: detail.attachments.length, now })
        .filter((f) => f.level === 'warning')
        .map((f) => f.text);
  return {
    rows: [...rows, { label: '送る日時', value: when ?? '承認したらすぐ', strong: true }, ...files, ...(b.comment ? [{ label: '申し送り', value: b.comment }] : [])],
    text: m.body,
    warnings,
    blocked: stale ? changed : b.sendAt && Date.parse(b.sendAt) <= now.getTime() ? '送る日時を過ぎています。メールの画面で日時を選び直してください。' : null,
    says: `${warnings.length > 0 ? `注意 ${warnings.length} 件を確認したうえで、` : ''}この宛先と内容で、${when ? `${when} に委員会のアドレスから` : '委員会のアドレスからすぐ'}送信します`,
    press: when ? `承認して ${when} に送信` : '承認して送信',
  };
}
