import { describe, expect, it } from 'vitest';
import { payBackBlocked, payBackReachText } from '../../src/client/components/books/claims/payBackReach.js';
import { upcomingText } from '../../src/client/components/books/ledger/txText.js';
import type { RefundSummary } from '../../src/shared/books-claims.js';

// 記帳テスト 再試験の直し (2026-12-20): the badge of a transaction whose money moves after today (B-6), and the line above
// 返金待ち of whose claims the person may mark paid back (B-3). Pure functions of the screens.

describe('the badge of 帳簿 for money that moves after today', () => {
  it('says 未払・未収 for those 未収・未払 counts today, the planned day alone for the rest', () => {
    // The day without its year, as the task asked (「未払・1/15 に払う予定」 on 12/20): the whole day is beside it.
    expect(upcomingText({ kind: 'expense', date: '2027-01-15', upcoming: 'open' })).toBe('未払・1/15 に払う予定');
    expect(upcomingText({ kind: 'expense', date: '2026-12-25', upcoming: 'open' })).toBe('未払・12/25 に払う予定');
    expect(upcomingText({ kind: 'income', date: '2026-12-31', upcoming: 'open' })).toBe('未収・12/31 に入る予定');
    expect(upcomingText({ kind: 'expense', date: '2026-12-25', upcoming: 'planned' })).toBe('12/25 に払う予定');
    expect(upcomingText({ kind: 'income', date: '2026-12-25', upcoming: 'planned' })).toBe('12/25 に入る予定');
    expect(upcomingText({ kind: 'move', date: '2026-12-25', upcoming: 'planned' })).toBe('12/25 に移す予定');
    expect(upcomingText({ kind: 'expense', date: '2026-12-25' })).toBeNull();
    expect(upcomingText({ kind: 'reclass', date: '2026-12-25', upcoming: 'planned' })).toBeNull();
  });
});

describe('the line above 返金待ち', () => {
  const refund = (setByYou: boolean): RefundSummary => ({ method: 'transfer', registered: true, unreadable: false, line: null, codesMissing: false, setBy: null, setByYou });

  it('keeps one’s own claims and those of a member whose 返金先 one saved, as the checkboxes do', () => {
    expect(payBackBlocked({ mine: true }, undefined)).toBe('own');
    expect(payBackBlocked({ mine: true }, refund(true))).toBe('own');
    expect(payBackBlocked({ mine: false }, refund(true))).toBe('proxied');
    expect(payBackBlocked({ mine: false }, refund(false))).toBeNull();
    // 返金先と総合振込 switched off: no refunds, no rule of 代わりに登録.
    expect(payBackBlocked({ mine: false }, undefined)).toBeNull();
  });

  it('counts the members and claims the person may pay back, and says who pays back the rest', () => {
    expect(payBackReachText([])).toBeNull();
    expect(payBackReachText([{ claims: 2, blocked: null }, { claims: 1, blocked: null }])).toBe('返金待ちの 2 人分（3 件）は、すべてあなたが返金済みにできます。');
    expect(payBackReachText([{ claims: 2, blocked: null }, { claims: 1, blocked: 'own' }, { claims: 3, blocked: 'proxied' }])).toBe(
      'あなたが返金済みにできるのは 1 人分（2 件）です。ご自身の申請と、あなたが返金先を代わりに登録した人の分は、ほかの「会計の確定」の人が返金済みにします。',
    );
    expect(payBackReachText([{ claims: 1, blocked: 'own' }])).toBe('あなたが返金済みにできるのは 0 人分（0 件）です。ご自身の申請は、ほかの「会計の確定」の人が返金済みにします。');
    expect(payBackReachText([{ claims: 4, blocked: null }, { claims: 2, blocked: 'proxied' }])).toBe(
      'あなたが返金済みにできるのは 1 人分（4 件）です。あなたが返金先を代わりに登録した人の分は、ほかの「会計の確定」の人が返金済みにします。',
    );
  });
});
