import { createHash } from 'node:crypto';
import { addDays, daysBetween } from '../../shared/calendar.js';
import type { SiteStatsCounts, SiteStatsFigures, SiteStatsRange } from '../../shared/site-stats.js';
import type { SiteStatsSource } from './google.js';

// The demo's stand-in for Google Analytics (2026-12-25): synthetic figures made from each date, so the same day always
// has the same figures and the periods add up. The site is a reserved name.

export const DEMO_SITE = 'festival.example';

const PAGES: [path: string, title: string, share: number][] = [
  ['/', '合成学園祭 2026', 34],
  ['/timetable.html', 'タイムテーブル | 合成学園祭 2026', 22],
  ['/exhibitors.html', '出展情報 | 合成学園祭 2026', 18],
  ['/access.html', '会場とアクセス | 合成学園祭 2026', 11],
  ['/sponsors.html', '協賛団体 | 合成学園祭 2026', 7],
  ['/blog/', 'ブログ | 合成学園祭 2026', 5],
  ['/contact.html', 'お問い合わせ | 合成学園祭 2026', 3],
];

function day(date: string): SiteStatsCounts {
  const h = createHash('sha256').update(`site-stats|${date}`).digest();
  const weekend = [0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());
  const visits = 18 + (h[0]! % 30) + (weekend ? 25 : 0);
  return { visits, visitors: Math.round(visits * 0.82), views: visits * 2 + (h[1]! % 40) };
}

/** A whole split by shares, the first taking what rounding leaves. */
function split(total: number, shares: number[]): number[] {
  const sum = shares.reduce((a, b) => a + b, 0);
  const parts = shares.map((s) => Math.floor((total * s) / sum));
  parts[0]! += total - parts.reduce((a, b) => a + b, 0);
  return parts;
}

export class DemoSiteStats implements SiteStatsSource {
  async read(range: SiteStatsRange): Promise<SiteStatsFigures> {
    const days = (from: string, to: string) => Array.from({ length: daysBetween(from, to) + 1 }, (_, i) => ({ date: addDays(from, i), ...day(addDays(from, i)) }));
    const sum = (list: SiteStatsCounts[]): SiteStatsCounts => {
      const of = (k: keyof SiteStatsCounts) => list.reduce((n, d) => n + d[k], 0);
      // People who came on several days are counted once in the period.
      return { views: of('views'), visits: of('visits'), visitors: Math.round(of('visitors') * (list.length > 1 ? 0.7 : 1)) };
    };
    const current = days(range.from, range.to);
    const totals = sum(current);
    const views = split(totals.views, PAGES.map((p) => p[2]));
    const shares = (list: [string, number][]) => split(totals.visits, list.map((l) => l[1])).map((visits, i) => ({ key: list[i]![0], visits }));
    return {
      totals,
      previous: sum(days(range.previousFrom, range.previousTo)),
      today: sum(days(range.today, range.today)),
      daily: current.map(({ date, views: v, visitors }) => ({ date, views: v, visitors })),
      pages: PAGES.map(([path, title], i) => ({ path, title, views: views[i]! })),
      pageCount: PAGES.length,
      sources: shares([['Organic Search', 46], ['Organic Social', 27], ['Direct', 18], ['Referral', 9]]),
      devices: shares([['mobile', 71], ['desktop', 25], ['tablet', 4]]),
      timeZone: 'Asia/Tokyo',
      withheld: false,
    };
  }
}
