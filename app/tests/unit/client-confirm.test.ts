import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { confirmedNow, confirmEnded, confirmState, onReconfirmed, takeConfirm } from '../../src/client/confirm.js';

// What the page remembers of the confirmation of 会計・連絡先 (2026-12-25): the seconds the server said are left, on this
// device's clock.

const NOW = Date.UTC(2026, 11, 25, 3, 0, 0);
const HOURS = 3_600_000;
const user = { id: 'iy-00000002' };
const session = (remainingSeconds: number, passkey = false) => ({ user, startup: { confirm: { hours: 12, remainingSeconds, passkey } } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  takeConfirm({ user });
});
afterEach(() => vi.useRealTimers());

describe('the confirmation, on the page', () => {
  it('asks for nothing where the server says nothing about it (the demo, another sign-in, an older server)', () => {
    expect(confirmState()).toBeNull();
    confirmEnded();
    confirmedNow();
    expect(confirmState()).toBeNull();
  });

  it('takes the end from what is left, ends at 0, and runs the full hours again after a confirmation', () => {
    takeConfirm(session(60, true));
    expect(confirmState()).toEqual({ hours: 12, passkey: true, until: NOW + 60_000 });
    takeConfirm(session(0));
    expect(confirmState()!.until).toBe(0);
    confirmedNow();
    expect(confirmState()!.until).toBe(NOW + 12 * HOURS);
  });

  it('stays locked over a sign-out, so that what it hid is not shown', () => {
    takeConfirm(session(60));
    takeConfirm({ user: null });
    expect(confirmState()!.until).toBe(0);
    takeConfirm(session(43_200));
    expect(confirmState()!.until).toBe(NOW + 12 * HOURS);
  });

  it('tells those waiting only when it opens again', () => {
    const again = vi.fn();
    const stop = onReconfirmed(again);
    takeConfirm(session(60));
    takeConfirm(session(43_200));
    expect(again).not.toHaveBeenCalled();
    confirmEnded();
    expect(again).not.toHaveBeenCalled();
    confirmedNow();
    expect(again).toHaveBeenCalledTimes(1);
    stop();
    confirmEnded();
    confirmedNow();
    expect(again).toHaveBeenCalledTimes(1);
  });
});
