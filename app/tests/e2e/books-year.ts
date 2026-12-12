import type { APIRequestContext } from '@playwright/test';

// The year a 会計 spec dates its lines in (2026-12-12). The demo's books are made from today's year (their 期首 is the
// first day of this fiscal year, ledger/demo.ts), so a spec that wrote 2026 into its days would find its lines before
// the book from the first day of 2027. A spec reads the year from the server once (/api/books/me: this fiscal year) and
// writes its days in it. The days used are in November and December, inside the fiscal year whatever its first month;
// in the months before them they are days to come, which the books take (nothing refuses a later day).

/** This fiscal year as the server counts it. */
export async function bookYear(ctx: APIRequestContext): Promise<number> {
  const res = await ctx.get('/api/books/me');
  if (!res.ok()) throw new Error(`/api/books/me: ${res.status()}`);
  return (await res.json()).fiscalYear as number;
}

/** A month and day (11-04) of a year, as the API (2026-11-04), a statement's 日付 (2026/11/04) and GMO's (20261104). */
export function daysOf(year: number) {
  return {
    day: (md: string) => `${year}-${md}`,
    slash: (md: string) => `${year}/${md.replace('-', '/')}`,
    compact: (md: string) => `${year}${md.replace('-', '')}`,
  };
}
