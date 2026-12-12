import { describe, expect, it } from 'vitest';
import { axisYen, niceTicks } from '../../src/client/components/books/ledger/chartScale.js';

// The scale of the charts of 財務レポート (2026-12-12): round ticks from 0 (or below it) past the largest value, and the
// axis figures in full under 10,000 and in 万 from there. Synthetic figures only.

describe('the charts\' scale', () => {
  it('takes round steps from 0 past the largest value', () => {
    expect(niceTicks(0, 355_000)).toEqual([0, 100_000, 200_000, 300_000, 400_000]);
    expect(niceTicks(0, 60_700)).toEqual([0, 20_000, 40_000, 60_000, 80_000]);
    expect(niceTicks(0, 4_400)).toEqual([0, 2_000, 4_000, 6_000]);
    expect(niceTicks(820_000, 891_700)).toEqual([0, 250_000, 500_000, 750_000, 1_000_000]);
  });

  it('goes below 0 when a value is, and has two ticks when every value is 0', () => {
    const t = niceTicks(-55_000, 100_000);
    expect(t[0]).toBeLessThanOrEqual(-55_000);
    expect(t).toContain(0);
    expect(t.at(-1)).toBeGreaterThanOrEqual(100_000);
    expect(niceTicks(0, 0)).toEqual([0, 1]);
  });

  it('writes the axis in 円 under 10,000 and in 万 from there', () => {
    expect([0, 2_500, 10_000, 25_000, 1_000_000].map(axisYen)).toEqual(['0', '2,500', '1万', '2.5万', '100万']);
    expect(axisYen(-50_000)).toBe('−5万');
  });
});
