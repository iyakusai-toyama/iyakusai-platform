import { afterEach, describe, expect, it } from 'vitest';
import { claimDepartmentOptions, defaultDepartment } from '../../src/client/components/books/claims/claimDepartment.js';
import { claimRuleText, daysText, daysToClaim, japanDay, lateClaim, noReceiptText } from '../../src/client/components/books/claims/claimRule.js';
import { setDepartmentOrder } from '../../src/shared/departments.js';

// 記帳テストの直し (2026-12-20): the claim form's line (U4), the days from the day paid and the words for a claim without a
// receipt (N7), and the choices of 部局 (K8). Pure functions of the claim screens.

afterEach(() => setDepartmentOrder(null));

describe('the claim form’s line', () => {
  it('says what to do and why, with the committee’s days when there is such a rule', () => {
    expect(claimRuleText(2026, 1, 30)).toBe('払った日から 30 日以内に申請してください。2026年度に払った分は、12/31 までに申請してください（年度末に帳簿を締めるため）。');
    expect(claimRuleText(2026, 4, 0)).toBe('2026年度に払った分は、3/31 までに申請してください（年度末に帳簿を締めるため）。');
  });
});

describe('days from the day paid', () => {
  it('counts the days to the day filed in Japan', () => {
    expect(japanDay('2026-12-19T15:30:00.000Z')).toBe('2026-12-20');
    expect(daysToClaim('2026-11-20', '2026-12-19T15:30:00.000Z')).toBe(30);
    expect(daysToClaim('2026-11-20', '2026-12-20T03:00:00.000Z')).toBe(30);
    expect(daysToClaim('2026-11-19', '2026-12-20T03:00:00.000Z')).toBe(31);
    expect(daysToClaim('bad', '2026-12-20T03:00:00.000Z')).toBeNull();
    expect(daysText(45)).toBe('払った日から 45 日後に申請');
    expect(daysText(0)).toBe('払った日に申請');
    expect(daysText(3, true)).toBe('払った日から 3 日後に登録');
  });

  it('is late only past the committee’s days, and never without a rule', () => {
    expect(lateClaim(30, 30)).toBe(false);
    expect(lateClaim(31, 30)).toBe(true);
    expect(lateClaim(400, 0)).toBe(false);
    expect(lateClaim(null, 30)).toBe(false);
  });

  it('says of a claim without a receipt what the committee decided (unset: the words it always had)', () => {
    expect(noReceiptText('unset')).toBe('領収書が付いていません。付けてもらうなら差し戻してください。');
    expect(noReceiptText('reject')).toContain('差し戻します');
    expect(noReceiptText('allow')).toContain('承認できます');
  });
});

describe('部局 of a claim', () => {
  it('offers the committee’s departments, an old name after them, and the member’s own first chosen', () => {
    expect(claimDepartmentOptions(null)).toContain('広報課');
    expect(claimDepartmentOptions('旧企画局').at(-1)).toBe('旧企画局');
    expect(defaultDepartment(['総務部', '会計課'])).toBe('会計課');
    expect(defaultDepartment(['会計課'])).toBe('会計課');
    // A role that is not a department (the demo's personas) chooses none.
    expect(defaultDepartment(['委員（共有受信箱の閲覧のみ）'])).toBe('');
    setDepartmentOrder(['役員会', '実行部', '受付課']);
    expect(claimDepartmentOptions(null)).toEqual(['役員会', '実行部', '受付課']);
    expect(defaultDepartment(['受付課', '役員会'])).toBe('受付課');
  });
});
