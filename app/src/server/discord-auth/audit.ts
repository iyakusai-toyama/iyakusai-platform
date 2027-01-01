import { closeSync, existsSync, fstatSync, fsyncSync, openSync, readSync, writeSync } from 'node:fs';

// Sign-in log of the Discord login: one JSON line per sign-in, registration or code event, appended to
// a file next to the account file (login-events.jsonl). Access administrators read it to look into
// failed sign-ins. It never holds passwords, codes or tokens: only the time, the kind, the login ID
// that was typed (when it has the shape of a login ID), the account and the client address. Since 2027-01-01 it also
// notes who looked at whose screen (設定 › みんなの画面), never what was on it.

export type LoginEventKind =
  | 'login_ok'
  | 'login_failed'
  | 'login_blocked'
  | 'password_failed'
  | 'register_ok'
  | 'register_failed'
  | 'register_blocked'
  | 'code_issued'
  | 'code_bulk_issued'
  // Login by e-mail (2026-11-30). Older versions skip these kinds when they read the log.
  | 'email_code_issued'
  | 'email_code_failed'
  | 'email_login_ok'
  | 'login_email_changed'
  // The second factor (2026-12-12): asked at a password sign-in, wrong, passed again on a session, added or removed.
  | 'mfa_asked'
  | 'mfa_failed'
  | 'mfa_ok'
  | 'mfa_changed'
  // Sign-ins to another site through this app (2026-12-12): let through, or refused at the consent page.
  | 'oidc_ok'
  | 'oidc_refused'
  // Connections of AI assistants (MCP, 2026-12-18): made on the consent page, refused there, or ended (by the member, an
  // access administrator, the assistant, or a replaced refresh token coming back). `site` is the assistant's host.
  | 'mcp_connected'
  | 'mcp_refused'
  | 'mcp_revoked'
  // A master administrator (`account`) looked at a member's screen (`target`; 2027-01-01, ../live-view/).
  | 'screen_viewed';

export type LoginEventReason =
  | 'unknown_id'
  | 'wrong_password'
  | 'not_active'
  | 'account_limit'
  | 'client_limit'
  | 'wrong_code'
  | 'no_code'
  | 'student_id'
  // Login by e-mail (2026-11-30).
  | 'unknown_email'
  | 'send_failed'
  | 'email_code'
  | 'email_password'
  | 'set'
  | 'cleared'
  // The member set their own address (2026-12-01), and the code that confirms it.
  | 'self_set'
  | 'own_email'
  // The second factor (2026-12-12).
  | 'mfa'
  | 'passkey'
  | 'backup_code'
  | 'mfa_setup'
  | 'totp_added'
  | 'passkey_added'
  | 'totp_removed'
  | 'passkey_removed'
  | 'mfa_cleared'
  | 'backup_codes'
  | 'removed_by_admin'
  | 'removed_other'
  // The notice to the login e-mail could not go: no address, no way to send, or the send failed (2026-12-12).
  | 'notice_no_email'
  | 'notice_off'
  | 'notice_failed'
  // The second factor passed (or tried) with a code sent to the login e-mail, and that code sent (2026-12-17). Apart from
  // 'email_code', which is a sign-in by e-mail code alone. 'backup_codes' (new backup codes) is no longer written.
  | 'mfa_email_code'
  // A sign-in to the committee's own site without the consent page (oidc_ok, 2026-12-13).
  | 'consent_skipped'
  // Why an AI assistant's connection ended (mcp_revoked, 2026-12-18).
  | 'by_member'
  | 'by_admin'
  | 'by_client'
  | 'token_reused'
  | 'connection_limit'
  // A connection made to keep its refresh token whose token was replaced all the same (mcp.json no longer keeps it, or
  // its client has no secret), and the old one came back: most likely the assistant does not follow the replacement
  // (2026-12-18).
  | 'rotation_not_followed';

export interface LoginEvent {
  at: number;
  kind: LoginEventKind;
  /** The typed login ID, only when it looks like a student ID or iy- ID (never free text). */
  loginId: string | null;
  /** iy- ID of the account concerned, when known. */
  account: string | null;
  client: string | null;
  reason?: LoginEventReason;
  /** The site signed in to through this app (oidc_ok, oidc_refused; 2026-12-12): its client ID. */
  site?: string;
  /** iy- ID of the member whose screen was looked at (screen_viewed). */
  target?: string;
}

const KINDS = new Set<string>([
  'login_ok',
  'login_failed',
  'login_blocked',
  'password_failed',
  'register_ok',
  'register_failed',
  'register_blocked',
  'code_issued',
  'code_bulk_issued',
  'email_code_issued',
  'email_code_failed',
  'email_login_ok',
  'login_email_changed',
  'mfa_asked',
  'mfa_failed',
  'mfa_ok',
  'mfa_changed',
  'oidc_ok',
  'oidc_refused',
  'mcp_connected',
  'mcp_refused',
  'mcp_revoked',
  'screen_viewed',
]);
/** How much of the file's end is read back: for the newest events, and when someone goes further back (years of sign-ins). */
const READ_TAIL_BYTES = 4 * 1024 * 1024;
const READ_BACK_BYTES = 64 * 1024 * 1024;

export interface LoginEventPage {
  /** Newest first. */
  events: LoginEvent[];
  /** Some events since `since` did not fit. */
  capped: boolean;
  /** There are older ones than these. */
  more: boolean;
}

/** A typed login ID worth keeping: the shape of a student ID or iy- ID, else nothing. */
export function loggableLoginId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.normalize('NFKC').trim();
  if (/^iy-\d{8}$/i.test(v)) return v.toLowerCase();
  const upper = v.toUpperCase();
  return /^[0-9A-Z]{5,12}$/.test(upper) ? upper : null;
}

export class LoginAudit {
  private readonly memory: LoginEvent[] = [];

  /** `file` null keeps the events in memory (tests). */
  constructor(private readonly file: string | null) {}

  /** Whether it was kept: みんなの画面 shows nothing it could not note. */
  record(event: LoginEvent): boolean {
    if (!this.file) {
      this.memory.push(event);
      return true;
    }
    // Losing a log line must never stop a sign-in.
    try {
      const fd = openSync(this.file, 'a', 0o600);
      try {
        writeSync(fd, `${JSON.stringify(event)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return true;
    } catch {
      return false;
    }
  }

  /** Events at or after `since`, newest first, at most `limit`. */
  recent(since: number, limit: number): LoginEvent[] {
    return this.page({ since, limit }).events.slice(0, limit);
  }

  /**
   * About `limit` events at or after `since` and before `before`. Those of the last one's moment all come with it, so
   * the page before is asked for with that moment and nothing falls between two pages.
   */
  page({ since = null, before = Infinity, limit }: { since?: number | null; before?: number; limit: number }): LoginEventPage {
    const { events, cut } = this.file ? this.readFile(since === null ? READ_BACK_BYTES : READ_TAIL_BYTES) : { events: this.memory, cut: false };
    const older = events.filter((e) => e.at < before).sort((x, y) => y.at - x.at);
    const due = since === null ? older : older.filter((e) => e.at >= since);
    let n = Math.min(limit, due.length);
    while (n > 0 && n < due.length && due[n]!.at === due[n - 1]!.at) n++;
    const partly = cut && since !== null;
    return { events: due.slice(0, n), capped: n < due.length || (partly && due.length === older.length), more: n < older.length || partly };
  }

  private readFile(bytes: number): { events: LoginEvent[]; cut: boolean } {
    if (!this.file || !existsSync(this.file)) return { events: [], cut: false };
    const fd = openSync(this.file, 'r');
    let text: string;
    let start: number;
    try {
      const size = fstatSync(fd).size;
      start = Math.max(0, size - bytes);
      const buffer = Buffer.alloc(size - start);
      readSync(fd, buffer, 0, buffer.length, start);
      text = buffer.toString('utf8');
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    } finally {
      closeSync(fd);
    }
    const events: LoginEvent[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LoginEvent;
        if (Number.isSafeInteger(e.at) && KINDS.has(e.kind)) events.push(e);
      } catch {
        // a torn line is skipped
      }
    }
    return { events, cut: start > 0 };
  }
}
