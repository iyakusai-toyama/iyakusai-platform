import { buildRawMail, newMessageId } from '../mailbox/compose.js';
import type { MailTransport } from '../mailbox/smtp.js';
import type { EmailCodeSender, EmailNoticeSender, MfaNotice } from './service.js';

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

/**
 * The code that passes the second factor when the passkey and the authenticator app cannot be used (2026-12-17): at the
 * sign-in after the password, on a screen that asks for it again, or before the second factor is changed. Sent the setup
 * code's way, under its subject and mark; only the text differs (it is not a registration).
 */
export function mfaFactorCodeText(code: string, minutes: number): string {
  return [
    '医薬祭 統合システムで、2段階認証の確認コードが求められました（パスキーや認証アプリの代わりに、このメールで本人を確かめます）。',
    '',
    `確認コード: ${code}`,
    '',
    `このコードは ${minutes} 分間、コードを求めた画面でだけ使えます。`,
    'コードはだれにも教えないでください。委員会からコードを聞くことはありません。',
    '',
    '心当たりがないときは、パスワードが知られているおそれがあります。コードは入れずに、設定 › アカウント でパスワードを変えるか、Discord の /register で再設定し、委員会のシステム担当に知らせてください。',
  ].join('\n');
}

/** The time in Japan, as the notices say it (e.g. 2026年12月12日 21:05). */
const japanTime = (at: number) => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(at));

/** The notice's text: what changed, when, and (removed by an administrator) by which role. No code, no link. */
export function mfaNoticeText(notice: MfaNotice): string {
  const when = japanTime(notice.at);
  const role = notice.by === 'master' ? 'マスター管理者' : '権限設定者';
  const what = {
    mfa_added: `${when} に、あなたのアカウントに2段階認証（パスキーか認証アプリ）が登録されました。`,
    mfa_removed: `${when} に、あなたのアカウントの2段階認証（パスキーか認証アプリ）が削除されました。`,
    mfa_removed_by_admin: `${when} に、あなたのアカウントの2段階認証が、委員会の${role}によって解除されました（2段目を無くしたときの手続き）。今は、パスワードだけでログインできる状態です。`,
  }[notice.kind];
  const unknown =
    notice.kind === 'mfa_removed_by_admin'
      ? '心当たりがないとき（解除を頼んでいないとき）は、だれかがあなたになりすまして頼んだおそれがあります。すぐに委員会の権限設定者（委員長など）に直接連絡し、設定 › アカウント でパスワードを変えてください（ログインできないときは、Discord の /register でパスワードを再設定できます）。'
      : '心当たりがないときは、すぐに 設定 › アカウント でパスワードを変え（ログインできないときは Discord の /register で再設定し）、委員会の権限設定者（委員長など）に連絡してください。';
  return [
    `医薬祭 統合システムからのお知らせです。${what}`,
    '',
    notice.kind === 'mfa_removed_by_admin' ? '自分で頼んだときは、設定 › 2段階認証 からもう一度登録してください。' : '自分で行ったときは、このメールを捨ててください。',
    unknown,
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
    const subject = purpose === 'confirm' ? CONFIRM_CODE_SUBJECT : purpose === 'mfa_setup' || purpose === 'mfa_factor' ? MFA_SETUP_CODE_SUBJECT : LOGIN_CODE_SUBJECT;
    const text = purpose === 'confirm' ? confirmCodeText(code, minutes) : purpose === 'mfa_setup' ? mfaSetupCodeText(code, minutes) : purpose === 'mfa_factor' ? mfaFactorCodeText(code, minutes) : loginCodeText(code, minutes);
    await options.transport.send({ from: options.from.address, to: [to] }, markedMail(options.from, to, subject, text, now()));
  };
}

/**
 * Sends the notices that a member's second factor changed (2026-12-12) through the login codes' way: the same SMTP
 * transport, the same committee mailbox and the same mark (kept out of the archive and the app's mail).
 */
export function emailNoticeSender(options: { transport: MailTransport; from: { name: string; address: string }; now?: () => Date }): EmailNoticeSender {
  const now = options.now ?? (() => new Date());
  return async ({ to, ...notice }) => {
    await options.transport.send({ from: options.from.address, to: [to] }, markedMail(options.from, to, MFA_NOTICE_SUBJECT, mfaNoticeText(notice), now()));
  };
}
