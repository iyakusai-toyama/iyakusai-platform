import { constants, copyFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AUTH_SETTINGS_LIMITS, cleanSharedNote, DISCORD_USER_ID, sharedNoteProblem, type AuthSettingsChange } from '../../shared/auth-settings.js';
import { writeFileDurable } from '../durable-file.js';
import type { DiscordAuthConfig } from './config.js';
import { formatStaffNumber, parseStaffRange, setSavedStaffRange, staffRangeInForce } from './temporary-staff.js';

// 登録と臨時スタッフ (2026-12-11, ../../../docs/auth-settings.md): the bulk issue's window, the shared Discord accounts
// that may never register and the temporary staff number range, saved by a master administrator on the settings
// screen. They are kept in `auth-settings.json` beside the account file (the app's backup copies it), never inside
// accounts.json: a version from before does not know it, and an unknown field there would stop every sign-in after a
// rollback. Each of the three applies once saved here; until then its first value does (discord-auth.json
// `bulkRegistrationUntil` and `excludedSharedDiscordUserIds`, the environment's SMM_TEMPORARY_STAFF_RANGE).
// The file is read once at start and replaced in memory by each save, so a save applies at once. A file that cannot be
// read is not used at all (never a part of it): the first values apply and the screen says why. Saving again replaces
// it, keeping the unreadable file under another name.
// The staff range is the one value the whole process reads (temporary-staff.ts): a settings object with a file puts its
// range in force when it is made (before the account file is opened, which checks the staff accounts against it) and at
// each save.

export const AUTH_SETTINGS_FILE = 'auth-settings.json';

/**
 * The versions before 2026-12-31 refuse the whole file (so the staff range too) past 50 shared accounts or 40 characters
 * of a note. What they can read stays where they look for it; the rest is beside it, under names they ignore.
 */
const READ_BY_OLDER = { sharedAccounts: 50, note: 40 } as const;

export interface AuthSettingsHistoryEntry {
  at: string;
  /** Discord user ID of the master administrator who saved (the name is looked up when shown). */
  actor: string;
  change: AuthSettingsChange;
}

interface SavedPart {
  updatedAt: string;
  updatedBy: string;
}

interface Saved {
  version: number;
  bulk?: SavedPart & { until: number | null };
  shared?: SavedPart & { accounts: { discordUserId: string; note: string }[] };
  staff?: SavedPart & { range: readonly [number, number] | null };
  history: AuthSettingsHistoryEntry[];
}

/** What applies now, and where each value comes from. */
export interface AuthSettingsState {
  version: number;
  unreadable: string | null;
  bulk: { source: 'saved' | 'config'; until: number | null; updatedAt: string | null; updatedBy: string | null };
  shared: { source: 'saved' | 'config'; accounts: readonly { discordUserId: string; note: string }[]; updatedAt: string | null; updatedBy: string | null };
  staff: { source: 'saved' | 'environment'; range: readonly [number, number] | null; updatedAt: string | null; updatedBy: string | null };
  /** Oldest first. */
  history: readonly AuthSettingsHistoryEntry[];
}

/** One of the three, as a save sets it. */
export type AuthSettingsPatch =
  | { kind: 'bulk'; until: number | null }
  | { kind: 'shared'; accounts: { discordUserId: string; note: string }[] }
  | { kind: 'staff'; range: readonly [number, number] | null };

export class AuthSettingsConflict extends Error {
  constructor() {
    super('conflict');
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const rangeText = (range: readonly [number, number] | null): string | null => (range ? `${formatStaffNumber(range[0])}-${formatStaffNumber(range[1])}` : null);
const isoOf = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** Why `accounts` cannot be the list of shared accounts (`bootstrap`: the first master, never one), or null. */
export function sharedAccountsProblem(accounts: readonly { discordUserId: unknown; note: unknown }[], bootstrap: string): string | null {
  const seen = new Set<string>();
  for (const a of accounts) {
    if (typeof a.discordUserId !== 'string' || !DISCORD_USER_ID.test(a.discordUserId) || BigInt(a.discordUserId) >= 2n ** 64n) return 'Discord の ID の形が正しくない項目があります。';
    if (seen.has(a.discordUserId)) return `同じ Discord ID（…${a.discordUserId.slice(-4)}）が 2 回あります。`;
    seen.add(a.discordUserId);
    if (a.discordUserId === bootstrap) return '初めのマスター管理者（委員長）の Discord ID は入れられません。';
    if (typeof a.note !== 'string' || a.note !== a.note.normalize('NFC').trim()) return 'メモの形が正しくない項目があります。';
    const problem = sharedNoteProblem(a.note);
    if (problem) return problem;
  }
  return null;
}

function part(raw: unknown, name: string): SavedPart | string {
  if (!isObject(raw)) return `${name} の形が正しくありません。`;
  if (typeof raw.updatedAt !== 'string' || typeof raw.updatedBy !== 'string') return `${name} の保存の記録（updatedAt・updatedBy）がありません。`;
  return { updatedAt: raw.updatedAt, updatedBy: raw.updatedBy };
}

function historyOf(value: unknown): AuthSettingsHistoryEntry[] {
  if (!Array.isArray(value)) return [];
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  const texts = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  // The record never decides anything: an entry not in its shape is left out rather than making the file unreadable.
  const out: AuthSettingsHistoryEntry[] = [];
  for (const h of value) {
    if (!isObject(h) || typeof h.at !== 'string' || typeof h.actor !== 'string' || !isObject(h.change)) continue;
    const c = h.change;
    if (c.kind === 'bulk' || c.kind === 'staff') out.push({ at: h.at, actor: h.actor, change: { kind: c.kind, before: text(c.before), after: text(c.after) } });
    else if (c.kind === 'shared') out.push({ at: h.at, actor: h.actor, change: { kind: 'shared', added: texts(c.added), removed: texts(c.removed) } });
  }
  return out.slice(-AUTH_SETTINGS_LIMITS.history);
}

/** The saved settings in `text`, or why they cannot be used. */
function parseSaved(text: string, bootstrap: string): Saved | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'JSON として読めません。';
  }
  if (!isObject(raw)) return '中身の形が正しくありません。';
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return '版番号（version）がありません。';
  const saved: Saved = { version: raw.version, history: historyOf(raw.history) };
  if (raw.bulkRegistration !== undefined) {
    const p = part(raw.bulkRegistration, '一括登録（bulkRegistration）');
    if (typeof p === 'string') return p;
    const until = (raw.bulkRegistration as Record<string, unknown>).until;
    const ms = until === null ? null : typeof until === 'string' ? Date.parse(until) : NaN;
    if (ms !== null && !Number.isFinite(ms)) return '一括登録の期限（until）が日時ではありません。';
    saved.bulk = { ...p, until: ms };
  }
  if (raw.sharedAccounts !== undefined) {
    const p = part(raw.sharedAccounts, '共用アカウント（sharedAccounts）');
    if (typeof p === 'string') return p;
    const { accounts: first, moreAccounts: more = [] } = raw.sharedAccounts as Record<string, unknown>;
    if (!Array.isArray(first) || !Array.isArray(more) || ![...first, ...more].every(isObject)) return '共用アカウントの一覧（accounts）がありません。';
    const accounts = [...(first as Record<string, unknown>[]), ...(more as Record<string, unknown>[])].map((a) => ({ discordUserId: a.discordUserId, note: a.fullNote ?? a.note }));
    const problem = sharedAccountsProblem(accounts, bootstrap);
    if (problem) return problem;
    saved.shared = { ...p, accounts: accounts as { discordUserId: string; note: string }[] };
  }
  if (raw.temporaryStaffRange !== undefined) {
    const p = part(raw.temporaryStaffRange, '臨時スタッフの番号帯（temporaryStaffRange）');
    if (typeof p === 'string') return p;
    const range = (raw.temporaryStaffRange as Record<string, unknown>).range;
    const parsed = range === null ? null : typeof range === 'string' ? parseStaffRange(range) : undefined;
    if (parsed === undefined || (range !== null && parsed === null)) return '臨時スタッフの番号帯（range）の形が正しくありません。';
    saved.staff = { ...p, range: parsed };
  }
  return saved;
}

/**
 * Puts in force the staff range saved beside the account file `stateFile`, the way the app does at start, for the
 * operator's commands (cli.ts), which read the account file without the app: the file is checked against the range.
 * Nothing saved, or a file the app could not read either: the environment's range, as in the app. (The command does not
 * know the first master, so a file the app refuses only for naming the first master among the shared accounts is read
 * here; that file is refused by the app as a whole, staff range included.)
 */
export function applySavedStaffRangeBeside(stateFile: string): void {
  let text: string;
  try {
    text = readFileSync(join(dirname(stateFile), AUTH_SETTINGS_FILE), 'utf8');
  } catch {
    setSavedStaffRange(undefined);
    return;
  }
  const saved = parseSaved(text, '');
  setSavedStaffRange(typeof saved !== 'string' && saved.staff ? saved.staff.range : undefined);
}

function sharedForFile(accounts: readonly { discordUserId: string; note: string }[]) {
  const rows = accounts.map((a) => (a.note.length > READ_BY_OLDER.note ? { discordUserId: a.discordUserId, note: cleanSharedNote(a.note.slice(0, READ_BY_OLDER.note)), fullNote: a.note } : a));
  const more = rows.slice(READ_BY_OLDER.sharedAccounts);
  return { accounts: rows.slice(0, READ_BY_OLDER.sharedAccounts), ...(more.length ? { moreAccounts: more } : {}) };
}

function serialize(s: Saved): string {
  const value = {
    version: s.version,
    ...(s.bulk ? { bulkRegistration: { until: isoOf(s.bulk.until), updatedAt: s.bulk.updatedAt, updatedBy: s.bulk.updatedBy } } : {}),
    ...(s.shared ? { sharedAccounts: { ...sharedForFile(s.shared.accounts), updatedAt: s.shared.updatedAt, updatedBy: s.shared.updatedBy } } : {}),
    ...(s.staff ? { temporaryStaffRange: { range: rangeText(s.staff.range), updatedAt: s.staff.updatedAt, updatedBy: s.staff.updatedBy } } : {}),
    history: s.history,
  };
  return `${JSON.stringify(value, null, 2)}\n`;
}

export class AuthSettings {
  private saved: Saved | null = null;
  private unreadable: string | null = null;

  /**
   * `file` null: the first values only, nothing can be saved, and the staff range in force is left alone (tests, and
   * the screen is not offered). `config` is read on every use, for its first values.
   */
  constructor(
    private readonly file: string | null,
    private readonly config: Pick<DiscordAuthConfig, 'bootstrapDiscordUserId' | 'bulkRegistrationUntil' | 'excludedSharedDiscordUserIds'>,
  ) {
    if (!file) return;
    this.load(file);
    setSavedStaffRange(this.saved?.staff ? this.saved.staff.range : undefined);
  }

  /** The file beside the account file `stateFile`. */
  static besideAccounts(stateFile: string, config: Pick<DiscordAuthConfig, 'bootstrapDiscordUserId' | 'bulkRegistrationUntil' | 'excludedSharedDiscordUserIds'>): AuthSettings {
    return new AuthSettings(join(dirname(stateFile), AUTH_SETTINGS_FILE), config);
  }

  get savable(): boolean {
    return this.file !== null;
  }

  /** The end of the bulk issue's window (epoch ms), or null: closed. */
  bulkRegistrationUntil(): number | null {
    return this.saved?.bulk ? this.saved.bulk.until : this.config.bulkRegistrationUntil;
  }

  /** Discord user IDs that may never register or sign in. */
  excludedSharedIds(): readonly string[] {
    return this.saved?.shared ? this.saved.shared.accounts.map((a) => a.discordUserId) : this.config.excludedSharedDiscordUserIds;
  }

  current(): AuthSettingsState {
    const s = this.saved;
    const staff = staffRangeInForce();
    return {
      version: s?.version ?? 0,
      unreadable: this.unreadable,
      bulk: s?.bulk
        ? { source: 'saved', until: s.bulk.until, updatedAt: s.bulk.updatedAt, updatedBy: s.bulk.updatedBy }
        : { source: 'config', until: this.config.bulkRegistrationUntil, updatedAt: null, updatedBy: null },
      shared: s?.shared
        ? { source: 'saved', accounts: s.shared.accounts, updatedAt: s.shared.updatedAt, updatedBy: s.shared.updatedBy }
        : { source: 'config', accounts: this.config.excludedSharedDiscordUserIds.map((discordUserId) => ({ discordUserId, note: '' })), updatedAt: null, updatedBy: null },
      // The range in force is the process's (temporary-staff.ts); this object put it there when it has a file.
      staff: s?.staff && this.file
        ? { source: 'saved', range: s.staff.range, updatedAt: s.staff.updatedAt, updatedBy: s.staff.updatedBy }
        : { source: staff.source, range: staff.range, updatedAt: null, updatedBy: null },
      history: s?.history ?? [],
    };
  }

  private load(file: string): void {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.markUnreadable('ファイルを開けません。');
      return;
    }
    const saved = parseSaved(text, this.config.bootstrapDiscordUserId);
    if (typeof saved === 'string') this.markUnreadable(saved);
    else this.saved = saved;
  }

  private markUnreadable(reason: string): void {
    this.unreadable = reason;
    console.error(`${AUTH_SETTINGS_FILE} を読めないため、一括登録の期間・共用アカウント・臨時スタッフの番号帯は初めの値（discord-auth.json と SMM_TEMPORARY_STAFF_RANGE）で動きます（${reason}）。設定 › 登録と臨時スタッフ から保存し直せます。`);
  }

  /**
   * Sets one of the three, saved by `actor` (a Discord user ID) at `at`. `expectedVersion` is the version the screen
   * read. The value is already checked by the caller (the service). Nothing is written when it is the same, unless the
   * saved file is unreadable (the save is how it is put right).
   */
  save(patch: AuthSettingsPatch, actor: string, at: string, expectedVersion: number): AuthSettingsState {
    if (!this.file) throw new Error('登録と臨時スタッフの設定の保存先がありません。');
    const before = this.current();
    if (expectedVersion !== before.version) throw new AuthSettingsConflict();
    let change: AuthSettingsChange | null;
    if (patch.kind === 'bulk') {
      change = patch.until === before.bulk.until ? null : { kind: 'bulk', before: isoOf(before.bulk.until), after: isoOf(patch.until) };
    } else if (patch.kind === 'shared') {
      const was = new Set(before.shared.accounts.map((a) => a.discordUserId));
      const now = new Set(patch.accounts.map((a) => a.discordUserId));
      const added = [...now].filter((id) => !was.has(id));
      const removed = [...was].filter((id) => !now.has(id));
      const same = JSON.stringify(before.shared.accounts) === JSON.stringify(patch.accounts);
      change = same ? null : { kind: 'shared', added, removed };
    } else {
      change = rangeText(patch.range) === rangeText(before.staff.range) ? null : { kind: 'staff', before: rangeText(before.staff.range), after: rangeText(patch.range) };
    }
    // Saving the value already in force keeps it as this screen's (its first value no longer applies), with no record.
    const sourceSaved = patch.kind === 'bulk' ? before.bulk.source === 'saved' : patch.kind === 'shared' ? before.shared.source === 'saved' : before.staff.source === 'saved';
    if (change === null && sourceSaved && !this.unreadable) return before;
    if (this.unreadable) {
      // Kept for whoever wants to see what was there; a file of the same name is never overwritten.
      const aside = this.file.replace(/\.json$/, `.unreadable-${at.replace(/[-:.]/g, '')}.json`);
      try {
        copyFileSync(this.file, aside, constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    const base: Saved = this.saved ?? { version: 0, history: [] };
    const stamp = { updatedAt: at, updatedBy: actor };
    const next: Saved = {
      ...base,
      version: before.version + 1,
      history: change ? [...base.history, { at, actor, change }].slice(-AUTH_SETTINGS_LIMITS.history) : [...base.history],
      ...(patch.kind === 'bulk' ? { bulk: { ...stamp, until: patch.until } } : {}),
      ...(patch.kind === 'shared' ? { shared: { ...stamp, accounts: patch.accounts.map((a) => ({ ...a })) } } : {}),
      ...(patch.kind === 'staff' ? { staff: { ...stamp, range: patch.range } } : {}),
    };
    writeFileDurable(this.file, serialize(next));
    this.saved = next;
    this.unreadable = null;
    if (patch.kind === 'staff') setSavedStaffRange(patch.range);
    return this.current();
  }
}
