import { randomBytes } from 'node:crypto';
import { constants, copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXTERNAL_DEADLINE_LIMITS, isDeadlineDate, type ExternalDeadline } from '../../shared/watch.js';
import { writeFileDurable } from '../durable-file.js';
import type { AiDown, AiFailureKind, AiHealthReport, NoticeState } from './watch-checks.js';

// The files of 設定 › 期限と見張り (2026-12-11, ../../../docs/watch.md), beside the notice board in the mail folder (the
// demo's data folder in the demo); the app's backup copies both. Never inside mail.sqlite3 or accounts.json: a version
// from before does not know them and simply does not read them.
// - watch-deadlines.json: the deadlines outside the app, saved by an access administrator (as department-roles.json:
//   a version number for conflicts, a short record, and a file that cannot be read is not used at all — the screen
//   says why, and saving again keeps the unreadable file under another name).
// - watch-state.json: what the Bot last reported and which notices it posted. A file that cannot be read starts over
//   (at worst a notice is posted again); it is written only when something in it changed.

export const WATCH_DEADLINES_FILE = 'watch-deadlines.json';
export const WATCH_STATE_FILE = 'watch-state.json';

export interface DeadlineHistoryEntry {
  at: string;
  /** The app's user ID of who saved it (the name is looked up when shown). */
  actor: string;
  action: 'add' | 'edit' | 'delete';
  name: string;
}

export interface DeadlinesState {
  version: number;
  items: readonly ExternalDeadline[];
  updatedAt: string | null;
  updatedBy: string | null;
  history: readonly DeadlineHistoryEntry[];
  unreadable: string | null;
}

export class DeadlinesConflict extends Error {
  constructor() {
    super('conflict');
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** Why `items` cannot be the list, or null. Names and notes are already trimmed. */
export function deadlinesProblem(items: readonly ExternalDeadline[]): string | null {
  const ids = new Set<string>();
  for (const d of items) {
    if (!/^d-[0-9a-f]{12}$/.test(d.id) || ids.has(d.id)) return '期限の ID が正しくありません。再読み込みしてからやり直してください。';
    ids.add(d.id);
    if (!d.name) return '名前を入力してください。';
    if (d.name.length > EXTERNAL_DEADLINE_LIMITS.name) return `名前は ${EXTERNAL_DEADLINE_LIMITS.name} 文字までです（「${d.name.slice(0, 20)}…」はいま ${d.name.length.toLocaleString('ja-JP')} 文字）。`;
    if (CONTROL.test(d.name)) return `名前に改行などは使えません（${d.name.slice(0, 20)}）。`;
    if (!isDeadlineDate(d.date)) return `${d.name}：期限の日付が正しくありません。`;
    if (d.note.length > EXTERNAL_DEADLINE_LIMITS.note) return `${d.name}：メモは ${EXTERNAL_DEADLINE_LIMITS.note.toLocaleString('ja-JP')} 文字までです（いま ${d.note.length.toLocaleString('ja-JP')} 文字）。`;
    if (CONTROL.test(d.note)) return `${d.name}：メモに改行などは使えません。`;
  }
  return null;
}

export const newDeadlineId = () => `d-${randomBytes(6).toString('hex')}`;

function parseDeadlines(text: string): Omit<DeadlinesState, 'unreadable'> | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'JSON として読めません。';
  }
  if (!isObject(raw)) return '中身の形が正しくありません。';
  if (typeof raw.version !== 'number' || !Number.isInteger(raw.version) || raw.version < 1) return '版番号（version）がありません。';
  if (!Array.isArray(raw.items)) return '一覧（items）がありません。';
  const items: ExternalDeadline[] = [];
  for (const v of raw.items) {
    if (!isObject(v) || typeof v.id !== 'string' || typeof v.name !== 'string' || typeof v.date !== 'string' || typeof v.note !== 'string') return '一覧の形が正しくありません。';
    items.push({ id: v.id, name: v.name, date: v.date, note: v.note });
  }
  const problem = deadlinesProblem(items);
  if (problem) return problem;
  const history = Array.isArray(raw.history)
    ? raw.history
        .filter((h): h is Record<string, unknown> => isObject(h) && typeof h.at === 'string' && typeof h.actor === 'string' && typeof h.name === 'string' && ['add', 'edit', 'delete'].includes(h.action as string))
        .map((h) => ({ at: h.at as string, actor: h.actor as string, action: h.action as DeadlineHistoryEntry['action'], name: h.name as string }))
        .slice(-EXTERNAL_DEADLINE_LIMITS.history)
    : [];
  return { version: raw.version, items, updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null, updatedBy: typeof raw.updatedBy === 'string' ? raw.updatedBy : null, history };
}

/** What changed between two lists, for the record. */
function changesOf(before: readonly ExternalDeadline[], after: readonly ExternalDeadline[]): Omit<DeadlineHistoryEntry, 'at' | 'actor'>[] {
  const old = new Map(before.map((d) => [d.id, d]));
  const now = new Map(after.map((d) => [d.id, d]));
  const out: Omit<DeadlineHistoryEntry, 'at' | 'actor'>[] = [];
  for (const d of after) {
    const was = old.get(d.id);
    if (!was) out.push({ action: 'add', name: d.name });
    else if (was.name !== d.name || was.date !== d.date || was.note !== d.note) out.push({ action: 'edit', name: d.name });
  }
  for (const d of before) if (!now.has(d.id)) out.push({ action: 'delete', name: d.name });
  return out;
}

export class DeadlinesStore {
  private state: DeadlinesState;
  private readonly file: string;

  constructor(dir: string) {
    this.file = join(dir, WATCH_DEADLINES_FILE);
    this.state = this.load();
  }

  current(): DeadlinesState {
    return this.state;
  }

  private load(): DeadlinesState {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 0, items: [], updatedAt: null, updatedBy: null, history: [], unreadable: null };
      return this.unreadable('ファイルを開けません。');
    }
    const saved = parseDeadlines(text);
    return typeof saved === 'string' ? this.unreadable(saved) : { ...saved, unreadable: null };
  }

  private unreadable(reason: string): DeadlinesState {
    console.error(`${WATCH_DEADLINES_FILE} を読めないため、外の期限は空として扱います（${reason}）。設定 › 期限と見張り から保存し直せます。`);
    return { version: 0, items: [], updatedAt: null, updatedBy: null, history: [], unreadable: reason };
  }

  /** Replaces the list, saved by `actor` at `at`; `expectedVersion` is the version the screen read. */
  replace(next: readonly ExternalDeadline[], actor: string, at: string, expectedVersion: number): DeadlinesState {
    const problem = deadlinesProblem(next);
    if (problem) throw new Error(problem);
    const before = this.state;
    if (expectedVersion !== before.version) throw new DeadlinesConflict();
    const changes = changesOf(before.items, next);
    if (changes.length === 0 && !before.unreadable) return before;
    if (before.unreadable) {
      // Kept for whoever wants to see what was there; a file of the same name is never overwritten.
      try {
        copyFileSync(this.file, this.file.replace(/\.json$/, `.unreadable-${at.replace(/[-:.]/g, '')}.json`), constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }
    const history = [...before.history, ...changes.map((c) => ({ at, actor, ...c }))].slice(-EXTERNAL_DEADLINE_LIMITS.history);
    const saved = { version: before.version + 1, items: next.map((d) => ({ id: d.id, name: d.name, date: d.date, note: d.note })), updatedAt: at, updatedBy: actor, history };
    writeFileDurable(this.file, `${JSON.stringify(saved, null, 2)}\n`);
    this.state = { ...saved, unreadable: null };
    return this.state;
  }
}

// ---- watch-state.json

export interface WatchState extends NoticeState {
  /** The Bot's last report: when, whether it has a channel for the notices, and its AI's health. */
  bot: { seenAt: string; posting: boolean; ai: AiHealthReport | null } | null;
}

const KINDS: readonly AiFailureKind[] = ['auth', 'limit', 'timeout', 'other'];
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v)) ? v : null);

/** The Bot's AI report in `v`, or null when it is not one (also used for what the Bot sends). */
export function parseAiReport(v: unknown): AiHealthReport | null {
  if (!isObject(v)) return null;
  const f = v.lastFailure;
  const failure = isObject(f) && isoOrNull(f.at) && KINDS.includes(f.kind as AiFailureKind) ? { at: f.at as string, kind: f.kind as AiFailureKind } : null;
  if (f !== null && f !== undefined && !failure) return null;
  const failures = typeof v.failures === 'number' && Number.isInteger(v.failures) && v.failures >= 0 && v.failures <= 1_000_000 ? v.failures : null;
  if (failures === null) return null;
  if ((v.lastOkAt !== null && !isoOrNull(v.lastOkAt)) || (v.failingSince !== null && v.failingSince !== undefined && !isoOrNull(v.failingSince))) return null;
  return { lastOkAt: isoOrNull(v.lastOkAt), lastFailure: failure, failingSince: isoOrNull(v.failingSince), failures };
}

const EMPTY: WatchState = { bot: null, aiDown: null, delivered: {}, lastSent: null };

function parseState(text: string): WatchState {
  const raw = JSON.parse(text) as unknown;
  if (!isObject(raw) || raw.version !== 1) return EMPTY;
  const bot = isObject(raw.bot) && isoOrNull(raw.bot.seenAt) ? { seenAt: raw.bot.seenAt as string, posting: raw.bot.posting === true, ai: parseAiReport(raw.bot.ai) } : null;
  const d = raw.aiDown;
  const aiDown: AiDown | null = isObject(d) && isoOrNull(d.since) && (d.kind === 'auth' || d.kind === 'other') && typeof d.failures === 'number' ? { since: d.since as string, kind: d.kind as AiDown['kind'], failures: d.failures } : null;
  const delivered = isObject(raw.delivered) ? Object.fromEntries(Object.entries(raw.delivered).filter((e): e is [string, string] => isoOrNull(e[1]) !== null)) : {};
  const s = raw.lastSent;
  const lastSent = isObject(s) && isoOrNull(s.at) && typeof s.text === 'string' ? { at: s.at as string, text: s.text } : null;
  return { bot, aiDown, delivered, lastSent };
}

/** The file's text, and the part of it that is not the time of the Bot's last report. */
const textOf = (s: WatchState) => `${JSON.stringify({ version: 1, ...s }, null, 1)}\n`;
const contentOf = (s: WatchState) => textOf({ ...s, bot: s.bot && { ...s.bot, seenAt: '' } });
const seenOf = (s: WatchState) => Date.parse(s.bot?.seenAt ?? '') || 0;

/** The time of the Bot's last report alone is written at most this often (it reports every 5 minutes). */
const SEEN_WRITE_MS = 3_600_000;

export class WatchStateStore {
  private state: WatchState = EMPTY;
  private writtenContent: string;
  private writtenSeen: number;

  /** `dir` null: kept in memory only (no place to save). */
  constructor(private readonly dir: string | null) {
    if (dir) {
      try {
        this.state = parseState(readFileSync(join(dir, WATCH_STATE_FILE), 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`${WATCH_STATE_FILE} を読めないため、見張りの知らせの記録を空から始めます。`);
      }
    }
    this.writtenContent = contentOf(this.state);
    this.writtenSeen = seenOf(this.state);
  }

  current(): WatchState {
    return this.state;
  }

  /** Keeps `next`; writes the file when what it holds changed, or hourly for the time of the Bot's report alone. */
  set(next: WatchState): void {
    this.state = next;
    if (!this.dir) return;
    const content = contentOf(next);
    const seen = seenOf(next);
    if (content === this.writtenContent && seen - this.writtenSeen < SEEN_WRITE_MS) return;
    try {
      writeFileDurable(join(this.dir, WATCH_STATE_FILE), textOf(next));
      this.writtenContent = content;
      this.writtenSeen = seen;
    } catch {
      console.error(`${WATCH_STATE_FILE} を書けません（見張りの知らせの記録はメモリにだけ残ります）。`);
    }
  }
}
