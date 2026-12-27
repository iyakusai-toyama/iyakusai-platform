import { describe, expect, it } from 'vitest';
import { validateAvailabilityConfig } from '../../src/server/availability/config.js';
import { mergePhoneBusy, parsePhonePush, type PhoneBusy } from '../../src/server/availability/phone.js';
import type { ServiceAccountKey } from '../../src/server/google/service-account.js';
import { AVAILABILITY_PHONE } from '../../src/shared/availability.js';

// What a member's iPhone sends (2026-12-28): the strict reading of the body, and what is kept from one request to the
// next. Synthetic times only.

const p = (start: string, end: string) => ({ start: Date.parse(start), end: Date.parse(end) });

describe('parsePhonePush', () => {
  it('reads one period a line, as text or as a list, with the offsets a phone writes', () => {
    const lines = ['2026-12-29T09:00:00+09:00 2026-12-29T10:30:00+09:00', '2026-12-30T01:00:00Z\u30002026-12-30T02:00:00+0000'];
    const want = [p('2026-12-29T00:00:00Z', '2026-12-29T01:30:00Z'), p('2026-12-30T01:00:00Z', '2026-12-30T02:00:00Z')];
    expect(parsePhonePush({ busy: `${lines.join('\n')}\n`, days: 42 })).toEqual({ periods: want, days: 42 });
    expect(parsePhonePush({ busy: lines, days: '42' })).toEqual({ periods: want, days: 42 });
    expect(parsePhonePush({ busy: lines.join('\r\n'), days: 1 }).periods).toHaveLength(2);
  });

  it('takes an empty calendar, and leaves out an event without a length', () => {
    expect(parsePhonePush({ busy: '', days: 7 }).periods).toEqual([]);
    expect(parsePhonePush({ busy: [], days: 7 }).periods).toEqual([]);
    expect(parsePhonePush({ busy: '2026-12-29T09:00:00+09:00 2026-12-29T09:00:00+09:00', days: 7 }).periods).toEqual([]);
  });

  it('refuses the whole request when a line holds anything else, and never repeats the line', () => {
    const good = '2026-12-29T09:00:00+09:00 2026-12-29T10:00:00+09:00';
    for (const bad of [
      `通院（例） ${good}`,
      `${good} 通院（例）`,
      '通院（例）',
      '2026-12-29T09:00:00+09:00',
      '2026-12-29 2026-12-30',
      '2026-12-29T09:00:00 2026-12-29T10:00:00',
      '2026-12-29T10:00:00+09:00 2026-12-29T09:00:00+09:00',
      '2026-13-29T09:00:00+09:00 2026-13-29T10:00:00+09:00',
    ]) {
      let message = '';
      try {
        parsePhonePush({ busy: `${good}\n${bad}`, days: 7 });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, bad).toContain('2 行目');
      expect(message).not.toContain('通院');
    }
  });

  it('refuses other fields, a missing one, and numbers out of range', () => {
    for (const body of [null, 'x', [], {}, { busy: '' }, { days: 7 }, { busy: '', days: 7, title: '通院（例）' }, { busy: 3, days: 7 }, { busy: [3], days: 7 }, { busy: '', days: 0 }, { busy: '', days: 61 }, { busy: '', days: 1.5 }, { busy: '', days: 'x' }]) {
      expect(() => parsePhonePush(body), JSON.stringify(body)).toThrow('何も保存していません');
    }
    const many = Array.from({ length: AVAILABILITY_PHONE.periodsMax + 1 }, () => '2026-12-29T09:00:00+09:00 2026-12-29T10:00:00+09:00').join('\n');
    expect(() => parsePhonePush({ busy: many, days: 7 })).toThrow('件まで');
  });
});

describe('mergePhoneBusy', () => {
  const NOW = '2026-12-28T06:00:00.000Z'; // 15:00 in Japan
  const before = (over: Partial<PhoneBusy> = {}): PhoneBusy => ({
    receivedAt: '2026-12-27T21:00:00.000Z',
    from: '2026-12-20',
    to: '2027-02-06',
    busy: [p('2026-12-21T01:00:00Z', '2026-12-21T02:00:00Z'), p('2026-12-28T01:00:00Z', '2026-12-28T02:00:00Z'), p('2026-12-29T01:00:00Z', '2026-12-29T02:00:00Z')],
    ...over,
  });

  it('starts from today, cuts to the days looked up, and counts what is inside', () => {
    const { kept, received } = mergePhoneBusy(null, { periods: [p('2026-12-29T01:00:00Z', '2026-12-29T02:00:00Z'), p('2027-01-03T14:00:00Z', '2027-01-03T16:00:00Z'), p('2027-01-10T01:00:00Z', '2027-01-10T02:00:00Z')], days: 7 }, NOW, 42, 62);
    expect(kept).toMatchObject({ receivedAt: NOW, from: '2026-12-28', to: '2027-01-03' });
    // The second is cut at midnight in Japan (the end of the last day looked up); the third is past it.
    expect(kept.busy).toEqual([p('2026-12-29T01:00:00Z', '2026-12-29T02:00:00Z'), p('2027-01-03T14:00:00Z', '2027-01-03T15:00:00Z')]);
    expect(received).toBe(2);
  });

  it('never speaks for more days than the server shows', () => {
    expect(mergePhoneBusy(null, { periods: [], days: 60 }, NOW, 42, 62).kept.to).toBe('2027-02-07');
  });

  it('keeps what began before now and replaces everything later', () => {
    const { kept } = mergePhoneBusy(before(), { periods: [p('2026-12-30T01:00:00Z', '2026-12-30T02:00:00Z')], days: 42 }, NOW, 42, 62);
    expect(kept.from).toBe('2026-12-20');
    // This morning's stays (the phone looks from now on); tomorrow's was deleted on the phone.
    expect(kept.busy).toEqual([p('2026-12-21T01:00:00Z', '2026-12-21T02:00:00Z'), p('2026-12-28T01:00:00Z', '2026-12-28T02:00:00Z'), p('2026-12-30T01:00:00Z', '2026-12-30T02:00:00Z')]);
  });

  it('keeps an event under way once, whether or not the phone sends it again', () => {
    const underWay = p('2026-12-28T05:00:00Z', '2026-12-28T09:00:00Z');
    for (const periods of [[], [underWay]]) expect(mergePhoneBusy(before({ busy: [underWay] }), { periods, days: 42 }, NOW, 42, 62).kept.busy).toEqual([underWay]);
  });

  it('drops the days older than it keeps, and starts again after a gap', () => {
    const old = mergePhoneBusy(before({ from: '2026-09-01', busy: [p('2026-09-02T01:00:00Z', '2026-09-02T02:00:00Z')] }), { periods: [], days: 42 }, NOW, 42, 62).kept;
    expect(old).toMatchObject({ from: '2026-10-27', busy: [] });
    const gap = mergePhoneBusy(before({ to: '2026-12-26' }), { periods: [], days: 42 }, NOW, 42, 62).kept;
    expect(gap).toMatchObject({ from: '2026-12-28', busy: [] });
  });
});

describe('availability.json', () => {
  const key = { clientEmail: 'x@example.invalid' } as unknown as ServiceAccountKey;
  it('takes iPhones only when it says so', () => {
    expect(validateAvailabilityConfig({ version: 1, serviceAccountKeyFile: 'x' }, key).iphone).toBe(false);
    expect(validateAvailabilityConfig({ version: 1, serviceAccountKeyFile: 'x', iphone: true }, key).iphone).toBe(true);
    expect(() => validateAvailabilityConfig({ version: 1, serviceAccountKeyFile: 'x', iphone: 'on' }, key)).toThrow('true か false');
  });
});
