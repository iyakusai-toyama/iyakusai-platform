import { constants, copyFileSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { MEMBER_NAME_LIMITS } from '../../shared/member-names.js';
import { writeFileDurable } from '../durable-file.js';

// Real names of accounts (personal data). Two places, one in use (2026-12-07, ../../../docs/member-names.md):
//  - the roster a master administrator saves on the settings screen (委員の氏名), kept in `member-names.json` beside
//    the account file (the app's backup copies it), never inside accounts.json: a version from before does not know it;
//  - until the first save, the roster file the operator kept outside Git, discord-auth.json `namesFile`
//    ({ "version": 1, "names": { "<Discord user ID>": "氏名" } }), re-read when it changes. The first save copies it.
// The saved roster is read once at start and replaced in memory by each save, so a save applies at once. A saved roster
// that cannot be read is not used at all: the roster file applies and the screen says why (never which name).
// A missing or invalid roster file shows no names (never guessed). No name is ever written to a log line.

export const MEMBER_NAMES_FILE = 'member-names.json';

const UID = /^[1-9]\d{16,19}$/;

/**
 * Student IDs of committee members, from the committee's own documents, maintained like the name
 * roster: { "version": 1, "studentIds": { "<Discord user ID>": "<student ID>" } }. Invalid entries are
 * ignored; a missing file assigns nothing.
 */
export class StudentIdRoster {
  private cache: { mtimeMs: number; size: number; ids: Map<string, string> } | null = null;

  constructor(
    private readonly file: string | null,
    private readonly normalize: (value: string) => string | null,
  ) {}

  studentIdOf(discordUserId: string): string | null {
    if (!this.file) return null;
    try {
      const stat = statSync(this.file);
      if (!this.cache || this.cache.mtimeMs !== stat.mtimeMs || this.cache.size !== stat.size) {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as { version?: unknown; studentIds?: Record<string, unknown> };
        const ids = new Map<string, string>();
        const seen = new Set<string>();
        if (parsed.version === 1 && parsed.studentIds && typeof parsed.studentIds === 'object') {
          for (const [uid, value] of Object.entries(parsed.studentIds)) {
            const id = typeof value === 'string' ? this.normalize(value) : null;
            // One student ID per person: a duplicated ID is ignored for everyone it names.
            if (!UID.test(uid) || !id) continue;
            if (seen.has(id)) {
              for (const [k, v] of ids) if (v === id) ids.delete(k);
              continue;
            }
            seen.add(id);
            ids.set(uid, id);
          }
        }
        this.cache = { mtimeMs: stat.mtimeMs, size: stat.size, ids };
      }
      return this.cache.ids.get(discordUserId) ?? null;
    } catch {
      return null;
    }
  }
}

export interface MemberNameChange {
  at: string;
  /** Discord user ID of the master administrator who saved (the name is looked up when shown). */
  actor: string;
  /** Whose name changed. */
  discordUserId: string;
  /** null: no name. */
  before: string | null;
  after: string | null;
}

export interface MemberNameState {
  source: 'saved' | 'config';
  /** 0 while the roster file's names apply. */
  version: number;
  names: ReadonlyMap<string, string>;
  updatedAt: string | null;
  updatedBy: string | null;
  /** Oldest first. */
  history: readonly MemberNameChange[];
  /** Why the saved roster cannot be read (the roster file applies meanwhile). */
  unreadable: string | null;
  /** Why the roster file cannot be read while it applies (then nobody has a name, and the first save cannot copy it). */
  initialUnreadable: string | null;
}

/**
 * A save refused: `version`, the roster changed since the screen read it; `initial_unreadable`, the roster file
 * cannot be read now, and the save did not say to start from an empty roster.
 */
export class MemberNameConflict extends Error {
  constructor(readonly reason: 'version' | 'initial_unreadable') {
    super(reason);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** An entry as the roster file has always been read: a Discord ID, and a name of 1 to 60 characters kept trimmed. */
function rosterName(uid: string, value: unknown): string | null {
  return UID.test(uid) && typeof value === 'string' && value.trim() && value.length <= MEMBER_NAME_LIMITS.name ? value.trim() : null;
}

interface RosterRead {
  names: ReadonlyMap<string, string>;
  problem: string | null;
}
const NO_ROSTER: RosterRead = { names: new Map(), problem: null };
const unreadableRoster = (problem: string): RosterRead => ({ names: new Map(), problem });

/** The roster file's names (entries not in shape are left out, as always), or why the file cannot be read at all. */
function parseRosterFile(text: string): RosterRead {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return unreadableRoster('JSON として読めません。');
  }
  if (!isObject(raw) || raw.version !== 1 || !isObject(raw.names)) return unreadableRoster('中身の形が正しくありません（version: 1 と names が要ります）。');
  const names = new Map<string, string>();
  for (const [uid, value] of Object.entries(raw.names)) {
    const name = rosterName(uid, value);
    if (name) names.set(uid, name);
  }
  return { names, problem: null };
}

interface SavedRoster {
  version: number;
  names: ReadonlyMap<string, string>;
  updatedAt: string | null;
  updatedBy: string | null;
  history: readonly MemberNameChange[];
}

function historyOf(value: unknown): MemberNameChange[] {
  if (!Array.isArray(value)) return [];
  const name = (v: unknown) => (typeof v === 'string' ? v : null);
  // The record decides nothing: an entry not in its shape is left out rather than making the file unreadable.
  return value
    .filter((h): h is Record<string, unknown> => isObject(h) && typeof h.at === 'string' && typeof h.actor === 'string' && typeof h.discordUserId === 'string')
    .map((h) => ({ at: h.at as string, actor: h.actor as string, discordUserId: h.discordUserId as string, before: name(h.before), after: name(h.after) }))
    .slice(-MEMBER_NAME_LIMITS.history);
}

/** The saved roster in `text`, or why it cannot be used (naming no name: the reason goes to the log). */
function parseSaved(text: string): SavedRoster | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'JSON として読めません。';
  }
  if (!isObject(raw)) return '中身の形が正しくありません。';
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return '版番号（version）がありません。';
  if (!isObject(raw.names)) return '名簿（names）がありません。';
  const names = new Map<string, string>();
  for (const [uid, value] of Object.entries(raw.names)) {
    if (!UID.test(uid)) return 'Discord の ID の形が正しくない項目があります。';
    if (rosterName(uid, value) !== value) return `名前の形が正しくない項目があります（Discord の ID の末尾 ${uid.slice(-4)}）。`;
    names.set(uid, value as string);
  }
  return {
    version: raw.version,
    names,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
    updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : null,
    history: historyOf(raw.history),
  };
}

export class NameRoster {
  private fileCache: { mtimeMs: number; size: number; read: RosterRead } | null = null;
  private saved: SavedRoster | null = null;
  private unreadable: string | null = null;

  /**
   * `file`: the roster file (discord-auth.json `namesFile`), the first values; null: none.
   * `savedFile`: where the screen saves the roster; null: the roster file only and nothing can be saved (tests, and the
   * screen is not offered).
   */
  constructor(
    private readonly file: string | null,
    private readonly savedFile: string | null = null,
  ) {
    if (savedFile) this.load(savedFile);
  }

  /** The saved roster beside the account file `stateFile`, the roster file `file` until the first save. */
  static besideAccounts(stateFile: string, file: string | null): NameRoster {
    return new NameRoster(file, join(dirname(stateFile), MEMBER_NAMES_FILE));
  }

  /** Members can have a roster name here: a roster file is set, or the screen can save one. Fixed for the app's life. */
  get configured(): boolean {
    return this.file !== null || this.savedFile !== null;
  }

  get savable(): boolean {
    return this.savedFile !== null;
  }

  nameOf(discordUserId: string): string | null {
    return (this.saved ? this.saved.names : this.readFile().names).get(discordUserId) ?? null;
  }

  current(): MemberNameState {
    if (this.saved) return { source: 'saved', ...this.saved, unreadable: null, initialUnreadable: null };
    const file = this.readFile();
    return { source: 'config', version: 0, names: file.names, updatedAt: null, updatedBy: null, history: [], unreadable: this.unreadable, initialUnreadable: file.problem };
  }

  private readFile(): RosterRead {
    if (!this.file) return NO_ROSTER;
    let stat;
    try {
      stat = statSync(this.file);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? NO_ROSTER : unreadableRoster('ファイルを開けません。');
    }
    if (this.fileCache && this.fileCache.mtimeMs === stat.mtimeMs && this.fileCache.size === stat.size) return this.fileCache.read;
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch {
      return unreadableRoster('ファイルを開けません。');
    }
    const read = parseRosterFile(text);
    this.fileCache = { mtimeMs: stat.mtimeMs, size: stat.size, read };
    return read;
  }

  private load(savedFile: string): void {
    let text: string;
    try {
      text = readFileSync(savedFile, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.markUnreadable('ファイルを開けません。');
      return;
    }
    const saved = parseSaved(text);
    if (typeof saved === 'string') this.markUnreadable(saved);
    else this.saved = saved;
  }

  private markUnreadable(reason: string): void {
    this.unreadable = reason;
    console.error(`${MEMBER_NAMES_FILE} を読めないため、委員の氏名は discord-auth.json の namesFile（初めの値）から出します（${reason}）。設定 › 委員の氏名 で名前を保存すると直ります。`);
  }

  /**
   * Sets one person's name (null: takes it out), saved by `actor` (a Discord user ID) at `at`. `expectedVersion` is the
   * version the screen read. Before the first save the roster file's names are copied first, so a name put right here
   * does not take away everyone else's; when that file cannot be read, only `startEmpty` lets the save go on (from an
   * empty roster). Nothing is written when the name is the same. `name` is already checked (memberNameProblem).
   */
  setName(discordUserId: string, name: string | null, actor: string, at: string, expectedVersion: number, startEmpty = false): MemberNameState {
    if (!this.savedFile) throw new Error('委員の氏名の保存先がありません。');
    if (name !== null && rosterName(discordUserId, name) !== name) throw new Error('名前の形が正しくありません。');
    const before = this.current();
    if (expectedVersion !== before.version) throw new MemberNameConflict('version');
    if (before.initialUnreadable && !startEmpty) throw new MemberNameConflict('initial_unreadable');
    const was = before.names.get(discordUserId) ?? null;
    if (was === name) return before;
    if (this.unreadable) {
      // Kept for whoever wants to see what was there; a file of the same name is never overwritten.
      const aside = this.savedFile.replace(/\.json$/, `.unreadable-${at.replace(/[-:.]/g, '')}.json`);
      try {
        copyFileSync(this.savedFile, aside, constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    const names = new Map(before.names);
    if (name === null) names.delete(discordUserId);
    else names.set(discordUserId, name);
    const history = [...before.history, { at, actor, discordUserId, before: was, after: name }].slice(-MEMBER_NAME_LIMITS.history);
    const sorted = Object.fromEntries([...names].sort(([a], [b]) => a.localeCompare(b)));
    writeFileDurable(this.savedFile, `${JSON.stringify({ version: before.version + 1, names: sorted, updatedAt: at, updatedBy: actor, history }, null, 2)}\n`);
    this.saved = { version: before.version + 1, names, updatedAt: at, updatedBy: actor, history };
    this.unreadable = null;
    return this.current();
  }
}
