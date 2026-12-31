// How often the sign-in may be tried from one client address, and what it says when it holds someone back. The address
// counts are generous (2026-12-31): a whole campus may come through one address, and the right entries count too. An
// account's own counts (service.ts) are what stops guessing. Each answer says about how long to wait.

/** Requests per client address in a minute: every sign-in, registration, code and card route together. */
export const CLIENT_TRIES_PER_MINUTE = 100;
/** Failed sign-ins, and failed registrations, per client address in a 15-minute window. */
export const CLIENT_FAILURES = 60;
export const CLIENT_WINDOW_MS = 15 * 60_000;
/** A code mail of an account goes at most once a minute, and this many times an hour (the Gmail account's daily quota is shared by everyone). */
export const EMAIL_SEND_GAP_MS = 60_000;
export const EMAIL_SENDS_PER_HOUR = 10;

const held = (message: string) => ({ error: 'rate_limited', message });
export const CLIENT_TRIES_HELD = held('同じ回線からの操作が続いています。1 分ほど待ってから再試行してください。');
export const CLIENT_FAILURES_HELD = held('同じ回線からの失敗が続いています。15 分ほど待ってから再試行してください。');
export const EMAIL_REQUESTS_HELD = held('同じ回線からのコードの依頼が続いています。15 分ほど待ってから再試行してください。');
export const ACCOUNT_HELD = held('試行が続いたため、いまは受け付けられません。10 分ほど待ってから再試行してください（1 日に何度も間違えたときは、長くて 24 時間ほどかかります）。');
export const CODE_MAIL_HELD = held(`コードのメールは 1 分に 1 通・1 時間に ${EMAIL_SENDS_PER_HOUR} 通までです。しばらく待ってから再送信してください。`);
