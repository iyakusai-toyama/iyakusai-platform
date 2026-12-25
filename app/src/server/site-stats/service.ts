import { addDays, jstDate } from '../../shared/calendar.js';
import type { SiteStatsDays, SiteStatsFigures, SiteStatsRange, SiteStatsResponse } from '../../shared/site-stats.js';
import { HttpError } from '../http/http-error.js';
import { SiteStatsError, type SiteStatsFailure, type SiteStatsSource } from './google.js';

// The readings of the website's figures (2026-12-25): one per period, kept in memory for half an hour, so that however
// many members open the screen Google is asked at most twice an hour a period. A failed reading keeps the figures read
// before (the screen says why and from when they are) and is not tried again for a minute. Nothing is written to a file.

const FRESH_MS = 30 * 60_000;
const RETRY_MS = 60_000;

/** Why the figures could not be read, in words a maintainer can act on (no address, ID or key). */
export const SITE_STATS_PROBLEMS: Record<SiteStatsFailure, string> = {
  credential: 'サービスアカウントの鍵を使えません。担当者に伝えてください。',
  token: 'Google がサービスアカウントの鍵を受け付けませんでした。担当者に伝えてください。',
  api_disabled: 'Google Cloud のプロジェクトで Google Analytics Data API が有効になっていません。担当者に伝えてください。',
  forbidden: 'サービスアカウントに、Google アナリティクスのプロパティを閲覧する権限がありません。担当者に伝えてください。',
  rate_limited: 'Google アナリティクスの読み込みの上限に達しました。時間をおいてから再読み込みしてください。',
  server: 'Google アナリティクスが応答できませんでした。時間をおいてから再読み込みしてください。',
  network: 'Google アナリティクスにつながりませんでした。時間をおいてから再読み込みしてください。',
  timeout: 'Google アナリティクスの応答が時間内に返りませんでした。時間をおいてから再読み込みしてください。',
  invalid: 'Google アナリティクスの応答を読み取れませんでした。続くときは担当者に伝えてください。',
};

/** The period of `days` days that ended yesterday, the one before it, and today (Japan's dates). */
export function siteStatsRange(days: SiteStatsDays, now: Date): SiteStatsRange {
  const today = jstDate(now);
  return { from: addDays(today, -days), to: addDays(today, -1), previousFrom: addDays(today, -2 * days), previousTo: addDays(today, -days - 1), today };
}

interface Reading {
  figures: SiteStatsFigures;
  range: SiteStatsRange;
  at: number;
}

interface Slot {
  reading: Reading | null;
  failed: { failure: SiteStatsFailure; at: number } | null;
  running: Promise<void> | null;
}

export class SiteStatsService {
  private readonly slots = new Map<SiteStatsDays, Slot>();

  constructor(
    private readonly options: {
      /** The website's host name. */
      site: string;
      source: SiteStatsSource;
      now?: () => number;
    },
  ) {}

  get site(): string {
    return this.options.site;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private async readInto(slot: Slot, days: SiteStatsDays): Promise<void> {
    const range = siteStatsRange(days, new Date(this.now()));
    try {
      slot.reading = { figures: await this.options.source.read(range), range, at: this.now() };
      slot.failed = null;
    } catch (err) {
      const failure = err instanceof SiteStatsError ? err.failure : 'invalid';
      if (slot.failed?.failure !== failure) console.error(`Webサイトの閲覧数を Google アナリティクスから読めませんでした（${failure}）。`);
      slot.failed = { failure, at: this.now() };
    }
  }

  async view(days: SiteStatsDays): Promise<SiteStatsResponse> {
    let slot = this.slots.get(days);
    if (!slot) {
      slot = { reading: null, failed: null, running: null };
      this.slots.set(days, slot);
    }
    const now = this.now();
    // Yesterday's reading is of yesterday's period: read again after midnight, however new it is.
    const fresh = slot.reading !== null && now - slot.reading.at < FRESH_MS && slot.reading.range.today === jstDate(new Date(now));
    const waiting = slot.failed !== null && now - slot.failed.at < RETRY_MS;
    if (!fresh && !waiting) {
      const own = slot;
      own.running ??= this.readInto(own, days).finally(() => {
        own.running = null;
      });
      await own.running;
    }
    const { reading, failed } = slot;
    if (!reading) throw new HttpError(503, { error: 'google_unavailable', message: SITE_STATS_PROBLEMS[failed?.failure ?? 'invalid'] });
    return { site: this.site, days, range: reading.range, fetchedAt: new Date(reading.at).toISOString(), problem: failed ? SITE_STATS_PROBLEMS[failed.failure] : null, ...reading.figures };
  }
}
