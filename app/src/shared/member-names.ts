/**
 * 委員の氏名 (2026-12-07): the roster of real names (Discord user ID -> 氏名) the app shows for each member. It moved
 * from a file the operator kept by hand (discord-auth.json `namesFile`, now the first values) to a screen of the master
 * administrators (マスター管理者). Names are personal data: they are never put in a log line or an error message.
 * Rules and reasons: ../../docs/member-names.md.
 */

export const MEMBER_NAME_LIMITS = {
  /** Characters of a name (the same as the roster file's check). */
  name: 60,
  /** Changes kept in the record (2026-12-31; 30 before): years of them. */
  history: 1000,
} as const;

// C0 and C1 controls (line breaks and tabs among them), line and paragraph separators, and the bidirectional controls,
// which would let a name reorder the text around it.
// eslint-disable-next-line no-control-regex
const UNUSABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/** A name as typed, as it is kept: NFC (a name typed on a Mac may come decomposed) and without the spaces around it. */
export const cleanMemberName = (typed: string): string => typed.normalize('NFC').trim();

/** Why `name` (already cleaned) cannot be kept as a member's name, or null when it can. Never repeats the name. */
export function memberNameProblem(name: string): string | null {
  if (!name) return '名前を入力してください。';
  if (name.length > MEMBER_NAME_LIMITS.name) return `名前は ${MEMBER_NAME_LIMITS.name} 文字までです。`;
  if (UNUSABLE.test(name)) return '名前に改行や使えない文字が入っています。';
  return null;
}

/** GET /api/member-names (master administrators only; 404 for everyone else and without the Discord login). */
export interface MemberNamesResponse {
  /** 0 while the first values apply; every save moves it, and a save sends the one it read. */
  version: number;
  /** Where the names in use come from: saved on this screen, or the server's roster file (the first values). */
  source: 'saved' | 'config';
  /** Why the roster saved here cannot be read (the first values apply meanwhile); null when there is none or it reads. */
  unreadable: string | null;
  /**
   * Why the server's roster file (the first values) cannot be read, while they apply; null otherwise. The first save
   * copies that file, so with it a save starts from an empty roster and has to say so (`startEmpty`).
   */
  initialUnreadable: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
  /**
   * Every committee member with an account that is not retired (temporary staff are not members), with their roster
   * name or null. `pending`: registering or resetting the password now.
   */
  members: { discordUserId: string; name: string | null; studentId: string | null; loginId: string; departments: string[]; pending: boolean }[];
  /** Names in the roster of nobody listed above: no account yet, or one that left (retired). */
  others: { discordUserId: string; name: string; studentId: string | null; account: 'none' | 'retired' }[];
  /** Newest first. `studentId` is the person's whose name changed (to tell who it was). */
  history: { at: string; actorName: string; discordUserId: string; studentId: string | null; before: string | null; after: string | null }[];
}

/** PUT /api/member-names: one person's name; null takes it out of the roster. */
export interface MemberNameSave {
  discordUserId: string;
  name: string | null;
  expectedVersion: number;
  /** Sent when the screen said the server's roster file cannot be read: the roster starts from empty instead. */
  startEmpty?: boolean;
}
