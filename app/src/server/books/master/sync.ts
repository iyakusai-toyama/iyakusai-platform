import { createHash } from 'node:crypto';
import { fiscalRange, tokyoDate } from '../../../shared/books.js';
import { MASTER_FEATURE, MASTER_STALE_HOURS } from '../../../shared/books-master.js';
import { fmtDate } from '../../../shared/fmtDate.js';
import { featureOn } from '../features.js';
import { bookMode } from '../ledger/mode.js';
import { addDays } from '../ledger/read.js';
import { SheetsError, TRANSIENT, type SheetsFailure } from '../sheets.js';
import type { BooksStore } from '../store.js';
import { masterFiles } from './files.js';
import type { MasterSheet, MasterWriter } from './grid.js';
import { originalSheets } from './original.js';

// When the files of 会計帳簿（原本） are written (2026-12-25):
// - after a change of the books (with a pause, so a run of changes is one write), and when a file is chosen;
// - once a day without a change too, during the fiscal year and a month after it: 「システムが最後に書いた時刻」 on the
//   cover then says whether the app is alive. A year long over is written only when something of it changed;
// - again after a failure, sooner when it may pass by itself.
// What was sent last is kept as a hash, so an unchanged book is not sent again on the same day. Nothing is written
// while the part's switch is off or the books are not the single-entry book.

const DAILY_AFTER_DAYS = 31;
const TICK_MS = 60 * 60_000;
const RETRY_SOON_MS = 60_000;
const RETRY_LATER_MS = 10 * 60_000;

/** What the last writes of a year's file came to (in the books' meta table, so that a restart keeps it). */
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

const metaKey = (fiscalYear: number) => `master.original.${fiscalYear}`;

/** The state of a year's file; a fresh one when another file was chosen since. */
export function masterState(store: BooksStore, fiscalYear: number, spreadsheetId: string): MasterState {
  const fresh: MasterState = { spreadsheetId, lastOkAt: null, lastAttemptAt: null, lastError: null, failingSince: null, hash: null };
  const raw = store.meta(metaKey(fiscalYear));
  if (!raw) return fresh;
  try {
    const saved = JSON.parse(raw) as MasterState;
    return saved.spreadsheetId === spreadsheetId ? { ...fresh, ...saved } : fresh;
  } catch {
    return fresh;
  }
}

export const originalMark = (fiscalYear: number) => `original:${fiscalYear}`;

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
    const s = masterState(store, f.fiscalYear, f.spreadsheetId);
    if (s.failingSince !== null && hours(s.failingSince) >= MASTER_STALE_HOURS) return true;
    const begins = `${fiscalRange(f.fiscalYear, store.fiscalStartMonth()).from}T00:00:00+09:00`;
    const since = s.lastOkAt ?? (Date.parse(f.setAt) > Date.parse(begins) ? f.setAt : begins);
    return writtenDaily(store, f.fiscalYear, now) && hours(since) >= 2 * MASTER_STALE_HOURS;
  }).length;
}

export interface MasterSyncDeps {
  store: BooksStore;
  writer: Pick<MasterWriter, 'write' | 'check' | 'account'>;
  nameOf: (userId: string) => string;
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
    return masterOn(store) && masterFiles(store).files.some((f) => this.daily(f.fiscalYear) && !this.writtenToday(masterState(store, f.fiscalYear, f.spreadsheetId)));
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
    for (const { fiscalYear, spreadsheetId } of masterFiles(store).files) {
      if (this.closed) return;
      const failure = await this.writeFile(fiscalYear, spreadsheetId, all);
      if (failure) retryMs = Math.max(retryMs, TRANSIENT.has(failure) ? RETRY_SOON_MS : RETRY_LATER_MS);
    }
    if (retryMs > 0) this.request(Math.max(retryMs, this.deps.debounceMs), true);
  }

  private async writeFile(fiscalYear: number, spreadsheetId: string, all: boolean): Promise<SheetsFailure | null> {
    const { store, writer, nameOf, now } = this.deps;
    const at = new Date(now()).toISOString();
    const before = masterState(store, fiscalYear, spreadsheetId);
    /** Only while the file is still the year's (another one may have been chosen while this was on its way). */
    const save = (s: MasterState) => {
      if (this.closed) return;
      if (masterFiles(store).files.some((f) => f.fiscalYear === fiscalYear && f.spreadsheetId === spreadsheetId)) store.setMeta(metaKey(fiscalYear), JSON.stringify(s));
    };
    try {
      let sheets: MasterSheet[] | null;
      try {
        sheets = originalSheets(store, { fiscalYear, today: this.today(), nameOf });
      } catch {
        throw new SheetsError('build');
      }
      if (sheets === null) return null;
      const hash = createHash('sha256').update(JSON.stringify(sheets)).digest('hex');
      const due = all || before.lastError !== null || before.hash !== hash || (this.daily(fiscalYear) && !this.writtenToday(before));
      if (!due) return null;
      await writer.write(spreadsheetId, originalMark(fiscalYear), sheets, fmtDate(at));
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
