import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { checkPasswordPolicy, PasswordHasher } from '../login/password.js';
import { loggableLoginId, type LoginAudit, type LoginEventKind, type LoginEventReason } from './audit.js';
import type { DiscordAuthConfig } from './config.js';
import {
  ACCESS_MANAGER_HISTORY,
  MFA_MAX_DEVICES,
  MFA_MAX_PASSKEYS,
  passkeyKey,
  storedPasskeyKey,
  type AccessManagerChange,
  type AccessManagerRole,
  type AccessManagers,
  type Account,
  type AccountMfa,
  type AccountState,
  type AccountStore,
  type MfaMethod,
  type MfaRememberedDevice,
  type Session,
  type SessionVia,
} from './store.js';
import { matchTotp, newTotpSecret, otpauthUri, base32Encode } from './mfa/totp.js';
import { SUPPORTED_ALGORITHMS, verifyAssertion, verifyRegistration, WebAuthnError, type AssertionResponse, type RegistrationResponse } from './mfa/webauthn.js';
import { backupCodeDigest, normalizeBackupCode, openSecret, sealSecret } from './mfa/secrets.js';
import { formatStaffNumber, isStaffStudentId, isTemporaryStaffAccount, isTemporaryStaffId, temporaryStaffDisabled } from './temporary-staff.js';
import { EMAIL_SEND_GAP_MS, EMAIL_SENDS_PER_HOUR } from './rate-limits.js';
import { CARD_DAYS, DEVICE_DAYS, CardAuthError, cardView, type CardAuthState } from './cards.js';
import { DepartmentRoleConflict, DepartmentRoleTable, type DepartmentRoleTableState } from './department-roles.js';
import type { SharedLoginEmailCheck } from './shared-email.js';
import { AuthSettings, AuthSettingsConflict, sharedAccountsProblem, type AuthSettingsState } from './auth-settings.js';
import { AUTH_SETTINGS_LIMITS } from '../../shared/auth-settings.js';
import type { CardSettings } from '../../shared/card-login.js';
import { compareDepartments } from '../../shared/departments.js';
import { TEMPORARY_STAFF_DEPARTMENT } from '../../shared/mailbox.js';
import type { LoginEmailOutcome } from '../../shared/api.js';
import { looksLikeEmail, normalizeLoginEmail } from '../../shared/login-email.js';
import { MFA_REMEMBER_DAYS, type MfaFactorKind, type PasskeyCreationOptions, type PasskeyRequestOptions } from '../../shared/mfa.js';

// Discord account login of the common app. Ported from the production minimal runtime on
// task.iyakusai.com (DiscordAccountService): registration starts from Discord `/register` on the Bot
// host, which asks this service to issue a one-time code; the code is delivered by DM through the Bot
// host and the person sets a password. Every step re-checks current guild membership with the Bot host.
// Changes from the minimal runtime:
// - the login ID is the student ID chosen at registration (the iy- ID still works);
// - a session lasts 14 days on its device (was 1 hour);
// - a signed-in session keeps working for 48 hours while the Bot host cannot be reached (new logins,
//   registrations and password changes still need it); a membership answer is reused for 10 minutes;
// - access administrators are the masters and the setters a master chose in the settings (was none); the chair is the
//   first master (2026-11-06). The private configuration's lists of setters by ID and by role are no longer read
//   (2026-12-11): someone the settings screen could not remove stayed after leaving office. When nobody can open the
//   settings any more, `cli.js restore-master` makes a member a master again (restore-master.ts);
// - real names come from an operator roster, never from guesses;
// - `/register` by a registered person resets a forgotten password (was refused);
// - a committee roster (Discord ID -> student ID, operator file) gives people their student ID login
//   from the start; an ID the person sets in the settings takes precedence over the roster.
// Sign-in records and bulk issue:
// - wrong passwords are counted per account since the last sign-in and shown at the next one, and
//   every sign-in, registration and code event goes to the sign-in log for access administrators;
// - besides 5 tries in 10 minutes, an account takes at most 15 wrong passwords in 24 hours;
// - the committee may bulk-issue codes valid for days to members who have not registered; a
//   registered account is never touched by it.
// Login by e-mail (2026-11-30), the way in when Discord or the Bot host is not there:
// - access administrators register an address per account from the committee roster;
// - a one-time code sent to that address (from the committee's Gmail account), or the address with the password,
//   signs in; both work on the stored account alone when the Bot host cannot be reached (no time limit, by the
//   chair's decision), and such sessions do too; removing the address ends them;
// - a code session counts as no password typed (screens that ask for the password ask for it again).

const UID = /^[1-9]\d{16,19}$/;
export const STUDENT_ID = /^[0-9A-Z]{5,12}$/;
const SESSION_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Signed-in devices of one account; past it the oldest signs out, so it is more than one person comes to while a sign-in lasts. */
const MAX_SESSIONS_PER_ACCOUNT = 100;
/** Login cards of one person, and devices they verified themselves on. */
const MAX_CARDS_PER_ACCOUNT = 100;
const MAX_CARD_DEVICES_PER_ACCOUNT = 100;
const DAY_MS = 86_400_000;
/** Tries per account in 10 minutes (sign-in and password re-entry). */
export const ACCOUNT_TRIES_PER_10_MIN = 5;
/** Wrong passwords per account in 24 hours. */
export const ACCOUNT_FAILURES_PER_DAY = 15;
/** A bulk-issued code is valid for at least an hour and at most 8 days. */
export const BULK_CODE_MIN_MS = 3_600_000;
export const BULK_CODE_MAX_MS = 8 * DAY_MS;
/** A code sent by e-mail works for 10 minutes and takes 5 tries. */
export const EMAIL_CODE_MS = 10 * 60_000;
export const EMAIL_CODE_TRIES = 5;
/** A code of the person's own `/register` (the Bot host's registration.py refuses a longer one). */
export const REGISTER_CODE_MS = 30 * 60_000;
/** Codes of one account in 10 minutes, and the time between two (a double press of the button). */
const REGISTER_ISSUES_PER_10_MIN = 10;
const REGISTER_ISSUE_GAP_MS = 5_000;
/**
 * The last access of an account is written at most this often (2026-12-05): every request with a session is checked,
 * and the state file is rewritten as a whole, so the record may be up to this much behind.
 */
export const ACCESS_RECORD_MS = 5 * 60_000;
/**
 * A cached membership answer older than this share of memberCacheMinutes is checked again in the background, and a
 * failed background check waits this long before the next (2026-12-18, #313): the answer still ends on time.
 */
export const MEMBER_REFRESH_SHARE = 0.8;
export const MEMBER_REFRESH_RETRY_MS = 30_000;
/** Open e-mail challenges kept at most (memory only: after a restart people ask for a new code). */
const EMAIL_CHALLENGES_MAX = 2000;
const EMAIL_CHALLENGE_ID = /^ec_[a-f0-9]{32}$/;

export class AccountError extends Error {
  /** `limit`: which one held it back, when it is not the account's own tries. */
  constructor(
    readonly code: 'REJECTED' | 'RATE_LIMITED' | 'DEPENDENCY_UNAVAILABLE' | 'STUDENT_ID_TAKEN' | 'STUDENT_ID_REQUIRED',
    readonly limit?: 'code_mail',
  ) {
    super(code);
  }
}

// ---- The second factor (2026-12-12, the chair's decisions in the design of the common login):
// - optional: a member who set one is asked for it at a password sign-in, except on a browser where it was passed in the
//   last 30 days (remembered per account; a password change or reset, or removing the factor, forgets them);
// - the card, the e-mail code and temporary staff sign in as before; screens that need it ask for it again (step-up);
// - the first factor needs the password and a code sent to the login e-mail; further changes need the password and the
//   current factor; `/register` (a password reset from Discord) never removes it;
// - lost: an access administrator removes it once sure the request is the person's own, by any means they judge right
//   (a master for another administrator's); the person is told at their login e-mail.
// - 委員長 2026-12-17 「予備コード発行でバックアップにしてるけどあれメール認証でいいかも」: when the passkey and the
//   authenticator app cannot be used, a code sent to the login e-mail passes the second factor (at the sign-in after the
//   password, on a screen that asks for it again, before a change). No new backup codes are made; those given out before
//   work until used. The details are the AI's proposal (docs/mfa.md): never on a session that began with an e-mail code
//   (one mailbox would pass both steps); a new code at every send, tied to the step it was sent for; the setup code's way
//   of sending, its digits and its time; wrong ones count as wrong second factors.
// - 委員長 2026-12-17「（覚えた端末でのログインを 2 段目を）通したものとみなしましょう」: a password sign-in on a
//   remembered browser counts as the second factor passed, for signing in to other sites (OIDC) only (`mfaDeviceAt`).
//   A screen that asks for the factor again (the login e-mail change) still needs it typed (the AI's reading: the
//   chair's words were about opening the site; the e-mail change is the hole closed above).

/** A password sign-in waiting for its second factor, and a passkey challenge: 5 minutes. */
export const MFA_LOGIN_MS = 5 * 60_000;
/** Tries of one waiting sign-in or one proof (also limited per account like passwords). */
export const MFA_TRIES = 5;
/**
 * Wrong second factors per account in 24 hours. Counted apart from the password's tries and cleared only when a second
 * factor passes (a right password clears nothing here), so typing the password again never buys more guesses.
 */
export const MFA_FAILURES_PER_DAY = 10;
/** After the proof (password and e-mail code, or the current factor), factors can be changed for 10 minutes. */
export const MFA_SETUP_MS = 10 * 60_000;
/** A code to the login e-mail as the second factor (2026-12-17) works as long as the setup's code: 10 minutes at most. */
export const MFA_EMAIL_CODE_MS = MFA_SETUP_MS;
const MFA_PENDING_MAX = 2000;
const MFA_ID = /^mf_[a-f0-9]{32}$/;
const MFA_SETUP_ID = /^ms_[a-f0-9]{32}$/;
const PASSKEY_TIMEOUT_MS = 120_000;

/** Where passkeys belong: the app's host name and its origin (the page's), and the name an authenticator shows. */
export interface RelyingParty {
  id: string;
  origin: string;
  name: string;
}

/** One second factor as the page sends it. */
export type SecondFactor = { method: 'totp'; code: string } | { method: 'email'; code: string } | { method: 'backup'; code: string } | { method: 'passkey'; credential: AssertionResponse };

/** Where a code to the login e-mail was sent as the second factor (2026-12-17): it works only for that step. */
type EmailFactorScope = 'login' | 'step_up' | 'setup';

/** A code to the login e-mail waiting to pass the second factor (memory only): its digest, never the code. */
interface PendingEmailFactor {
  hash: string;
  /** Digest of the address it went to: refused once the login e-mail is another. */
  emailRef: string;
  expiresAt: number;
  attempts: number;
}

/** The step a code to the login e-mail is checked for: the code sent for it, and how the session began (null: password). */
interface EmailFactorCheck {
  scope: EmailFactorScope;
  id: string;
  code: PendingEmailFactor | null;
  via: SessionVia | null;
}

/** A password sign-in that needs the second factor: the page asks for it, in the same browser (the binding cookie). */
export interface MfaLoginChallenge {
  challengeId: string;
  binding: string;
  expiresInSeconds: number;
  methods: MfaFactorKind[];
  passkey: PasskeyRequestOptions | null;
}

/** Thrown by login() when the account has a second factor and this browser is not remembered for it. */
export class MfaRequiredError extends Error {
  constructor(readonly challenge: MfaLoginChallenge) {
    super('MFA_REQUIRED');
  }
}

/** Why a change of the second factor was refused (said to the person as it is). */
export class MfaError extends Error {
  constructor(
    readonly code:
      | 'email_required'
      | 'send_failed'
      | 'wrong_code'
      | 'no_setup'
      | 'not_enrolled'
      | 'exists'
      | 'limit'
      | 'duplicate'
      | 'invalid'
      | 'forbidden'
      | 'self'
      | 'temporary_staff'
      // The code to the login e-mail cannot pass the second factor here (2026-12-17): no login e-mail, login by e-mail
      // off, or a session that began with an e-mail code.
      | 'email_unavailable',
  ) {
    super(code);
  }
}

/** A member's own second factor, for the settings (no secrets). */
export interface MfaStatus {
  enrolled: boolean;
  totp: { createdAt: number } | null;
  passkeys: { id: string; label: string; createdAt: number; lastUsedAt: number | null; synced: boolean }[];
  backupCodesLeft: number;
  backupCodesAt: number | null;
  enrolledAt: number | null;
  rememberedDevices: number;
  /** This browser is remembered (no second factor at the next password sign-in here). */
  thisDeviceRemembered: boolean;
  /** The first factor can be set here: login by e-mail is on and the account has a login e-mail. */
  canEnroll: boolean;
  loginEmail: string | null;
  /** A code to the login e-mail can pass the second factor on this session (2026-12-17). */
  emailFactor: boolean;
}

/** A committee member's second factor, for access administrators (no secrets). */
export interface MfaAdminEntry {
  initialLoginId: string;
  discordUserId: string;
  studentId: string | null;
  departments: string[];
  enrolled: boolean;
  passkeys: number;
  totp: boolean;
  backupCodesLeft: number;
  enrolledAt: number | null;
  /** An access administrator (a master or a setter): their second factor is removed by masters only. */
  admin: boolean;
  /** The member has a login e-mail (the notice of a removal goes there). */
  hasLoginEmail: boolean;
}

interface PendingMfaLogin {
  bindingHash: string;
  uid: string;
  version: number;
  start: { via: SessionVia; emailRef: string } | null;
  passkeyChallenge: string | null;
  rp: RelyingParty | null;
  expiresAt: number;
  attempts: number;
  /** A code sent to the login e-mail for this sign-in (2026-12-17), or null. */
  emailCode: PendingEmailFactor | null;
}

interface PendingMfaSetup {
  sessionHash: string;
  uid: string;
  version: number;
  proof: 'email' | 'mfa';
  codeHash: string | null;
  passkeyChallenge: string | null;
  rp: RelyingParty | null;
  expiresAt: number;
  attempts: number;
  /** Factors can be changed until then (null: the proof is not given yet). */
  openUntil: number | null;
  /** An authenticator app being added: its secret, until the first code from the app confirms it. */
  newTotp: Buffer | null;
  /** A passkey being added: the challenge of its creation. */
  newPasskeyChallenge: string | null;
  /** A code sent to the login e-mail as the proof by the current factor (proof 'mfa', 2026-12-17), or null. */
  factorEmailCode: PendingEmailFactor | null;
}

const maskEmail = (email: string): string => {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 2)}${'*'.repeat(Math.max(1, Math.min(6, local.length - 2)))}@${domain}`;
};

const reject = (): never => {
  throw new AccountError('REJECTED');
};
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const trimWindow = (times: number[], now: number, window = 600_000) => times.filter((t) => t > now - window && t <= now);

/** Normalizes a typed student ID: full-width digits/letters to ASCII, letters to upper case. */
export function normalizeStudentId(input: string): string | null {
  const value = input.normalize('NFKC').trim().toUpperCase();
  return STUDENT_ID.test(value) ? value : null;
}

/** What one lookup of a guild member found, before any caller's fallback (2026-12-18, #313). */
type MemberLookup = { kind: 'member'; member: MemberObservation } | { kind: 'gone' } | { kind: 'unavailable' };

/** The Bot host's answer about one guild member (contract of /v1/discord/member). */
export interface MemberObservation {
  kind: 'discord_member/v1';
  guildId: string;
  discordUserId: string;
  linkId: string | null;
  joinEpochMs: number | null;
  current: boolean;
  bot: boolean;
  roleIds: string[];
  observedAtMs: number;
  taskUserId: string | null;
}

export interface RegistrationEnvelope {
  kind: 'registration_code';
  deliveryId: string;
  template: 'password_setup_code_v2';
  purpose: 'password_setup';
  audience: string;
  recipient: { discordUserId: string; linkId: string; linkVersion: number };
  code: string;
  expiresAt: string;
  context: { serviceLabel: string; requestedAt: string; initialLoginId: string; registrationUrl: string };
}

export interface AccountServiceOptions {
  config: DiscordAuthConfig;
  store: AccountStore;
  member: (discordUserId: string, signal: AbortSignal) => Promise<MemberObservation>;
  deliver: (envelope: RegistrationEnvelope, signal: AbortSignal) => Promise<{ deliveryId: string; status: 'delivered' | 'failed' }>;
  hasher?: PasswordHasher;
  now?: () => number;
  dependencyTimeoutMs?: number;
  /** Committee roster: the student ID of a Discord user, or null. */
  rosterStudentId?: (discordUserId: string) => string | null;
  /** Sign-in log; none in tests that do not look at it. */
  audit?: LoginAudit;
  /** Sends a login code by e-mail; none turns login by e-mail off (the addresses can still be registered). */
  emailCode?: EmailCodeSender | null;
  /**
   * The table of Discord roles and departments saved on the settings screen (2026-12-07); none: the configuration's
   * `departmentRoleIds` only, and the screen is not offered.
   */
  departmentRoles?: DepartmentRoleTable;
  /**
   * The bulk issue's window, the shared accounts and the temporary staff range saved on the settings screen
   * (2026-12-11); none: the first values only (discord-auth.json and the environment), and the screen is not offered.
   */
  authSettings?: AuthSettings;
  /**
   * A committee mailbox's or a group's address (shared-email.ts, 2026-12-11): refused as a new login e-mail, since its
   * codes would land where others read them; one registered before is kept and shown as shared. None: no address refused.
   */
  sharedLoginEmail?: SharedLoginEmailCheck;
  /** Tells a member by e-mail that their second factor changed (2026-12-12); none: no such mail. */
  emailNotice?: EmailNoticeSender | null;
}

/**
 * Sends one code by e-mail; resolves once the mail server has taken the message. `purpose` 'confirm' is the code that
 * confirms an address a member sets for themselves (2026-12-01); 'mfa_setup' the code that lets a member set their first
 * second factor (2026-12-12); 'mfa_factor' the code that passes the second factor when the passkey and the authenticator
 * app cannot be used (2026-12-17, the setup code's subject and mark); otherwise a login code.
 */
export type EmailCodeSender = (message: { to: string; code: string; minutes: number; purpose?: 'login' | 'confirm' | 'mfa_setup' | 'mfa_factor' }) => Promise<void>;

/**
 * A notice without a code to the login e-mail (2026-12-12): the second factor was added or removed — when, and for a
 * removal by an access administrator, by which role. Never a code or a link.
 */
export type EmailNoticeSender = (message: MfaNotice & { to: string }) => Promise<void>;
export interface MfaNotice {
  kind: 'mfa_added' | 'mfa_removed' | 'mfa_removed_by_admin';
  at: number;
  /** Who removed it, by role (removal by an access administrator only). */
  by?: 'master' | 'setter';
}
/** What became of the notice of a removal by an access administrator, for the screen. */
export type NoticeOutcome = 'sending' | 'no_email' | 'off';

/** Why a member's change of their own login e-mail was refused (2026-12-01). */
export class OwnEmailError extends Error {
  /** 'mfa_required' (2026-12-17): the member has a second factor and did not pass it on this session in the last 10 minutes. */
  constructor(readonly code: 'unchanged' | 'shared' | 'taken' | 'send_failed' | 'wrong_code' | 'mfa_required') {
    super(code);
  }
}

/** A member's own address waiting for its code (memory only), tied to the session that asked. */
interface OwnEmailChallenge {
  sessionHash: string;
  uid: string;
  version: number;
  email: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
}

/** A sign-in by e-mail code in progress (memory only). */
interface EmailChallenge {
  /** Digest of the secret in the cookie of the browser that asked: the code works only there. */
  bindingHash: string;
  expiresAt: number;
  attempts: number;
  /** Set once the code went out: the account, the address (digest) and the code (digest). */
  uid: string | null;
  emailRef: string | null;
  codeHash: string | null;
}

/** One line of a registration of login e-mail addresses from the roster. */
export interface LoginEmailChange {
  line: number;
  loginId: string;
  email: string;
  account: string | null;
  discordUserId: string | null;
  outcome: LoginEmailOutcome;
}

/** A committee account's login e-mail, for access administrators (stored data, never for authorization). */
export interface LoginEmailEntry {
  initialLoginId: string;
  discordUserId: string;
  studentId: string | null;
  departments: string[];
  email: string | null;
  setAt: number | null;
  setBy: string | null;
  /** An access administrator (a master or a setter): changed by masters only. */
  admin: boolean;
  /** The address is a committee mailbox's or a group's (registered before 2026-12-11, when they began to be refused). */
  shared: boolean;
}

/** What a sign-in tells the person about the sign-ins before it. */
export interface SignInRecord {
  previousLoginAt: number | null;
  /** Wrong passwords for the account between the previous sign-in and this one. */
  failedSince: number;
}

/** One account as access administrators see it when looking into sign-ins (no secrets). */
export interface AccountActivity {
  initialLoginId: string;
  discordUserId: string;
  studentId: string | null;
  status: Account['status'];
  lastLoginAt: number | null;
  /** Last request with a valid session or sign-in, up to ACCESS_RECORD_MS behind. */
  lastAccessAt: number | null;
  failedSinceLogin: number;
  failures24h: number;
  /** Sign-in is refused now by a per-account limit. */
  limited: boolean;
  pendingCode: { expiresAt: number; bulk: boolean; attempts: number } | null;
  sessions: number;
}

/**
 * Why a save of the table of Discord roles and departments was refused. `locks_out`: it would put the master who saves
 * in 臨時スタッフ, which closes the screen to them at once.
 */
export class DepartmentRoleError extends Error {
  constructor(readonly code: 'forbidden' | 'conflict' | 'locks_out') {
    super(code);
  }
}

/** A committee member who can sign in, with their Discord roles as last seen and the departments those give now. */
export interface DepartmentRoleHolder {
  initialLoginId: string;
  discordUserId: string;
  studentId: string | null;
  roleIds: string[];
  departments: string[];
}

/**
 * Why a save of 登録と臨時スタッフ was refused. `invalid`: the value itself (the reason in `message`); `locks_out`: the
 * shared accounts would shut out a master or the one who saves; `staff_outside`: temporary staff accounts would fall
 * outside the range (the account file could no longer be read); `members_inside`: committee accounts would fall inside
 * it (they would be taken for temporary staff). `reason` is said to the master as it is.
 */
export class AuthSettingsError extends Error {
  constructor(
    readonly code: 'forbidden' | 'conflict' | 'invalid' | 'locks_out' | 'staff_outside' | 'members_inside',
    readonly reason: string = code,
  ) {
    super(reason);
  }
}

/** The temporary staff accounts there are (any status), for the settings screen. */
export interface TemporaryStaffSummary {
  total: number;
  active: number;
  lowest: string | null;
  highest: string | null;
}

/** Why a change of masters or setters was refused. */
export class AccessManagerError extends Error {
  constructor(readonly code: 'forbidden' | 'conflict' | 'not_found' | 'inactive' | 'last_master') {
    super(code);
  }
}

const roleIn = (m: AccessManagers, uid: string): AccessManagerRole | 'none' => (m.masters.includes(uid) ? 'master' : m.setters.includes(uid) ? 'setter' : 'none');

/** Masters and setters with the accounts concerned (stored data, no secrets). */
export interface AccessManagerOverview {
  version: number;
  people: {
    initialLoginId: string;
    discordUserId: string;
    studentId: string | null;
    status: Account['status'];
    departments: string[];
    role: AccessManagerRole | 'none';
  }[];
  /** Newest first. */
  history: AccessManagerChange[];
}

export type BulkIssueResult = { status: 'issued'; initialLoginId: string; code: string; expiresAt: number } | { status: 'would_issue' } | { status: 'skipped'; reason: 'active' };

/** What the rest of the app needs to know about a signed-in account. */
export interface AccountIdentity {
  initialLoginId: string;
  discordUserId: string;
  studentId: string | null;
  /** An operator-issued item account (temporary-staff.ts), not a committee member. */
  temporaryStaff?: boolean;
  departments: string[];
  admin: boolean;
  /** True when this answer relies on the stored membership because the Bot host was unreachable. */
  degraded: boolean;
}

/** One stored account in any status, as the year rollover's grant stocktaking reads it (no secrets). */
export interface StoredAccount {
  initialLoginId: string;
  discordUserId: string;
  studentId: string | null;
  status: Account['status'];
  /** Last time the Bot host confirmed membership (epoch ms): at a sign-in, a registration or a session check. */
  memberVerifiedAt: number | null;
  temporaryStaff: boolean;
  departments: string[];
  /** This service's clock when the account was read (epoch ms), to measure memberVerifiedAt against the same clock. */
  asOf: number;
}

/** A signed-in session: the account plus server-side facts about this sign-in (never sent to the browser). */
export interface SessionIdentity extends AccountIdentity {
  /** Stable key of this session (the stored digest of its token); a new sign-in or re-entry gets a new key. */
  sessionKey: string;
  /** The key this sign-in started with: the same after a re-entry (`signInStands`). A new sign-in has a new one. */
  signInKey: string;
  /** When the password was last typed on this session (sign-in, registration, password change or re-entry). */
  passwordAt: number;
  /**
   * When the person was last confirmed on this session (2026-12-25): the password typed, or a passkey that checked the
   * person used in its place (confirmWithPasskey). For the screens' own locks (会計・連絡先, mail, パスワード帳); what
   * changes the sign-in or the system asks for `passwordAt`.
   */
  confirmedAt: number;
  /** The account has a passkey now. */
  hasPasskey: boolean;
  /** Shown to the person: the sign-in before this session's and the wrong passwords since then. */
  signIn: SignInRecord;
  /** How this session started when by e-mail, else null. */
  via: SessionVia | null;
  /** The account's login e-mail (registered by an access administrator), or null. */
  loginEmail: string | null;
  /** The account has a second factor (2026-12-12). */
  mfaEnrolled: boolean;
  /** When and how the second factor was last passed on this session, or null (not passed here). */
  mfaAt: number | null;
  mfaMethod: MfaMethod | null;
  /**
   * When this session signed in with the password on a remembered browser (the second factor counted as passed, for
   * other sites only), and the method the browser was remembered with (null when unknown); else null.
   */
  mfaDeviceAt: number | null;
  mfaDeviceMethod: MfaMethod | null;
}

export class DiscordAccountService {
  private readonly config: DiscordAuthConfig;
  private readonly hasher: PasswordHasher;
  private readonly now: () => number;
  /** discordUserId -> last successful live observation, reused for memberCacheMinutes. */
  private readonly memberCache = new Map<string, { at: number; member: MemberObservation }>();
  /** discordUserId -> the newest answer applied (also of one gone): an answer observed before it is not applied. */
  private readonly memberSeen = new Map<string, MemberObservation>();
  /** discordUserId -> the lookup of requests without `live` under way, which those arriving meanwhile join. */
  private readonly memberLookups = new Map<string, Promise<MemberLookup>>();
  /** Background checks of cached answers under way (tests wait for them). */
  private readonly memberRefreshes = new Set<Promise<void>>();
  /** discordUserId -> when its last background check failed. */
  private readonly memberRefreshFailedAt = new Map<string, number>();
  /** challenge ID -> sign-in by e-mail code in progress. */
  private readonly emailChallenges = new Map<string, EmailChallenge>();
  /** discordUserId -> times a code mail went to the account in the last hour. */
  private readonly emailSends = new Map<string, number[]>();
  /** Code mails on their way (tests wait for them). */
  private readonly emailDeliveries = new Set<Promise<void>>();
  /** challenge ID -> a member's own address waiting for its code. */
  private readonly ownEmailChallenges = new Map<string, OwnEmailChallenge>();
  /** challenge ID -> a password sign-in waiting for its second factor (memory only: after a restart, sign in again). */
  private readonly mfaLogins = new Map<string, PendingMfaLogin>();
  /** setup ID -> a change of the second factor in progress (memory only). */
  private readonly mfaSetups = new Map<string, PendingMfaSetup>();
  /** setup ID -> the user handle a passkey being created was given. */
  private readonly passkeyHandles = new Map<string, string>();
  /** session key -> the passkey challenge for passing the second factor again on that session. */
  private readonly stepUps = new Map<string, { challenge: string; rp: RelyingParty; expiresAt: number }>();
  /** session key -> a code sent to the login e-mail for passing the second factor again on that session (2026-12-17). */
  private readonly stepUpEmailCodes = new Map<string, PendingEmailFactor>();
  /** Discord role -> department: saved on the settings screen, else the configuration's (2026-12-07). */
  private readonly departmentRoles: DepartmentRoleTable;
  /** The bulk issue's window, the shared accounts and the staff range: saved on the settings screen, else the first values. */
  private readonly authSettings: AuthSettings;

  constructor(private readonly o: AccountServiceOptions) {
    this.config = o.config;
    this.departmentRoles = o.departmentRoles ?? new DepartmentRoleTable(null, o.config.departmentRoleIds);
    this.authSettings = o.authSettings ?? new AuthSettings(null, o.config);
    // Two derivations at a time (2 x 144 MiB) and a queue of 16: a sign-in burst on the festival days answers
    // 503 less often (2026-11-03, review L4).
    this.hasher = o.hasher ?? new PasswordHasher({ maxConcurrent: 2, maxQueue: 16 });
    this.now = o.now ?? Date.now;
  }

  get sessionLifetimeMs(): number {
    return this.config.sessionDays * 86_400_000;
  }

  /** Login by e-mail is on: a way to send the code is configured. */
  get emailLoginEnabled(): boolean {
    return !!this.o.emailCode;
  }

  private emailRef(email: string): string {
    return this.digest('login-email', email);
  }

  private digest(domain: string, ...parts: string[]): string {
    return createHmac('sha256', this.config.pepper).update(JSON.stringify([domain, ...parts])).digest('hex');
  }

  private log(kind: LoginEventKind, e: { loginId?: string | null; account?: string | null; client?: string | null; reason?: LoginEventReason }): void {
    this.o.audit?.record({ at: this.now(), kind, loginId: e.loginId ?? null, account: e.account ?? null, client: e.client ?? null, ...(e.reason ? { reason: e.reason } : {}) });
  }

  /** Takes one sign-in try for the account, unless a per-account limit refuses it. */
  private takeTry(uid: string, expectedVersion: number | null): 'ok' | 'not_active' | 'account_limit' {
    return this.o.store.transact((s) => {
      const v = s.accounts[uid]!;
      const now = this.now();
      v.loginFailures = trimWindow(v.loginFailures, now);
      v.dailyFailures = trimWindow(v.dailyFailures ?? [], now, DAY_MS);
      if (v.status !== 'active' || (expectedVersion !== null && v.version !== expectedVersion)) return 'not_active';
      if (v.loginFailures.length >= ACCOUNT_TRIES_PER_10_MIN || v.dailyFailures.length >= ACCOUNT_FAILURES_PER_DAY) return 'account_limit';
      v.loginFailures.push(now);
      return 'ok';
    });
  }

  private countWrongPassword(uid: string): void {
    this.o.store.transact((s) => {
      const v = s.accounts[uid];
      if (!v) return;
      const now = this.now();
      v.failedSinceLogin = (v.failedSinceLogin ?? 0) + 1;
      v.dailyFailures = [...trimWindow(v.dailyFailures ?? [], now, DAY_MS), now];
    });
  }

  private newAccount(s: AccountState, uid: string, m: MemberObservation, now: number): Account {
    if (s.nextInitialId > 99_999_999) reject();
    const account: Account = {
      initialLoginId: `iy-${String(s.nextInitialId++).padStart(8, '0')}`,
      guildId: this.config.guildId,
      discordUserId: uid,
      joinEpochMs: m.joinEpochMs!,
      version: 1,
      status: 'pending',
      password: null,
      taskUserId: m.taskUserId,
      existingRoleIds: [...m.roleIds],
      issueTimes: [],
      loginFailures: [],
      registrationFailures: [],
      pending: null,
      studentId: null,
      memberVerifiedAt: now,
    };
    s.accounts[uid] = account;
    return account;
  }

  private async bounded<T>(call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = AbortSignal.timeout(this.o.dependencyTimeoutMs ?? 10_000);
    return call(signal);
  }

  /** A Discord user who may register and sign in: a user ID, and not a shared account (登録と臨時スタッフ). */
  permitsRegistrationSubject(uid: unknown): uid is string {
    return typeof uid === 'string' && UID.test(uid) && BigInt(uid) < 2n ** 64n && !this.authSettings.excludedSharedIds().includes(uid);
  }

  /** The end of the committee's bulk issue window (epoch ms), or null: closed (登録と臨時スタッフ, else the configuration). */
  bulkRegistrationUntil(): number | null {
    return this.authSettings.bulkRegistrationUntil();
  }

  /** The committee's bulk issue is open now (by this service's clock). */
  bulkRegistrationOpen(): boolean {
    const until = this.bulkRegistrationUntil();
    return until !== null && this.now() < until;
  }

  /** Masters and setters as stored, or (before any change) the chair as the only master. */
  private managersOf(s: Readonly<AccountState>): AccessManagers {
    return s.accessManagers ?? { version: 0, masters: [this.config.bootstrapDiscordUserId], setters: [], history: [] };
  }

  private isMaster(s: Readonly<AccountState>, uid: string): boolean {
    return !isTemporaryStaffId(uid) && this.managersOf(s).masters.includes(uid);
  }

  /** Access administrator (権限設定者): a master, or a setter chosen by a master. */
  private isAdmin(s: Readonly<AccountState>, uid: string): boolean {
    if (isTemporaryStaffId(uid)) return false;
    const m = this.managersOf(s);
    return m.masters.includes(uid) || m.setters.includes(uid);
  }

  /** The departments of these roles by `table` (the table in use unless another is being tried). */
  private departments(roleIds: string[], table: Readonly<Record<string, string>> = this.departmentRoles.current().map): string[] {
    return [...new Set(roleIds.filter((r) => Object.hasOwn(table, r)).map((r) => table[r]!))].sort(compareDepartments);
  }

  private retire(s: AccountState, a: Account): void {
    if (a.status !== 'retired') a.version += 1;
    a.status = 'retired';
    a.password = null;
    a.pending = null;
    // Gone from the server: the address no longer opens the account (an administrator registers it again on return).
    if (a.loginEmail) {
      a.loginEmail = null;
      a.loginEmailSetAt = this.now();
      a.loginEmailSetBy = null;
    }
    // The second factor stays (2026-12-12, review): coming back by a new join and /register must not shed it, as a
    // password reset by /register does not. The version raised above forgets the remembered browsers.
    for (const [key, v] of Object.entries(s.sessions)) if (v.discordUserId === a.discordUserId) delete s.sessions[key];
  }

  private validObservation(m: MemberObservation, uid: string): boolean {
    const now = this.now();
    const linkValid = m.current
      ? m.linkId === `dcg:${this.config.guildId}:${uid}` && Number.isSafeInteger(m.joinEpochMs) && m.joinEpochMs !== null && m.joinEpochMs > 0 && m.joinEpochMs <= now
      : m.linkId === null && m.joinEpochMs === null;
    return (
      m.kind === 'discord_member/v1' &&
      m.guildId === this.config.guildId &&
      m.discordUserId === uid &&
      linkValid &&
      Number.isSafeInteger(m.observedAtMs) &&
      m.observedAtMs <= now + 1000 &&
      now - m.observedAtMs <= 15_000 &&
      typeof m.bot === 'boolean' &&
      Array.isArray(m.roleIds) &&
      m.roleIds.length <= 250 &&
      m.roleIds.every((r) => typeof r === 'string' && UID.test(r)) &&
      new Set(m.roleIds).size === m.roleIds.length
    );
  }

  /**
   * Current membership of `uid`. `live` asks the Bot host now (login, registration, password change).
   * Otherwise a cached answer is reused, and if the Bot host cannot be reached the account's last
   * confirmed membership is accepted within the grace period. A member who left is retired.
   * `stored` (sign-ins and sessions by e-mail): when the Bot host cannot be reached, an active account is accepted on
   * its stored membership whatever its age, live or not.
   */
  private async qualify(uid: string, live: boolean, fallback: 'grace' | 'stored' = 'grace'): Promise<{ roleIds: string[]; degraded: boolean; member: MemberObservation | null }> {
    // Temporary staff are not Discord members: their stored account alone decides, and the operator can stop them all.
    if (isTemporaryStaffId(uid)) {
      const account = this.o.store.read((s) => s.accounts[uid]);
      if (temporaryStaffDisabled() || !isTemporaryStaffAccount(account) || account!.status !== 'active') reject();
      return { roleIds: [], degraded: false, member: null };
    }
    if (!this.permitsRegistrationSubject(uid)) reject();
    const now = this.now();
    const cached = this.memberCache.get(uid);
    const cacheMs = this.config.memberCacheMinutes * 60_000;
    if (!live && cached && now - cached.at < cacheMs) {
      if (now - cached.at > cacheMs * MEMBER_REFRESH_SHARE) this.refreshMember(uid, now);
      return { roleIds: cached.member.roleIds, degraded: false, member: cached.member };
    }
    // `live` always asks itself; the others join a lookup under way (2026-12-18, #313). The fallback stays each caller's.
    const found = live ? await this.lookUpMember(uid) : await this.sharedMemberLookup(uid);
    if (found.kind === 'unavailable') {
      const stored = this.o.store.read((s) => s.accounts[uid]);
      if (stored && stored.status === 'active') {
        if (fallback === 'stored') return { roleIds: stored.existingRoleIds, degraded: true, member: null };
        if (!live && stored.memberVerifiedAt !== null && now - stored.memberVerifiedAt <= this.config.memberGraceHours * 3_600_000) {
          return { roleIds: stored.existingRoleIds, degraded: true, member: null };
        }
      }
      throw new AccountError('DEPENDENCY_UNAVAILABLE');
    }
    if (found.kind === 'gone') reject();
    const m = (found as { member: MemberObservation }).member;
    return { roleIds: m.roleIds, degraded: false, member: m };
  }

  /** The lookup of `uid` under way for requests without `live`, else a new one they share. */
  private sharedMemberLookup(uid: string): Promise<MemberLookup> {
    const running = this.memberLookups.get(uid);
    if (running) return running;
    const lookup: Promise<MemberLookup> = this.lookUpMember(uid).finally(() => {
      if (this.memberLookups.get(uid) === lookup) this.memberLookups.delete(uid);
    });
    this.memberLookups.set(uid, lookup);
    return lookup;
  }

  /** Asks the Bot host about `uid` and applies the answer (no fallback: each caller applies its own). */
  private async lookUpMember(uid: string): Promise<MemberLookup> {
    const askedAt = this.now();
    let m: MemberObservation;
    try {
      m = await this.bounded((signal) => this.o.member(uid, signal));
      if (!this.validObservation(m, uid)) throw new Error('MEMBER_REJECTED');
    } catch {
      return { kind: 'unavailable' };
    }
    return this.applyMember(uid, m, askedAt);
  }

  /**
   * Saves an answer: a member who left (or rejoined) is retired, else the roles and the cache are updated, counted from
   * when it was asked. An answer observed before the newest applied one changes nothing and gives way to it (2026-12-18).
   */
  private applyMember(uid: string, m: MemberObservation, askedAt: number): MemberLookup {
    const newest = this.memberSeen.get(uid);
    if (newest && m.observedAtMs < newest.observedAtMs) {
      const cached = this.memberCache.get(uid);
      return newest.current && !newest.bot && cached ? { kind: 'member', member: cached.member } : { kind: 'gone' };
    }
    const eligible = m.current && !m.bot;
    this.o.store.transact((s) => {
      const a = s.accounts[uid];
      if (a && (!eligible || a.joinEpochMs !== m.joinEpochMs)) this.retire(s, a);
      if (a && eligible) {
        a.existingRoleIds = [...m.roleIds];
        a.memberVerifiedAt = askedAt;
      }
    });
    this.memberSeen.set(uid, m);
    if (!eligible) {
      this.memberCache.delete(uid);
      return { kind: 'gone' };
    }
    this.memberCache.set(uid, { at: askedAt, member: m });
    return { kind: 'member', member: m };
  }

  /** Checks a cached answer again in the background, at most once at a time, and not again soon after a failure. */
  private refreshMember(uid: string, now: number): void {
    if (this.memberLookups.has(uid)) return;
    const failedAt = this.memberRefreshFailedAt.get(uid);
    if (failedAt !== undefined && now - failedAt < MEMBER_REFRESH_RETRY_MS) return;
    const refresh = this.sharedMemberLookup(uid).then(
      (found) => {
        if (found.kind === 'unavailable') this.memberRefreshFailedAt.set(uid, this.now());
        else this.memberRefreshFailedAt.delete(uid);
      },
      () => {
        this.memberRefreshFailedAt.set(uid, this.now());
      },
    );
    this.memberRefreshes.add(refresh);
    void refresh.finally(() => this.memberRefreshes.delete(refresh));
  }

  /** Waits for the background checks of cached answers under way (tests). */
  async settleMemberLookups(): Promise<void> {
    await Promise.all([...this.memberRefreshes]);
  }

  /** Called only by the signed issuer route after an authenticated Discord self-interaction. */
  async issueRegistration(uid: string): Promise<{ initialLoginId: string; deliveryStatus: 'delivered' }> {
    if (isTemporaryStaffId(uid)) reject();
    const { member } = await this.qualify(uid, true);
    const m = member!;
    const now = this.now();
    const deliveryId = `dl_${randomBytes(16).toString('hex')}`;
    let code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    const a = this.o.store.transact((s) => {
      const account = s.accounts[uid] ?? this.newAccount(s, uid, m, now);
      if (account.status === 'retired' && account.joinEpochMs === m.joinEpochMs) reject();
      // A registered person who runs /register again is resetting a forgotten password: only they can
      // trigger it (Discord self-interaction); the old password and every session end now.
      if (account.status === 'active') for (const [key, v] of Object.entries(s.sessions)) if (v.discordUserId === uid) delete s.sessions[key];
      for (let retry = 0; account.pending && same(account.pending.codeHash, this.digest('registration-code', uid, String(account.version), account.pending.deliveryId, code)); retry++) {
        if (retry >= 4) reject();
        code = String(randomInt(0, 100_000_000)).padStart(8, '0');
      }
      account.issueTimes = trimWindow(account.issueTimes, now);
      if (account.issueTimes.length >= REGISTER_ISSUES_PER_10_MIN || account.issueTimes.some((t) => now - t < REGISTER_ISSUE_GAP_MS)) throw new AccountError('RATE_LIMITED');
      account.issueTimes.push(now);
      account.joinEpochMs = m.joinEpochMs!;
      account.status = 'pending';
      account.version += 1;
      account.password = null;
      account.registrationFailures = [];
      account.pending = { purpose: 'password_setup', deliveryId, codeHash: this.digest('registration-code', uid, String(account.version), deliveryId, code), expiresAt: now + REGISTER_CODE_MS, attempts: 0, state: 'waiting_ack' };
      return account;
    });
    const audience = this.config.registrationAudience;
    const envelope: RegistrationEnvelope = {
      kind: 'registration_code',
      deliveryId,
      template: 'password_setup_code_v2',
      purpose: 'password_setup',
      audience,
      recipient: { discordUserId: uid, linkId: m.linkId!, linkVersion: m.joinEpochMs! },
      code,
      expiresAt: new Date(now + REGISTER_CODE_MS).toISOString(),
      context: { serviceLabel: '医薬祭', requestedAt: new Date(now).toISOString(), initialLoginId: a.initialLoginId, registrationUrl: `${audience}/register` },
    };
    try {
      const ack = await this.bounded((signal) => this.o.deliver(envelope, signal));
      if (ack.deliveryId !== deliveryId || ack.status !== 'delivered') throw new Error('ACK_REJECTED');
      await this.qualify(uid, true);
      this.o.store.transact((s) => {
        const current = s.accounts[uid]!;
        if (current.version !== a.version || current.status !== 'pending' || current.pending?.deliveryId !== deliveryId || current.pending.expiresAt <= this.now()) reject();
        current.pending!.state = 'ready';
      });
      this.log('code_issued', { account: a.initialLoginId });
      return { initialLoginId: a.initialLoginId, deliveryStatus: 'delivered' };
    } catch {
      this.o.store.transact((s) => {
        const current = s.accounts[uid];
        if (current?.pending?.deliveryId === deliveryId) current.pending = null;
      });
      throw new AccountError('DEPENDENCY_UNAVAILABLE');
    }
  }

  /**
   * The committee's bulk issue (signed route, run from the Bot host): a code valid until `expiresAt` for a
   * member who has not registered. A registered account is never touched: its password and sign-ins stay.
   * The code goes back to the caller, which sends it by DM; `dryRun` only says what would happen.
   */
  async issueBulkRegistration(uid: string, expiresAt: number, dryRun: boolean): Promise<BulkIssueResult> {
    if (isTemporaryStaffId(uid)) reject();
    const { member } = await this.qualify(uid, true);
    const m = member!;
    const now = this.now();
    if (!Number.isSafeInteger(expiresAt) || expiresAt < now + BULK_CODE_MIN_MS || expiresAt > now + BULK_CODE_MAX_MS) reject();
    const existing = this.o.store.read((s) => s.accounts[uid] ?? null);
    if (existing?.status === 'active') return { status: 'skipped', reason: 'active' };
    if (existing?.status === 'retired' && existing.joinEpochMs === m.joinEpochMs) reject();
    if (dryRun) return { status: 'would_issue' };
    const deliveryId = `bulk_${randomBytes(16).toString('hex')}`;
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    const issued = this.o.store.transact((s) => {
      const account = s.accounts[uid] ?? this.newAccount(s, uid, m, now);
      // Registered meanwhile: left as it is.
      if (account.status === 'active') return null;
      if (account.status === 'retired' && account.joinEpochMs === m.joinEpochMs) reject();
      account.issueTimes = trimWindow(account.issueTimes, now);
      if (account.issueTimes.length >= REGISTER_ISSUES_PER_10_MIN || account.issueTimes.some((t) => now - t < REGISTER_ISSUE_GAP_MS)) throw new AccountError('RATE_LIMITED');
      account.issueTimes.push(now);
      account.joinEpochMs = m.joinEpochMs!;
      account.status = 'pending';
      account.version += 1;
      account.password = null;
      account.registrationFailures = [];
      account.pending = { purpose: 'password_setup', deliveryId, codeHash: this.digest('registration-code', uid, String(account.version), deliveryId, code), expiresAt, attempts: 0, state: 'ready', bulk: true };
      return account.initialLoginId;
    });
    if (!issued) return { status: 'skipped', reason: 'active' };
    this.log('code_bulk_issued', { account: issued });
    return { status: 'issued', initialLoginId: issued, code, expiresAt };
  }

  /** The person's own student ID, else the committee roster's (only when no other account claims it). */
  private studentIdOf(s: Readonly<AccountState>, a: Account): string | null {
    if (a.studentId) return a.studentId;
    const roster = this.o.rosterStudentId?.(a.discordUserId) ?? null;
    if (!roster) return null;
    const claimed = Object.values(s.accounts).some((other) => other.discordUserId !== a.discordUserId && other.studentId === roster && other.status !== 'retired');
    return claimed ? null : roster;
  }

  private studentIdTaken(s: Readonly<AccountState>, uid: string, studentId: string): boolean {
    // The temporary staff number range is reserved: members cannot take those numbers.
    if (isStaffStudentId(studentId) && !isTemporaryStaffId(uid)) return true;
    return Object.values(s.accounts).some((other) => other.discordUserId !== uid && other.status !== 'retired' && this.studentIdOf(s, other) === studentId);
  }

  /** The committee account (not retired) whose login e-mail is `email` (normalized). */
  private findByEmail(s: Readonly<AccountState>, email: string): Account | undefined {
    return Object.values(s.accounts).find((a) => a.status !== 'retired' && !isTemporaryStaffAccount(a) && a.loginEmail === email);
  }

  /** A session by e-mail stays only while login by e-mail is on and the account still has the address it started with. */
  private emailSessionValid(a: Account, session: import('./store.js').Session): boolean {
    if (!session.via) return true;
    return this.emailLoginEnabled && !!a.loginEmail && !!session.emailRef && same(session.emailRef, this.emailRef(a.loginEmail));
  }

  private findByLoginId(s: Readonly<AccountState>, loginId: string): Account | undefined {
    const value = loginId.normalize('NFKC').trim();
    if (/^iy-\d{8}$/i.test(value)) return Object.values(s.accounts).find((a) => a.initialLoginId === value.toLowerCase());
    const studentId = normalizeStudentId(value);
    return studentId ? Object.values(s.accounts).find((a) => a.status !== 'retired' && this.studentIdOf(s, a) === studentId) : undefined;
  }

  /**
   * The code from the DM, a new password and the student ID that becomes the login ID. The student ID may
   * be left empty when the person already has one (a password reset) or the committee roster has one.
   */
  async completeRegistration(input: { initialLoginId: string; code: string; password: string; studentId: string; client?: string | null }): Promise<void> {
    const client = input.client ?? null;
    const typed = input.studentId.trim() ? normalizeStudentId(input.studentId) : null;
    if (!/^iy-\d{8}$/.test(input.initialLoginId) || !/^\d{8}$/.test(input.code) || checkPasswordPolicy(input.password, null) || (input.studentId.trim() && !typed)) reject();
    const snapshot = this.o.store.read((s) => Object.values(s.accounts).find((a) => a.initialLoginId === input.initialLoginId));
    if (!snapshot) {
      this.log('register_failed', { loginId: input.initialLoginId, client, reason: 'unknown_id' });
      reject();
    }
    const account = snapshot!.initialLoginId;
    const studentId = typed ?? snapshot!.studentId ?? this.o.rosterStudentId?.(snapshot!.discordUserId) ?? null;
    if (!studentId) throw new AccountError('STUDENT_ID_REQUIRED');
    await this.qualify(snapshot!.discordUserId, true);
    const codeOk = (a: Account) => {
      const p = a.pending;
      return !!p && p.state === 'ready' && p.expiresAt > this.now() && p.attempts < 5 && same(p.codeHash, this.digest('registration-code', a.discordUserId, String(a.version), p.deliveryId, input.code));
    };
    const verdict = this.o.store.transact((s): 'ok' | 'no_code' | 'account_limit' | 'wrong_code' => {
      const a = s.accounts[snapshot!.discordUserId]!;
      const now = this.now();
      a.registrationFailures = trimWindow(a.registrationFailures, now);
      if (a.status !== 'pending' || !a.pending || a.pending.state !== 'ready' || a.pending.expiresAt <= now) return 'no_code';
      if (a.pending.attempts >= 5 || a.registrationFailures.length >= 5) return 'account_limit';
      if (!codeOk(a)) {
        a.pending.attempts += 1;
        a.registrationFailures.push(now);
        if (a.pending.attempts >= 5) a.pending = null;
        return 'wrong_code';
      }
      return a.version === snapshot!.version ? 'ok' : 'no_code';
    });
    if (verdict !== 'ok') {
      this.log(verdict === 'account_limit' ? 'register_blocked' : 'register_failed', { loginId: input.initialLoginId, account, client, reason: verdict });
      reject();
    }
    const hash = await this.hasher.hash(input.password);
    await this.qualify(snapshot!.discordUserId, true);
    this.o.store.transact((s) => {
      const a = s.accounts[snapshot!.discordUserId]!;
      if (a.status !== 'pending' || a.version !== snapshot!.version || !codeOk(a)) reject();
      if (this.studentIdTaken(s, a.discordUserId, studentId)) throw new AccountError('STUDENT_ID_TAKEN');
      a.password = hash;
      a.status = 'active';
      a.pending = null;
      a.version += 1;
      a.registrationFailures = [];
      a.studentId = studentId;
    });
    this.log('register_ok', { account, client });
  }

  /** `firstKey`: the sign-in this session continues on the same device (a re-entry), else a sign-in of its own. */
  private newSession(s: AccountState, a: Account, signIn: SignInRecord, start: { via: SessionVia; emailRef: string } | null = null, firstKey: string | null = null): string {
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    for (const [k, v] of Object.entries(s.sessions)) if (v.expiresAt <= now) delete s.sessions[k];
    const current = Object.entries(s.sessions)
      .filter(([, v]) => v.discordUserId === a.discordUserId)
      .sort((x, y) => x[1].expiresAt - y[1].expiresAt);
    while (current.length >= MAX_SESSIONS_PER_ACCOUNT) delete s.sessions[current.shift()![0]];
    s.sessions[this.digest('session', token)] = {
      discordUserId: a.discordUserId,
      version: a.version,
      createdAt: now,
      expiresAt: now + this.sessionLifetimeMs,
      previousLoginAt: signIn.previousLoginAt,
      failedBefore: signIn.failedSince,
      ...(start ? { via: start.via, emailRef: start.emailRef } : {}),
      ...(firstKey ? { firstKey } : {}),
    };
    return token;
  }

  /**
   * Student ID (or iy- ID) and password. Needs the Bot host (live membership check). Tells the person when
   * they last signed in and how many wrong passwords the account had since then.
   * The login e-mail works as the login ID too while login by e-mail is on; then the stored membership is enough when
   * the Bot host cannot be reached.
   */
  async login(input: { loginId: string; password: string; client?: string | null; mfaDevice?: string | null; rp?: RelyingParty | null }): Promise<{ sessionToken: string } & SignInRecord> {
    if (typeof input.password !== 'string' || input.password.length > 1024 || typeof input.loginId !== 'string' || input.loginId.length > 256) reject();
    const client = input.client ?? null;
    const byEmail = looksLikeEmail(input.loginId);
    const email = byEmail && this.emailLoginEnabled ? normalizeLoginEmail(input.loginId) : null;
    if (!byEmail && input.loginId.length > 64) reject();
    // Addresses are never written to the sign-in log.
    const loginId = byEmail ? null : loggableLoginId(input.loginId);
    const a = this.o.store.read((s) => (byEmail ? (email ? this.findByEmail(s, email) : undefined) : this.findByLoginId(s, input.loginId)));
    if (!a) {
      await this.hasher.verify(input.password, null);
      this.log('login_failed', { loginId, client, reason: byEmail ? 'unknown_email' : 'unknown_id' });
      reject();
    }
    const account = a!.initialLoginId;
    await this.qualify(a!.discordUserId, true, email ? 'stored' : 'grace');
    const permitted = this.takeTry(a!.discordUserId, a!.version);
    if (permitted === 'not_active') {
      this.log('login_failed', { loginId, account, client, reason: 'not_active' });
      reject();
    }
    if (permitted === 'account_limit') {
      this.log('login_blocked', { loginId, account, client, reason: 'account_limit' });
      throw new AccountError('RATE_LIMITED');
    }
    if (!(await this.hasher.verify(input.password, a!.password))) {
      this.countWrongPassword(a!.discordUserId);
      this.log('login_failed', { loginId, account, client, reason: 'wrong_password' });
      reject();
    }
    // The second factor (2026-12-12): asked unless this browser passed it for this account in the last 30 days. Nothing
    // is recorded as a sign-in until it is passed.
    if (this.secondFactorNeeded(a!.discordUserId, input.mfaDevice ?? null)) {
      const start = email ? { via: 'email_password' as const, emailRef: this.emailRef(email) } : null;
      const challenge = this.pendMfaLogin(a!.discordUserId, a!.version, start, input.rp ?? null);
      this.log('mfa_asked', { loginId, account, client, reason: email ? 'email_password' : undefined });
      throw new MfaRequiredError(challenge);
    }
    const result = this.o.store.transact((s) => {
      const v = s.accounts[a!.discordUserId]!;
      if (v.status !== 'active' || v.version !== a!.version || JSON.stringify(v.password) !== JSON.stringify(a!.password)) reject();
      if (email && v.loginEmail !== email) reject();
      const signIn: SignInRecord = { previousLoginAt: v.lastLoginAt ?? null, failedSince: v.failedSinceLogin ?? 0 };
      v.loginFailures = [];
      v.dailyFailures = [];
      v.failedSinceLogin = 0;
      v.lastLoginAt = this.now();
      const sessionToken = this.newSession(s, v, signIn, email ? { via: 'email_password', emailRef: this.emailRef(email) } : null);
      // The remembered browser counts as the second factor passed (2026-12-17), for other sites only.
      const device = v.mfa ? this.rememberedDevice(v, input.mfaDevice ?? null) : null;
      // Forgotten or a factor added since the check above: not without the second factor.
      if (v.mfa && !device) reject();
      if (device) Object.assign(s.sessions[this.digest('session', sessionToken)]!, { mfaDeviceAt: this.now(), mfaDeviceHash: device.hash, ...(device.method ? { mfaDeviceMethod: device.method } : {}) });
      return { sessionToken, ...signIn };
    });
    if (email) this.log('email_login_ok', { account, client, reason: 'email_password' });
    else this.log('login_ok', { loginId, account, client });
    return result;
  }

  /**
   * Starts a sign-in by e-mail code. The answer is the same whatever the address: the code goes out afterwards, and
   * only to an address registered for an active committee account. `binding` goes into a cookie of the browser that
   * asked, and the code works only there.
   */
  requestEmailCode(input: { email: string; client?: string | null }): { challengeId: string; binding: string; expiresInSeconds: number } {
    const email = this.emailLoginEnabled ? normalizeLoginEmail(input.email) : null;
    if (!email) reject();
    const now = this.now();
    for (const [id, c] of this.emailChallenges) if (c.expiresAt <= now) this.emailChallenges.delete(id);
    if (this.emailChallenges.size >= EMAIL_CHALLENGES_MAX) throw new AccountError('RATE_LIMITED');
    const challengeId = `ec_${randomBytes(16).toString('hex')}`;
    const binding = randomBytes(32).toString('base64url');
    this.emailChallenges.set(challengeId, { bindingHash: this.digest('email-binding', challengeId, binding), expiresAt: now + EMAIL_CODE_MS, attempts: 0, uid: null, emailRef: null, codeHash: null });
    const delivery = this.sendEmailCode(challengeId, email!, input.client ?? null).catch(() => undefined);
    this.emailDeliveries.add(delivery);
    void delivery.finally(() => this.emailDeliveries.delete(delivery));
    return { challengeId, binding, expiresInSeconds: EMAIL_CODE_MS / 1000 };
  }

  /**
   * A member sets or changes their own login e-mail (2026-12-01): the password typed again, then a code sent to the new
   * address proves it is theirs (no typo, nobody else's). The code works only in the session that asked, for 10 minutes
   * and 5 tries; mails share the per-account limits of the login codes.
   */
  async requestOwnEmailCode(input: { sessionToken: string; password: string; email: string; client?: string | null }): Promise<{ challengeId: string; expiresInSeconds: number }> {
    const email = this.emailLoginEnabled ? normalizeLoginEmail(input.email) : null;
    if (!email) reject();
    const client = input.client ?? null;
    // Asked before the password is checked, so the step-up and the same entry again cost no password try.
    if (this.ownEmailNeedsSecondFactor(await this.authenticate(input.sessionToken))) throw new OwnEmailError('mfa_required');
    const { account, sessionHash } = await this.withVerifiedPassword(input.sessionToken, input.password, client);
    if (isTemporaryStaffAccount(account)) reject();
    const uid = account.discordUserId;
    const state = this.o.store.read((s) => ({ current: s.accounts[uid]?.loginEmail ?? null, taken: !!this.findByEmail(s, email!) && this.findByEmail(s, email!)!.discordUserId !== uid }));
    if (state.current === email) throw new OwnEmailError('unchanged');
    // A committee mailbox or a group (2026-12-11): its codes would land where others read them. Before any mail goes.
    if (this.o.sharedLoginEmail?.(email!)) throw new OwnEmailError('shared');
    if (state.taken) throw new OwnEmailError('taken');
    const now = this.now();
    if (!this.takeEmailSend(uid)) throw new AccountError('RATE_LIMITED', 'code_mail');
    for (const [id, c] of this.ownEmailChallenges) if (c.expiresAt <= now || c.uid === uid) this.ownEmailChallenges.delete(id);
    if (this.ownEmailChallenges.size >= EMAIL_CHALLENGES_MAX) throw new AccountError('RATE_LIMITED');
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    try {
      await this.o.emailCode!({ to: email!, code, minutes: EMAIL_CODE_MS / 60_000, purpose: 'confirm' });
    } catch {
      this.log('email_code_failed', { account: account.initialLoginId, client, reason: 'send_failed' });
      throw new OwnEmailError('send_failed');
    }
    const challengeId = `oc_${randomBytes(16).toString('hex')}`;
    this.ownEmailChallenges.set(challengeId, { sessionHash, uid, version: account.version, email: email!, codeHash: this.digest('own-email-code', challengeId, uid, email!, code), expiresAt: this.now() + EMAIL_CODE_MS, attempts: 0 });
    this.log('email_code_issued', { account: account.initialLoginId, client, reason: 'own_email' });
    return { challengeId, expiresInSeconds: EMAIL_CODE_MS / 1000 };
  }

  /**
   * The code from the mail to the new address, in the session that asked: the address becomes the login e-mail. Sessions
   * opened with the old address end, except this one, which goes on with the new address.
   */
  async confirmOwnEmail(input: { sessionToken: string; challengeId: string; code: string; client?: string | null }): Promise<{ loginEmail: string }> {
    const client = input.client ?? null;
    const identity = await this.authenticate(input.sessionToken);
    // The same rule again when the address changes (the 10 minutes may have run out since the code was asked for).
    if (this.ownEmailNeedsSecondFactor(identity)) throw new OwnEmailError('mfa_required');
    const sessionHash = this.digest('session', input.sessionToken);
    const c = /^oc_[a-f0-9]{32}$/.test(input.challengeId) ? this.ownEmailChallenges.get(input.challengeId) : undefined;
    if (!c || c.sessionHash !== sessionHash || c.uid !== identity.discordUserId || c.expiresAt <= this.now() || c.attempts >= EMAIL_CODE_TRIES) {
      this.log('email_code_failed', { account: identity.initialLoginId, client, reason: 'no_code' });
      throw new OwnEmailError('wrong_code');
    }
    if (!/^\d{8}$/.test(input.code) || !same(c.codeHash, this.digest('own-email-code', input.challengeId, c.uid, c.email, input.code))) {
      c.attempts += 1;
      if (c.attempts >= EMAIL_CODE_TRIES) this.ownEmailChallenges.delete(input.challengeId);
      this.log('email_code_failed', { account: identity.initialLoginId, client, reason: 'wrong_code' });
      throw new OwnEmailError('wrong_code');
    }
    this.ownEmailChallenges.delete(input.challengeId);
    this.o.store.transact((s) => {
      const a = s.accounts[c.uid];
      if (!a || a.status !== 'active' || a.version !== c.version || isTemporaryStaffAccount(a)) reject();
      if (Object.values(s.accounts).some((o) => o.discordUserId !== c.uid && o.status !== 'retired' && o.loginEmail === c.email)) throw new OwnEmailError('taken');
      a!.loginEmail = c.email;
      a!.loginEmailSetAt = this.now();
      a!.loginEmailSetBy = c.uid;
      // This device stays signed in with the new address; the others opened with the old one end (emailRef no longer matches).
      const session = s.sessions[sessionHash];
      if (session?.via) session.emailRef = this.emailRef(c.email);
    });
    this.log('login_email_changed', { account: identity.initialLoginId, client, reason: 'self_set' });
    return { loginEmail: c.email };
  }

  /**
   * A member with a second factor changes their own login e-mail only within 10 minutes after passing it on this session
   * (2026-12-17, the AI's proposal in docs/mfa.md §1.1). Since a code to the login e-mail passes the second factor, an
   * address changed with the password alone (on a remembered browser, say) would let anyone with the password pass the
   * second factor and replace it. Members without one change it as before.
   */
  private ownEmailNeedsSecondFactor(identity: SessionIdentity): boolean {
    return identity.mfaEnrolled && (identity.mfaAt === null || identity.mfaAt <= this.now() - MFA_SETUP_MS);
  }

  /** Takes one code mail of the account's: at most one a minute and EMAIL_SENDS_PER_HOUR an hour, every kind of code together. */
  private takeEmailSend(uid: string): boolean {
    const now = this.now();
    const sends = (this.emailSends.get(uid) ?? []).filter((t) => t > now - 3_600_000 && t <= now);
    if (sends.length >= EMAIL_SENDS_PER_HOUR || sends.some((t) => now - t < EMAIL_SEND_GAP_MS)) return false;
    this.emailSends.set(uid, [...sends, now]);
    return true;
  }

  /** Waits for the code mails on their way (tests). */
  async settleEmailCodes(): Promise<void> {
    await Promise.all([...this.emailDeliveries]);
  }

  private async sendEmailCode(challengeId: string, email: string, client: string | null): Promise<void> {
    const a = this.o.store.read((s) => this.findByEmail(s, email) ?? null);
    if (!a || a.status !== 'active' || !this.permitsRegistrationSubject(a.discordUserId)) {
      this.log('email_code_failed', { client, reason: 'unknown_email' });
      return;
    }
    if (!this.takeEmailSend(a.discordUserId)) {
      this.log('email_code_failed', { account: a.initialLoginId, client, reason: 'account_limit' });
      return;
    }
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    try {
      await this.o.emailCode!({ to: email, code, minutes: EMAIL_CODE_MS / 60_000 });
    } catch {
      this.log('email_code_failed', { account: a.initialLoginId, client, reason: 'send_failed' });
      return;
    }
    // Usable only from now on, after the mail server took it (nobody can have read it before).
    const c = this.emailChallenges.get(challengeId);
    if (!c || c.expiresAt <= this.now()) return;
    c.uid = a.discordUserId;
    c.emailRef = this.emailRef(email);
    c.codeHash = this.digest('email-code', challengeId, a.discordUserId, code);
    this.log('email_code_issued', { account: a.initialLoginId, client });
  }

  /** The code from the mail, in the browser that asked for it. Used once; 5 wrong codes end the challenge. */
  async verifyEmailCode(input: { challengeId: string; binding: string | null; code: string; client?: string | null }): Promise<{ sessionToken: string } & SignInRecord> {
    const client = input.client ?? null;
    const c = this.emailLoginEnabled && EMAIL_CHALLENGE_ID.test(input.challengeId) ? this.emailChallenges.get(input.challengeId) : undefined;
    const bound = !!c && !!input.binding && same(c.bindingHash, this.digest('email-binding', input.challengeId, input.binding));
    if (!c || !bound || c.expiresAt <= this.now() || c.attempts >= EMAIL_CODE_TRIES) {
      this.log('email_code_failed', { client, reason: 'no_code' });
      reject();
    }
    const challenge = c!;
    const account = challenge.uid ? this.o.store.read((s) => s.accounts[challenge.uid!]?.initialLoginId ?? null) : null;
    const right = /^\d{8}$/.test(input.code) && challenge.uid !== null && challenge.codeHash !== null && same(challenge.codeHash, this.digest('email-code', input.challengeId, challenge.uid, input.code));
    if (!right) {
      challenge.attempts += 1;
      if (challenge.attempts >= EMAIL_CODE_TRIES) this.emailChallenges.delete(input.challengeId);
      this.log('email_code_failed', { account, client, reason: 'wrong_code' });
      reject();
    }
    // Used: gone before anything is awaited, so the same code cannot open two sessions.
    this.emailChallenges.delete(input.challengeId);
    const uid = challenge.uid!;
    await this.qualify(uid, true, 'stored');
    const result = this.o.store.transact((s) => {
      const v = s.accounts[uid];
      if (!v || v.status !== 'active' || isTemporaryStaffAccount(v) || !v.loginEmail || !same(this.emailRef(v.loginEmail), challenge.emailRef!)) reject();
      const signIn: SignInRecord = { previousLoginAt: v!.lastLoginAt ?? null, failedSince: v!.failedSinceLogin ?? 0 };
      v!.failedSinceLogin = 0;
      v!.lastLoginAt = this.now();
      const sessionToken = this.newSession(s, v!, signIn, { via: 'email_code', emailRef: challenge.emailRef! });
      // The code proves the mailbox, not the password: screens that ask for the password ask for it again.
      s.sessions[this.digest('session', sessionToken)]!.passwordAt = 0;
      return { sessionToken, ...signIn };
    });
    this.log('email_login_ok', { account, client, reason: 'email_code' });
    return result;
  }

  /** Resolves a session token. Reuses membership answers and tolerates a Bot host outage within the grace period. */
  async authenticate(token: string): Promise<SessionIdentity> {
    if (!SESSION_TOKEN.test(token)) reject();
    const sessionHash = this.digest('session', token);
    const found = this.o.store.read((s) => {
      const v = s.sessions[sessionHash];
      const account = v && s.accounts[v.discordUserId];
      return v && account && v.expiresAt > this.now() && v.version === account.version && account.status === 'active' && this.cardSessionValid(s, v) && this.emailSessionValid(account, v) ? { account, via: v.via ?? null } : null;
    });
    if (!found) reject();
    const a = found!.account;
    const { roleIds, degraded } = await this.qualify(a.discordUserId, false, found!.via ? 'stored' : 'grace');
    const session = this.o.store.read((s) => {
      const v = s.sessions[sessionHash];
      const account = s.accounts[a.discordUserId]!;
      return v && v.expiresAt > this.now() && v.version === account.version && account.status === 'active' && this.cardSessionValid(s, v) && this.emailSessionValid(account, v) ? v : null;
    });
    if (!session) reject();
    this.recordAccess(a.discordUserId);
    const { studentId, loginEmail, mfaEnrolled, hasPasskey, deviceAlive } = this.o.store.read((s) => {
      const current = s.accounts[a.discordUserId]!;
      // The remembered browser's pass (2026-12-17) counts only while its record is still there and valid (review).
      const now = this.now();
      const hash = session!.mfaDeviceAt !== undefined ? session!.mfaDeviceHash : undefined;
      const alive = !!hash && !!current.mfa && current.mfa.devices.some((d) => d.version === current.version && d.expiresAt > now && same(d.hash, hash));
      return { studentId: this.studentIdOf(s, current), loginEmail: current.loginEmail ?? null, mfaEnrolled: !!current.mfa, hasPasskey: !!current.mfa?.passkeys.length, deviceAlive: alive };
    });
    const passwordAt = session!.passwordAt ?? session!.createdAt;
    return {
      initialLoginId: a.initialLoginId,
      discordUserId: a.discordUserId,
      studentId,
      temporaryStaff: isTemporaryStaffAccount(a),
      departments: isTemporaryStaffAccount(a) ? ['臨時スタッフ'] : this.departments(roleIds),
      admin: this.o.store.read((s) => this.isAdmin(s, a.discordUserId)),
      degraded,
      sessionKey: sessionHash,
      signInKey: session!.firstKey ?? sessionHash,
      passwordAt,
      confirmedAt: Math.max(passwordAt, hasPasskey ? (session!.passkeyAt ?? 0) : 0),
      hasPasskey,
      signIn: { previousLoginAt: session!.previousLoginAt ?? null, failedSince: session!.failedBefore ?? 0 },
      via: session!.via ?? null,
      loginEmail,
      mfaEnrolled,
      // A pass of a factor the account no longer has (removed since) does not count.
      mfaAt: mfaEnrolled ? (session!.mfaAt ?? null) : null,
      mfaMethod: mfaEnrolled ? (session!.mfaMethod ?? null) : null,
      mfaDeviceAt: mfaEnrolled && deviceAlive ? (session!.mfaDeviceAt ?? null) : null,
      mfaDeviceMethod: mfaEnrolled && deviceAlive ? (session!.mfaDeviceMethod ?? null) : null,
    };
  }

  /**
   * Whether a sign-in (`signInKey`) still stands on its device: not signed out, not past its days, and the account as it
   * was. From the stored data, for what the app sends to the device without being asked (push notifications); who may
   * know the content is decided apart from this.
   */
  signInStands(discordUserId: string, signInKey: string): boolean {
    return this.o.store.read((s) => {
      const account = s.accounts[discordUserId];
      if (!account || account.status !== 'active') return false;
      return Object.entries(s.sessions).some(
        ([key, v]) =>
          v.discordUserId === discordUserId && (v.firstKey ?? key) === signInKey && v.expiresAt > this.now() && v.version === account.version && this.cardSessionValid(s, v) && this.emailSessionValid(account, v),
      );
    });
  }

  /**
   * What a standing grant of this sign-in is tied to (an AI connection, 2026-12-18, ../mcp/): the account and its
   * version now. Null for temporary staff. The version changes with the password, a reset and a retirement, so a grant
   * ends with them like the account's sessions.
   */
  standingGrantOf(identity: SessionIdentity): { discordUserId: string; accountVersion: number } | null {
    if (identity.temporaryStaff) return null;
    return this.o.store.read((s) => {
      const a = s.accounts[identity.discordUserId];
      return a && a.status === 'active' && !isTemporaryStaffAccount(a) ? { discordUserId: a.discordUserId, accountVersion: a.version } : null;
    });
  }

  /**
   * The account behind a standing grant, checked like a session at every use: active, the version the grant was made
   * at, a committee member still (the Bot host's answer, reused and with the same grace as sessions), never temporary
   * staff, and the second factor the grant was made with still registered (`grantedAt`: one registered after the grant
   * means the factors were all removed in between, and the grant ended then). Rejects (REJECTED) when the grant no
   * longer stands; throws DEPENDENCY_UNAVAILABLE while the Bot host cannot be asked beyond the grace period.
   */
  async authenticateStanding(discordUserId: string, accountVersion: number, grantedAt: number): Promise<Omit<AccountIdentity, 'temporaryStaff'> & { mfaEnrolled: true }> {
    const standing = (s: Readonly<AccountState>): Account | null => {
      const a = s.accounts[discordUserId];
      return a && a.status === 'active' && a.version === accountVersion && !isTemporaryStaffAccount(a) && !!a.mfa && a.mfa.enrolledAt <= grantedAt ? a : null;
    };
    if (!this.o.store.read(standing)) reject();
    const { roleIds, degraded } = await this.qualify(discordUserId, false, 'grace');
    // Read again: the lookup above may have taken a while, and may itself have retired the account.
    const found = this.o.store.read((s) => {
      const a = standing(s);
      return a ? { initialLoginId: a.initialLoginId, studentId: this.studentIdOf(s, a), admin: this.isAdmin(s, a.discordUserId) } : null;
    });
    if (!found) reject();
    // The account's last access is not moved: it says when the member was here, not their assistant.
    return { initialLoginId: found!.initialLoginId, discordUserId, studentId: found!.studentId, departments: this.departments(roleIds), admin: found!.admin, degraded, mfaEnrolled: true };
  }

  /** Notes a request with a valid session, writing only when the stored time is ACCESS_RECORD_MS old or more. */
  private recordAccess(uid: string): void {
    const now = this.now();
    const stored = this.o.store.read((s) => s.accounts[uid]?.lastAccessAt ?? null);
    if (stored !== null && now - stored < ACCESS_RECORD_MS) return;
    try {
      this.o.store.transact((s) => {
        const v = s.accounts[uid];
        if (v && (v.lastAccessAt ?? 0) < now) v.lastAccessAt = now;
      });
    } catch {
      // A failed write only leaves the record behind; the request itself goes on.
    }
  }

  /** For access administrators looking into sign-ins: every account's record and pending code (no secrets). */
  accountActivity(): AccountActivity[] {
    const now = this.now();
    return this.o.store.read((s) =>
      Object.values(s.accounts).map((a) => {
        const failures24h = trimWindow(a.dailyFailures ?? [], now, DAY_MS).length;
        const p = a.pending;
        return {
          initialLoginId: a.initialLoginId,
          discordUserId: a.discordUserId,
          studentId: this.studentIdOf(s, a),
          status: a.status,
          lastLoginAt: a.lastLoginAt ?? null,
          // A sign-in is an access too: the written access may be older than a sign-in made within ACCESS_RECORD_MS.
          lastAccessAt: Math.max(a.lastAccessAt ?? 0, a.lastLoginAt ?? 0) || null,
          failedSinceLogin: a.failedSinceLogin ?? 0,
          failures24h,
          limited: a.status === 'active' && (trimWindow(a.loginFailures, now).length >= ACCOUNT_TRIES_PER_10_MIN || failures24h >= ACCOUNT_FAILURES_PER_DAY),
          pendingCode: p && p.state === 'ready' && p.expiresAt > now ? { expiresAt: p.expiresAt, bulk: p.bulk === true, attempts: p.attempts } : null,
          sessions: Object.values(s.sessions).filter((x) => x.discordUserId === a.discordUserId && x.expiresAt > now && x.version === a.version).length,
        };
      }),
    );
  }

  /** Accounts that can sign in now, from stored data without any check (for choosing people, never for authorization). */
  listActiveIdentities(): Omit<AccountIdentity, 'degraded'>[] {
    return this.o.store.read((s) =>
      Object.values(s.accounts)
        .filter((a) => a.status === 'active')
        .map((a) => ({ initialLoginId: a.initialLoginId, discordUserId: a.discordUserId, studentId: this.studentIdOf(s, a), temporaryStaff: isTemporaryStaffAccount(a), departments: isTemporaryStaffAccount(a) ? ['臨時スタッフ'] : this.departments(a.existingRoleIds), admin: this.isAdmin(s, a.discordUserId) })),
    );
  }

  /** Login IDs of the active accounts with a second factor (for showing who has none yet, never for authorization). */
  accountsWithSecondFactor(): Set<string> {
    return this.o.store.read((s) => new Set(Object.values(s.accounts).filter((a) => a.status === 'active' && !!a.mfa).map((a) => a.initialLoginId)));
  }

  /** Stored identity without any check (for showing who acted, never for authorization). */
  identityByLoginId(initialLoginId: string): Omit<AccountIdentity, 'degraded'> | null {
    const a = this.o.store.read((s) => Object.values(s.accounts).find((x) => x.initialLoginId === initialLoginId) ?? null);
    if (!a || a.status !== 'active') return null;
    const studentId = this.o.store.read((s) => this.studentIdOf(s, s.accounts[a.discordUserId]!));
    return { initialLoginId: a.initialLoginId, discordUserId: a.discordUserId, studentId, temporaryStaff: isTemporaryStaffAccount(a), departments: isTemporaryStaffAccount(a) ? ['臨時スタッフ'] : this.departments(a.existingRoleIds), admin: this.o.store.read((s) => this.isAdmin(s, a.discordUserId)) };
  }

  /**
   * Whether the member of a login ID is one now, for work in their name while they are not here (connect/: a program's
   * requests, what is told to it). The Bot host's answer, reused and with the same grace as sessions; it retires the
   * account of one who left. 'unknown': the Bot host cannot be asked beyond the grace period.
   */
  async memberStanding(initialLoginId: string): Promise<'member' | 'gone' | 'unknown'> {
    const identity = this.identityByLoginId(initialLoginId);
    if (!identity || identity.temporaryStaff) return 'gone';
    try {
      await this.qualify(identity.discordUserId, false, 'grace');
    } catch (err) {
      if (!(err instanceof AccountError)) throw err;
      return err.code === 'DEPENDENCY_UNAVAILABLE' ? 'unknown' : 'gone';
    }
    return this.identityByLoginId(initialLoginId) ? 'member' : 'gone';
  }

  /**
   * A stored account in any status (pending and retired too), without any check and without asking the Bot host: for
   * the year rollover's stocktaking of grants, never for authorization.
   */
  storedAccount(initialLoginId: string): StoredAccount | null {
    return this.o.store.read((s) => {
      const a = Object.values(s.accounts).find((x) => x.initialLoginId === initialLoginId);
      if (!a) return null;
      const temporaryStaff = isTemporaryStaffAccount(a);
      return { initialLoginId: a.initialLoginId, discordUserId: a.discordUserId, studentId: this.studentIdOf(s, a), status: a.status, memberVerifiedAt: a.memberVerifiedAt, temporaryStaff, departments: temporaryStaff ? ['臨時スタッフ'] : this.departments(a.existingRoleIds), asOf: this.now() };
    });
  }

  /** Whether this Discord user is a master now (stored data). */
  isMasterAccount(discordUserId: string): boolean {
    return this.o.store.read((s) => this.isMaster(s, discordUserId) && s.accounts[discordUserId]?.status === 'active');
  }

  /** The table of Discord roles and departments in use (2026-12-07). */
  departmentRoleTable(): DepartmentRoleTableState {
    return this.departmentRoles.current();
  }

  /** The table can be saved here (its file is set); without it the settings screen is not offered. */
  get departmentRolesSavable(): boolean {
    return this.departmentRoles.savable;
  }

  /**
   * Committee members who can sign in (no temporary staff accounts), with their roles as last seen at their last use of
   * the app: for the screen of the table, never for authorization.
   */
  departmentRoleHolders(): DepartmentRoleHolder[] {
    return this.o.store.read((s) =>
      Object.values(s.accounts)
        .filter((a) => a.status === 'active' && !isTemporaryStaffAccount(a))
        .map((a) => ({ initialLoginId: a.initialLoginId, discordUserId: a.discordUserId, studentId: this.studentIdOf(s, a), roleIds: [...a.existingRoleIds], departments: this.departments(a.existingRoleIds) })),
    );
  }

  /**
   * Every committee account in any status (no temporary staff accounts), for the roster of names (委員の氏名,
   * 2026-12-07): who may be given a name, and whose a name in the roster is. Never for authorization.
   */
  committeeAccounts(): Pick<StoredAccount, 'initialLoginId' | 'discordUserId' | 'studentId' | 'status' | 'departments'>[] {
    return this.o.store.read((s) =>
      Object.values(s.accounts)
        .filter((a) => !isTemporaryStaffAccount(a))
        .map((a) => ({ initialLoginId: a.initialLoginId, discordUserId: a.discordUserId, studentId: this.studentIdOf(s, a), status: a.status, departments: this.departments(a.existingRoleIds) })),
    );
  }

  /** The members whose departments `next` would change: their departments now and with `next` (compared as the app shows them). */
  previewDepartmentRoles(next: Readonly<Record<string, string>>): (DepartmentRoleHolder & { after: string[] })[] {
    return this.departmentRoleHolders()
      .map((h) => ({ ...h, after: this.departments(h.roleIds, next) }))
      .filter((h) => h.after.join('・') !== h.departments.join('・'));
  }

  /**
   * A master replaces the whole table of Discord roles and departments (2026-12-07); it applies at once. Refused when
   * it would put the master who saves in 臨時スタッフ: the screen would close to them, and only the server's files
   * could undo it.
   */
  setDepartmentRoles(actor: string, next: Readonly<Record<string, string>>, expectedVersion: number): DepartmentRoleTableState {
    const roleIds = this.o.store.read((s) => (this.isMaster(s, actor) && s.accounts[actor]?.status === 'active' ? [...s.accounts[actor]!.existingRoleIds] : null));
    if (!roleIds || !this.departmentRoles.savable) throw new DepartmentRoleError('forbidden');
    if (this.departments(roleIds, next).includes(TEMPORARY_STAFF_DEPARTMENT)) throw new DepartmentRoleError('locks_out');
    try {
      return this.departmentRoles.replace(next, actor, new Date(this.now()).toISOString(), expectedVersion);
    } catch (err) {
      if (err instanceof DepartmentRoleConflict) throw new DepartmentRoleError('conflict');
      throw err;
    }
  }

  /** 登録と臨時スタッフ in use (2026-12-11): the bulk issue's window, the shared accounts and the staff range. */
  authSettingsState(): AuthSettingsState {
    return this.authSettings.current();
  }

  /** 登録と臨時スタッフ can be saved here (its file is set); without it the settings screen is not offered. */
  get authSettingsSavable(): boolean {
    return this.authSettings.savable;
  }

  /** The temporary staff accounts there are (any status), with the lowest and highest of their numbers. */
  temporaryStaffSummary(): TemporaryStaffSummary {
    return this.o.store.read((s) => {
      const staff = Object.entries(s.accounts).filter(([uid]) => uid.startsWith('staff:'));
      const numbers = staff.map(([uid]) => Number(uid.slice(6))).sort((x, y) => x - y);
      return {
        total: staff.length,
        active: staff.filter(([, a]) => a.status === 'active').length,
        lowest: numbers.length ? formatStaffNumber(numbers[0]!) : null,
        highest: numbers.length ? formatStaffNumber(numbers.at(-1)!) : null,
      };
    });
  }

  /** Only an active master saves 登録と臨時スタッフ, and only where it has a file. */
  private requireAuthSettingsMaster(actor: string): void {
    const ok = this.o.store.read((s) => this.isMaster(s, actor) && s.accounts[actor]?.status === 'active');
    if (!ok || !this.authSettings.savable) throw new AuthSettingsError('forbidden');
  }

  private saveAuthSettings(patch: Parameters<AuthSettings['save']>[0], actor: string, expectedVersion: number): AuthSettingsState {
    try {
      return this.authSettings.save(patch, actor, new Date(this.now()).toISOString(), expectedVersion);
    } catch (err) {
      if (err instanceof AuthSettingsConflict) throw new AuthSettingsError('conflict');
      throw err;
    }
  }

  /**
   * A master opens the committee's bulk issue until `until` (epoch ms), at most AUTH_SETTINGS_LIMITS.bulkDays from now,
   * or closes it (null). It applies to the next request of the Bot host.
   */
  setBulkRegistration(actor: string, until: number | null, expectedVersion: number): AuthSettingsState {
    this.requireAuthSettingsMaster(actor);
    if (until !== null) {
      const now = this.now();
      if (!Number.isSafeInteger(until) || until <= now) throw new AuthSettingsError('invalid', '期限は今より後の日時にしてください。');
      if (until > now + AUTH_SETTINGS_LIMITS.bulkDays * DAY_MS) throw new AuthSettingsError('invalid', `一括登録を受け付けられるのは、今から ${AUTH_SETTINGS_LIMITS.bulkDays} 日後までです。`);
    }
    return this.saveAuthSettings({ kind: 'bulk', until }, actor, expectedVersion);
  }

  /**
   * A master replaces the list of shared Discord accounts, which may never register or sign in; it applies at once.
   * Refused when it would shut out a master (the first master too) or the one who saves: nobody could undo it here.
   */
  setSharedAccounts(actor: string, accounts: { discordUserId: string; note: string }[], expectedVersion: number): AuthSettingsState {
    this.requireAuthSettingsMaster(actor);
    const problem = sharedAccountsProblem(accounts, this.config.bootstrapDiscordUserId);
    if (problem) throw new AuthSettingsError('invalid', problem);
    const blocked = this.o.store.read((s) => accounts.filter((a) => a.discordUserId === actor || this.managersOf(s).masters.includes(a.discordUserId)).length);
    if (blocked > 0) {
      throw new AuthSettingsError('locks_out', 'マスター管理者（自分を含む）の Discord ID は入れられません。入れると、その人はログインできなくなり、この画面から戻せなくなります。');
    }
    return this.saveAuthSettings({ kind: 'shared', accounts }, actor, expectedVersion);
  }

  /**
   * A master sets the temporary staff range (null: none); it applies at once. Refused when a temporary staff account
   * would fall outside it (the account file is checked against the range at every write and at start: the app would
   * stop) and when a committee account would fall inside it — its login ID (iy-<number>, also the next 1,000 to be
   * given) or its student ID — since it would be taken for temporary staff.
   */
  setTemporaryStaffRange(actor: string, range: readonly [number, number] | null, expectedVersion: number): AuthSettingsState {
    this.requireAuthSettingsMaster(actor);
    if (range && (range[0] > range[1] || range[1] - range[0] + 1 > AUTH_SETTINGS_LIMITS.staffRangeSize)) {
      throw new AuthSettingsError('invalid', `番号帯は ${AUTH_SETTINGS_LIMITS.staffRangeSize.toLocaleString('ja-JP')} 個までです。`);
    }
    const inRange = (n: number) => range !== null && n >= range[0] && n <= range[1];
    const found = this.o.store.read((s) => {
      let outside = 0;
      let inside = 0;
      for (const [uid, a] of Object.entries(s.accounts)) {
        if (uid.startsWith('staff:')) {
          if (!inRange(Number(uid.slice(6)))) outside += 1;
          continue;
        }
        const login = /^iy-(\d{8})$/.exec(a.initialLoginId);
        const studentId = a.status === 'retired' ? null : this.studentIdOf(s, a);
        if ((login && inRange(Number(login[1]))) || (studentId && /^\d{8}$/.test(studentId) && inRange(Number(studentId)))) inside += 1;
      }
      return { outside, inside, nextLoginNumber: s.nextInitialId };
    });
    if (found.outside > 0) {
      throw new AuthSettingsError(
        'staff_outside',
        range === null
          ? `臨時スタッフのアカウントが ${found.outside} 件あるため、番号帯を解除できません。`
          : `今ある臨時スタッフのアカウントのうち ${found.outside} 件が、この番号帯から外れます。外れるアカウントがあるとアプリがアカウントの保存ファイルを読めなくなるため、保存できません。今ある番号をすべて含む番号帯にしてください。`,
      );
    }
    if (found.inside > 0) {
      throw new AuthSettingsError('members_inside', `この番号帯には、委員のログイン ID か学籍番号が ${found.inside} 件入ります。その委員が臨時スタッフとして扱われてしまうため、保存できません。実在の学籍番号と重ならない番号帯を選んでください。`);
    }
    if (range && range[0] < found.nextLoginNumber + 1000) {
      throw new AuthSettingsError(
        'members_inside',
        `この番号帯は、これから登録する委員のログイン ID（iy- のあとの番号。次は ${formatStaffNumber(found.nextLoginNumber)}）に近すぎます。始まりを ${formatStaffNumber(found.nextLoginNumber + 1000)} 以上にしてください。`,
      );
    }
    return this.saveAuthSettings({ kind: 'staff', range }, actor, expectedVersion);
  }

  /**
   * Makes the committee member `uid` a master again (2026-12-11), for when nobody can open the settings any more. Only
   * from the operator's tool (restore-master.ts, at the start of the app), never over HTTP. Refused for an account that
   * is not there, is temporary staff, or cannot sign in. Recorded in the masters' history as done by the tool.
   */
  restoreMaster(uid: string, beforeWrite: () => void = () => undefined): { result: 'restored' | 'already'; initialLoginId: string } {
    const check = (s: Readonly<AccountState>) => {
      const target = s.accounts[uid];
      if (!UID.test(uid) || !target || isTemporaryStaffAccount(target)) throw new AccessManagerError('not_found');
      if (target.status !== 'active') throw new AccessManagerError('inactive');
      return { initialLoginId: target.initialLoginId, already: this.isMaster(s, uid) };
    };
    const { initialLoginId, already } = this.o.store.read(check);
    if (already) return { result: 'already', initialLoginId };
    beforeWrite();
    this.o.store.transact((s) => {
      check(s);
      const m = structuredClone(this.managersOf(s));
      const before = roleIn(m, uid);
      m.masters = [...m.masters, uid];
      m.setters = m.setters.filter((u) => u !== uid);
      m.version += 1;
      m.history = [...m.history, { at: this.now(), actor: uid, target: uid, before, after: 'master', via: 'restore' } satisfies AccessManagerChange].slice(-ACCESS_MANAGER_HISTORY);
      s.accessManagers = m;
    });
    return { result: 'restored', initialLoginId };
  }

  /**
   * Who manages access, for the settings screen: every committee account that can sign in, and any other account that
   * still holds a role, with that role. Stored data only (roles of the stored Discord roles), never for authorization.
   */
  accessManagers(): AccessManagerOverview {
    return this.o.store.read((s) => {
      const m = this.managersOf(s);
      const people = Object.values(s.accounts)
        .filter((a) => !isTemporaryStaffAccount(a) && (a.status === 'active' || m.masters.includes(a.discordUserId) || m.setters.includes(a.discordUserId)))
        .map((a) => ({
          initialLoginId: a.initialLoginId,
          discordUserId: a.discordUserId,
          studentId: this.studentIdOf(s, a),
          status: a.status,
          departments: this.departments(a.existingRoleIds),
          role: roleIn(m, a.discordUserId),
        }));
      return { version: m.version, people, history: [...m.history].reverse() };
    });
  }

  /**
   * A master sets one committee member's role: master, setter or none. Only masters may do this, for masters too;
   * the last master cannot be removed.
   */
  setAccessManager(actor: string, input: { initialLoginId: string; role: AccessManagerRole | 'none'; expectedVersion: number }): void {
    this.o.store.transact((s) => {
      if (!this.isMaster(s, actor) || s.accounts[actor]?.status !== 'active') throw new AccessManagerError('forbidden');
      const m = structuredClone(this.managersOf(s));
      if (input.expectedVersion !== m.version) throw new AccessManagerError('conflict');
      const target = Object.values(s.accounts).find((a) => a.initialLoginId === input.initialLoginId);
      if (!target || isTemporaryStaffAccount(target)) throw new AccessManagerError('not_found');
      const uid = target.discordUserId;
      const before = roleIn(m, uid);
      if (before === input.role) return;
      if (input.role !== 'none' && target.status !== 'active') throw new AccessManagerError('inactive');
      m.masters = m.masters.filter((u) => u !== uid);
      m.setters = m.setters.filter((u) => u !== uid);
      if (input.role === 'master') m.masters.push(uid);
      if (input.role === 'setter') m.setters.push(uid);
      if (m.masters.length === 0) throw new AccessManagerError('last_master');
      m.version += 1;
      m.history = [...m.history, { at: this.now(), actor, target: uid, before, after: input.role }].slice(-ACCESS_MANAGER_HISTORY);
      s.accessManagers = m;
    });
  }

  /** Committee accounts that can sign in, with their login e-mail (stored data; for access administrators). */
  loginEmails(): LoginEmailEntry[] {
    return this.o.store.read((s) =>
      Object.values(s.accounts)
        .filter((a) => a.status === 'active' && !isTemporaryStaffAccount(a))
        .map((a) => ({
          initialLoginId: a.initialLoginId,
          discordUserId: a.discordUserId,
          studentId: this.studentIdOf(s, a),
          departments: this.departments(a.existingRoleIds),
          email: a.loginEmail ?? null,
          setAt: a.loginEmailSetAt ?? null,
          setBy: a.loginEmailSetBy ?? null,
          admin: this.isAdmin(s, a.discordUserId),
          shared: !!a.loginEmail && !!this.o.sharedLoginEmail?.(a.loginEmail),
        })),
    );
  }

  /**
   * Registers login e-mail addresses from the committee roster (access administrators only). Each entry names an
   * active committee account by its login ID (student ID or iy- ID) and gives an address, or '' to remove it. Lines
   * with a problem are left out and the others are applied together; `apply` false only says what would happen.
   * Removing or changing an address ends the sessions that were opened with the old one. The address of another
   * access administrator is changed by masters only. A committee mailbox's or a group's address is refused (2026-12-11).
   */
  setLoginEmails(actor: string, entries: { loginId: string; email: string }[], apply: boolean): LoginEmailChange[] {
    const run = (s: AccountState): LoginEmailChange[] => {
      const me = s.accounts[actor];
      if (!me || me.status !== 'active' || !this.isAdmin(s, actor)) throw new AccessManagerError('forbidden');
      const now = this.now();
      const accounts = new Set<string>();
      const emails = new Set<string>();
      return entries.map((e, i): LoginEmailChange => {
        const typed = e.email.normalize('NFKC').trim();
        const target = this.findByLoginId(s, e.loginId);
        const base = { line: i + 1, loginId: e.loginId.trim(), email: typed };
        if (!target || target.status !== 'active' || isTemporaryStaffAccount(target)) return { ...base, account: null, discordUserId: null, outcome: 'unknown_account' };
        const found = { ...base, account: target.initialLoginId, discordUserId: target.discordUserId };
        // Whoever sets an address can sign in as that account: another access administrator's (a master's too) is
        // changed by a master only, so a setter cannot become a master this way.
        if (target.discordUserId !== actor && this.isAdmin(s, target.discordUserId) && !this.isMaster(s, actor)) return { ...found, outcome: 'protected' };
        const email = typed === '' ? null : normalizeLoginEmail(typed);
        if (typed !== '' && !email) return { ...found, outcome: 'invalid_email' };
        if (accounts.has(target.discordUserId) || (email !== null && emails.has(email))) return { ...found, outcome: 'duplicate_in_input' };
        accounts.add(target.discordUserId);
        if (email !== null) emails.add(email);
        if ((target.loginEmail ?? null) === email) return { ...found, email: email ?? '', outcome: 'unchanged' };
        // A committee mailbox or a group (2026-12-11) is not registered; one registered before stays (unchanged above).
        if (email !== null && this.o.sharedLoginEmail?.(email)) return { ...found, email, outcome: 'shared_address' };
        if (email !== null && Object.values(s.accounts).some((o) => o.discordUserId !== target.discordUserId && o.status !== 'retired' && o.loginEmail === email)) return { ...found, outcome: 'taken' };
        target.loginEmail = email;
        target.loginEmailSetAt = now;
        target.loginEmailSetBy = actor;
        return { ...found, email: email ?? '', outcome: email ? 'set' : 'cleared' };
      });
    };
    if (!apply) return this.o.store.read((s) => run(structuredClone(s) as AccountState));
    const changes = this.o.store.transact(run);
    for (const c of changes) if (c.outcome === 'set' || c.outcome === 'cleared') this.log('login_email_changed', { account: c.account, reason: c.outcome });
    return changes;
  }

  /** The password typed again on a signed-in device; counted and limited like a sign-in. */
  private async withVerifiedPassword(token: string, password: string, client: string | null): Promise<{ account: Account; sessionHash: string; signIn: SignInRecord; start: { via: SessionVia; emailRef: string } | null }> {
    const identity = await this.authenticate(token);
    await this.qualify(identity.discordUserId, true, identity.via ? 'stored' : 'grace');
    const sessionHash = this.digest('session', token);
    const started = this.o.store.read((s) => s.sessions[sessionHash] ?? null);
    const start = started?.via && started.emailRef ? { via: started.via, emailRef: started.emailRef } : null;
    const account = this.o.store.read((s) => s.accounts[identity.discordUserId]!);
    const permitted = this.takeTry(identity.discordUserId, null);
    if (permitted !== 'ok') {
      this.log('login_blocked', { account: account.initialLoginId, client, reason: 'account_limit' });
      throw new AccountError('RATE_LIMITED');
    }
    if (typeof password !== 'string' || password.length > 1024 || !(await this.hasher.verify(password, account.password))) {
      this.countWrongPassword(identity.discordUserId);
      this.log('password_failed', { account: account.initialLoginId, client, reason: 'wrong_password' });
      reject();
    }
    this.o.store.transact((s) => {
      s.accounts[identity.discordUserId]!.loginFailures = [];
    });
    return { account, sessionHash, signIn: identity.signIn, start };
  }

  /** New password; every session of the account ends and this device gets a new one. */
  async changePassword(input: { sessionToken: string; currentPassword: string; newPassword: string; client?: string | null }): Promise<{ sessionToken: string }> {
    if (checkPasswordPolicy(input.newPassword, null)) reject();
    const { account, sessionHash, signIn, start } = await this.withVerifiedPassword(input.sessionToken, input.currentPassword, input.client ?? null);
    const hash = await this.hasher.hash(input.newPassword);
    return this.o.store.transact((s) => {
      const v = s.accounts[account.discordUserId]!;
      if (v.version !== account.version || v.status !== 'active') reject();
      v.password = hash;
      v.version += 1;
      const firstKey = s.sessions[sessionHash]?.firstKey ?? sessionHash;
      for (const [key, se] of Object.entries(s.sessions)) if (se.discordUserId === v.discordUserId) delete s.sessions[key];
      return { sessionToken: this.newSession(s, v, signIn, start, firstKey) };
    });
  }

  /**
   * The password typed again on a signed-in device (the mail screens ask for it after a period without
   * use). The session is replaced by a new one, whose creation time marks this entry.
   */
  async reauthenticate(input: { sessionToken: string; password: string; client?: string | null }): Promise<{ sessionToken: string }> {
    const { account, sessionHash, signIn, start } = await this.withVerifiedPassword(input.sessionToken, input.password, input.client ?? null);
    return this.o.store.transact((s) => {
      const v = s.accounts[account.discordUserId]!;
      const old = s.sessions[sessionHash];
      if (v.version !== account.version || v.status !== 'active' || !old) reject();
      delete s.sessions[sessionHash];
      const sessionToken = this.newSession(s, v, signIn, start, old!.firstKey ?? sessionHash);
      // The same device: a second factor passed here still counts (the password typed again does not undo it).
      if (old!.mfaAt !== undefined) Object.assign(s.sessions[this.digest('session', sessionToken)]!, { mfaAt: old!.mfaAt, mfaMethod: old!.mfaMethod });
      if (old!.mfaDeviceAt !== undefined) Object.assign(s.sessions[this.digest('session', sessionToken)]!, { mfaDeviceAt: old!.mfaDeviceAt, mfaDeviceHash: old!.mfaDeviceHash, ...(old!.mfaDeviceMethod ? { mfaDeviceMethod: old!.mfaDeviceMethod } : {}) });
      return { sessionToken };
    });
  }

  /** Sets or corrects the student ID used to sign in (password required). */
  async setStudentId(input: { sessionToken: string; password: string; studentId: string; client?: string | null }): Promise<void> {
    const studentId = normalizeStudentId(input.studentId);
    if (!studentId) throw new AccountError('REJECTED');
    const { account } = await this.withVerifiedPassword(input.sessionToken, input.password, input.client ?? null);
    this.o.store.transact((s) => {
      if (this.studentIdTaken(s, account.discordUserId, studentId)) throw new AccountError('STUDENT_ID_TAKEN');
      // A temporary staff account's number is its identity; it cannot be changed.
      if (isTemporaryStaffAccount(account) && account.studentId !== studentId) reject();
      s.accounts[account.discordUserId]!.studentId = studentId;
    });
  }

  private cardState(s: AccountState): CardAuthState {
    return s.cardAuth ??= { cards: {}, devices: {}, events: [] };
  }

  private cardEvent(s: AccountState, kind: string, actor: string, subject: string, id: string): void {
    const state = this.cardState(s);
    state.events.push({ at: this.now(), kind, actor, subject, id });
    // Records contain public IDs only, never card URLs, cookie secrets or IDm.
    state.events = state.events.slice(-2000);
  }

  private cardSessionValid(s: Readonly<AccountState>, session: import('./store.js').Session): boolean {
    if (!session.cardId) return true;
    const state = s.cardAuth;
    const c = state?.cards[session.cardId];
    const device = Object.values(state?.devices ?? {}).find(d => d.id === session.deviceId);
    return !!c && c.discordUserId === session.discordUserId && c.version === session.version && c.revokedAt === null && c.activatedAt !== null && c.expiresAt > this.now() && !!device && device.expiresAt > this.now() && device.grants[session.discordUserId] === session.version;
  }

  /** A recent password sign-in is enough for setup; card sessions never satisfy this proof. */
  private async cardProof(token: string, password?: string): Promise<{ account: Account; sessionHash: string }> {
    const identity = await this.authenticate(token);
    if (password !== undefined) return this.withVerifiedPassword(token, password, null);
    if (identity.passwordAt <= this.now() - 300_000) throw new CardAuthError('card_forbidden');
    await this.qualify(identity.discordUserId, true);
    return { account: this.o.store.read(s => s.accounts[identity.discordUserId]!), sessionHash: identity.sessionKey };
  }

  private checkCardProof(s: AccountState, proof: { account: Account; sessionHash: string }, admin = false): Account {
    const a = s.accounts[proof.account.discordUserId];
    const se = s.sessions[proof.sessionHash];
    if (!a || a.status !== 'active' || a.version !== proof.account.version || !se || se.expiresAt <= this.now() || se.version !== a.version || !this.cardSessionValid(s, se) || (admin && !this.isAdmin(s, a.discordUserId))) throw new CardAuthError('card_forbidden');
    return a;
  }

  async registerCardDevice(token: string, deviceToken: string | null, label: string, password?: string): Promise<string> {
    const proof = await this.cardProof(token, password);
    if (!label.trim() || label.length > 80) reject();
    const existing = deviceToken && SESSION_TOKEN.test(deviceToken) ? deviceToken : null;
    const valid = existing && this.o.store.read(s => (s.cardAuth?.devices[this.digest('card-device', existing)]?.expiresAt ?? 0) > this.now());
    const secret = valid ? existing! : randomBytes(32).toString('base64url');
    this.o.store.transact(s => {
      const a = this.checkCardProof(s, proof);
      const state = this.cardState(s);
      const key = this.digest('card-device', secret);
      const count = Object.values(state.devices).filter(d => d.expiresAt > this.now() && d.grants[a.discordUserId] === a.version).length;
      if (count >= MAX_CARD_DEVICES_PER_ACCOUNT && state.devices[key]?.grants[a.discordUserId] !== a.version) throw new CardAuthError('card_limit');
      const d = state.devices[key] ?? { id: randomBytes(16).toString('hex'), label: label.trim(), expiresAt: 0, grants: {} };
      d.label = label.trim();
      d.expiresAt = this.now() + DEVICE_DAYS * DAY_MS;
      d.grants[a.discordUserId] = a.version;
      state.devices[key] = d;
      this.cardEvent(s, 'device_registered', a.discordUserId, a.discordUserId, d.id);
    });
    return secret;
  }

  async loginCardSettings(token: string, deviceToken: string | null): Promise<CardSettings> {
    const actor = await this.authenticate(token);
    return this.o.store.read(s => {
      const state = s.cardAuth;
      const current = deviceToken ? state?.devices[this.digest('card-device', deviceToken)] : undefined;
      return {
        cards: Object.values(state?.cards ?? {}).filter(c => actor.admin || c.discordUserId === actor.discordUserId).map(c => cardView(c, s.accounts[c.discordUserId]!.initialLoginId, this.now(), s.accounts[c.discordUserId]!.version)),
        devices: Object.values(state?.devices ?? {}).filter(d => d.expiresAt > this.now() && d.grants[actor.discordUserId] === s.accounts[actor.discordUserId]!.version).map(d => ({ id: d.id, label: d.label, expiresAt: d.expiresAt, current: d.id === current?.id })),
        deviceRegistered: !!current && current.expiresAt > this.now() && current.grants[actor.discordUserId] === s.accounts[actor.discordUserId]!.version,
        people: actor.admin ? Object.values(s.accounts).filter(a => a.status === 'active').map(a => ({ account: a.initialLoginId, name: this.studentIdOf(s, a) ?? a.initialLoginId })) : [],
      };
    });
  }

  async issueLoginCard(token: string, account: string, label: string, password?: string): Promise<{ id: string; secret: string }> {
    const proof = await this.cardProof(token, password);
    if (!label.trim() || label.length > 80) reject();
    const id = randomBytes(16).toString('hex');
    const secret = randomBytes(32).toString('base64url');
    this.o.store.transact(s => {
      const actor = this.checkCardProof(s, proof, true);
      const target = Object.values(s.accounts).find(a => a.initialLoginId === account && a.status === 'active');
      if (!target) reject();
      const state = this.cardState(s);
      if (Object.values(state.cards).filter(c => c.discordUserId === target!.discordUserId && c.revokedAt === null && c.version === target!.version && c.expiresAt > this.now()).length >= MAX_CARDS_PER_ACCOUNT) throw new CardAuthError('card_limit');
      state.cards[id] = { id, tokenHash: this.digest('login-card', secret), discordUserId: target!.discordUserId, version: target!.version, label: label.trim(), createdAt: this.now(), expiresAt: this.now() + 600_000, lastUsedAt: null, activatedAt: null, revokedAt: null };
      this.cardEvent(s, 'card_issued_pending', actor.discordUserId, target!.discordUserId, id);
    });
    return { id, secret };
  }

  async activateLoginCard(token: string, id: string, password?: string): Promise<void> {
    const proof = await this.cardProof(token, password);
    this.o.store.transact(s => {
      const actor = this.checkCardProof(s, proof, true);
      const c = this.cardState(s).cards[id];
      if (!c || c.revokedAt !== null || c.activatedAt !== null || c.expiresAt <= this.now() || s.accounts[c.discordUserId]?.status !== 'active' || s.accounts[c.discordUserId]?.version !== c.version) throw new CardAuthError('card_rejected');
      c.activatedAt = this.now();
      c.expiresAt = this.now() + CARD_DAYS * DAY_MS;
      this.cardEvent(s, 'card_activated', actor.discordUserId, c.discordUserId, id);
    });
  }

  async revokeLoginCard(token: string, id: string): Promise<void> {
    const identity = await this.authenticate(token);
    this.o.store.transact(s => {
      const a = s.accounts[identity.discordUserId]!;
      const se = s.sessions[identity.sessionKey];
      const c = this.cardState(s).cards[id];
      if (!se || se.version !== a.version || se.expiresAt <= this.now() || !this.cardSessionValid(s, se) || !c || (c.discordUserId !== identity.discordUserId && !this.isAdmin(s, a.discordUserId))) throw new CardAuthError('card_forbidden');
      c.revokedAt ??= this.now();
      for (const [key, session] of Object.entries(s.sessions)) if (session.cardId === id) delete s.sessions[key];
      this.cardEvent(s, 'card_revoked', identity.discordUserId, c.discordUserId, id);
    });
  }

  async revokeCardDevice(token: string, id: string): Promise<void> {
    const identity = await this.authenticate(token);
    this.o.store.transact(s => {
      const a = s.accounts[identity.discordUserId]!;
      const se = s.sessions[identity.sessionKey];
      if (!se || se.version !== a.version || se.expiresAt <= this.now() || !this.cardSessionValid(s, se)) throw new CardAuthError('card_forbidden');
      const d = Object.values(this.cardState(s).devices).find(d => d.id === id);
      if (!d || !d.grants[identity.discordUserId]) throw new CardAuthError('card_forbidden');
      delete d.grants[identity.discordUserId];
      for (const [key, v] of Object.entries(s.sessions)) if (v.deviceId === id && v.discordUserId === identity.discordUserId) delete s.sessions[key];
      this.cardEvent(s, 'device_revoked', identity.discordUserId, identity.discordUserId, id);
    });
  }

  async loginWithCard(secret: string, deviceToken: string | null, currentToken: string | null, switchAccount = false): Promise<{ sessionToken: string }> {
    if (!SESSION_TOKEN.test(secret)) throw new CardAuthError('card_rejected');
    const hash = this.digest('login-card', secret);
    const card = this.o.store.read(s => Object.values(s.cardAuth?.cards ?? {}).find(c => c.tokenHash === hash));
    if (!card || card.revokedAt !== null || card.activatedAt === null || card.expiresAt <= this.now()) throw new CardAuthError('card_rejected');
    if (!deviceToken || !SESSION_TOKEN.test(deviceToken)) throw new CardAuthError('device_required');
    const deviceKey = this.digest('card-device', deviceToken);
    const eligible = this.o.store.read(s => {
      const a = s.accounts[card.discordUserId];
      const d = s.cardAuth?.devices[deviceKey];
      return a && a.status === 'active' && a.version === card.version && d && d.expiresAt > this.now() && d.grants[a.discordUserId] === a.version;
    });
    if (!eligible) throw new CardAuthError('device_required');
    await this.qualify(card.discordUserId, true);
    return this.o.store.transact(s => {
      const a = s.accounts[card.discordUserId]!;
      const c = s.cardAuth!.cards[card.id]!;
      const d = s.cardAuth!.devices[deviceKey];
      if (!d || !this.cardSessionValid(s, { discordUserId: card.discordUserId, version: card.version, createdAt: 0, expiresAt: 0, cardId: card.id, deviceId: d.id }) || a.status !== 'active' || a.version !== card.version) throw new CardAuthError('card_rejected');
      const oldKey = currentToken && SESSION_TOKEN.test(currentToken) ? this.digest('session', currentToken) : null;
      const old = oldKey ? s.sessions[oldKey] : null;
      if (old && old.expiresAt > this.now() && old.discordUserId !== a.discordUserId && !switchAccount) throw new CardAuthError('account_switch');
      const continues = old && old.expiresAt > this.now() && old.discordUserId === a.discordUserId ? (old.firstKey ?? oldKey) : null;
      const sessionToken = this.newSession(s, a, { previousLoginAt: a.lastLoginAt ?? null, failedSince: a.failedSinceLogin ?? 0 }, null, continues);
      Object.assign(s.sessions[this.digest('session', sessionToken)]!, { cardId: c.id, deviceId: d.id, passwordAt: 0 });
      if (oldKey) delete s.sessions[oldKey];
      c.lastUsedAt = this.now();
      this.cardEvent(s, 'card_login', a.discordUserId, a.discordUserId, c.id);
      return { sessionToken };
    });
  }

  // ---- The second factor (2026-12-12)

  private deviceHash(uid: string, deviceToken: string): string {
    return this.digest('mfa-device', uid, deviceToken);
  }

  /** The account has a second factor and this browser (its device cookie) was not remembered for it. */
  private secondFactorNeeded(uid: string, deviceToken: string | null): boolean {
    return this.o.store.read((s) => {
      const a = s.accounts[uid];
      if (!a?.mfa) return false;
      return !this.rememberedDevice(a, deviceToken);
    });
  }

  /** The account's remembered browser this device cookie names, still valid; null when none. */
  private rememberedDevice(a: Account, deviceToken: string | null): MfaRememberedDevice | null {
    if (!a.mfa || !deviceToken || !SESSION_TOKEN.test(deviceToken)) return null;
    const hash = this.deviceHash(a.discordUserId, deviceToken);
    const now = this.now();
    return a.mfa.devices.find((d) => d.version === a.version && d.expiresAt > now && same(d.hash, hash)) ?? null;
  }

  private passkeyRequest(mfa: AccountMfa, rp: RelyingParty, challenge: string, userVerification: PasskeyRequestOptions['userVerification'] = 'preferred'): PasskeyRequestOptions {
    return {
      challenge,
      rpId: rp.id,
      allowCredentials: mfa.passkeys.map((p) => ({ id: p.id, type: 'public-key' as const, ...(p.transports.length ? { transports: p.transports } : {}) })),
      userVerification,
      timeout: PASSKEY_TIMEOUT_MS,
    };
  }

  /**
   * A code to the login e-mail can pass the second factor (2026-12-17): the account has a passkey or an authenticator app,
   * a login e-mail, and login by e-mail is on; and the session did not begin with an e-mail code (`via`; a waiting sign-in
   * always follows the password), or one mailbox would pass both steps.
   */
  private emailFactorAvailable(a: Account | undefined, via: SessionVia | null): boolean {
    const mfa = a?.mfa;
    if (!a || !mfa || (!mfa.passkeys.length && !mfa.totp) || isTemporaryStaffAccount(a)) return false;
    return this.emailLoginEnabled && !!a.loginEmail && via !== 'email_code';
  }

  /** The ways the account can pass its second factor now, on a session that began as `via` (null: with the password). */
  private methodsOf(a: Account, via: SessionVia | null): MfaFactorKind[] {
    const mfa = a.mfa!;
    return [
      ...(mfa.passkeys.length ? ['passkey' as const] : []),
      ...(mfa.totp ? ['totp' as const] : []),
      ...(this.emailFactorAvailable(a, via) ? ['email' as const] : []),
      // Backup codes given out before 2026-12-17 work until used; no new ones are made.
      ...(mfa.backupCodes.length ? ['backup' as const] : []),
    ];
  }

  private emailFactorDigest(scope: EmailFactorScope, id: string, uid: string, code: string): string {
    return this.digest('mfa-email-factor', scope, id, uid, code);
  }

  /**
   * Sends a new code to the login e-mail for one step (the sign-in waiting, a session, a setup). `forget` drops the code
   * sent before for it, once this one is sure to be sent (a refused resend leaves the earlier code working). Counted in the
   * account's code mails. Returns the code waiting (its digest) and the address's hint.
   */
  private async sendEmailFactor(uid: string, scope: EmailFactorScope, id: string, via: SessionVia | null, until: number, client: string | null, forget: () => void): Promise<{ code: PendingEmailFactor; emailHint: string }> {
    const a = this.o.store.read((s) => s.accounts[uid]);
    if (!a || a.status !== 'active' || !this.emailFactorAvailable(a, via)) throw new MfaError('email_unavailable');
    if (!this.takeEmailSend(uid)) {
      this.log('email_code_failed', { account: a.initialLoginId, client, reason: 'account_limit' });
      throw new AccountError('RATE_LIMITED', 'code_mail');
    }
    // Before the mail is awaited: the earlier code stops working even when this one then fails to go.
    forget();
    const now = this.now();
    const expiresAt = Math.min(now + MFA_EMAIL_CODE_MS, until);
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    try {
      await this.o.emailCode!({ to: a.loginEmail!, code, minutes: Math.max(1, Math.floor((expiresAt - now) / 60_000)), purpose: 'mfa_factor' });
    } catch {
      this.log('email_code_failed', { account: a.initialLoginId, client, reason: 'send_failed' });
      throw new MfaError('send_failed');
    }
    this.log('email_code_issued', { account: a.initialLoginId, client, reason: 'mfa_email_code' });
    return { code: { hash: this.emailFactorDigest(scope, id, uid, code), emailRef: this.emailRef(a.loginEmail!), expiresAt, attempts: 0 }, emailHint: maskEmail(a.loginEmail!) };
  }

  private pendMfaLogin(uid: string, version: number, start: PendingMfaLogin['start'], rp: RelyingParty | null): MfaLoginChallenge {
    const now = this.now();
    for (const [id, p] of this.mfaLogins) if (p.expiresAt <= now) this.mfaLogins.delete(id);
    if (this.mfaLogins.size >= MFA_PENDING_MAX) throw new AccountError('RATE_LIMITED');
    const account = this.o.store.read((s) => s.accounts[uid]!);
    const mfa = account.mfa!;
    const challengeId = `mf_${randomBytes(16).toString('hex')}`;
    const binding = randomBytes(32).toString('base64url');
    const passkeyChallenge = mfa.passkeys.length && rp ? randomBytes(32).toString('base64url') : null;
    this.mfaLogins.set(challengeId, { bindingHash: this.digest('mfa-binding', challengeId, binding), uid, version, start, passkeyChallenge, rp, expiresAt: now + MFA_LOGIN_MS, attempts: 0, emailCode: null });
    return {
      challengeId,
      binding,
      expiresInSeconds: MFA_LOGIN_MS / 1000,
      // The password was just typed here: the e-mail code is offered (a sign-in with the address and the password too).
      methods: this.methodsOf(account, null).filter((m) => m !== 'passkey' || passkeyChallenge),
      passkey: passkeyChallenge && rp ? this.passkeyRequest(mfa, rp, passkeyChallenge) : null,
    };
  }

  /**
   * Checks one second factor of `uid` inside a write: a code of the authenticator app (a step after the last one used),
   * the code sent to the login e-mail for this step (used up now), an unused backup code (used up now), or a passkey's
   * signature over `passkeyChallenge` (with `personChecked`, only one made after the device checked the person). Returns
   * how it was passed, or null when it is wrong. What it uses up is written with the rest of the write.
   */
  private checkFactor(s: AccountState, uid: string, factor: SecondFactor, passkeyChallenge: string | null, rp: RelyingParty | null, email: EmailFactorCheck | null = null, personChecked = false): MfaMethod | null {
    const a = s.accounts[uid];
    const mfa = a?.mfa;
    if (!a || !mfa) return null;
    if (factor.method === 'email') {
      const pending = email?.code;
      if (!email || !pending || !this.emailFactorAvailable(a, email.via)) return null;
      if (pending.expiresAt <= this.now() || pending.attempts >= EMAIL_CODE_TRIES || !same(this.emailRef(a.loginEmail!), pending.emailRef)) return null;
      const code = typeof factor.code === 'string' ? factor.code.normalize('NFKC').trim() : '';
      if (!/^\d{8}$/.test(code) || !same(pending.hash, this.emailFactorDigest(email.scope, email.id, uid, code))) {
        pending.attempts += 1;
        return null;
      }
      // Used once: gone wherever it is kept.
      pending.expiresAt = 0;
      // RFC 8176: a one-time code.
      return 'otp';
    }
    if (factor.method === 'totp') {
      if (!mfa.totp || typeof factor.code !== 'string') return null;
      const secret = openSecret(this.config.pepper, uid, mfa.totp.secret);
      if (!secret) return null;
      const step = matchTotp(secret, factor.code, this.now(), mfa.totp.lastStep);
      if (step === null) return null;
      mfa.totp.lastStep = step;
      return 'otp';
    }
    if (factor.method === 'backup') {
      const code = typeof factor.code === 'string' ? normalizeBackupCode(factor.code) : null;
      if (!code) return null;
      const digest = backupCodeDigest(this.config.pepper, uid, code);
      const index = mfa.backupCodes.findIndex((c) => same(c, digest));
      if (index < 0) return null;
      mfa.backupCodes.splice(index, 1);
      return 'otp';
    }
    if (factor.method !== 'passkey' || !passkeyChallenge || !rp || !factor.credential || typeof factor.credential !== 'object') return null;
    const passkey = mfa.passkeys.find((p) => p.id === factor.credential.rawId);
    if (!passkey) return null;
    try {
      const verified = verifyAssertion(factor.credential, { challenge: passkeyChallenge, origin: rp.origin, rpId: rp.id, userHandle: mfa.userHandle }, { credentialId: passkey.id, ...passkeyKey(passkey), signCount: passkey.signCount });
      passkey.signCount = verified.signCount;
      if (personChecked && !verified.userVerified) return null;
      passkey.lastUsedAt = this.now();
      // RFC 8176: a key that may be copied to the person's other devices is software-held.
      return passkey.backupEligible || verified.backupEligible ? 'swk' : 'hwk';
    } catch (err) {
      // A malformed answer is a wrong factor whatever broke (it is counted, never a server error).
      if (!(err instanceof WebAuthnError)) console.error('パスキーの検証で想定外の例外がありました（誤りとして扱います）。');
      return null;
    }
  }

  /** A wrong second factor: counted toward its own daily limit and the account's (the log says which). */
  private countWrongFactor(uid: string): void {
    this.o.store.transact((s) => {
      const v = s.accounts[uid];
      if (!v) return;
      v.dailyFailures = [...trimWindow(v.dailyFailures ?? [], this.now(), DAY_MS), this.now()];
      v.mfaFailures = [...trimWindow(v.mfaFailures ?? [], this.now(), DAY_MS), this.now()];
    });
  }

  /** A wrong e-mail code of a setup: the account's daily tries only (it is not a second factor). */
  private countWrongCode(uid: string): void {
    this.o.store.transact((s) => {
      const v = s.accounts[uid];
      if (v) v.dailyFailures = [...trimWindow(v.dailyFailures ?? [], this.now(), DAY_MS), this.now()];
    });
  }

  /** The account took MFA_FAILURES_PER_DAY wrong second factors in the last 24 hours: no more tries until they age. */
  private secondFactorLimited(uid: string): boolean {
    return this.o.store.read((s) => trimWindow(s.accounts[uid]?.mfaFailures ?? [], this.now(), DAY_MS).length >= MFA_FAILURES_PER_DAY);
  }

  /** Inside a write: a second factor passed, so its count of wrong ones starts again. */
  private factorPassed(s: AccountState, uid: string): void {
    const v = s.accounts[uid];
    if (!v) return;
    v.loginFailures = [];
    if (v.mfaFailures?.length) v.mfaFailures = [];
  }

  /** Remembers this browser for the account's second factor (30 days); returns the device cookie's secret to set. */
  private rememberDevice(s: AccountState, uid: string, deviceToken: string | null, method: MfaMethod): string {
    const a = s.accounts[uid]!;
    // A new secret every time (review): a value someone read or planted on a shared computer before is not the one kept.
    const old = deviceToken && SESSION_TOKEN.test(deviceToken) ? this.deviceHash(uid, deviceToken) : null;
    const token = randomBytes(32).toString('base64url');
    const now = this.now();
    const hash = this.deviceHash(uid, token);
    const kept = a.mfa!.devices.filter((d) => d.version === a.version && d.expiresAt > now && !(old && same(d.hash, old))).sort((x, y) => x.expiresAt - y.expiresAt);
    while (kept.length >= MFA_MAX_DEVICES) kept.shift();
    a.mfa!.devices = [...kept, { hash, version: a.version, expiresAt: now + MFA_REMEMBER_DAYS * DAY_MS, method }];
    return token;
  }

  /**
   * The second factor of a password sign-in, in the browser that started it. The session starts only now; the browser is
   * remembered for 30 days (`deviceToken` is the device cookie's secret to set).
   */
  async completeMfaLogin(input: { challengeId: string; binding: string | null; factor: SecondFactor; deviceToken: string | null; client?: string | null }): Promise<{ sessionToken: string; deviceToken: string } & SignInRecord> {
    const client = input.client ?? null;
    const p = MFA_ID.test(input.challengeId) ? this.mfaLogins.get(input.challengeId) : undefined;
    const bound = !!p && !!input.binding && same(p.bindingHash, this.digest('mfa-binding', input.challengeId, input.binding));
    if (!p || !bound || p.expiresAt <= this.now() || p.attempts >= MFA_TRIES) {
      this.log('mfa_failed', { client, reason: 'no_code' });
      reject();
    }
    const pending = p!;
    const account = this.o.store.read((s) => s.accounts[pending.uid]?.initialLoginId ?? null);
    if (input.factor.method === 'email' && !this.o.store.read((s) => this.emailFactorAvailable(s.accounts[pending.uid], null))) throw new MfaError('email_unavailable');
    await this.qualify(pending.uid, true, pending.start ? 'stored' : 'grace');
    const limited = this.secondFactorLimited(pending.uid);
    const permitted = limited ? 'account_limit' : this.takeTry(pending.uid, pending.version);
    if (permitted === 'not_active') {
      this.mfaLogins.delete(input.challengeId);
      reject();
    }
    if (permitted === 'account_limit') {
      this.log('login_blocked', { account, client, reason: 'account_limit' });
      throw new AccountError('RATE_LIMITED');
    }
    // A passkey's challenge is used once, right or wrong.
    const passkeyChallenge = pending.passkeyChallenge;
    if (input.factor.method === 'passkey') pending.passkeyChallenge = null;
    const outcome = this.o.store.transact((s) => {
      const v = s.accounts[pending.uid];
      if (!v || v.status !== 'active' || v.version !== pending.version || !v.mfa) return null;
      if (pending.start && (!v.loginEmail || !same(this.emailRef(v.loginEmail), pending.start.emailRef))) return null;
      const method = this.checkFactor(s, pending.uid, input.factor, passkeyChallenge, pending.rp, { scope: 'login', id: input.challengeId, code: pending.emailCode, via: null });
      if (!method) return { method: null } as const;
      const signIn: SignInRecord = { previousLoginAt: v.lastLoginAt ?? null, failedSince: v.failedSinceLogin ?? 0 };
      this.factorPassed(s, pending.uid);
      v.dailyFailures = [];
      v.failedSinceLogin = 0;
      v.lastLoginAt = this.now();
      const sessionToken = this.newSession(s, v, signIn, pending.start);
      Object.assign(s.sessions[this.digest('session', sessionToken)]!, { mfaAt: this.now(), mfaMethod: method });
      const deviceToken = this.rememberDevice(s, pending.uid, input.deviceToken, method);
      return { method, sessionToken, deviceToken, signIn } as const;
    });
    if (!outcome) {
      this.mfaLogins.delete(input.challengeId);
      reject();
    }
    if (!outcome!.method) {
      pending.attempts += 1;
      if (pending.attempts >= MFA_TRIES) this.mfaLogins.delete(input.challengeId);
      this.countWrongFactor(pending.uid);
      this.log('mfa_failed', { account, client, reason: DiscordAccountService.factorReason(input.factor, 'wrong_code') });
      reject();
    }
    this.mfaLogins.delete(input.challengeId);
    const done = outcome as { method: MfaMethod; sessionToken: string; deviceToken: string; signIn: SignInRecord };
    this.log(pending.start ? 'email_login_ok' : 'login_ok', { account, client, reason: DiscordAccountService.factorReason(input.factor, 'mfa') });
    return { sessionToken: done.sessionToken, deviceToken: done.deviceToken, ...done.signIn };
  }

  /** The sign-in log's reason for a factor tried: `otherwise` for the authenticator app (and a passkey that passed). */
  private static factorReason(factor: SecondFactor, otherwise: 'mfa' | 'wrong_code'): LoginEventReason {
    if (factor.method === 'email') return 'mfa_email_code';
    if (factor.method === 'backup') return 'backup_code';
    if (factor.method === 'passkey' && otherwise === 'wrong_code') return 'passkey';
    return otherwise;
  }

  /**
   * Sends a code to the login e-mail for a waiting sign-in (2026-12-17), in the browser that started it: the second factor
   * when the passkey and the authenticator app cannot be used. A new code each time; it works for this sign-in only.
   */
  async sendLoginEmailFactor(input: { challengeId: string; binding: string | null; client?: string | null }): Promise<{ emailHint: string; expiresInSeconds: number }> {
    const p = MFA_ID.test(input.challengeId) ? this.mfaLogins.get(input.challengeId) : undefined;
    const bound = !!p && !!input.binding && same(p.bindingHash, this.digest('mfa-binding', input.challengeId, input.binding));
    if (!p || !bound || p.expiresAt <= this.now() || p.attempts >= MFA_TRIES) reject();
    const pending = p!;
    const version = this.o.store.read((s) => s.accounts[pending.uid]?.version ?? -1);
    if (version !== pending.version) reject();
    const { code, emailHint } = await this.sendEmailFactor(pending.uid, 'login', input.challengeId, null, pending.expiresAt, input.client ?? null, () => (pending.emailCode = null));
    pending.emailCode = code;
    return { emailHint, expiresInSeconds: Math.round((code.expiresAt - this.now()) / 1000) };
  }

  /** A new passkey challenge for a waiting sign-in (each try uses one up), in the browser that started it. */
  loginPasskeyOptions(challengeId: string, binding: string | null): PasskeyRequestOptions {
    const p = MFA_ID.test(challengeId) ? this.mfaLogins.get(challengeId) : undefined;
    const bound = !!p && !!binding && same(p.bindingHash, this.digest('mfa-binding', challengeId, binding));
    const mfa = p ? this.o.store.read((s) => s.accounts[p.uid]?.mfa ?? null) : null;
    if (!p || !bound || p.expiresAt <= this.now() || p.attempts >= MFA_TRIES || !p.rp || !mfa?.passkeys.length) reject();
    p!.passkeyChallenge = randomBytes(32).toString('base64url');
    return this.passkeyRequest(mfa!, p!.rp!, p!.passkeyChallenge);
  }

  /** A new passkey challenge for the proof of a setup (each try uses one up). */
  async setupPasskeyOptions(sessionToken: string, setupId: string): Promise<PasskeyRequestOptions> {
    const { setup } = await this.setupOf(sessionToken, setupId, true);
    const mfa = this.o.store.read((s) => s.accounts[setup.uid]?.mfa ?? null);
    if (setup.proof !== 'mfa' || !setup.rp || !mfa?.passkeys.length || setup.attempts >= MFA_TRIES) throw new MfaError('no_setup');
    setup.passkeyChallenge = randomBytes(32).toString('base64url');
    return this.passkeyRequest(mfa, setup.rp, setup.passkeyChallenge);
  }

  /**
   * A passkey challenge for passing the second factor again on a signed-in session (a screen that needs it fresh, such as
   * signing in to another site through this app). Null when the account has no passkey. `inPlaceOfPassword`: for
   * confirmWithPasskey, so the device must check the person; an account without a second factor gets null too.
   */
  async stepUpPasskeyOptions(sessionToken: string, rp: RelyingParty, inPlaceOfPassword = false): Promise<PasskeyRequestOptions | null> {
    const identity = await this.authenticate(sessionToken);
    const mfa = this.o.store.read((s) => s.accounts[identity.discordUserId]?.mfa ?? null);
    if (!mfa && !inPlaceOfPassword) throw new MfaError('not_enrolled');
    if (!mfa?.passkeys.length) return null;
    const now = this.now();
    for (const [key, c] of this.stepUps) if (c.expiresAt <= now) this.stepUps.delete(key);
    if (this.stepUps.size >= MFA_PENDING_MAX) throw new AccountError('RATE_LIMITED');
    const challenge = randomBytes(32).toString('base64url');
    this.stepUps.set(identity.sessionKey, { challenge, rp, expiresAt: now + MFA_LOGIN_MS });
    return this.passkeyRequest(mfa, rp, challenge, inPlaceOfPassword ? 'required' : 'preferred');
  }

  /**
   * A passkey in place of typing the password again on a signed-in device (2026-12-25, 委員長「全部パスキーでも可」), for the
   * screens' own locks. One made without checking the person (face, fingerprint, PIN) is refused: the device in someone
   * else's hand would be enough. It is the account's second factor too, so the session remembers it as passed.
   */
  async confirmWithPasskey(input: { sessionToken: string; credential: AssertionResponse; client?: string | null }): Promise<{ sessionToken: string }> {
    return this.passFactor({ sessionToken: input.sessionToken, factor: { method: 'passkey', credential: input.credential }, client: input.client ?? null }, true);
  }

  /**
   * Passes the second factor again on a signed-in session. The session gets a new key (a raised session is a new one,
   * as after the password typed again) that remembers when and how.
   */
  async verifySecondFactor(input: { sessionToken: string; factor: SecondFactor; client?: string | null }): Promise<{ sessionToken: string }> {
    return this.passFactor(input, false);
  }

  /** verifySecondFactor and confirmWithPasskey (`inPlaceOfPassword`): the same limits, counts and log. */
  private async passFactor(input: { sessionToken: string; factor: SecondFactor; client?: string | null }, inPlaceOfPassword: boolean): Promise<{ sessionToken: string }> {
    const client = input.client ?? null;
    const identity = await this.authenticate(input.sessionToken);
    if (identity.temporaryStaff || !identity.mfaEnrolled) throw new MfaError('not_enrolled');
    // A session that began with an e-mail code (and any account the e-mail code is not for): refused, not counted.
    if (input.factor.method === 'email' && !this.o.store.read((s) => this.emailFactorAvailable(s.accounts[identity.discordUserId], identity.via))) throw new MfaError('email_unavailable');
    await this.qualify(identity.discordUserId, true, identity.via ? 'stored' : 'grace');
    const permitted = this.secondFactorLimited(identity.discordUserId) ? 'account_limit' : this.takeTry(identity.discordUserId, null);
    if (permitted !== 'ok') {
      this.log('login_blocked', { account: identity.initialLoginId, client, reason: 'account_limit' });
      throw new AccountError('RATE_LIMITED');
    }
    const stepUp = this.stepUps.get(identity.sessionKey);
    if (input.factor.method === 'passkey') this.stepUps.delete(identity.sessionKey);
    const live = stepUp && stepUp.expiresAt > this.now() ? stepUp : null;
    const emailCode = this.stepUpEmailCodes.get(identity.sessionKey) ?? null;
    const outcome = this.o.store.transact((s) => {
      const method = this.checkFactor(s, identity.discordUserId, input.factor, live?.challenge ?? null, live?.rp ?? null, { scope: 'step_up', id: identity.sessionKey, code: emailCode, via: identity.via }, inPlaceOfPassword);
      if (!method) return null;
      this.factorPassed(s, identity.discordUserId);
      return { method, sessionToken: this.replaceSession(s, identity.sessionKey, { mfaAt: this.now(), mfaMethod: method, ...(inPlaceOfPassword ? { passkeyAt: this.now() } : {}) }) };
    });
    if (emailCode && (outcome || emailCode.expiresAt <= this.now() || emailCode.attempts >= EMAIL_CODE_TRIES)) this.stepUpEmailCodes.delete(identity.sessionKey);
    if (!outcome) {
      this.countWrongFactor(identity.discordUserId);
      this.log('mfa_failed', { account: identity.initialLoginId, client, reason: DiscordAccountService.factorReason(input.factor, 'wrong_code') });
      reject();
    }
    this.log('mfa_ok', { account: identity.initialLoginId, client, reason: DiscordAccountService.factorReason(input.factor, 'mfa') });
    return { sessionToken: outcome!.sessionToken };
  }

  /**
   * Sends a code to the login e-mail for passing the second factor again on this session (2026-12-17). Refused on a session
   * that began with an e-mail code (the same mailbox would pass both steps). A new code each time; this session only.
   */
  async sendStepUpEmailFactor(input: { sessionToken: string; client?: string | null }): Promise<{ emailHint: string; expiresInSeconds: number }> {
    const identity = await this.authenticate(input.sessionToken);
    if (identity.temporaryStaff || !identity.mfaEnrolled) throw new MfaError('not_enrolled');
    const now = this.now();
    for (const [key, c] of this.stepUpEmailCodes) if (c.expiresAt <= now) this.stepUpEmailCodes.delete(key);
    if (this.stepUpEmailCodes.size >= MFA_PENDING_MAX && !this.stepUpEmailCodes.has(identity.sessionKey)) throw new AccountError('RATE_LIMITED');
    const { code, emailHint } = await this.sendEmailFactor(identity.discordUserId, 'step_up', identity.sessionKey, identity.via, Number.POSITIVE_INFINITY, input.client ?? null, () => this.stepUpEmailCodes.delete(identity.sessionKey));
    this.stepUpEmailCodes.set(identity.sessionKey, code);
    return { emailHint, expiresInSeconds: Math.round((code.expiresAt - this.now()) / 1000) };
  }

  /** Gives a session a new key with the same facts and `changes`; the old key ends. */
  private replaceSession(s: AccountState, sessionHash: string, changes: Partial<Session>): string {
    const old = s.sessions[sessionHash];
    if (!old) reject();
    const token = randomBytes(32).toString('base64url');
    delete s.sessions[sessionHash];
    s.sessions[this.digest('session', token)] = { ...old!, firstKey: old!.firstKey ?? sessionHash, ...changes };
    return token;
  }

  /** The member's own second factor, for the settings. */
  async mfaStatus(sessionToken: string, deviceToken: string | null): Promise<MfaStatus> {
    const identity = await this.authenticate(sessionToken);
    if (identity.temporaryStaff) throw new MfaError('temporary_staff');
    const remembered = !this.secondFactorNeeded(identity.discordUserId, deviceToken);
    const via = identity.via;
    return this.o.store.read((s) => {
      const a = s.accounts[identity.discordUserId]!;
      const mfa = a.mfa ?? null;
      const now = this.now();
      return {
        enrolled: !!mfa,
        totp: mfa?.totp ? { createdAt: mfa.totp.createdAt } : null,
        passkeys: (mfa?.passkeys ?? []).map((p) => ({ id: p.id, label: p.label, createdAt: p.createdAt, lastUsedAt: p.lastUsedAt, synced: p.backupEligible })),
        backupCodesLeft: mfa?.backupCodes.length ?? 0,
        backupCodesAt: mfa?.backupCodesAt ?? null,
        enrolledAt: mfa?.enrolledAt ?? null,
        rememberedDevices: (mfa?.devices ?? []).filter((d) => d.version === a.version && d.expiresAt > now).length,
        thisDeviceRemembered: !!mfa && remembered,
        canEnroll: this.emailLoginEnabled && !!a.loginEmail,
        loginEmail: a.loginEmail ?? null,
        emailFactor: this.emailFactorAvailable(a, via),
      };
    });
  }

  /**
   * Starts a change of the member's second factor: the password typed again, then the proof — a code sent to the login
   * e-mail for the first factor (委員長 2026-12-12), the current factor once there is one. After the proof
   * (proveMfaSetup) factors can be added and removed for 10 minutes, in this session.
   */
  async beginMfaSetup(input: { sessionToken: string; password: string; rp: RelyingParty; client?: string | null }): Promise<{ setupId: string; proof: 'email' | 'mfa'; emailHint: string | null; methods: MfaFactorKind[]; passkey: PasskeyRequestOptions | null; expiresInSeconds: number }> {
    const client = input.client ?? null;
    const { account, sessionHash, start } = await this.withVerifiedPassword(input.sessionToken, input.password, client);
    if (isTemporaryStaffAccount(account)) throw new MfaError('temporary_staff');
    const uid = account.discordUserId;
    const now = this.now();
    for (const [id, p] of this.mfaSetups) if (p.expiresAt <= now || p.uid === uid) this.mfaSetups.delete(id);
    if (this.mfaSetups.size >= MFA_PENDING_MAX) throw new AccountError('RATE_LIMITED');
    const setupId = `ms_${randomBytes(16).toString('hex')}`;
    const base = { sessionHash, uid, version: account.version, rp: input.rp, expiresAt: now + MFA_SETUP_MS, attempts: 0, openUntil: null, newTotp: null, newPasskeyChallenge: null, factorEmailCode: null };
    if (account.mfa) {
      const passkeyChallenge = account.mfa.passkeys.length ? randomBytes(32).toString('base64url') : null;
      this.mfaSetups.set(setupId, { ...base, proof: 'mfa', codeHash: null, passkeyChallenge });
      return {
        setupId,
        proof: 'mfa',
        emailHint: null,
        // A lost passkey: the code to the login e-mail lets a new one be set, unless this session began with an e-mail code.
        methods: this.methodsOf(account, start?.via ?? null),
        passkey: passkeyChallenge ? this.passkeyRequest(account.mfa, input.rp, passkeyChallenge) : null,
        expiresInSeconds: MFA_SETUP_MS / 1000,
      };
    }
    if (!this.emailLoginEnabled || !account.loginEmail) throw new MfaError('email_required');
    const sends = (this.emailSends.get(uid) ?? []).filter((t) => t > now - 3_600_000 && t <= now);
    if (sends.length >= EMAIL_SENDS_PER_HOUR || sends.some((t) => now - t < EMAIL_SEND_GAP_MS)) throw new AccountError('RATE_LIMITED', 'code_mail');
    this.emailSends.set(uid, [...sends, now]);
    const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
    try {
      await this.o.emailCode!({ to: account.loginEmail, code, minutes: MFA_SETUP_MS / 60_000, purpose: 'mfa_setup' });
    } catch {
      this.log('email_code_failed', { account: account.initialLoginId, client, reason: 'send_failed' });
      throw new MfaError('send_failed');
    }
    this.mfaSetups.set(setupId, { ...base, proof: 'email', codeHash: this.digest('mfa-setup-code', setupId, uid, code), passkeyChallenge: null });
    this.log('email_code_issued', { account: account.initialLoginId, client, reason: 'mfa_setup' });
    return { setupId, proof: 'email', emailHint: maskEmail(account.loginEmail), methods: [], passkey: null, expiresInSeconds: MFA_SETUP_MS / 1000 };
  }

  /** The setup of this session, while it lasts (and, unless `proving`, after its proof was given). */
  private async setupOf(sessionToken: string, setupId: string, proving = false): Promise<{ setup: PendingMfaSetup; identity: SessionIdentity }> {
    const identity = await this.authenticate(sessionToken);
    const setup = MFA_SETUP_ID.test(setupId) ? this.mfaSetups.get(setupId) : undefined;
    const now = this.now();
    const version = this.o.store.read((s) => s.accounts[identity.discordUserId]?.version ?? -1);
    if (!setup || setup.sessionHash !== identity.sessionKey || setup.uid !== identity.discordUserId || setup.version !== version || setup.expiresAt <= now) throw new MfaError('no_setup');
    if (!proving && (setup.openUntil === null || setup.openUntil <= now)) throw new MfaError('no_setup');
    return { setup, identity };
  }

  /** The proof of a setup: the code from the e-mail (first factor) or the current factor. */
  async proveMfaSetup(input: { sessionToken: string; setupId: string; code?: string; factor?: SecondFactor; client?: string | null }): Promise<{ openUntil: number }> {
    const client = input.client ?? null;
    const { setup, identity } = await this.setupOf(input.sessionToken, input.setupId, true);
    if (setup.openUntil !== null) return { openUntil: setup.openUntil };
    if (setup.attempts >= MFA_TRIES) throw new MfaError('no_setup');
    // Not a wrong factor: the e-mail code is not offered here (refused before any try is taken).
    if (setup.proof === 'mfa' && input.factor?.method === 'email' && !this.o.store.read((s) => this.emailFactorAvailable(s.accounts[setup.uid], identity.via))) throw new MfaError('email_unavailable');
    const permitted = setup.proof === 'mfa' && this.secondFactorLimited(setup.uid) ? 'account_limit' : this.takeTry(identity.discordUserId, setup.version);
    if (permitted !== 'ok') throw new AccountError('RATE_LIMITED');
    let ok: boolean;
    if (setup.proof === 'email') {
      const code = (input.code ?? '').normalize('NFKC').trim();
      ok = /^\d{8}$/.test(code) && !!setup.codeHash && same(setup.codeHash, this.digest('mfa-setup-code', input.setupId, setup.uid, code));
    } else {
      const challenge = setup.passkeyChallenge;
      if (input.factor?.method === 'passkey') setup.passkeyChallenge = null;
      const email: EmailFactorCheck = { scope: 'setup', id: input.setupId, code: setup.factorEmailCode, via: identity.via };
      ok = !!input.factor && !!this.o.store.transact((s) => this.checkFactor(s, setup.uid, input.factor!, challenge, setup.rp, email));
      if (setup.factorEmailCode && (ok || setup.factorEmailCode.expiresAt <= this.now() || setup.factorEmailCode.attempts >= EMAIL_CODE_TRIES)) setup.factorEmailCode = null;
    }
    if (!ok) {
      setup.attempts += 1;
      if (setup.attempts >= MFA_TRIES) this.mfaSetups.delete(input.setupId);
      if (setup.proof === 'mfa') this.countWrongFactor(setup.uid);
      else this.countWrongCode(setup.uid);
      this.log(setup.proof === 'email' ? 'email_code_failed' : 'mfa_failed', { account: identity.initialLoginId, client, reason: input.factor?.method === 'email' ? 'mfa_email_code' : 'mfa_setup' });
      throw new MfaError('wrong_code');
    }
    this.o.store.transact((s) => {
      if (setup.proof === 'mfa') this.factorPassed(s, setup.uid);
      else s.accounts[setup.uid]!.loginFailures = [];
    });
    setup.openUntil = this.now() + MFA_SETUP_MS;
    setup.expiresAt = setup.openUntil;
    return { openUntil: setup.openUntil };
  }

  /**
   * Sends a code to the login e-mail as the proof of a setup by the current factor (2026-12-17): a member who lost the
   * passkey sets a new one with the password and this code. Not on a session that began with an e-mail code. A new code
   * each time; it works for this setup only.
   */
  async sendSetupEmailFactor(input: { sessionToken: string; setupId: string; client?: string | null }): Promise<{ emailHint: string; expiresInSeconds: number }> {
    const { setup, identity } = await this.setupOf(input.sessionToken, input.setupId, true);
    if (setup.proof !== 'mfa' || setup.openUntil !== null || setup.attempts >= MFA_TRIES) throw new MfaError('no_setup');
    const { code, emailHint } = await this.sendEmailFactor(setup.uid, 'setup', input.setupId, identity.via, setup.expiresAt, input.client ?? null, () => (setup.factorEmailCode = null));
    setup.factorEmailCode = code;
    return { emailHint, expiresInSeconds: Math.round((code.expiresAt - this.now()) / 1000) };
  }

  /** Starts adding an authenticator app: its secret, shown once as a QR code and as text. */
  async beginTotpSetup(input: { sessionToken: string; setupId: string; accountLabel: string }): Promise<{ secret: string; uri: string }> {
    const { setup } = await this.setupOf(input.sessionToken, input.setupId);
    const has = this.o.store.read((s) => !!s.accounts[setup.uid]?.mfa?.totp);
    if (has) throw new MfaError('exists');
    setup.newTotp = newTotpSecret();
    return { secret: base32Encode(setup.newTotp), uri: otpauthUri(setup.newTotp, setup.rp?.name ?? '統合システム', input.accountLabel) };
  }

  /**
   * Adds the authenticator app once a code from it is right. It counts as the second factor passed on this session (a new
   * key, as after passing it). No backup codes are made any more (2026-12-17): `backupCodes` is always null.
   */
  async finishTotpSetup(input: { sessionToken: string; setupId: string; code: string; client?: string | null }): Promise<{ sessionToken: string | null; backupCodes: string[] | null }> {
    const { setup, identity } = await this.setupOf(input.sessionToken, input.setupId);
    if (!setup.newTotp) throw new MfaError('no_setup');
    const secret = setup.newTotp;
    const step = matchTotp(secret, input.code, this.now(), -1);
    if (step === null) {
      setup.attempts += 1;
      if (setup.attempts >= MFA_TRIES * 2) this.mfaSetups.delete(input.setupId);
      throw new MfaError('wrong_code');
    }
    setup.newTotp = null;
    const result = this.o.store.transact((s) => {
      const a = s.accounts[setup.uid]!;
      if (a.mfa?.totp) throw new MfaError('exists');
      const first = !a.mfa;
      const mfa = this.mfaOf(a);
      mfa.totp = { secret: sealSecret(this.config.pepper, setup.uid, secret), createdAt: this.now(), lastStep: step };
      return this.afterFactorAdded(s, setup, first, 'otp');
    });
    this.log('mfa_changed', { account: identity.initialLoginId, client: input.client ?? null, reason: 'totp_added' });
    this.notify(setup.uid, { kind: 'mfa_added', at: this.now() }, input.client ?? null);
    return result;
  }

  /** The account's second factor set, made empty with a new user handle when there is none yet. */
  private mfaOf(a: Account): AccountMfa {
    a.mfa ??= { userHandle: randomBytes(32).toString('base64url'), totp: null, passkeys: [], backupCodes: [], backupCodesAt: null, enrolledAt: this.now(), devices: [] };
    return a.mfa;
  }

  /**
   * After a factor was added inside a write: this session raised (a new key). No backup codes for a first factor any more
   * (委員長 2026-12-17: the code to the login e-mail takes their place); the stored list stays (empty), as older versions read it.
   */
  private afterFactorAdded(s: AccountState, setup: PendingMfaSetup, first: boolean, method: MfaMethod): { sessionToken: string | null; backupCodes: null } {
    const mfa = s.accounts[setup.uid]!.mfa!;
    if (first) {
      s.accounts[setup.uid]!.mfaFailures = [];
      mfa.enrolledAt = this.now();
    }
    const sessionToken = s.sessions[setup.sessionHash] ? this.replaceSession(s, setup.sessionHash, { mfaAt: this.now(), mfaMethod: method }) : null;
    if (sessionToken) setup.sessionHash = this.digest('session', sessionToken);
    return { sessionToken, backupCodes: null };
  }

  /** Starts adding a passkey: the page's argument to navigator.credentials.create(). */
  async beginPasskeySetup(input: { sessionToken: string; setupId: string; userName: string; displayName: string }): Promise<PasskeyCreationOptions> {
    const { setup } = await this.setupOf(input.sessionToken, input.setupId);
    if (!setup.rp) throw new MfaError('no_setup');
    const { handle, existing } = this.o.store.read((s) => {
      const mfa = s.accounts[setup.uid]?.mfa;
      return { handle: mfa?.userHandle ?? null, existing: mfa?.passkeys ?? [] };
    });
    if (existing.length >= MFA_MAX_PASSKEYS) throw new MfaError('limit');
    // The handle is fixed when the passkey is saved; a first one uses a new handle the save keeps.
    const userHandle = handle ?? randomBytes(32).toString('base64url');
    setup.newPasskeyChallenge = randomBytes(32).toString('base64url');
    this.passkeyHandles.set(input.setupId, userHandle);
    return {
      challenge: setup.newPasskeyChallenge,
      rp: { id: setup.rp.id, name: setup.rp.name },
      user: { id: userHandle, name: input.userName.slice(0, 64), displayName: input.displayName.slice(0, 64) },
      pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key' as const, alg })),
      excludeCredentials: existing.map((p) => ({ id: p.id, type: 'public-key' as const, ...(p.transports.length ? { transports: p.transports } : {}) })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      attestation: 'none',
      timeout: PASSKEY_TIMEOUT_MS,
    };
  }

  /** Saves the passkey the browser made. A key already saved for any account is refused. */
  async finishPasskeySetup(input: { sessionToken: string; setupId: string; credential: RegistrationResponse; label: string; client?: string | null }): Promise<{ sessionToken: string | null; backupCodes: string[] | null }> {
    const { setup, identity } = await this.setupOf(input.sessionToken, input.setupId);
    const challenge = setup.newPasskeyChallenge;
    const userHandle = this.passkeyHandles.get(input.setupId);
    setup.newPasskeyChallenge = null;
    this.passkeyHandles.delete(input.setupId);
    if (!challenge || !userHandle || !setup.rp) throw new MfaError('no_setup');
    let verified;
    try {
      verified = verifyRegistration(input.credential, { challenge, origin: setup.rp.origin, rpId: setup.rp.id });
    } catch (err) {
      if (err instanceof WebAuthnError) throw new MfaError('invalid');
      throw err;
    }
    const label = input.label.normalize('NFKC').trim().slice(0, 80) || 'パスキー';
    const result = this.o.store.transact((s) => {
      if (Object.values(s.accounts).some((o) => o.mfa?.passkeys.some((p) => p.id === verified.credentialId))) throw new MfaError('duplicate');
      const a = s.accounts[setup.uid]!;
      const first = !a.mfa;
      if (a.mfa && a.mfa.userHandle !== userHandle) throw new MfaError('no_setup');
      const mfa = this.mfaOf(a);
      mfa.userHandle = userHandle;
      if (mfa.passkeys.length >= MFA_MAX_PASSKEYS) throw new MfaError('limit');
      mfa.passkeys.push({ id: verified.credentialId, ...storedPasskeyKey(verified), signCount: verified.signCount, backupEligible: verified.backupEligible, transports: verified.transports, label, createdAt: this.now(), lastUsedAt: null });
      return this.afterFactorAdded(s, setup, first, verified.backupEligible ? 'swk' : 'hwk');
    });
    this.log('mfa_changed', { account: identity.initialLoginId, client: input.client ?? null, reason: 'passkey_added' });
    this.notify(setup.uid, { kind: 'mfa_added', at: this.now() }, input.client ?? null);
    return result;
  }

  /** Clears the second factor of an account inside a write: every factor, its backup codes and remembered browsers. */
  private clearMfa(s: AccountState, uid: string): void {
    s.accounts[uid]!.mfa = null;
    // The wrong tries were against the factors now gone (review): a member whose lost factor was removed can set a new one.
    s.accounts[uid]!.mfaFailures = [];
    this.forgetPasses(s, uid);
  }

  /**
   * Inside a write, after a factor was removed: the browsers remembered and the passes on sessions may have come from it
   * (a lost phone's), so none of them counts any more.
   */
  private forgetPasses(s: AccountState, uid: string): void {
    const mfa = s.accounts[uid]?.mfa;
    if (mfa) mfa.devices = [];
    for (const session of Object.values(s.sessions)) {
      if (session.discordUserId === uid) {
        delete session.mfaAt;
        delete session.mfaMethod;
        delete session.passkeyAt;
        delete session.mfaDeviceAt;
        delete session.mfaDeviceMethod;
        delete session.mfaDeviceHash;
      }
    }
  }

  /** Removes one factor (a passkey by its ID, or the authenticator app), or all of them, after the proof. */
  async removeMfaFactor(input: { sessionToken: string; setupId: string; kind: 'passkey' | 'totp' | 'all'; id?: string; client?: string | null }): Promise<{ enrolled: boolean }> {
    const { setup, identity } = await this.setupOf(input.sessionToken, input.setupId);
    const enrolled = this.o.store.transact((s) => {
      const a = s.accounts[setup.uid]!;
      if (!a.mfa) throw new MfaError('not_enrolled');
      if (input.kind === 'all') {
        this.clearMfa(s, setup.uid);
        return false;
      }
      if (input.kind === 'totp') {
        if (!a.mfa.totp) throw new MfaError('not_enrolled');
        a.mfa.totp = null;
      } else {
        const before = a.mfa.passkeys.length;
        a.mfa.passkeys = a.mfa.passkeys.filter((p) => p.id !== input.id);
        if (a.mfa.passkeys.length === before) throw new MfaError('not_enrolled');
      }
      if (!a.mfa.totp && a.mfa.passkeys.length === 0) {
        this.clearMfa(s, setup.uid);
        return false;
      }
      this.forgetPasses(s, setup.uid);
      return true;
    });
    this.log('mfa_changed', { account: identity.initialLoginId, client: input.client ?? null, reason: input.kind === 'all' || !enrolled ? 'mfa_cleared' : input.kind === 'totp' ? 'totp_removed' : 'passkey_removed' });
    this.notify(setup.uid, { kind: 'mfa_removed', at: this.now() }, input.client ?? null);
    return { enrolled };
  }

  /** Forgets every remembered browser of the account (the next password sign-in asks for the second factor everywhere). */
  async forgetMfaDevices(sessionToken: string): Promise<void> {
    const identity = await this.authenticate(sessionToken);
    this.o.store.transact((s) => {
      const mfa = s.accounts[identity.discordUserId]?.mfa;
      if (mfa) mfa.devices = [];
      // Sessions that signed in on a remembered browser no longer count it as the second factor (2026-12-17).
      for (const session of Object.values(s.sessions)) {
        if (session.discordUserId === identity.discordUserId) {
          delete session.mfaDeviceAt;
          delete session.mfaDeviceMethod;
          delete session.mfaDeviceHash;
        }
      }
    });
  }

  /** Committee members who can sign in, with their second factor (no secrets), for access administrators. */
  mfaOverview(): MfaAdminEntry[] {
    return this.o.store.read((s) =>
      Object.values(s.accounts)
        .filter((a) => a.status === 'active' && !isTemporaryStaffAccount(a))
        .map((a) => ({
          initialLoginId: a.initialLoginId,
          discordUserId: a.discordUserId,
          studentId: this.studentIdOf(s, a),
          departments: this.departments(a.existingRoleIds),
          enrolled: !!a.mfa,
          passkeys: a.mfa?.passkeys.length ?? 0,
          totp: !!a.mfa?.totp,
          backupCodesLeft: a.mfa?.backupCodes.length ?? 0,
          enrolledAt: a.mfa?.enrolledAt ?? null,
          admin: this.isAdmin(s, a.discordUserId),
          hasLoginEmail: !!a.loginEmail,
        })),
    );
  }

  /**
   * An access administrator removes a member's lost second factor, with their own password typed again. How the person
   * is made sure of is the administrator's call (委員長 2026-12-12: in person, a video call, a message on LINE or Discord).
   * Another administrator's (a master's too) is removed by a master only; one's own never this way (it would turn the
   * second factor into a password for administrators). The member is told at their login e-mail (委員長): when, and by
   * which role, so that a removal on someone else's word is noticed.
   */
  async adminRemoveMfa(input: { sessionToken: string; password: string; account: string; client?: string | null }): Promise<{ notice: NoticeOutcome }> {
    const client = input.client ?? null;
    const { account: actor } = await this.withVerifiedPassword(input.sessionToken, input.password, client);
    const target = this.o.store.transact((s) => {
      if (!this.isAdmin(s, actor.discordUserId) || s.accounts[actor.discordUserId]?.status !== 'active') throw new MfaError('forbidden');
      const t = Object.values(s.accounts).find((a) => a.initialLoginId === input.account);
      if (!t || t.status !== 'active' || isTemporaryStaffAccount(t)) throw new MfaError('not_enrolled');
      if (t.discordUserId === actor.discordUserId) throw new MfaError('self');
      if (this.isAdmin(s, t.discordUserId) && !this.isMaster(s, actor.discordUserId)) throw new MfaError('forbidden');
      if (!t.mfa) throw new MfaError('not_enrolled');
      this.clearMfa(s, t.discordUserId);
      return t;
    });
    this.log('mfa_changed', { account: target.initialLoginId, client, reason: 'removed_by_admin' });
    this.log('mfa_changed', { account: actor.initialLoginId, client, reason: 'removed_other' });
    const by = this.o.store.read((s) => (this.isMaster(s, actor.discordUserId) ? 'master' : 'setter'));
    return { notice: this.notify(target.discordUserId, { kind: 'mfa_removed_by_admin', at: this.now(), by }, client) };
  }

  /**
   * Tells the member at their login e-mail, through the login codes' way of sending. A notice that cannot go (no address,
   * no way to send) or fails is recorded in the sign-in log; it never stops the change.
   */
  private notify(uid: string, notice: MfaNotice, client: string | null = null): NoticeOutcome {
    const { to, account } = this.o.store.read((s) => ({ to: s.accounts[uid]?.loginEmail ?? null, account: s.accounts[uid]?.initialLoginId ?? null }));
    if (!this.o.emailNotice) {
      this.log('mfa_changed', { account, client, reason: 'notice_off' });
      return 'off';
    }
    if (!to) {
      this.log('mfa_changed', { account, client, reason: 'notice_no_email' });
      return 'no_email';
    }
    const delivery = this.o.emailNotice({ ...notice, to }).catch(() => this.log('mfa_changed', { account, client, reason: 'notice_failed' }));
    this.emailDeliveries.add(delivery);
    void delivery.finally(() => this.emailDeliveries.delete(delivery));
    return 'sending';
  }

  async logout(token: string, everywhere = false): Promise<void> {
    if (!SESSION_TOKEN.test(token)) return;
    const sessionHash = this.digest('session', token);
    this.o.store.transact((s) => {
      const session = s.sessions[sessionHash];
      if (!session) return;
      if (everywhere) {
        for (const d of Object.values(s.cardAuth?.devices ?? {})) delete d.grants[session.discordUserId];
        for (const [key, v] of Object.entries(s.sessions)) if (v.discordUserId === session.discordUserId) delete s.sessions[key];
      } else {
        delete s.sessions[sessionHash];
      }
    });
  }
}
