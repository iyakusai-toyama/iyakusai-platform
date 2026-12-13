import { describe, expect, it } from 'vitest';
import { SITE_EDITOR_YEAR, siteYearNames } from '../../src/shared/site-editor.js';

// The Webサイト tab's site and editor buttons (2026-12-13; the chair: "対応した名前になるようにしよう"): both named from
// the chosen year's label, "2026 年版" for the live site of 2026. Synthetic labels only.

const pair = (prefix: string) => ({ view: `${prefix}を見る`, editor: `${prefix}のエディタを開く` });
const thisYear = { view: `${SITE_EDITOR_YEAR}のサイトを見る`, editor: `${SITE_EDITOR_YEAR}のエディタを開く` };

describe('the names of the site and editor buttons', () => {
  it('is 2026 年版 without a chosen year, and for the live site of 2026 (or a live label naming no year)', () => {
    expect(SITE_EDITOR_YEAR).toBe('2026 年版');
    expect(siteYearNames(null)).toEqual(thisYear);
    for (const label of ['2026 年のサイト', '合成 2026 年のサイト', '2026 年のお礼版', '今年のサイト', '2026', '2026年のサイト']) {
      expect(siteYearNames({ label, live: true }), label).toEqual(thisYear);
    }
  });

  it('names another year, a year not live, and a live site of another year by the label, the same for both buttons', () => {
    expect(siteYearNames({ label: '2027 年のサイト', live: false })).toEqual(pair('2027 年のサイト'));
    expect(siteYearNames({ label: '2027 年のサイト', live: true })).toEqual(pair('2027 年のサイト'));
    expect(siteYearNames({ label: '合成 2026 年のサイト', live: false })).toEqual(pair('合成 2026 年のサイト'));
    expect(siteYearNames({ label: '今年のサイト', live: false })).toEqual(pair('今年のサイト'));
  });

  it('quotes a label that is not a site\'s name (the ID when the server gives none)', () => {
    expect(siteYearNames({ label: '2026 年のお礼版', live: false })).toEqual(pair('「2026 年のお礼版」'));
    expect(siteYearNames({ label: '2028', live: false })).toEqual(pair('「2028」'));
    expect(siteYearNames({ label: '2027-spring', live: true })).toEqual(pair('「2027-spring」'));
  });

  it('reads a year as four half-width digits on their own (not inside a longer number)', () => {
    expect(siteYearNames({ label: '12026 のサイト', live: true })).toEqual(thisYear);
    expect(siteYearNames({ label: '20271 のサイト', live: true })).toEqual(thisYear);
    expect(siteYearNames({ label: 'y2027 のサイト', live: true })).toEqual(pair('y2027 のサイト'));
    // Full-width digits are not read as a year (documented: labels name the year in half-width digits).
    expect(siteYearNames({ label: '２０２７年のサイト', live: true })).toEqual(thisYear);
  });
});
