import { describe, expect, it } from 'vitest';
import { daysUntil, deadlineLevel, deadlineStage, watchSummary, worstWatchLevel, type WatchItem } from '../../src/shared/watch.js';
import {
  aiCondition,
  aiNotices,
  backupItem,
  bankItem,
  deadlineNotices,
  externalItem,
  lineItem,
  mailItem,
  markDelivered,
  stepAi,
  tlsItem,
  type AiHealthReport,
  type NoticeState,
} from '../../src/server/ops/watch-checks.js';

// 設定 › 期限と見張り (2026-12-11): what each check says from what was read, the 30・7・0-day edges of a deadline,
// 分からない never shown as 正常, and each notice given once. Synthetic times and names only.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// 2026-12-11 00:30 in Japan (the day has just turned there, not yet in UTC).
const NOW = Date.parse('2026-12-10T15:30:00.000Z');
const iso = (t: number) => new Date(t).toISOString();
const EMPTY: NoticeState = { aiDown: null, delivered: {}, lastSent: null };

describe('days and edges', () => {
  it('counts days in Japan’s calendar', () => {
    expect(daysUntil('2026-12-11', NOW)).toBe(0);
    expect(daysUntil('2026-12-12', NOW)).toBe(1);
    expect(daysUntil('2026-12-10', NOW)).toBe(-1);
    expect(daysUntil('2027-01-10', NOW)).toBe(30);
  });

  it('turns stages and levels at 30, 7 and 0 days', () => {
    const cases: [number, string | null, string][] = [
      [31, null, 'ok'],
      [30, '30', 'warn'],
      [8, '30', 'warn'],
      [7, '7', 'alert'],
      [1, '7', 'alert'],
      [0, '0', 'alert'],
      [-1, '0', 'alert'],
    ];
    for (const [days, stage, level] of cases) {
      expect(deadlineStage(days), `${days} days`).toBe(stage);
      expect(deadlineLevel(days), `${days} days`).toBe(level);
    }
    expect(deadlineLevel(null)).toBe('unknown');
  });
});

describe('分からない is never 正常', () => {
  const ok: AiHealthReport = { lastOkAt: iso(NOW - HOUR), lastFailure: null, failingSince: null, failures: 0 };

  it('says 分からない for every check that could not see its subject', () => {
    const unknowns: WatchItem[] = [
      aiCondition(null, null, NOW).item,
      aiCondition(ok, iso(NOW - 2 * HOUR), NOW).item, // the Bot stopped reporting
      aiCondition({ ...ok, lastOkAt: iso(NOW - 4 * DAY) }, iso(NOW), NOW).item, // nobody asked for days
      aiCondition({ ...ok, lastOkAt: null }, iso(NOW), NOW).item,
      tlsItem('tls:1', '内部の証明書', null, NOW),
      tlsItem('tls:1', '内部の証明書', { checkedAt: iso(NOW), validTo: null, validToIsCa: false, authorized: false, authorizationError: null, error: '接続できない：ECONNREFUSED' }, NOW),
      mailItem(null, NOW),
      backupItem(false, null, NOW),
      backupItem(true, null, NOW),
      lineItem({ lastPollAt: null, lastSuccessAt: null, lastError: null, lastInboundAt: iso(NOW - HOUR) }, NOW),
      bankItem({ state: 'disconnected', accessTokenExpiresAt: null, refreshable: false, lastRefreshedAt: null, lastError: null }, NOW),
    ];
    for (const item of unknowns) expect(item.level, `${item.key}: ${item.summary}`).toBe('unknown');
  });

  it('counts 分からない apart from 正常 in the line at the top', () => {
    expect(worstWatchLevel(['ok', 'unknown', 'ok'])).toBe('unknown');
    expect(worstWatchLevel(['ok', 'unknown', 'warn'])).toBe('warn');
    expect(worstWatchLevel([])).toBe('unknown');
    expect(watchSummary(['ok', 'unknown'])).toBe('分からない 1 件');
    expect(watchSummary(['ok', 'ok'])).toBe('すべて正常です。');
    expect(watchSummary(['alert', 'unknown', 'unknown', 'ok'])).toBe('警告 1 件・分からない 2 件');
  });

  it('says 正常 only for what was seen fine', () => {
    expect(aiCondition(ok, iso(NOW), NOW).item.level).toBe('ok');
    expect(mailItem(iso(NOW - 2 * HOUR), NOW).level).toBe('ok');
    expect(backupItem(true, iso(NOW - 3 * HOUR), NOW).level).toBe('ok');
    expect(lineItem({ lastPollAt: iso(NOW), lastSuccessAt: iso(NOW), lastError: null, lastInboundAt: iso(NOW - DAY) }, NOW).level).toBe('ok');
    const cert = tlsItem('tls:1', '内部の証明書', { checkedAt: iso(NOW), validTo: '2028-10-01T00:00:00.000Z', validToIsCa: false, authorized: true, authorizationError: null, error: null }, NOW);
    expect(cert).toMatchObject({ level: 'ok', expires: '2028-10-01' });
  });

  it('keeps the official LINE at 注意 at most, and a refreshed bank token off the deadlines', () => {
    expect(lineItem({ lastPollAt: iso(NOW), lastSuccessAt: iso(NOW), lastError: null, lastInboundAt: iso(NOW - 60 * DAY) }, NOW).level).toBe('warn');
    expect(lineItem({ lastPollAt: iso(NOW), lastSuccessAt: null, lastError: '受け口に接続できませんでした', lastInboundAt: null }, NOW).level).toBe('warn');
    const refreshed = bankItem({ state: 'connected', accessTokenExpiresAt: iso(NOW + HOUR), refreshable: true, lastRefreshedAt: iso(NOW), lastError: null }, NOW);
    expect(refreshed).toMatchObject({ level: 'ok', expires: null, daysLeft: null });
    const fixed = bankItem({ state: 'connected', accessTokenExpiresAt: iso(NOW + 5 * DAY), refreshable: false, lastRefreshedAt: null, lastError: null }, NOW);
    expect(fixed).toMatchObject({ level: 'alert', daysLeft: 5 });
  });

  it('reads an untrusted or expired certificate as 警告, not 分からない', () => {
    const expired = tlsItem('tls:1', '内部の証明書', { checkedAt: iso(NOW), validTo: iso(NOW - 2 * DAY), validToIsCa: false, authorized: false, authorizationError: 'CERT_HAS_EXPIRED', error: null }, NOW);
    expect(expired).toMatchObject({ level: 'alert', daysLeft: -2 });
    expect(expired.summary).toContain('CERT_HAS_EXPIRED');
  });
});

describe('the AI', () => {
  it('is down at once on 認証切れ, and after 3 failures of a kind not known', () => {
    const auth = aiCondition({ lastOkAt: iso(NOW - DAY), lastFailure: { at: iso(NOW - HOUR), kind: 'auth' }, failingSince: iso(NOW - 2 * HOUR), failures: 2 }, iso(NOW), NOW);
    expect(auth.item.level).toBe('alert');
    expect(auth.down).toEqual({ since: iso(NOW - 2 * HOUR), kind: 'auth', failures: 2 });
    const twice = aiCondition({ lastOkAt: iso(NOW - DAY), lastFailure: { at: iso(NOW - HOUR), kind: 'other' }, failingSince: iso(NOW - 2 * HOUR), failures: 2 }, iso(NOW), NOW);
    expect(twice).toMatchObject({ down: null, item: { level: 'warn' } });
    const thrice = aiCondition({ lastOkAt: iso(NOW - DAY), lastFailure: { at: iso(NOW - HOUR), kind: 'other' }, failingSince: iso(NOW - 2 * HOUR), failures: 3 }, iso(NOW), NOW);
    expect(thrice.down).toMatchObject({ kind: 'other', failures: 3 });
    const limit = aiCondition({ lastOkAt: iso(NOW - DAY), lastFailure: { at: iso(NOW - HOUR), kind: 'limit' }, failingSince: null, failures: 0 }, iso(NOW), NOW);
    expect(limit).toMatchObject({ down: null, item: { level: 'warn' } });
  });
});

describe('deadline notices', () => {
  const at = (days: number) => NOW + days * DAY;
  const items = (now: number, date = '2027-01-10') => [externalItem({ id: 'd-000000000001', name: '合成ドメイン', date, note: '合成のメモ' }, now)];

  it('gives each stage once, and from the day once a day', () => {
    let state = EMPTY;
    const give = (now: number, date?: string) => {
      const due = deadlineNotices(items(now, date), state.delivered, null);
      state = markDelivered(state, due.map((n) => n.id), due, iso(now));
      return due.map((n) => n.id);
    };
    expect(give(at(-1))).toEqual([]); // 31 days left
    expect(give(at(0))).toEqual(['dl:ext:d-000000000001:2027-01-10:30']);
    expect(give(at(0))).toEqual([]); // the same notice twice: no
    expect(give(at(22))).toEqual([]); // 8 days left: the same stage
    expect(give(at(23))).toEqual(['dl:ext:d-000000000001:2027-01-10:7']);
    expect(give(at(29))).toEqual([]);
    expect(give(at(30))).toEqual(['dl:ext:d-000000000001:2027-01-10:0:0']);
    expect(give(at(30))).toEqual([]);
    expect(give(at(31))).toEqual(['dl:ext:d-000000000001:2027-01-10:0:1']);
    // Renewed (a new day): starts over.
    expect(give(at(31), '2027-02-01')).toEqual(['dl:ext:d-000000000001:2027-02-01:30']);
  });

  it('gives only the stage a deadline is in when first seen, and never its memo', () => {
    const due = deadlineNotices(items(NOW, '2026-12-16'), {}, 'https://app.example.invalid/#/settings/watch');
    expect(due.map((n) => n.id)).toEqual(['dl:ext:d-000000000001:2026-12-16:7']);
    expect(due[0]!.text).toContain('合成ドメイン');
    expect(due[0]!.text).toContain('https://app.example.invalid/#/settings/watch');
    expect(due[0]!.text).not.toContain('合成のメモ');
  });

  it('ignores ids it did not give', () => {
    const due = deadlineNotices(items(at(0)), {}, null);
    expect(markDelivered(EMPTY, ['dl:ext:d-999999999999:2027-01-10:30'], due, iso(NOW))).toBe(EMPTY);
  });
});

describe('AI notices', () => {
  const down = (now: number): AiHealthReport => ({ lastOkAt: iso(NOW - DAY), lastFailure: { at: iso(now), kind: 'auth' }, failingSince: iso(NOW), failures: 1 });
  const up = (now: number): AiHealthReport => ({ lastOkAt: iso(now), lastFailure: { at: iso(NOW), kind: 'auth' }, failingSince: null, failures: 0 });

  it('says down once, again after 24 hours, and back once', () => {
    let state = EMPTY;
    const step = (report: AiHealthReport, now: number, post = true) => {
      const cond = aiCondition(report, iso(now), now);
      state = stepAi(state, cond);
      const due = aiNotices(state, cond, now, null);
      if (post) state = markDelivered(state, due.map((n) => n.id), due, iso(now));
      return due.map((n) => n.id);
    };
    const since = iso(NOW);
    expect(step(down(NOW), NOW)).toEqual([`ai:${since}:down`]);
    expect(step(down(NOW + HOUR), NOW + HOUR)).toEqual([]);
    expect(step(down(NOW + 23 * HOUR), NOW + 23 * HOUR)).toEqual([]);
    expect(step(down(NOW + 24 * HOUR), NOW + 24 * HOUR)).toEqual([`ai:${since}:r1`]);
    expect(step(down(NOW + 25 * HOUR), NOW + 25 * HOUR)).toEqual([]);
    expect(step(up(NOW + 26 * HOUR), NOW + 26 * HOUR)).toEqual([`ai:${since}:up`]);
    expect(state.aiDown).toBeNull();
    expect(step(up(NOW + 27 * HOUR), NOW + 27 * HOUR)).toEqual([]);
  });

  it('says nothing of an outage that ended before its first notice was posted', () => {
    let state = stepAi(EMPTY, aiCondition(down(NOW), iso(NOW), NOW));
    expect(state.aiDown).not.toBeNull();
    const back = aiCondition(up(NOW + HOUR), iso(NOW + HOUR), NOW + HOUR);
    state = stepAi(state, back);
    expect(state.aiDown).toBeNull();
    expect(aiNotices(state, back, NOW + HOUR, null)).toEqual([]);
  });

  it('does not move on a stale report', () => {
    const state = stepAi(EMPTY, aiCondition(down(NOW), iso(NOW - HOUR), NOW));
    expect(state).toBe(EMPTY);
  });
});
