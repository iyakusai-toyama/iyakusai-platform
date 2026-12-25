// ログ › Webサイトの閲覧数 (2026-12-25; ../../docs/site-stats.md): the public website's figures from Google Analytics 4,
// which the website's Google Tag Manager container sends. Counts only: nothing here names or follows a visitor.

/** The periods the screen offers, in days; each ends yesterday (today is still being counted, and shown apart). */
export const SITE_STATS_DAYS = [7, 28, 90] as const;
export type SiteStatsDays = (typeof SITE_STATS_DAYS)[number];
export const SITE_STATS_DEFAULT_DAYS: SiteStatsDays = 28;

/** Pages listed at most, by views. */
export const SITE_STATS_PAGES = 20;

/** The day the figures are counted by; a property set to another time zone is said on the screen. */
export const SITE_STATS_TIME_ZONE = 'Asia/Tokyo';

export interface SiteStatsCounts {
  /** Pages shown (GA4 screenPageViews). */
  views: number;
  /** Browsers that came, each counted once in the period (GA4 activeUsers). */
  visitors: number;
  /** Visits (GA4 sessions). */
  visits: number;
}

export interface SiteStatsDay {
  /** YYYY-MM-DD */
  date: string;
  views: number;
  visitors: number;
}

export interface SiteStatsPage {
  /** The page's path on the website, or null for the pages Google put together or could not name. */
  path: string | null;
  title: string;
  views: number;
}

export interface SiteStatsShare {
  /** Google's own name (Organic Search, mobile …); siteSourceLabel and siteDeviceLabel give the screen's. */
  key: string;
  visits: number;
}

/** What one reading of Google gives. */
export interface SiteStatsFigures {
  totals: SiteStatsCounts;
  previous: SiteStatsCounts;
  today: SiteStatsCounts;
  /** Every day of the period, a day without a visit as 0. */
  daily: SiteStatsDay[];
  /** By views, SITE_STATS_PAGES at most. */
  pages: SiteStatsPage[];
  /** How many pages were viewed in all. */
  pageCount: number;
  sources: SiteStatsShare[];
  devices: SiteStatsShare[];
  /** The property's time zone, when Google said it. */
  timeZone: string | null;
  /** Google held back some figures because few people are behind them. */
  withheld: boolean;
}

export interface SiteStatsRange {
  from: string;
  to: string;
  previousFrom: string;
  previousTo: string;
  today: string;
}

/** GET /api/site-stats/meta */
export interface SiteStatsMeta {
  enabled: boolean;
  /** The website's host name; null when off. */
  site: string | null;
}

/** GET /api/site-stats?days= */
export interface SiteStatsResponse extends SiteStatsFigures {
  site: string;
  days: SiteStatsDays;
  range: SiteStatsRange;
  /** When Google was read (ISO). */
  fetchedAt: string;
  /** Why the newest reading failed (the figures are then those of fetchedAt), or null. */
  problem: string | null;
}

const SOURCE_LABELS: Record<string, string> = {
  Direct: 'アドレスの入力・ブックマークなど',
  'Organic Search': '検索（Google など）',
  'Organic Social': 'SNS',
  'Organic Video': '動画サイト',
  Referral: 'ほかのサイトのリンク',
  Email: 'メール',
  'Paid Search': '広告（検索）',
  'Paid Social': '広告（SNS）',
  Display: '広告（画像）',
  Unassigned: '分類できないもの',
};

const DEVICE_LABELS: Record<string, string> = { mobile: 'スマートフォン', desktop: 'パソコン', tablet: 'タブレット', 'smart tv': 'テレビ' };

const UNNAMED = new Set(['', '(not set)', '(other)']);

/** Where the visits came from (GA4's default channel groups); a group without a label here keeps Google's name. */
export const siteSourceLabel = (key: string): string => (UNNAMED.has(key) ? '記録なし' : (SOURCE_LABELS[key] ?? key));
export const siteDeviceLabel = (key: string): string => (UNNAMED.has(key) ? '記録なし' : (DEVICE_LABELS[key] ?? key));

/** A page's address on the website, or null when the path is not one (a figure sent to Google can hold any text). */
export function sitePageUrl(site: string, path: string | null): string | null {
  if (path === null || !path.startsWith('/')) return null;
  try {
    const url = new URL(`https://${site}${path}`);
    return url.host === site && url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
