import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { BANK_TEST_IDS, type BankTestId } from '../../shared/bank.js';
import { BankApiError, type BankFetch } from './client.js';

// The record of the requests made to the bank's 開発環境 (接続試験, 2026-12-22): one line per use of an API, appended
// like the audit file. It says when, which test, the HTTP status, whether it worked, who pressed, how many rows and a
// short explanation in the app's words. It never holds a token, a code, the bank's answer or a full account number.
// Every use of the bank goes through it (接続を確認 and the statement too), so the 429 answers are all counted.

const entrySchema = z.object({
  at: z.string().max(40),
  test: z.number().refine((n): n is BankTestId => (BANK_TEST_IDS as number[]).includes(n)),
  status: z.number().int().nullable(),
  ok: z.boolean(),
  /** App user id; null when the app did it by itself (a renewal). */
  actor: z.string().max(100).nullable(),
  count: z.number().int().nullable(),
  note: z.string().max(500),
});
export type BankTestEntry = z.infer<typeof entrySchema>;

/** What a finished call says about itself; `ok` false when the bank answered 2xx but reported a failure inside. */
export interface BankTestOutcome {
  ok?: boolean;
  count?: number;
  note?: string;
}

export class BankTestLog {
  readonly #file: string;
  readonly #clock: () => string;
  readonly #entries: BankTestEntry[] = [];

  constructor(file: string, clock: () => string) {
    this.#file = file;
    this.#clock = clock;
    if (!existsSync(file)) return;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      try {
        if (line) this.#entries.push(entrySchema.parse(JSON.parse(line)));
      } catch {
        // A line cut short by a crash is skipped; the others stand on their own.
      }
    }
  }

  add(test: BankTestId, actor: string | null, status: number | null, outcome: BankTestOutcome): void {
    const entry: BankTestEntry = { at: this.#clock(), test, status, ok: outcome.ok ?? true, actor, count: outcome.count ?? null, note: outcome.note ?? '' };
    this.#entries.push(entry);
    try {
      appendFileSync(this.#file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch {
      // Best effort, as the audit file: the bank has already answered.
    }
  }

  /** Makes one use of an API with a fetch that notes the last HTTP status, and records how it ended. */
  async observe<T>(fetchImpl: BankFetch, test: BankTestId, actor: string | null, use: (fetch: BankFetch) => Promise<T>, outcome: (value: T) => BankTestOutcome): Promise<T> {
    let status: number | null = null;
    let value: T;
    try {
      value = await use(async (input, init) => {
        status = null;
        const res = await fetchImpl(input, init);
        status = res.status;
        return res;
      });
    } catch (err) {
      const known = err instanceof BankApiError;
      this.add(test, actor, status, { ok: false, note: known ? `${err.message}${err.code ? `エラーコードは ${err.code} です。` : ''}` : '処理できませんでした。' });
      throw err;
    }
    this.add(test, actor, status, outcome(value));
    return value;
  }

  last(test: BankTestId): BankTestEntry | null {
    return this.#entries.findLast((e) => e.test === test) ?? null;
  }

  lastOk(test: BankTestId): BankTestEntry | null {
    return this.#entries.findLast((e) => e.test === test && e.ok) ?? null;
  }

  /** The 429 answers, and the period the record covers. */
  tooMany(): { count: number; lastAt: string | null; since: string | null; until: string | null } {
    const refused = this.#entries.filter((e) => e.status === 429);
    return { count: refused.length, lastAt: refused.at(-1)?.at ?? null, since: this.#entries[0]?.at ?? null, until: this.#entries.at(-1)?.at ?? null };
  }
}
