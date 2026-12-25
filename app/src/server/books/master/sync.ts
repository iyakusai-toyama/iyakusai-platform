import { createHash } from 'node:crypto';
import { fiscalRange, fiscalYearOf, tokyoDate } from '../../../shared/books.js';
import { MASTER_ASK_DAYS, MASTER_FEATURE, MASTER_FIRST_YEAR, MASTER_KINDS, MASTER_STALE_HOURS, spreadsheetUrl, type MasterKind, type MissingMasterFile } from '../../../shared/books-master.js';
import { fmtDate } from '../../../shared/fmtDate.js';
import { backupResults } from '../backup-import/store.js';
import { featureOn } from '../features.js';
import { bookMode } from '../ledger/mode.js';
import { addDays } from '../ledger/read.js';
import { SheetsError, TRANSIENT, type SheetsFailure } from '../sheets.js';
import type { BooksStore } from '../store.js';
import { BACKUP_TITLES, backupSheets } from './backup.js';
import { masterFiles, type MasterFile } from './files.js';
import type { BookSheet, MasterWriter } from './grid.js';
import type { WaitingInvoice } from './invoices.js';
import { ORIGINAL_TITLES, originalSheets } from './original.js';

// When the files of 会計帳簿（原本・控え） are written (2026-12-25):
// - after a change of the books (with a pause, so a run of changes is one write), and when a file is chosen;
// - once a day without a change too, during the fiscal year and a month after it: 「システムが最後に書いた時刻」 on the
//   cover then says whether the app is alive. A year long over is written only when something of it changed;
// - again after a failure, sooner when it may pass by itself.
// What was sent last is kept as a hash, so an unchanged book is not sent again on the same day. Nothing is written
// while the part's switch is off or the books are not the single-entry book. A file that cannot be written does not
// hold up the others.

const DAILY_AFTER_DAYS = 31;
const TICK_MS = 60 * 60_000;
const RETRY_SOON_MS = 60_000;
const RETRY_LATER_MS = 10 * 60_000;

/** What the last writes of a file came to (in the books' meta table, so that a restart keeps it). */
export interface MasterState {
  spreadsheetId: string;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  lastError: SheetsFailure | null;
  /** Since when no write has gone through (the first failure after the last write that did). */
  failingSince: string | null;
  /** Of the sheets as they were last written. */
  hash: string | null;
}

type FileOf = Pick<MasterFile, 'kind' | 'fiscalYear' | 'spreadsheetId'>;
const metaKey = (f: Pick<FileOf, 'kind' | 'fiscalYear'>) => `master.${f.kind}.${f.fiscalYear}`;

/** The state of a file; a fresh one when another was chosen in its place since. */
export function masterState(store: BooksStore, file: FileOf): MasterState {
  const { spreadsheetId } = file;
  const fresh: MasterState = { spreadsheetId, lastOkAt: null, lastAttemptAt: null, lastError: null, failingSince: null, hash: null };
  const raw = store.meta(metaKey(file));
  if (!raw) return fresh;
  try {
    const saved = JSON.parse(raw) as MasterState;
    return saved.spreadsheetId === spreadsheetId ? { ...fresh, ...saved } : fresh;
  } catch {
    return fresh;
  }
}

/** What a file says of itself: whose book it holds. */
export const fileMark = (f: Pick<FileOf, 'kind' | 'fiscalYear'>) => `${f.kind}:${f.fiscalYear}`;
export const TITLES: Record<MasterKind, readonly string[]> = { original: ORIGINAL_TITLES, backup: BACKUP_TITLES };

/** The part is on and the books are what the files are made from. */
export const masterOn = (store: BooksStore) => featureOn(store, MASTER_FEATURE) && bookMode(store) === 'ledger';

/** Written at least once a day: from the year's first day to a month after its last. */
function writtenDaily(store: BooksStore, fiscalYear: number, now: number): boolean {
  const { from, to } = fiscalRange(fiscalYear, store.fiscalStartMonth());
  const today = tokyoDate(now);
  return from <= today && today <= addDays(to, DAILY_AFTER_DAYS);
}

/**
 * How many files are behind (for 「いま対応が必要なもの」): no write has gone through for MASTER_STALE_HOURS, or — when
 * none was even tried, the key gone from the server for example — a file that is written daily has none for two days.
 */
export function staleMasterFiles(store: BooksStore, now: number): number {
  if (!masterOn(store)) return 0;
  const hours = (since: string) => (now - Date.parse(since)) / 3_600_000;
  return masterFiles(store).files.filter((f) => {
    const s = masterState(store, f);
    if (s.failingSince !== null && hours(s.failingSince) >= MASTER_STALE_HOURS) return true;
    const begins = `${fiscalRange(f.fiscalYear, store.fiscalStartMonth()).from}T00:00:00+09:00`;
    const since = s.lastOkAt ?? (Date.parse(f.setAt) > Date.parse(begins) ? f.setAt : begins);
    return writtenDaily(store, f.fiscalYear, now) && hours(since) >= 2 * MASTER_STALE_HOURS;
  }).length;
}

/** The files nobody has chosen of this fiscal year and, from MASTER_ASK_DAYS before it begins, of the next. */
export function missingMasterFiles(store: BooksStore, now: number): MissingMasterFile[] {
  if (!masterOn(store)) return [];
  const startMonth = store.fiscalStartMonth();
  const today = tokyoDate(now);
  const { files } = masterFiles(store);
  const thisYear = fiscalYearOf(today, startMonth);
  return [thisYear, thisYear + 1].flatMap((fiscalYear) => {
    const startsOn = fiscalRange(fiscalYear, startMonth).from;
    if (fiscalYear < MASTER_FIRST_YEAR || today < addDays(startsOn, -MASTER_ASK_DAYS)) return [];
    return MASTER_KINDS.filter((kind) => !files.some((f) => f.kind === kind && f.fiscalYear === fiscalYear)).map((kind) => ({ kind, fiscalYear, startsOn, begun: startsOn <= today }));
  });
}

export interface MasterSyncDeps {
  store: BooksStore;
  writer: Pick<MasterWriter, 'write' | 'check' | 'account' | 'entries'>;
  nameOf: (userId: string) => string;
  /** 入金確認's invoices that wait for their money; none without it. */
  invoices: () => WaitingInvoice[];
  now: () => number;
  debounceMs: number;
  tickMs?: number;
}

export class MasterSync {
  private timer: NodeJS.Timeout | null = null;
  /** When the timer fires (performance.now()). */
  private due = 0;
  /** The timer is for something new, not only to try a failed write again. */
  private changed = false;
  private readonly tick: NodeJS.Timeout;
  private running: Promise<void> | null = null;
  private again: 'due' | 'all' | null = null;
  private closed = false;

  constructor(private readonly deps: MasterSyncDeps) {
    // The day changes without a change of the books. A failure's own retry is already on its way.
    this.tick = setInterval(() => {
      if (this.behind()) this.request(0);
    }, deps.tickMs ?? TICK_MS);
    this.tick.unref?.();
  }

  get writer(): MasterSyncDeps['writer'] {
    return this.deps.writer;
  }

  /** A file that should have been written today and was not. */
  private behind(): boolean {
    const { store } = this.deps;
    return masterOn(store) && masterFiles(store).files.some((f) => this.daily(f.fiscalYear) && !this.writtenToday(masterState(store, f)));
  }

  private today(): string {
    return tokyoDate(this.deps.now());
  }

  private daily(fiscalYear: number): boolean {
    return writtenDaily(this.deps.store, fiscalYear, this.deps.now());
  }

  private writtenToday(s: MasterState): boolean {
    return s.lastOkAt !== null && tokyoDate(s.lastOkAt) === this.today();
  }

  /**
   * Something changed: write after the pause. A pending write is not pushed back further, and one that waits longer
   * (the retry of another year's file) is brought forward.
   */
  request(delayMs = this.deps.debounceMs, retry = false): void {
    if (this.closed || !masterOn(this.deps.store)) return;
    if (!retry) this.changed = true;
    const due = performance.now() + delayMs;
    if (this.timer) {
      if (this.due <= due) return;
      clearTimeout(this.timer);
    }
    this.due = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delayMs);
    this.timer.unref?.();
  }

  /** A write is to come: of a change, or the retry of one that failed. */
  pending(): boolean {
    return this.timer !== null || this.running !== null;
  }

  /** A change is not in the files yet (the retry of a failed write alone is not one). */
  behindAChange(): boolean {
    return this.running !== null || (this.timer !== null && this.changed);
  }

  /** Writes the files that are due — or every file (`all`: the button) — and waits for it. */
  async run(all = false): Promise<void> {
    if (this.closed) return;
    if (this.running) {
      this.again = all || this.again === 'all' ? 'all' : 'due';
      return this.running;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.running = (async () => {
      let next: 'due' | 'all' | null = all ? 'all' : 'due';
      while (next && !this.closed) {
        this.again = null;
        this.changed = false;
        await this.writeFiles(next === 'all');
        next = this.again;
      }
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async writeFiles(all: boolean): Promise<void> {
    const { store } = this.deps;
    if (!masterOn(store)) return;
    let retryMs = 0;
    for (const file of masterFiles(store).files) {
      if (this.closed) return;
      const failure = await this.writeFile(file, all);
      if (failure) retryMs = Math.max(retryMs, TRANSIENT.has(failure) ? RETRY_SOON_MS : RETRY_LATER_MS);
    }
    if (retryMs > 0) this.request(Math.max(retryMs, this.deps.debounceMs), true);
  }

  /** A file's sheets as the book is now; null before its year has begun. */
  private build({ kind, fiscalYear, spreadsheetId }: FileOf): BookSheet[] | null {
    const { store, nameOf, invoices } = this.deps;
    const today = this.today();
    const url = (of: MasterKind) => {
      const other = masterFiles(store).files.find((f) => f.fiscalYear === fiscalYear && f.kind === of);
      return other ? spreadsheetUrl(other.spreadsheetId) : null;
    };
    return kind === 'original' ? originalSheets(store, { fiscalYear, today, nameOf, backupUrl: url('backup') }) : backupSheets(store, { fiscalYear, today, invoices: invoices(), originalUrl: url('original'), results: backupResults(store, spreadsheetId) });
  }

  private async writeFile(file: FileOf, all: boolean): Promise<SheetsFailure | null> {
    const { store, writer, now } = this.deps;
    const { fiscalYear, spreadsheetId } = file;
    const at = new Date(now()).toISOString();
    const before = masterState(store, file);
    /** Only while the file is still the year's (another one may have been chosen while this was on its way). */
    const save = (s: MasterState) => {
      if (this.closed) return;
      if (masterFiles(store).files.some((f) => f.kind === file.kind && f.fiscalYear === fiscalYear && f.spreadsheetId === spreadsheetId)) store.setMeta(metaKey(file), JSON.stringify(s));
    };
    try {
      let sheets: BookSheet[] | null;
      try {
        sheets = this.build(file);
      } catch {
        throw new SheetsError('build');
      }
      if (sheets === null) return null;
      const hash = createHash('sha256').update(JSON.stringify(sheets)).digest('hex');
      const due = all || before.lastError !== null || before.hash !== hash || (this.daily(fiscalYear) && !this.writtenToday(before));
      if (!due) return null;
      await writer.write(spreadsheetId, fileMark(file), sheets, fmtDate(at));
      save({ spreadsheetId, lastOkAt: new Date(now()).toISOString(), lastAttemptAt: at, lastError: null, failingSince: null, hash });
      return null;
    } catch (err) {
      const failure: SheetsFailure = err instanceof SheetsError ? err.failure : 'invalid';
      save({ ...before, lastAttemptAt: at, lastError: failure, failingSince: before.failingSince ?? at });
      return failure;
    }
  }

  close(): void {
    this.closed = true;
    clearInterval(this.tick);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
