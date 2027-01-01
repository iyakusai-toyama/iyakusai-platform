import type { FastifyInstance, FastifyRequest } from 'fastify';
import { CONFIRM_HOURS, CONFIRM_REQUIRED, type SessionConfirm } from '../../shared/confirm.js';
import { LIVE_WATCH_PATH } from '../../shared/live-view.js';
import { HttpError } from './http-error.js';

// 会計・連絡先を開くときの本人確認 (2026-12-25): every route of the two tabs answers 401 confirm_required once the
// person was last confirmed on this device (password typed, or a passkey in its place) more than CONFIRM_HOURS ago.
// One hook over the routes' prefixes, so a route added to them later is behind it without being named here. Since
// 2027-01-01 the looking side of 設定 › みんなの画面 is behind it too (the chair's decision; the screens it shows may be the
// two tabs').
//
// Left out, because they are not the two tabs:
// - 設定 › 会計の権限 (/api/payments/admin/access) and 設定 › 銀行の連携 (/api/bank/*): settings, as the mailbox permissions
//   are outside the mail's lock;
// - MAIL_HELPERS below: what the mail and the official LINE screens read from the two ledgers while writing or reading a
//   message. The mail's own lock covers them;
// - /api/home/master-files (books/master/routes.ts): which years' files 会計の確定 has still to choose, for the app's home;
// - /api/home/books (books/home.ts): how many things wait in 会計 and how many of one's own 立替 are open. Counts only;
// - AI assistants' requests (this process as the member) and the 証憑 intake with a key: no device is left open there.

const LOCKED = ['/api/books', '/api/payments', '/api/contacts', '/api/organizations', LIVE_WATCH_PATH];
const SETTINGS = new Set(['/api/payments/admin/access']);
/** Recipients by name and by tag, whether a sender is in 連絡先, and the organizations' names for a LINE label. */
const MAIL_HELPERS = new Set(['/api/contacts/suggest', '/api/contacts/recipients', '/api/contacts/by-address', '/api/organizations/names']);

/** What a route (its pattern, as Fastify matched it) needs: a recent confirmation, that or the open mail, or nothing here. */
export function confirmScope(route: string | undefined): 'locked' | 'locked_or_mail' | null {
  if (!route || SETTINGS.has(route) || !LOCKED.some((p) => route === p || route.startsWith(`${p}/`))) return null;
  return MAIL_HELPERS.has(route) ? 'locked_or_mail' : 'locked';
}

/** The facts of a sign-in the gate reads. */
export interface ConfirmedSession {
  /** When the person was last confirmed on this device (epoch ms; 0: not since the sign-in). */
  confirmedAt: number;
  hasPasskey: boolean;
}

/** How long the confirmation still counts, for the page. */
export function confirmLeft(session: ConfirmedSession, now: number): SessionConfirm {
  return { hours: CONFIRM_HOURS, remainingSeconds: Math.max(0, Math.ceil((session.confirmedAt + CONFIRM_HOURS * 3_600_000 - now) / 1000)), passkey: session.hasPasskey };
}

export interface ConfirmGateDeps {
  /** The browser's sign-in; null when there is none (the route answers that itself) or the request is this process's own. */
  session: (request: FastifyRequest) => ConfirmedSession | null;
  /** The committee mail is open on this device now (its own lock). */
  mailOpen: (request: FastifyRequest) => boolean;
  now: () => number;
}

/** Call after the sign-in's own hook and before the routes are registered. */
export function installConfirmGate(app: FastifyInstance, deps: ConfirmGateDeps): void {
  app.addHook('preHandler', async (request) => {
    const scope = confirmScope(request.routeOptions.url);
    if (!scope) return;
    const session = deps.session(request);
    if (!session || confirmLeft(session, deps.now()).remainingSeconds > 0) return;
    if (scope === 'locked_or_mail' && deps.mailOpen(request)) return;
    const what = request.routeOptions.url?.startsWith(LIVE_WATCH_PATH) ? 'みんなの画面' : '会計と連絡先';
    throw new HttpError(401, { error: CONFIRM_REQUIRED, message: `${what}を開くには、${CONFIRM_HOURS} 時間ごとに本人確認が必要です。画面の案内に沿って確認してから、もう一度操作してください。` });
  });
}
