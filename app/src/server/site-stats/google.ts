import { addDays, daysBetween } from '../../shared/calendar.js';
import { SITE_STATS_PAGES, type SiteStatsCounts, type SiteStatsDay, type SiteStatsFigures, type SiteStatsPage, type SiteStatsRange, type SiteStatsShare } from '../../shared/site-stats.js';
import { acceptedToken, GOOGLE_TOKEN_URL, signServiceAccountAssertion } from '../google/service-account.js';
import type { SiteStatsConfig } from './config.js';

// The website's figures from Google Analytics 4 (Data API v1beta, batchRunReports: five reports in one request) as the
// committee's service account, with the read-only scope. Neither the token, the key nor a response body is logged or put
// in an error: a failure carries its kind only. Titles and paths come from whatever was sent to the measurement ID
// (anyone can send to it), so they are cut to plain text here and are only ever shown as text.

export const SITE_STATS_API = 'https://analyticsdata.googleapis.com/v1beta';
const SCOPE = 'https://www.googleapis.com/auth/analytics.readonly';
const TIMEOUT_MS = 20_000;
const MAX_BODY = 4_000_000;
/** Rows of the pages' report read (a path with several titles is several rows). */
const PAGE_ROWS = 1000;

export type SiteStatsFailure = 'credential' | 'token' | 'api_disabled' | 'forbidden' | 'rate_limited' | 'server' | 'network' | 'timeout' | 'invalid';

export class SiteStatsError extends Error {
  constructor(readonly failure: SiteStatsFailure) {
    super(`site stats failed: ${failure}`);
  }
}

export interface SiteStatsSource {
  /** The figures of a period. Throws SiteStatsError when they could not be read. */
  read(range: SiteStatsRange): Promise<SiteStatsFigures>;
}

const METRICS = ['screenPageViews', 'activeUsers', 'sessions'] as const;

/** The five reports, in the order parseSiteStats reads them: totals, days, pages, sources, devices. */
export function siteStatsRequests(range: SiteStatsRange, siteHost: string): Record<string, unknown>[] {
  const dimensionFilter = { filter: { fieldName: 'hostName', stringFilter: { matchType: 'EXACT', value: siteHost } } };
  const period = [{ startDate: range.from, endDate: range.to }];
  const metrics = (...names: string[]) => names.map((name) => ({ name }));
  const byMetric = (metricName: string) => [{ metric: { metricName }, desc: true }];
  return [
    {
      dateRanges: [
        { name: 'current', startDate: range.from, endDate: range.to },
        { name: 'previous', startDate: range.previousFrom, endDate: range.previousTo },
        { name: 'today', startDate: range.today, endDate: range.today },
      ],
      metrics: metrics(...METRICS),
      dimensionFilter,
    },
    { dateRanges: period, dimensions: [{ name: 'date' }], metrics: metrics('screenPageViews', 'activeUsers'), dimensionFilter, limit: '100' },
    { dateRanges: period, dimensions: [{ name: 'pagePath' }, { name: 'pageTitle' }], metrics: metrics('screenPageViews'), dimensionFilter, orderBys: byMetric('screenPageViews'), limit: String(PAGE_ROWS) },
    { dateRanges: period, dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics: metrics('sessions'), dimensionFilter, orderBys: byMetric('sessions'), limit: '25' },
    { dateRanges: period, dimensions: [{ name: 'deviceCategory' }], metrics: metrics('sessions'), dimensionFilter, orderBys: byMetric('sessions'), limit: '10' },
  ];
}

interface Row {
  dims: Record<string, string>;
  counts: Record<string, number>;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function names(headers: unknown): string[] {
  if (headers === undefined) return [];
  if (!Array.isArray(headers)) throw new SiteStatsError('invalid');
  return headers.map((h) => {
    if (!isObject(h) || typeof h.name !== 'string') throw new SiteStatsError('invalid');
    return h.name;
  });
}

/** One report's rows by the names in its headers (Google leaves out `rows` when there is nothing to report). */
function rowsOf(report: unknown): Row[] {
  if (!isObject(report)) throw new SiteStatsError('invalid');
  const dims = names(report.dimensionHeaders);
  const metrics = names(report.metricHeaders);
  if (report.rows === undefined) return [];
  if (!Array.isArray(report.rows)) throw new SiteStatsError('invalid');
  return report.rows.map((raw) => {
    const row: Row = { dims: {}, counts: {} };
    const values = (list: unknown, length: number): unknown[] => {
      const out = list === undefined ? [] : list;
      if (!Array.isArray(out) || out.length !== length) throw new SiteStatsError('invalid');
      return out.map((v) => (isObject(v) ? v.value : undefined));
    };
    if (!isObject(raw)) throw new SiteStatsError('invalid');
    values(raw.dimensionValues, dims.length).forEach((v, i) => {
      row.dims[dims[i]!] = typeof v === 'string' ? v : '';
    });
    values(raw.metricValues, metrics.length).forEach((v, i) => {
      if (typeof v !== 'string' || !/^\d{1,15}$/.test(v)) throw new SiteStatsError('invalid');
      row.counts[metrics[i]!] = Number(v);
    });
    return row;
  });
}

const count = (row: Row | undefined, metric: (typeof METRICS)[number]): number => row?.counts[metric] ?? 0;

/** Text of the outside, as one plain line: no control or direction-changing characters. */
// eslint-disable-next-line no-control-regex
const plain = (text: string, max: number): string => text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** The pages by views: a path once, under the title it was viewed with most; what has no path is one row. */
function pagesOf(rows: Row[]): { pages: SiteStatsPage[]; pageCount: number } {
  const byPath = new Map<string | null, { title: string; best: number; views: number }>();
  for (const row of rows) {
    const path = plain(row.dims.pagePath ?? '', 500);
    const key = path.startsWith('/') ? path : null;
    const views = count(row, 'screenPageViews');
    const title = plain(row.dims.pageTitle ?? '', 200);
    const named = title === '(not set)' ? '' : title;
    const seen = byPath.get(key);
    if (!seen) byPath.set(key, { title: named, best: views, views });
    else {
      seen.views += views;
      if (named && (views > seen.best || !seen.title)) {
        seen.title = named;
        seen.best = views;
      }
    }
  }
  const all = [...byPath].map(([path, p]) => ({ path, title: path === null ? '' : p.title, views: p.views })).sort((a, b) => b.views - a.views);
  return { pages: all.slice(0, SITE_STATS_PAGES), pageCount: all.filter((p) => p.path !== null).length };
}

const sharesOf = (rows: Row[], dimension: string): SiteStatsShare[] =>
  rows
    .map((r) => ({ key: plain(r.dims[dimension] ?? '', 60), visits: count(r, 'sessions') }))
    .filter((s) => s.visits > 0)
    .sort((a, b) => b.visits - a.visits);

/** Google's answer to siteStatsRequests, checked. */
export function parseSiteStats(answer: unknown, range: SiteStatsRange): SiteStatsFigures {
  const reports = isObject(answer) ? answer.reports : undefined;
  if (!Array.isArray(reports) || reports.length !== 5) throw new SiteStatsError('invalid');
  const [totals, days, pages, sources, devices] = reports.map(rowsOf) as [Row[], Row[], Row[], Row[], Row[]];
  const counts = (name: string): SiteStatsCounts => {
    const row = totals.find((r) => r.dims.dateRange === name);
    return { views: count(row, 'screenPageViews'), visitors: count(row, 'activeUsers'), visits: count(row, 'sessions') };
  };
  const byDate = new Map(days.map((r) => [r.dims.date, r]));
  const daily: SiteStatsDay[] = Array.from({ length: daysBetween(range.from, range.to) + 1 }, (_, i) => {
    const date = addDays(range.from, i);
    const row = byDate.get(date.replaceAll('-', ''));
    return { date, views: count(row, 'screenPageViews'), visitors: count(row, 'activeUsers') };
  });
  const metadata = reports.map((r) => (isObject(r) && isObject(r.metadata) ? r.metadata : {}));
  const zone = metadata.map((m) => m.timeZone).find((z): z is string => typeof z === 'string' && /^[A-Za-z0-9_+/-]{1,64}$/.test(z));
  return {
    totals: counts('current'),
    previous: counts('previous'),
    today: counts('today'),
    daily,
    ...pagesOf(pages),
    sources: sharesOf(sources, 'sessionDefaultChannelGroup'),
    devices: sharesOf(devices, 'deviceCategory'),
    timeZone: zone ?? null,
    withheld: metadata.some((m) => m.subjectToThresholding === true),
  };
}

/** The kind of a refused request; of a 403, whether the API is off in the project (Google's ErrorInfo names it). */
function failureOf(status: number, text: string): SiteStatsFailure {
  if (status === 401) return 'token';
  if (status === 403) {
    try {
      const details = (JSON.parse(text) as { error?: { details?: unknown } }).error?.details;
      if (Array.isArray(details) && details.some((d) => isObject(d) && d.reason === 'SERVICE_DISABLED')) return 'api_disabled';
    } catch {
      // Not JSON: a refusal all the same.
    }
    return 'forbidden';
  }
  if (status === 429) return 'rate_limited';
  return status >= 500 ? 'server' : 'invalid';
}

export class GoogleSiteStats implements SiteStatsSource {
  private token: { value: string; until: number } | null = null;

  constructor(
    private readonly config: SiteStatsConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  private async call(url: string, init: RequestInit): Promise<unknown> {
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
      text = await res.text();
    } catch (err) {
      throw new SiteStatsError(err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'network');
    }
    if (!res.ok) throw new SiteStatsError(url === GOOGLE_TOKEN_URL && res.status === 400 ? 'token' : failureOf(res.status, text));
    if (text.length > MAX_BODY) throw new SiteStatsError('invalid');
    try {
      return JSON.parse(text);
    } catch {
      throw new SiteStatsError('invalid');
    }
  }

  private async accessToken(): Promise<string> {
    const now = this.now();
    if (this.token && this.token.until > now) return this.token.value;
    let assertion: string;
    try {
      assertion = signServiceAccountAssertion(this.config.key, SCOPE, Math.floor(now / 1000));
    } catch {
      throw new SiteStatsError('credential');
    }
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion });
    const token = acceptedToken(await this.call(GOOGLE_TOKEN_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString() }), now);
    if (!token) throw new SiteStatsError('invalid');
    this.token = token;
    return token.value;
  }

  async read(range: SiteStatsRange): Promise<SiteStatsFigures> {
    const token = await this.accessToken();
    try {
      const answer = await this.call(`${SITE_STATS_API}/properties/${this.config.propertyId}:batchRunReports`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ requests: siteStatsRequests(range, this.config.siteHost) }),
      });
      return parseSiteStats(answer, range);
    } catch (err) {
      // A token Google no longer takes is minted again on the next reading.
      if (err instanceof SiteStatsError && err.failure === 'token') this.token = null;
      throw err;
    }
  }
}
