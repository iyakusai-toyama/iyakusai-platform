import { describe, expect, it } from 'vitest';
import { aiModelName, aiUsage, aiUseLabel, type AiUsageCopy } from '../../src/shared/ai-usage.js';

// 事務 › AI の使用量 (2027-01-01): the Bot's rows into the screen's figures. The rows are synthetic.

/** 2027-01-01 09:00 in Japan. */
const NOW = new Date('2027-01-01T00:00:00Z');
const row = (date: string, use: string, usd: number, model = 'claude-opus-5') => ({ date, use, model, calls: 1, tokensIn: 100, tokensOut: 10, usd });
const COPY: AiUsageCopy = {
  updatedAt: '2027-01-01T08:58:00+09:00',
  usdJpy: 160,
  sources: { bot: '2026-07-13', screening: '2026-12-30', minutes: null },
  rows: [row('2026-12-25', '/doc', 9), row('2026-12-26', '/doc', 1), row('2026-12-31', '/ask', 1), row('2026-12-31', '/ask-agent', 2, 'opus'), row('2027-01-01', 'screening', 0.5, 'claude-haiku-4-5-20251001')],
};

describe('what is left of the week', () => {
  const week = { at: '2027-01-01T08:30:00+09:00', used: 0.255, resetsAt: '2027-01-08T01:00:00+09:00' };
  const left = (given: AiUsageCopy['week'], now = NOW) => aiUsage({ ...COPY, week: given }, 7, now).usage!.week;

  it('is in percent, never under none, and not known once the week has started anew', () => {
    expect(left(week)).toEqual({ at: week.at, resetsAt: week.resetsAt, left: 75 });
    expect(left({ ...week, used: 1.02 })!.left).toBe(0);
    expect(left(week, new Date('2027-01-07T16:00:00Z'))!.left).toBeNull();
  });

  it('is absent from a Bot before it, and until the AI is used', () => {
    expect([left(undefined), left(null)]).toEqual([null, null]);
  });
});

describe('the figures of a period', () => {
  const { range, usage } = aiUsage(COPY, 7, NOW);

  it('ends today in Japan, and leaves out the days before it', () => {
    expect(range).toEqual({ from: '2026-12-26', to: '2027-01-01' });
    expect(usage!.totals).toEqual({ calls: 4, tokensIn: 400, tokensOut: 40, usd: 4.5 });
    expect(usage!.today).toMatchObject({ calls: 1, usd: 0.5 });
  });

  it('puts the largest use first, and both ways of asking together', () => {
    expect(usage!.uses.map((u) => [u.key, u.calls, u.usd])).toEqual([['/ask', 2, 3], ['/doc', 1, 1], ['screening', 1, 0.5]]);
    expect(usage!.models.map((m) => [m.key, m.usd])).toEqual([['Opus 5', 2], ['Opus（版の記録なし）', 2], ['Haiku 4.5', 0.5]]);
  });

  it('has every day, with what each was used for', () => {
    expect(usage!.daily.map((d) => d.usd)).toEqual([1, 0, 0, 0, 0, 3, 0.5]);
    expect(usage!.daily[5]!.uses).toEqual([{ key: '/ask', calls: 2, tokensIn: 200, tokensOut: 20, usd: 3 }]);
  });

  it('tells the jobs that were not written down from the first day, so that they do not read as unused', () => {
    expect(usage!.partial).toEqual([{ key: 'screening', from: '2026-12-30' }, { key: 'minutes', from: null }]);
  });

  it('knows an old copy from a new one, and none at all', () => {
    expect(usage!.stale).toBe(false);
    expect(aiUsage({ ...COPY, updatedAt: '2027-01-01T08:30:00+09:00' }, 7, NOW).usage!.stale).toBe(true);
    expect(aiUsage(null, 28, NOW)).toEqual({ days: 28, range: { from: '2026-12-05', to: '2027-01-01' }, usage: null });
  });
});

it('names the models and the uses, and keeps what it does not know', () => {
  expect(['claude-sonnet-5-6', 'claude-opus-5[1m]', 'haiku', 'gemini-4-argon', '?'].map(aiModelName)).toEqual(['Sonnet 5.6', 'Opus 5', 'Haiku（版の記録なし）', 'gemini-4-argon', '記録なし']);
  expect([aiUseLabel('catalog.summary'), aiUseLabel('new.use')]).toEqual(['資料の要約', 'new.use']);
});
