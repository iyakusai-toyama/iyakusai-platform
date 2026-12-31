/**
 * 登録と臨時スタッフ (2026-12-11): three values of the Discord login that the operator used to write in files and
 * restart the app for — when the committee's bulk issue of registration codes is open (discord-auth.json
 * `bulkRegistrationUntil`), the shared Discord accounts that may never register (`excludedSharedDiscordUserIds`), and
 * the number range of the temporary staff accounts (SMM_TEMPORARY_STAFF_RANGE). They are set on a screen of the master
 * administrators (マスター管理者) and apply at once; the files and the environment give the first values only.
 * Rules and reasons: ../../docs/auth-settings.md.
 */

export const AUTH_SETTINGS_LIMITS = {
  /**
   * Longest the bulk issue may be opened from the screen, in days (open for good, it is a way to mass-issue codes): as
   * long as one of its codes may last (BULK_CODE_MAX_MS).
   */
  bulkDays: 8,
  /** Characters of the note on a shared account. */
  note: 1_000,
  /**
   * Numbers in a temporary staff range at most: a tenth of the eight-digit numbers. Ranges of a million numbers and more
   * are in use; what keeps members out is the check of their login IDs and student IDs, not the size.
   */
  staffRangeSize: 10_000_000,
  /** Changes kept in the record (2026-12-31; 30 before): years of them. */
  history: 1000,
} as const;

export const DISCORD_USER_ID = /^[1-9]\d{16,19}$/;
export const STAFF_NUMBER = /^\d{8}$/;

// C0 and C1 controls, line and paragraph separators and the bidirectional controls (as for the members' names).
// eslint-disable-next-line no-control-regex
const UNUSABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** A note as typed, as it is kept: NFC and without the spaces around it. */
export const cleanSharedNote = (typed: string): string => typed.normalize('NFC').trim();

/** Why `note` (already cleaned) cannot be kept, or null. An empty note is fine. */
export function sharedNoteProblem(note: string): string | null {
  if (note.length > AUTH_SETTINGS_LIMITS.note) return `メモは ${AUTH_SETTINGS_LIMITS.note.toLocaleString('ja-JP')} 文字までです（いま ${note.length.toLocaleString('ja-JP')} 文字）。`;
  if (UNUSABLE.test(note)) return 'メモに改行や使えない文字が入っています。';
  return null;
}

/** Why `first`-`last` cannot be a temporary staff range (before looking at the accounts), or null. */
export function staffRangeProblem(first: string, last: string): string | null {
  if (!STAFF_NUMBER.test(first) || !STAFF_NUMBER.test(last)) return '番号は 8 桁の数字で入力してください。';
  if (Number(first) > Number(last)) return '始まりの番号は、終わりの番号より大きくできません。';
  if (Number(last) - Number(first) + 1 > AUTH_SETTINGS_LIMITS.staffRangeSize) return `番号帯は ${AUTH_SETTINGS_LIMITS.staffRangeSize.toLocaleString('ja-JP')} 個までです。`;
  return null;
}

/** One change in the record (Discord IDs of shared accounts, ranges as `first-last`, times as ISO 8601). */
export type AuthSettingsChange =
  | { kind: 'bulk'; before: string | null; after: string | null }
  | { kind: 'shared'; added: string[]; removed: string[] }
  | { kind: 'staff'; before: string | null; after: string | null };

/** GET /api/auth-settings (master administrators only; 404 for everyone else and without the Discord login). */
export interface AuthSettingsResponse {
  /** 0 while nothing was saved here; every save moves it, and a save sends the one it read. */
  version: number;
  /** Why the settings saved here cannot be read (the first values apply meanwhile); null when there are none or they read. */
  unreadable: string | null;
  bulkRegistration: {
    /** Saved on this screen, or the server's discord-auth.json (the first value). */
    source: 'saved' | 'config';
    /** The end of the window (ISO 8601); null: closed. */
    until: string | null;
    /** Open now (`until` is in the future). */
    open: boolean;
    updatedAt: string | null;
    updatedByName: string | null;
  };
  sharedAccounts: {
    source: 'saved' | 'config';
    /** In the order kept. `account`: the committee account of that Discord ID, if any (it cannot sign in while listed). */
    accounts: { discordUserId: string; note: string; account: { name: string; status: 'pending' | 'active' | 'retired' } | null }[];
    updatedAt: string | null;
    updatedByName: string | null;
  };
  temporaryStaff: {
    /** Saved on this screen, or the server's SMM_TEMPORARY_STAFF_RANGE (the first value). */
    source: 'saved' | 'environment';
    range: { first: string; last: string } | null;
    /** SMM_TEMPORARY_STAFF_DISABLED=1: every staff sign-in is stopped by the server, whatever the range. */
    disabled: boolean;
    /** The temporary staff accounts there are (any status), and the lowest and highest of their numbers. */
    accounts: { total: number; active: number; lowest: string | null; highest: string | null };
    updatedAt: string | null;
    updatedByName: string | null;
  };
  /** Newest first. */
  history: ({ at: string; actorName: string } & AuthSettingsChange)[];
}

/** PUT /api/auth-settings/bulk-registration: open until `until` (ISO 8601 with its offset), or close (null). */
export interface BulkRegistrationSave {
  until: string | null;
  expectedVersion: number;
}

/** PUT /api/auth-settings/shared-accounts: the whole list. */
export interface SharedAccountsSave {
  accounts: { discordUserId: string; note: string }[];
  expectedVersion: number;
}

/** PUT /api/auth-settings/temporary-staff-range: the range, or none (null). */
export interface TemporaryStaffRangeSave {
  range: { first: string; last: string } | null;
  expectedVersion: number;
}
