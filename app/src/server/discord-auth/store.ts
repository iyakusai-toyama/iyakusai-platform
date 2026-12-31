import { existsSync, readFileSync } from 'node:fs';
import { normalizeLoginEmail } from '../../shared/login-email.js';
import { writeFileDurable } from '../durable-file.js';
import type { PasswordHash } from '../login/password.js';
import { validateCardAuth, type CardAuthState } from './cards.js';
import { isTemporaryStaffAccount, isTemporaryStaffId } from './temporary-staff.js';

// Account state of the Discord login: one JSON document, written atomically (temp file, fsync,
// rename). The shape is the production minimal runtime's `discord-accounts/v1` plus two fields per
// account (studentId, memberVerifiedAt); `migrateFromMinimum` converts that file. Codes, tokens and
// passwords are stored only as HMAC digests or scrypt records.

export const ACCOUNT_SCHEMA = 'iyakusai-accounts/v1';
const MINIMUM_SCHEMA = 'discord-accounts/v1';

export interface PendingRegistration {
  purpose: 'password_setup';
  deliveryId: string;
  codeHash: string;
  expiresAt: number;
  attempts: number;
  state: 'waiting_ack' | 'ready';
  /** Issued by the committee's bulk issue (valid for days) rather than by the person's own `/register`. */
  bulk?: boolean;
}

export interface Account {
  /** Absent for committee members; 'temporary_staff' for the operator-issued item accounts (temporary-staff.ts). */
  accountType?: 'temporary_staff';
  initialLoginId: string;
  /** null only for temporary staff, who have no Discord identity. */
  guildId: string | null;
  discordUserId: string;
  joinEpochMs: number | null;
  version: number;
  status: 'pending' | 'active' | 'retired';
  password: PasswordHash | null;
  taskUserId: string | null;
  existingRoleIds: string[];
  issueTimes: number[];
  loginFailures: number[];
  registrationFailures: number[];
  pending: PendingRegistration | null;
  /** Login ID chosen at registration (digits, or letters and digits for graduate students). */
  studentId: string | null;
  /** Last time the Bot host confirmed current membership (epoch ms). */
  memberVerifiedAt: number | null;
  // Sign-in record (added 2026-10-14; absent in older files, read as none).
  /** Last successful sign-in with the password (epoch ms). */
  lastLoginAt?: number | null;
  /** Wrong passwords for this account since the last successful sign-in (shown at the next sign-in). */
  failedSinceLogin?: number;
  /** Times of wrong passwords in the last 24 hours, for the daily limit. */
  dailyFailures?: number[];
  // Last access (added 2026-12-05; absent in older files, read as none, and kept as they are by older versions).
  /** Last request with a valid session (epoch ms), written at most every ACCESS_RECORD_MS, so up to that much behind. */
  lastAccessAt?: number | null;
  // Login by e-mail (added 2026-11-30; absent in older files, read as none, and kept as they are by older versions).
  /** The address an access administrator registered from the roster (normalized), unique among accounts not retired. */
  loginEmail?: string | null;
  /** When and by whom (Discord user ID) the address was last set or removed. */
  loginEmailSetAt?: number | null;
  loginEmailSetBy?: string | null;
  // The second factor (2026-12-12; absent in older files, read as none, and kept as they are by older versions).
  /** Times of wrong second factors in the last 24 hours (cleared only when one passes). */
  mfaFailures?: number[];
  /** Passkeys, an authenticator app and backup codes; null or absent: none. At least one passkey or the app when set. */
  mfa?: AccountMfa | null;
}

/** A passkey of an account (WebAuthn credential): its public key, never a secret. */
export interface MfaPasskey {
  /** Credential ID, base64url. */
  id: string;
  /** SubjectPublicKeyInfo, DER, base64url. */
  publicKey: string;
  /** COSE algorithm: -7 ES256, -257 RS256, -8 EdDSA. Another one is in `added` (read both with passkeyKey). */
  alg: number;
  /**
   * The key and its algorithm when it is one added on 2026-12-31 (-35 ES384, -48 / -49 / -50 ML-DSA). An older version
   * refuses the whole file for an algorithm or a length of key it does not know, and nobody could sign in after going back
   * to one. So `alg` and `publicKey` hold a stand-in there that is no key at all: an older version keeps the file and this
   * field as they are, and only refuses this passkey.
   */
  added?: { alg: number; publicKey: string };
  signCount: number;
  /** A synced passkey (the authenticator may copy it to the person's other devices). */
  backupEligible: boolean;
  transports: string[];
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
}

/** The algorithms every version since 2026-12-12 reads in `alg`. */
const FIRST_PASSKEY_ALGS: readonly number[] = [-7, -257, -8];
const ADDED_PASSKEY_ALGS: readonly number[] = [-35, -48, -49, -50];
/** Read as base64url by an older version, and no key: every sign-in with it is refused there. */
const STAND_IN_KEY = 'see-added-for-the-key';

/** A verified passkey's key as an account keeps it (`added` above says why there are two forms). */
export function storedPasskeyKey(key: { alg: number; publicKey: string }): Pick<MfaPasskey, 'alg' | 'publicKey' | 'added'> {
  const { alg, publicKey } = key;
  return FIRST_PASSKEY_ALGS.includes(alg) ? { alg, publicKey } : { alg: -7, publicKey: STAND_IN_KEY, added: { alg, publicKey } };
}

/** The key a stored passkey signs with, and its algorithm. */
export function passkeyKey(passkey: Readonly<MfaPasskey>): { alg: number; publicKey: string } {
  return passkey.added ?? { alg: passkey.alg, publicKey: passkey.publicKey };
}

/** A browser where the second factor was passed at a password sign-in: not asked again there until `expiresAt`. */
export interface MfaRememberedDevice {
  /** Digest of the device cookie's secret (with the account). */
  hash: string;
  /** The account's version when remembered: a password change or reset forgets every device. */
  version: number;
  expiresAt: number;
  /**
   * How the second factor was passed when this browser was remembered (2026-12-17). Absent on browsers remembered
   * before: a sign-in there still counts as passed, without a method to name. Older versions skip it.
   */
  method?: MfaMethod;
}

export interface AccountMfa {
  /** The WebAuthn user handle of this account: random, base64url, never the Discord ID or the student ID. */
  userHandle: string;
  /** The authenticator app (TOTP): its secret sealed with the pepper (mfa/secrets.ts) and the last step used. */
  totp: { secret: string; createdAt: number; lastStep: number } | null;
  passkeys: MfaPasskey[];
  /** Digests of the backup codes not used yet. */
  backupCodes: string[];
  backupCodesAt: number | null;
  /** When the first factor of this set was added. */
  enrolledAt: number;
  devices: MfaRememberedDevice[];
}

/** How the second factor was last passed on a session (RFC 8176 values): a passkey (hwk / swk) or a one-time code. */
export type MfaMethod = 'hwk' | 'swk' | 'otp';
export const MFA_MAX_PASSKEYS = 100;
export const MFA_MAX_DEVICES = 100;
/** The versions before 2026-12-31 refuse the whole file, and so every sign-in, past ten of either in the places they read. */
const MFA_READ_BY_OLDER = 10;

/** How a session started when not with the login ID: a code sent to the login e-mail, or that address and the password. */
export type SessionVia = 'email_code' | 'email_password';

export interface Session {
  /**
   * Set for sessions started by e-mail (2026-11-30). They keep working on the stored membership when the Bot host
   * cannot be reached, and end once the account's login e-mail no longer matches `emailRef`.
   */
  via?: SessionVia;
  /** Digest of the login e-mail the session started with (only with `via`). */
  emailRef?: string;
  cardId?: string;
  deviceId?: string;
  /** Absent in existing password sessions. Card sessions start with zero. */
  passwordAt?: number;
  /**
   * When the second factor was last passed on this session (2026-12-12), and how. Absent: not passed here (also on a
   * remembered device, where it was not asked). Older versions keep these as they are.
   */
  mfaAt?: number;
  mfaMethod?: MfaMethod;
  /**
   * When a passkey that checked the person was used here in place of typing the password again (2026-12-25). Kept apart
   * from `passwordAt`: what asks for the password itself is not satisfied by it. Older versions keep it as it is.
   */
  passkeyAt?: number;
  /**
   * 委員長 2026-12-17「通したものとみなしましょう」: a password sign-in on a remembered browser counts as the second factor
   * passed, at the sign-in's time, for signing in to other sites (oidc/provider.ts) only. Kept apart from `mfaAt` so a
   * screen that asks for the factor again (the login e-mail change) is not satisfied by it. The method is the one the
   * browser was remembered with, absent when unknown. Older versions skip both.
   */
  mfaDeviceAt?: number;
  mfaDeviceMethod?: MfaMethod;
  /**
   * The remembered browser's record it signed in with (its `hash`): the pass counts only while that record is still
   * there and valid, so forgetting, removing a factor, the 30 days and an older version's changes all end it.
   */
  mfaDeviceHash?: string;
  /**
   * The key of the session this one continues (2026-12-26): the password typed again, the second factor passed or a new
   * password gives the session a new key, and this stays the first one's. Absent on a session that has its first key.
   * Older versions keep or drop it; nothing of the sign-in depends on it (push notifications do, ../push/).
   */
  firstKey?: string;
  discordUserId: string;
  version: number;
  createdAt: number;
  expiresAt: number;
  /** What the person is shown about the sign-ins before this one (absent in older files). */
  previousLoginAt?: number | null;
  failedBefore?: number;
}

/** 'master': マスター管理者（権限設定者を選べる）。'setter': 権限設定者（権限管理者）。 */
export type AccessManagerRole = 'master' | 'setter';

export interface AccessManagerChange {
  at: number;
  /** Discord user IDs. */
  actor: string;
  target: string;
  before: AccessManagerRole | 'none';
  after: AccessManagerRole | 'none';
  /**
   * 'restore': made a master by the operator's tool `cli.js restore-master` (2026-12-11), not on the settings screen
   * (`actor` is then the person themselves). Absent otherwise; older versions keep the entry as it is.
   */
  via?: 'restore';
}

/**
 * Who manages access (2026-11-06). Absent until a master first changes it; until then the chair
 * (bootstrapDiscordUserId) is the only master. Older versions of the app read a file with this field
 * and ignore it.
 */
export interface AccessManagers {
  version: number;
  masters: string[];
  setters: string[];
  /** Newest last, at most ACCESS_MANAGER_HISTORY entries. */
  history: AccessManagerChange[];
}

export const ACCESS_MANAGER_HISTORY = 100;

export interface AccountState {
  cardAuth?: CardAuthState;
  accessManagers?: AccessManagers;
  schema: typeof ACCOUNT_SCHEMA;
  revision: number;
  nextInitialId: number;
  accounts: Record<string, Account>;
  sessions: Record<string, Session>;
  issuerNonces: Record<string, number>;
}

export class AccountStateError extends Error {}

/**
 * How a second factor is kept in the file: ten passkeys and the ten newest remembered browsers where the older versions
 * read them (they keep the rest untouched), the others beside them.
 */
interface MfaInFile extends AccountMfa {
  morePasskeys?: MfaPasskey[];
  /** `next`: the oldest of `devices` when written. Another one there means an older version forgot some since: these go too. */
  olderDevices?: { next: string; devices: MfaRememberedDevice[] };
}

function stateForFile(s: AccountState): AccountState {
  const accounts = Object.fromEntries(
    Object.entries(s.accounts).map(([uid, a]): [string, Account] => {
      if (!a.mfa || (a.mfa.passkeys.length <= MFA_READ_BY_OLDER && a.mfa.devices.length <= MFA_READ_BY_OLDER)) return [uid, a];
      const { passkeys, devices } = a.mfa;
      const newest = devices.slice(-MFA_READ_BY_OLDER);
      const mfa: MfaInFile = {
        ...a.mfa,
        passkeys: passkeys.slice(0, MFA_READ_BY_OLDER),
        devices: newest,
        ...(passkeys.length > MFA_READ_BY_OLDER ? { morePasskeys: passkeys.slice(MFA_READ_BY_OLDER) } : {}),
        ...(devices.length > MFA_READ_BY_OLDER ? { olderDevices: { next: newest[0]!.hash, devices: devices.slice(0, -MFA_READ_BY_OLDER) } } : {}),
      };
      return [uid, { ...a, mfa }];
    }),
  );
  return { ...s, accounts };
}

/** Puts what stateForFile set apart back in its place, in a document just read (checked afterwards). */
function joinFromFile(value: unknown): void {
  const accounts = (value as { accounts?: Record<string, { mfa?: MfaInFile | null } | null> } | null)?.accounts;
  if (!accounts || typeof accounts !== 'object') return;
  for (const a of Object.values(accounts)) {
    const mfa = a?.mfa;
    if (!mfa || typeof mfa !== 'object') continue;
    if (Array.isArray(mfa.morePasskeys) && Array.isArray(mfa.passkeys)) {
      const known = new Set(mfa.passkeys.map((p) => p?.id));
      mfa.passkeys.push(...mfa.morePasskeys.filter((p) => !known.has(p?.id)));
    }
    if (mfa.olderDevices && Array.isArray(mfa.devices) && mfa.devices[0]?.hash === mfa.olderDevices.next) mfa.devices.unshift(...mfa.olderDevices.devices);
    delete mfa.morePasskeys;
    delete mfa.olderDevices;
  }
}

const SNOWFLAKE = /^\d{17,20}$/;
const DIGEST = /^[0-9a-f]{64}$/;

export const emptyAccountState = (): AccountState => ({ schema: ACCOUNT_SCHEMA, revision: 0, nextInitialId: 1, accounts: {}, sessions: {}, issuerNonces: {} });

/** Structural check of the whole document; any unexpected shape refuses the state. */
export function validateAccountState(value: unknown): asserts value is AccountState {
  const fail = (): never => {
    throw new AccountStateError('アカウントの保存内容の形式が正しくありません。');
  };
  const s = value as AccountState;
  if (!s || typeof s !== 'object' || s.schema !== ACCOUNT_SCHEMA || !Number.isSafeInteger(s.revision) || !Number.isSafeInteger(s.nextInitialId) || s.nextInitialId < 1) fail();
  if (!s.accounts || typeof s.accounts !== 'object' || !s.sessions || typeof s.sessions !== 'object' || !s.issuerNonces || typeof s.issuerNonces !== 'object') fail();
  if (s.cardAuth !== undefined && !validateCardAuth(s.cardAuth)) fail();
  if (s.cardAuth && Object.values(s.cardAuth.cards).some(c => !s.accounts[c.discordUserId])) fail();
  const loginIds = new Set<string>();
  const studentIds = new Set<string>();
  const loginEmails = new Set<string>();
  for (const [uid, a] of Object.entries(s.accounts)) {
    if (!(SNOWFLAKE.test(uid) || isTemporaryStaffAccount(a)) || (isTemporaryStaffId(uid) && !isTemporaryStaffAccount(a)) || (!isTemporaryStaffId(uid) && a.accountType !== undefined) || a.discordUserId !== uid || !/^iy-\d{8}$/.test(a.initialLoginId) || loginIds.has(a.initialLoginId)) fail();
    if (!['pending', 'active', 'retired'].includes(a.status) || !Number.isSafeInteger(a.version) || a.version < 1) fail();
    if (a.studentId !== null && (typeof a.studentId !== 'string' || !/^[0-9A-Z]{5,12}$/.test(a.studentId) || studentIds.has(a.studentId))) fail();
    if (a.memberVerifiedAt !== null && !Number.isSafeInteger(a.memberVerifiedAt)) fail();
    if (a.password !== null && (a.password.alg !== 'scrypt' || typeof a.password.salt !== 'string' || typeof a.password.hash !== 'string')) fail();
    if (a.status === 'retired' && (a.password !== null || a.pending !== null)) fail();
    if (!Array.isArray(a.existingRoleIds) || a.existingRoleIds.some((r) => !SNOWFLAKE.test(r))) fail();
    if (a.lastLoginAt !== undefined && a.lastLoginAt !== null && !Number.isSafeInteger(a.lastLoginAt)) fail();
    if (a.lastAccessAt !== undefined && a.lastAccessAt !== null && !Number.isSafeInteger(a.lastAccessAt)) fail();
    if (a.failedSinceLogin !== undefined && (!Number.isSafeInteger(a.failedSinceLogin) || a.failedSinceLogin < 0)) fail();
    if (a.dailyFailures !== undefined && (!Array.isArray(a.dailyFailures) || a.dailyFailures.some((t) => !Number.isSafeInteger(t)))) fail();
    if (a.loginEmail !== undefined && a.loginEmail !== null) {
      if (typeof a.loginEmail !== 'string' || normalizeLoginEmail(a.loginEmail) !== a.loginEmail || isTemporaryStaffAccount(a)) fail();
      // Retired accounts may keep theirs (older versions retire without clearing it); they are never looked up by it.
      if (a.status !== 'retired') {
        if (loginEmails.has(a.loginEmail)) fail();
        loginEmails.add(a.loginEmail);
      }
    }
    if (a.loginEmailSetAt !== undefined && a.loginEmailSetAt !== null && !Number.isSafeInteger(a.loginEmailSetAt)) fail();
    if (a.loginEmailSetBy !== undefined && a.loginEmailSetBy !== null && !SNOWFLAKE.test(a.loginEmailSetBy)) fail();
    if (a.mfa !== undefined && a.mfa !== null && (!validMfa(a.mfa) || isTemporaryStaffAccount(a))) fail();
    if (a.mfaFailures !== undefined && (!Array.isArray(a.mfaFailures) || a.mfaFailures.some((t) => !Number.isSafeInteger(t)))) fail();
    loginIds.add(a.initialLoginId);
    if (a.studentId) studentIds.add(a.studentId);
  }
  for (const [hash, session] of Object.entries(s.sessions)) {
    if (session.via !== undefined && (!['email_code', 'email_password'].includes(session.via) || !DIGEST.test(session.emailRef ?? '') || session.cardId !== undefined)) fail();
    if (session.via === undefined && session.emailRef !== undefined) fail();
    if (session.passwordAt !== undefined && (!Number.isSafeInteger(session.passwordAt) || session.passwordAt < 0)) fail();
    if ((session.cardId !== undefined || session.deviceId !== undefined) && (!/^[a-f0-9]{32}$/.test(session.cardId ?? '') || !/^[a-f0-9]{32}$/.test(session.deviceId ?? ''))) fail();
    if (!DIGEST.test(hash) || !(SNOWFLAKE.test(session.discordUserId) || (isTemporaryStaffId(session.discordUserId) && isTemporaryStaffAccount(s.accounts[session.discordUserId]))) || !Number.isSafeInteger(session.expiresAt) || !Number.isSafeInteger(session.version)) fail();
    if (session.previousLoginAt !== undefined && session.previousLoginAt !== null && !Number.isSafeInteger(session.previousLoginAt)) fail();
    if (session.failedBefore !== undefined && (!Number.isSafeInteger(session.failedBefore) || session.failedBefore < 0)) fail();
    if (session.mfaAt !== undefined && (!Number.isSafeInteger(session.mfaAt) || session.mfaAt <= 0 || !['hwk', 'swk', 'otp'].includes(session.mfaMethod ?? ''))) fail();
    if (session.mfaAt === undefined && session.mfaMethod !== undefined) fail();
    if (session.passkeyAt !== undefined && (!Number.isSafeInteger(session.passkeyAt) || session.passkeyAt <= 0)) fail();
    if (session.mfaDeviceAt !== undefined && (!Number.isSafeInteger(session.mfaDeviceAt) || session.mfaDeviceAt <= 0 || !DIGEST.test(session.mfaDeviceHash ?? ''))) fail();
    if (session.mfaDeviceAt === undefined && session.mfaDeviceHash !== undefined) fail();
    if (session.firstKey !== undefined && !DIGEST.test(session.firstKey)) fail();
    if (session.mfaDeviceMethod !== undefined && (session.mfaDeviceAt === undefined || !['hwk', 'swk', 'otp'].includes(session.mfaDeviceMethod))) fail();
  }
  for (const [hash, expiresAt] of Object.entries(s.issuerNonces)) if (!DIGEST.test(hash) || !Number.isSafeInteger(expiresAt)) fail();
  if (s.accessManagers !== undefined && !validAccessManagers(s.accessManagers)) fail();
}

const B64URL_ID = /^[A-Za-z0-9_-]{16,1400}$/;
/** An ML-DSA-87 key is 3486 characters (2614 bytes of DER). */
const ADDED_KEY = /^[A-Za-z0-9_-]{16,4096}$/;
const SEALED = /^v1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{8,200}\.[A-Za-z0-9_-]{22}$/;

function validMfa(m: AccountMfa): boolean {
  const time = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
  if (!m || typeof m !== 'object' || typeof m.userHandle !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(m.userHandle) || !time(m.enrolledAt)) return false;
  if (m.totp !== null && (!m.totp || typeof m.totp.secret !== 'string' || !SEALED.test(m.totp.secret) || !time(m.totp.createdAt) || !time(m.totp.lastStep))) return false;
  if (!Array.isArray(m.passkeys) || m.passkeys.length > MFA_MAX_PASSKEYS || new Set(m.passkeys.map((p) => p?.id)).size !== m.passkeys.length) return false;
  for (const p of m.passkeys) {
    if (!p || typeof p.id !== 'string' || !B64URL_ID.test(p.id) || typeof p.publicKey !== 'string' || !B64URL_ID.test(p.publicKey) || !FIRST_PASSKEY_ALGS.includes(p.alg)) return false;
    if (p.added !== undefined && (!p.added || !ADDED_PASSKEY_ALGS.includes(p.added.alg) || typeof p.added.publicKey !== 'string' || !ADDED_KEY.test(p.added.publicKey))) return false;
    if (!Number.isSafeInteger(p.signCount) || p.signCount < 0 || p.signCount > 0xffffffff || typeof p.backupEligible !== 'boolean' || !Array.isArray(p.transports) || p.transports.some((t) => typeof t !== 'string')) return false;
    if (typeof p.label !== 'string' || p.label.length > 80 || !time(p.createdAt) || (p.lastUsedAt !== null && !time(p.lastUsedAt))) return false;
  }
  // A set with no factor left is removed whole (null), so none here means a broken file.
  if (m.totp === null && m.passkeys.length === 0) return false;
  if (!Array.isArray(m.backupCodes) || m.backupCodes.length > 20 || m.backupCodes.some((c) => !DIGEST.test(c)) || (m.backupCodesAt !== null && !time(m.backupCodesAt))) return false;
  if (!Array.isArray(m.devices) || m.devices.length > MFA_MAX_DEVICES || m.devices.some((d) => !d || !DIGEST.test(d.hash) || !Number.isSafeInteger(d.version) || !time(d.expiresAt) || (d.method !== undefined && !['hwk', 'swk', 'otp'].includes(d.method)))) return false;
  return true;
}

function validAccessManagers(m: AccessManagers): boolean {
  const uids = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && SNOWFLAKE.test(x)) && new Set(v).size === v.length;
  const role = (v: unknown) => v === 'master' || v === 'setter' || v === 'none';
  if (!m || typeof m !== 'object' || !Number.isSafeInteger(m.version) || m.version < 1 || !uids(m.masters) || !uids(m.setters)) return false;
  // A master always remains, and nobody is both.
  if (m.masters.length === 0 || m.setters.some((u) => m.masters.includes(u))) return false;
  if (!Array.isArray(m.history) || m.history.length > ACCESS_MANAGER_HISTORY) return false;
  return m.history.every((h) => h && Number.isSafeInteger(h.at) && SNOWFLAKE.test(h.actor) && SNOWFLAKE.test(h.target) && role(h.before) && role(h.after) && (h.via === undefined || h.via === 'restore'));
}

/**
 * Converts the production minimal runtime's account file. Accounts, password records, pending codes and
 * the replay cache are kept; sessions are not (they were one-hour sessions bound to its CSRF cookie), so
 * people sign in once more after the switch.
 */
export function migrateFromMinimum(value: unknown): AccountState {
  const m = value as { schema?: unknown; revision?: number; nextInitialId?: number; accounts?: Record<string, Omit<Account, 'studentId' | 'memberVerifiedAt'>>; issuerNonces?: Record<string, number> };
  if (!m || m.schema !== MINIMUM_SCHEMA || !m.accounts) throw new AccountStateError(`${MINIMUM_SCHEMA} の形式ではありません。`);
  const state: AccountState = {
    schema: ACCOUNT_SCHEMA,
    revision: 0,
    nextInitialId: m.nextInitialId ?? 1,
    accounts: Object.fromEntries(Object.entries(m.accounts).map(([uid, a]) => [uid, { ...a, studentId: null, memberVerifiedAt: null }])),
    sessions: {},
    issuerNonces: { ...(m.issuerNonces ?? {}) },
  };
  validateAccountState(state);
  return state;
}

export type MergeOutcome = 'trial-kept' | 'trial-newer' | 'production-newer' | 'production-only';

/**
 * Converts the production minimal runtime's file once more at the switch and keeps what people did in the
 * unified app during the trial, which ran on a copy migrated earlier. Every password change raises an
 * account's version, so for each account:
 * - unchanged on both sides (same version, status and password record): the unified app's record, with its
 *   student ID and sign-ins;
 * - a higher version in the unified app (password changed there): the unified app's record and sign-ins;
 * - otherwise (re-registered or reset through the old login): the production record, keeping the student ID
 *   set in the unified app; its sign-ins in the unified app end.
 * Accounts only in production (registered through the old login meanwhile) come as they are. An account
 * only in the unified app cannot be created there, so it stops the merge for a person to look at.
 */
export function mergeWithTrial(minimum: unknown, trial: unknown): { state: AccountState; report: { initialLoginId: string; outcome: MergeOutcome }[] } {
  const production = migrateFromMinimum(minimum);
  validateAccountState(trial);
  const extra = Object.keys(trial.accounts).filter((uid) => !production.accounts[uid]);
  if (extra.length > 0) throw new AccountStateError(`統合アプリにだけあるアカウントが ${extra.length} 件あります。統合を止めました。`);
  const accounts: Record<string, Account> = {};
  const keepSignIns = new Set<string>();
  const report: { initialLoginId: string; outcome: MergeOutcome }[] = [];
  for (const [uid, p] of Object.entries(production.accounts)) {
    const t = trial.accounts[uid];
    let outcome: MergeOutcome;
    if (!t) {
      accounts[uid] = p;
      outcome = 'production-only';
    } else if (t.initialLoginId !== p.initialLoginId) {
      throw new AccountStateError(`ログイン ID が食い違うアカウントがあります（${p.initialLoginId}）。統合を止めました。`);
    } else if (t.version === p.version && t.status === p.status && JSON.stringify(t.password) === JSON.stringify(p.password)) {
      accounts[uid] = t;
      keepSignIns.add(uid);
      outcome = 'trial-kept';
    } else if (t.version > p.version) {
      accounts[uid] = t;
      keepSignIns.add(uid);
      outcome = 'trial-newer';
    } else {
      accounts[uid] = { ...p, studentId: t.studentId };
      outcome = 'production-newer';
    }
    report.push({ initialLoginId: p.initialLoginId, outcome });
  }
  const sessions = Object.fromEntries(
    Object.entries(trial.sessions).filter(([, s]) => keepSignIns.has(s.discordUserId) && accounts[s.discordUserId]!.version === s.version),
  );
  const state: AccountState = {
    schema: ACCOUNT_SCHEMA,
    revision: trial.revision + 1,
    ...(trial.cardAuth ? { cardAuth: trial.cardAuth } : {}),
    ...(trial.accessManagers ? { accessManagers: trial.accessManagers } : {}),
    nextInitialId: Math.max(production.nextInitialId, trial.nextInitialId),
    accounts,
    sessions,
    issuerNonces: { ...trial.issuerNonces, ...production.issuerNonces },
  };
  validateAccountState(state);
  report.sort((x, y) => x.initialLoginId.localeCompare(y.initialLoginId));
  return { state, report };
}

export class AccountStore {
  private state: AccountState;

  private constructor(
    private readonly file: string | null,
    initial: AccountState,
  ) {
    this.state = initial;
  }

  /** Opens an existing state file. A missing file is created empty only when `createIfMissing`. */
  static open(file: string, options: { createIfMissing?: boolean } = {}): AccountStore {
    if (!existsSync(file)) {
      if (!options.createIfMissing) throw new AccountStateError('アカウントの保存ファイルがありません。');
      const store = new AccountStore(file, emptyAccountState());
      store.persist(store.state);
      return store;
    }
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    joinFromFile(parsed);
    validateAccountState(parsed);
    return new AccountStore(file, parsed);
  }

  static memory(initial: AccountState = emptyAccountState()): AccountStore {
    validateAccountState(initial);
    return new AccountStore(null, structuredClone(initial));
  }

  read<T>(fn: (s: Readonly<AccountState>) => T): T {
    return structuredClone(fn(this.state));
  }

  /** Applies `fn` to a copy and keeps it only if the copy validates and is durably written. */
  transact<T>(fn: (s: AccountState) => T): T {
    const draft = structuredClone(this.state);
    const result = fn(draft);
    draft.revision = this.state.revision + 1;
    validateAccountState(draft);
    this.persist(draft);
    this.state = draft;
    return structuredClone(result);
  }

  private persist(next: AccountState): void {
    if (this.file) writeFileDurable(this.file, `${JSON.stringify(stateForFile(next))}\n`);
  }
}
