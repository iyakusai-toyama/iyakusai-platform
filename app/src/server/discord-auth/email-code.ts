import { buildRawMail, newMessageId } from '../mailbox/compose.js';
import type { MailTransport } from '../mailbox/smtp.js';
import type { EmailCodeSender, EmailNoticeSender } from './service.js';

// The login code mail (2026-11-30): one short plain-text message from a committee mailbox, straight through SMTP
// (not through the mail sender, so it has no archive BCC, no send record and no approval). The account's Gmail
// keeps a copy in its sent mail, which the collectors pick up: the mark header below tells them to leave the
// text out, so a code never lands in the shared archive or in the app's sent box.

/** Marks a login code mail; the mail ingest skips it and the archive collector stores it without its text. */
export const LOGIN_CODE_HEADER = 'X-Iyakusai-Login-Code';

/** Matched by the sign-in mail rule (restricted.ts) as well, so only access administrators would see it in any case. */
export const LOGIN_CODE_SUBJECT = '医薬祭 統合システムのログインコード';
/** The code that confirms an address a member sets for themselves (2026-12-01); also a sign-in mail for restricted.ts. */
export const CONFIRM_CODE_SUBJECT = '医薬祭 統合システムのメールアドレスの確認コード';

export function loginCodeText(code: string, minutes: number): string {
  return [
    '医薬祭 統合システムのログインコードです。',
    '',
    `ログインコード: ${code}`,
    '',
    `このコードは ${minutes} 分間、ログインを始めたブラウザでだけ使えます。`,
    'コードはだれにも教えないでください。委員会からコードを聞くことはありません。',
    '',
    '心当たりがないときは、このメールを捨ててください。パスワードは変わらず、だれもログインしていません。',
    '何度も届くときは、委員会のシステム担当に知らせてください。',
  ].join('\n');
}

export function confirmCodeText(code: string, minutes: number): string {
  return [
    '医薬祭 統合システムで、このアドレスをログイン用のメールアドレスにする手続きがありました。',
    '',
    `確認コード: ${code}`,
    '',
    `このコードを、手続きを始めた画面に ${minutes} 分以内に入れると、このアドレスでログインできるようになります。`,
    'コードはだれにも教えないでください。委員会からコードを聞くことはありません。',
    '',
    '心当たりがないときは、このメールを捨ててください。コードを入れなければ何も変わりません。',
  ].join('\n');
}

/** The code that lets a member set their first second factor (2026-12-12); a sign-in mail for restricted.ts too. */
export const MFA_SETUP_CODE_SUBJECT = '医薬祭 統合システムの2段階認証の確認コード';
/** The notice that the second factor changed (2026-12-12): marked like the codes, so it stays out of the archive. */
export const MFA_NOTICE_SUBJECT = '医薬祭 統合システムの2段階認証が変わりました';

export function mfaSetupCodeText(code: string, minutes: number): string {
  return [
    '医薬祭 統合システムで、あなたのアカウントに2段階認証（パスキーか認証アプリ）を登録する手続きがありました。',
    '',
    `確認コード: ${code}`,
    '',
    `このコードを、手続きを始めた画面に ${minutes} 分以内に入れると、登録を続けられます。`,
    'コードはだれにも教えないでください。委員会からコードを聞くことはありません。',
    '',
    '心当たりがないときは、パスワードが知られているおそれがあります。設定 › アカウント でパスワードを変えるか、Discord の /register で再設定し、委員会のシステム担当に知らせてください。',
  ].join('\n');
}

export function mfaNoticeText(kind: 'mfa_added' | 'mfa_removed' | 'mfa_removed_by_admin'): string {
  const what = {
    mfa_added: 'あなたのアカウントに2段階認証（パスキーか認証アプリ）が登録されました。',
    mfa_removed: 'あなたのアカウントの2段階認証（パスキーか認証アプリ）が削除されました。',
    mfa_removed_by_admin: 'あなたのアカウントの2段階認証が、委員会の権限設定者によって解除されました（2段目を無くしたときの手続き）。',
  }[kind];
  return [
    `医薬祭 統合システムからのお知らせです。${what}`,
    '',
    '自分で行った（または頼んだ）ときは、このメールを捨ててください。',
    '心当たりがないときは、すぐに 設定 › アカウント でパスワードを変え、委員会のシステム担当に知らせてください。',
  ].join('\n');
}

function markedMail(from: { name: string; address: string }, to: string, subject: string, text: string, date: Date): Buffer {
  return buildRawMail({
    from: { name: from.name, address: from.address },
    to: [{ name: null, address: to }],
    cc: [],
    subject,
    text,
    messageId: newMessageId(from.address),
    inReplyTo: null,
    references: [],
    date,
    attachments: [],
    extraHeaders: [{ name: LOGIN_CODE_HEADER, value: '1' }],
  });
}

/** Sends codes from `from` (a committee mailbox the server sends from) to the registered address. */
export function emailCodeSender(options: { transport: MailTransport; from: { name: string; address: string }; now?: () => Date }): EmailCodeSender {
  const now = options.now ?? (() => new Date());
  return async ({ to, code, minutes, purpose }) => {
    const subject = purpose === 'confirm' ? CONFIRM_CODE_SUBJECT : purpose === 'mfa_setup' ? MFA_SETUP_CODE_SUBJECT : LOGIN_CODE_SUBJECT;
    const text = purpose === 'confirm' ? confirmCodeText(code, minutes) : purpose === 'mfa_setup' ? mfaSetupCodeText(code, minutes) : loginCodeText(code, minutes);
    await options.transport.send({ from: options.from.address, to: [to] }, markedMail(options.from, to, subject, text, now()));
  };
}

/** Sends the notices that a member's second factor changed (2026-12-12), the same way as the codes. */
export function emailNoticeSender(options: { transport: MailTransport; from: { name: string; address: string }; now?: () => Date }): EmailNoticeSender {
  const now = options.now ?? (() => new Date());
  return async ({ to, kind }) => {
    await options.transport.send({ from: options.from.address, to: [to] }, markedMail(options.from, to, MFA_NOTICE_SUBJECT, mfaNoticeText(kind), now()));
  };
}
