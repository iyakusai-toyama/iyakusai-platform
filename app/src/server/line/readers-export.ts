import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { User } from '../domain/types.js';
import { writeFileDurable } from '../durable-file.js';
import { canReadLine } from './access.js';
import type { LineState } from './types.js';

// Contract D (2026-12-10): the Discord user IDs of the people who may read the committee's official LINE in the app
// now, for the relay (collectors/line-oa-relay). The relay lets a person who sees its Discord forum without a committee
// role (an administrator, the server owner) through only when that person is on this list.
//
// The file is SMM_MAIL_DIR/line-relay/readers.json, beside line-state.json. No configuration key: a build without this
// starts with the same configuration. It is derived data (written again on every start), so the backup leaves it out.
// The IDs identify people: the folder is 0700 and the file 0600, and the log never names an ID or a person.

export const LINE_READERS_DIR = 'line-relay';
export const LINE_READERS_FILE = 'readers.json';
/** The relay refuses a longer list. */
export const LINE_READERS_MAX = 1000;
/** Written again at least this often while unchanged: the relay ignores a list older than 26 hours. */
export const LINE_READERS_REFRESH_MS = 3_600_000;
/** How often the list is worked out again. */
export const LINE_READERS_CHECK_MS = 60_000;

/** Discord user IDs (snowflakes) as the relay accepts them: one other value would make it refuse the whole file. */
const SNOWFLAKE = /^[1-9][0-9]{16,19}$/;
const U64 = 1n << 64n;

export interface LineReadersDocument {
  version: 1;
  /** ISO 8601, UTC. */
  generatedAt: string;
  /** Strings, no duplicates, ascending as numbers. */
  discordUserIds: string[];
}

/** `lineDataDir` is the folder of line-state.json (SMM_MAIL_DIR). */
export const lineReadersFile = (lineDataDir: string): string => join(lineDataDir, LINE_READERS_DIR, LINE_READERS_FILE);

/** Ascending as numbers: the IDs have no leading zeros, so a shorter one is smaller. */
const byNumber = (a: string, b: string) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

/**
 * Who reads the account `accountId` in the app now: an account with a Discord user ID, on the trial list of the mail
 * screens (`opens`), for which canReadLine holds (it leaves out disabled accounts and temporary staff).
 */
export function lineReaderDiscordIds(
  state: LineState,
  accountId: string,
  people: readonly User[],
  discordUserIdOf: (userId: string) => string | null,
  opens: (discordUserId: string) => boolean,
): string[] {
  const ids = new Set<string>();
  for (const person of people) {
    const discordUserId = discordUserIdOf(person.id);
    if (discordUserId === null || !SNOWFLAKE.test(discordUserId) || BigInt(discordUserId) >= U64) continue;
    if (opens(discordUserId) && canReadLine(state, person, accountId)) ids.add(discordUserId);
  }
  return [...ids].sort(byNumber);
}

/** Replaces the file through a temporary file in the same folder (0600); the folder is made or set to 0700. */
export function writeLineReaders(file: string, discordUserIds: readonly string[], nowMs: number): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir keeps the mode of a folder that is already there; the relay accepts only a folder nobody else can write.
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
  const doc: LineReadersDocument = { version: 1, generatedAt: new Date(nowMs).toISOString(), discordUserIds: [...discordUserIds] };
  writeFileDurable(file, `${JSON.stringify(doc, null, 2)}\n`);
}

export interface LineReadersExportOptions {
  file: string;
  /** The list now (lineReaderDiscordIds). */
  readers: () => string[];
  now: () => number;
  log?: (line: string) => void;
  write?: (file: string, discordUserIds: readonly string[], nowMs: number) => void;
}

export type LineReadersCheck = 'written' | 'unchanged' | 'failed';

const errorCode = (err: unknown): string => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code) ? code : '不明';
};

/**
 * Writes the list on start, when it changes, and unchanged every hour. A failed write never stops the app: one line in
 * the log (no path beyond the file's name, no ID, no name), then again on the next check.
 */
export class LineReadersExport {
  private written: { key: string; at: number } | null = null;
  private failureLoggedAt: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly log: (line: string) => void;
  private readonly write: (file: string, discordUserIds: readonly string[], nowMs: number) => void;

  constructor(private readonly options: LineReadersExportOptions) {
    this.log = options.log ?? ((line) => console.error(line));
    this.write = options.write ?? writeLineReaders;
  }

  /** One check: writes when nothing was written yet, the list changed, or the last write is an hour old. */
  check(): LineReadersCheck {
    const at = this.options.now();
    try {
      let ids = this.options.readers();
      const key = ids.join(',');
      const last = this.written;
      // A clock set back would leave a list dated in the future, which the relay refuses: written again too.
      if (last && last.key === key && at >= last.at && at - last.at < LINE_READERS_REFRESH_MS) return 'unchanged';
      if (ids.length > LINE_READERS_MAX) {
        // Never a non-reader, and never the previous list left in force: the smallest IDs only (the rest are refused).
        this.log(`公式LINE を読める人が ${ids.length} 人いて上限（${LINE_READERS_MAX} 人）を超えたため、転送に渡す一覧（${LINE_READERS_DIR}/${LINE_READERS_FILE}）には ${LINE_READERS_MAX} 人だけを書きます。`);
        ids = ids.slice(0, LINE_READERS_MAX);
      }
      this.write(this.options.file, ids, at);
      this.written = { key, at };
      this.failureLoggedAt = null;
      return 'written';
    } catch (err) {
      if (this.failureLoggedAt === null || at - this.failureLoggedAt >= LINE_READERS_REFRESH_MS || at < this.failureLoggedAt) {
        this.failureLoggedAt = at;
        this.log(`公式LINE を読める人の一覧（${LINE_READERS_DIR}/${LINE_READERS_FILE}）を書けませんでした（${errorCode(err)}）。1 分ごとに書き直しを試みます。アプリはそのまま動きます。`);
      }
      return 'failed';
    }
  }

  /** Checks now and then every minute until stop(). */
  start(): void {
    this.check();
    this.timer = setInterval(() => this.check(), LINE_READERS_CHECK_MS);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
