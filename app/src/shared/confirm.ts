// 会計・連絡先を開くときの本人確認 (2026-12-25, 委員長「12時間ごとに求める」「連絡先にもパスワード求めましょうか」): the two tabs
// open for CONFIRM_HOURS after the person was last confirmed on this device — the login password typed (the sign-in
// itself counts), or a passkey that checked the person in its place (「全部パスキーでも可」). Fixed hours from the last
// confirmation, not from the last use. The server decides (../server/http/confirm-gate.ts); the page asks in time.

/** One confirmation opens 会計 and 連絡先 for this long. */
export const CONFIRM_HOURS = 12;

/** 401 of a 会計 or 連絡先 route: the confirmation is older than CONFIRM_HOURS. The sign-in itself stays. */
export const CONFIRM_REQUIRED = 'confirm_required';

/** In /api/session's startup: how long this sign-in's confirmation still opens 会計 and 連絡先. */
export interface SessionConfirm {
  hours: number;
  /** 0: asked for now. Seconds left rather than a time, so that a device with a wrong clock counts right. */
  remainingSeconds: number;
  /** The account has a passkey: it can be used in place of the password. */
  passkey: boolean;
}
