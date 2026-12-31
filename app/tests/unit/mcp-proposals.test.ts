import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { shownClaim, shownClose, shownMail, shownNotice, shownVoid } from '../../src/client/components/mcpProposals.js';
import { McpProposals } from '../../src/server/mcp/proposals.js';
import type { ClaimView } from '../../src/shared/books.js';
import type { TxDetailResponse } from '../../src/shared/books-ledger-tx.js';
import type { MonthCloseView } from '../../src/shared/books-month-close.js';
import type { MailApprovalDetail } from '../../src/shared/mailbox.js';
import { PROPOSALS_MAX, proposalRequest, type McpProposalBody, type McpProposalView } from '../../src/shared/mcpProposals.js';

// AI からの確認待ち (2027-01-01): the file, the request of a press, and what the member reads before they press.

const proposal = (body: McpProposalBody): McpProposalView => ({ id: `mp_${'a'.repeat(32)}`, body, clientName: 'assistant.example.invalid', createdAt: '2027-01-01T00:00:00.000Z', expiresAt: '2027-01-02T00:00:00.000Z' });

describe('the proposals of a member', () => {
  it('goes after a day, outlives a restart, and keeps no text of what ended', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'iyakusai-proposals-'));
    const file = path.join(dir, 'mcp-proposals.json');
    let at = Date.parse('2027-01-01T00:00:00Z');
    const now = () => at;
    const store = new McpProposals(file, { now });
    const notice = (title: string) => ({ kind: 'board_post' as const, notice: { title, body: '合成の本文', important: false, departments: [], startsOn: null, endsOn: null } });
    const first = store.add('100', notice('一つ目'), 'A');
    const second = store.add('100', notice('二つ目'), 'A');
    expect(store.settle('200', first.id, 'done')).toBe(false);
    expect(store.settle('100', first.id, 'done')).toBe(true);
    expect(store.settle('100', first.id, 'done')).toBe(false);
    expect(readFileSync(file, 'utf8')).not.toContain('一つ目');
    expect(new McpProposals(file, { now }).waiting('100')).toEqual([second]);
    at += 24 * 3_600_000;
    const later = new McpProposals(file, { now });
    expect(later.waiting('100')).toEqual([]);
    expect(later.settle('100', second.id, 'done')).toBe(false);
    expect(later.states('100').map((p) => p.state)).toEqual(['expired', 'done']);
    at += 60_000;
    for (let i = 0; i < PROPOSALS_MAX; i++) later.add('100', notice(`件 ${i}`), 'A');
    expect(readFileSync(file, 'utf8')).not.toContain('二つ目');
    expect(() => later.add('100', notice('あふれる'), 'A')).toThrow('たまっています');
    writeFileSync(file, '{"version":1,"proposals":[{"id":"x"}]}');
    const broken = new McpProposals(file, { now });
    expect(broken.unreadable).not.toBeNull();
    expect(broken.waiting('100')).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('the press', () => {
  it('sends what was shown to the route the screen uses, and nothing else', () => {
    const notice = { title: '件名', body: '本文', important: true, departments: ['総務部'], startsOn: null, endsOn: '2027-01-15' };
    expect(proposalRequest(proposal({ kind: 'board_post', notice }))).toEqual({ method: 'POST', url: '/api/bulletin', body: { ...notice, clientToken: `mcp-confirm-${'a'.repeat(32)}` } });
    expect(proposalRequest(proposal({ kind: 'mail_approve', approvalId: 'ar_0123456789abcdef', expectedVersion: 3, sendAt: null, comment: '' }))).toEqual({ method: 'POST', url: '/api/mail/approvals/ar_0123456789abcdef/approve', body: { expectedVersion: 3, sendAt: null, comment: '' } });
    expect(proposalRequest(proposal({ kind: 'mail_return', approvalId: 'ar_0123456789abcdef', expectedVersion: 3, comment: '理由' }))).toEqual({ method: 'POST', url: '/api/mail/approvals/ar_0123456789abcdef/return', body: { expectedVersion: 3, comment: '理由' } });
    const claimId = 'cl_0123456789abcdef';
    const accountId = 'ac_0123456789abcdef';
    expect(proposalRequest(proposal({ kind: 'claim_approve', claimId, expectedVersion: 2, accountId }))).toEqual({ method: 'POST', url: `/api/books/claims/${claimId}/approve`, body: { expectedVersion: 2, accountId } });
    expect(proposalRequest(proposal({ kind: 'claim_reject', claimId, expectedVersion: 2, note: '理由' }))).toEqual({ method: 'POST', url: `/api/books/claims/${claimId}/reject`, body: { expectedVersion: 2, note: '理由' } });
    expect(proposalRequest(proposal({ kind: 'tx_void', txId: 'tx_0123456789abcdef', expectedVersion: 4, reason: '理由' }))).toEqual({ method: 'POST', url: '/api/books/ledger/tx/tx_0123456789abcdef/void', body: { expectedVersion: 4, reason: '理由' } });
    expect(proposalRequest(proposal({ kind: 'month_close', month: '2026-11', expected: null }))).toEqual({ method: 'POST', url: '/api/books/ledger/month-close', body: { month: '2026-11', expected: null } });
  });
});

describe('what is read before the press', () => {
  const detail = (over: Partial<MailApprovalDetail> = {}): MailApprovalDetail => ({
    id: 'ar_0123456789abcdef',
    state: 'pending',
    version: 3,
    mailbox: { id: 'contact', name: '代表', address: 'contact@committee.example' },
    subject: '合成の件名',
    to: ['合成商事 <to@partner.example>'],
    authorName: '合成 花子',
    mine: false,
    canReview: true,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    decidedByName: null,
    decidedAt: null,
    message: { to: ['合成商事 <to@partner.example>'], cc: ['cc@partner.example'], bcc: ['hidden@partner.example'], subject: '合成の件名', body: '合成商事 ご担当者様\n\n本文です。<b>太字ではない</b>\n\n医学薬学祭実行委員会', replyTo: null, replyDue: null, replyToReceiptId: null, markThreadDone: false } as unknown as MailApprovalDetail['message'],
    submitted: null,
    changedFields: [],
    note: '',
    returnComment: null,
    attachments: [{ idx: 0, filename: '案内.pdf', contentType: 'application/pdf', size: 3 }],
    replyThread: null,
    sentThreadId: null,
    canSetDue: false,
    history: [],
    ...over,
  });
  const approve = { kind: 'mail_approve', approvalId: 'ar_0123456789abcdef', expectedVersion: 3, sendAt: null, comment: '' } as const;
  const now = new Date('2027-01-01T00:00:00.000Z');
  const row = (shown: { rows: { label: string; value: string; strong?: true }[] }, label: string) => shown.rows.find((r) => r.label === label);

  it('shows a notice whole, with whom it reaches at the top', () => {
    const shown = shownNotice({ title: '合成のお知らせ', body: '一行目\n二行目', important: true, departments: [], startsOn: null, endsOn: '2027-01-15' });
    expect(shown.rows[0]).toEqual({ label: 'あて先', value: '全員', strong: true });
    expect(row(shown, '件名')?.value).toBe('合成のお知らせ（重要）');
    expect(row(shown, '掲載')?.value).toBe('1/15 まで');
    expect(shown).toMatchObject({ text: '一行目\n二行目', blocked: null, press: '掲示板に出す' });
    expect(shownNotice({ title: 'x', body: '', important: false, departments: ['総務部', '広報部'], startsOn: null, endsOn: null })).toMatchObject({ text: '（本文なし）', says: 'この内容で、総務部・広報部に向けて掲示板に出します。出すと、委員に知らせが届きます' });
  });

  it('shows a mail as the server has it: everyone it goes to, the files, the time, the text and what the mail screen would point out', () => {
    const shown = shownMail({ ...approve, sendAt: '2027-01-04T00:00:00.000Z', comment: '申し送りの文' }, detail(), now);
    expect(shown.rows.map((r) => r.label)).toEqual(['宛先', 'CC', 'BCC', '差出人', '件名', '送る日時', '添付', '申し送り']);
    expect(shown.rows[0]).toEqual({ label: '宛先', value: '合成商事 <to@partner.example>', strong: true });
    expect(row(shown, 'BCC')?.value).toBe('hidden@partner.example');
    expect(row(shown, '送る日時')).toMatchObject({ value: expect.stringContaining('9:00'), strong: true });
    expect(shown.text).toContain('本文です。');
    expect(shown).toMatchObject({ blocked: null, press: expect.stringMatching(/^承認して .*9:00 に送信$/) });
    expect(shownMail(approve, detail(), now)).toMatchObject({ press: '承認して送信', says: expect.stringContaining('委員会のアドレスからすぐ送信します') });
    const phone = detail();
    phone.message = { ...phone.message, body: `${phone.message.body}\n090-0000-0000` };
    const warned = shownMail(approve, phone, now);
    expect(warned.warnings.length).toBeGreaterThan(0);
    expect(warned.says).toContain(`注意 ${warned.warnings.length} 件を確認したうえで`);
  });

  it('shows the reason of a return, and says that nothing goes out', () => {
    const shown = shownMail({ kind: 'mail_return', approvalId: 'ar_0123456789abcdef', expectedVersion: 3, comment: '日付を直してください' }, detail(), now);
    expect(row(shown, '理由')).toMatchObject({ value: '日付を直してください', strong: true });
    expect(shown).toMatchObject({ press: '差し戻す', says: expect.stringContaining('相手には届きません') });
  });

  it('offers no press for a mail that changed since, no longer waits, or whose time has passed', () => {
    for (const d of [detail({ version: 4 }), detail({ state: 'sent' }), detail({ canReview: false })]) expect(shownMail(approve, d, now).blocked).toContain('ここからは実行できません');
    expect(shownMail({ ...approve, sendAt: '2026-12-31T00:00:00.000Z' }, detail(), now).blocked).toContain('送る日時を過ぎています');
  });
});

describe('what is read before a press about money', () => {
  const row = (shown: { rows: { label: string; value: string; strong?: true }[] }, label: string) => shown.rows.find((r) => r.label === label);
  const claim = (over: Partial<ClaimView> = {}) =>
    ({ id: 'cl_0123456789abcdef', number: 'R-2026-001', claimantName: '合成 花子', mine: false, spentOn: '2026-11-01', amountYen: 1200, payee: '合成商店', purpose: '合成の用途', department: '総務部', accountId: 'ac_1', accountTitle: '消耗品費', preapproval: '', state: 'submitted', receipts: [{ id: 'r', name: '領収書.jpg' }], version: 2, submittedAt: '2026-11-05T00:00:00.000Z', ...over }) as ClaimView;
  const accounts = [{ id: 'ac_1', title: '消耗品費' }, { id: 'ac_2', title: '会議費' }];
  const rules = { deadlineDays: 0, noReceipt: 'unset' } as const;
  const approve = { kind: 'claim_approve', claimId: 'cl_0123456789abcdef', expectedVersion: 2, accountId: 'ac_1' } as const;

  it('shows a claim as the server has it, with who, how much and the 科目', () => {
    const shown = shownClaim(approve, claim(), accounts, rules);
    expect(row(shown, '申請した人')).toMatchObject({ value: '合成 花子', strong: true });
    expect(row(shown, '科目')).toMatchObject({ value: '消耗品費', strong: true });
    expect(row(shown, '領収書')?.value).toBe('1 枚（領収書.jpg）');
    expect(shown).toMatchObject({ text: '合成の用途', warnings: [], blocked: null, press: '承認して帳簿に登録' });
    expect(shown.says).toContain('1,200');
  });

  it('points out a claim without a receipt, a late one and a 科目 the claimant did not choose', () => {
    const shown = shownClaim({ ...approve, accountId: 'ac_2' }, claim({ receipts: [], spentOn: '2026-09-01' }), accounts, { deadlineDays: 30, noReceipt: 'unset' });
    expect(shown.warnings).toHaveLength(3);
    expect(shown.warnings[2]).toContain('「会議費」');
    expect(shown.says).toMatch(/^注意 3 件を確認したうえで/);
  });

  it('cannot be pressed for a claim that changed, was decided, or is one\'s own', () => {
    expect(shownClaim(approve, claim({ version: 3 }), accounts, rules).blocked).toContain('変わったか');
    expect(shownClaim(approve, claim({ state: 'approved' }), accounts, rules).blocked).toContain('変わったか');
    expect(shownClaim(approve, claim({ mine: true }), accounts, rules).blocked).toContain('ほかの人');
    expect(shownClaim({ ...approve, accountId: 'ac_9' }, claim(), accounts, rules).blocked).toContain('科目');
    const back = shownClaim({ kind: 'claim_reject', claimId: approve.claimId, expectedVersion: 2, note: '宛名が違います' }, claim(), accounts, rules);
    expect(row(back, '理由')).toMatchObject({ value: '宛名が違います', strong: true });
    expect(back).toMatchObject({ blocked: null, press: '差し戻す' });
  });

  it('shows the transaction to withdraw, and blocks one changed elsewhere, linked or closed', () => {
    const detail = (tx: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
      ({ tx: { number: 'T-2026-000001', kind: 'expense', kindLabel: '支出', date: '2026-11-02', accrualDate: '2026-11-01', amountYen: 3000, accountTitle: '普通預金', toAccountTitle: null, categoryTitle: '会議費', toCategoryTitle: null, counterparty: '合成商店', memo: '合成の摘要', sourceLabel: '手入力', createdByName: '合成 太郎', itemId: null, voided: false, version: 4, editableHere: true, editElsewhere: null, ...tx }, link: null, closedThrough: null, ...over }) as unknown as TxDetailResponse;
    const b = { kind: 'tx_void', txId: 'tx_0123456789abcdef', expectedVersion: 4, reason: '二重の記帳' } as const;
    const shown = shownVoid(b, detail());
    expect(shown).toMatchObject({ text: '合成の摘要', blocked: null, press: '取り消す' });
    expect(row(shown, '日付')?.value).toBe('2026-11-02（発生日 2026-11-01）');
    expect(row(shown, '理由')).toMatchObject({ value: '二重の記帳', strong: true });
    expect(shownVoid(b, detail({ version: 5 })).blocked).toContain('変わったか');
    expect(shownVoid(b, detail({ editableHere: false, editElsewhere: '立替精算で直します。' })).blocked).toBe('立替精算で直します。');
    expect(shownVoid(b, detail({}, { link: {} })).blocked).toContain('結び付いている');
    expect(shownVoid(b, detail({}, { closedThrough: '2026-11-30' })).blocked).toContain('締めた期間');
  });

  it('shows what is left before a month is closed, and blocks it once the 締めの日 moved', () => {
    const view = (target: Record<string, unknown> = {}, over: Record<string, unknown> = {}) =>
      ({ closedThrough: '2026-10-31', canEdit: true, target: { month: '2026-11', rangeLabel: '2026年11月', rangeShortLabel: '11月', to: '2026-11-30', ready: true, checks: [{ key: 'filebox', label: '未処理の証憑', state: 'ok', text: '残りはありません', parts: [] }, { key: 'balances', label: '口座ごとに残高が一致', state: 'unknown', text: '明細がありません', parts: [] }], ...target }, ...over }) as unknown as MonthCloseView;
    const b = { kind: 'month_close', month: '2026-11', expected: '2026-10-31' } as const;
    const shown = shownClose(b, view());
    expect(row(shown, '締めの日')).toMatchObject({ value: '2026-10-31 → 2026-11-30', strong: true });
    expect(shown).toMatchObject({ blocked: null, press: '11月を締める' });
    expect(shown.warnings).toEqual(['口座ごとに残高が一致（手で確認）：明細がありません']);
    expect(shownClose(b, view({}, { closedThrough: '2026-11-30' })).blocked).toContain('変わったか');
    expect(shownClose(b, view({ ready: false })).blocked).toContain('まだ締められません');
    expect(shownClose(b, view({}, { canEdit: false })).blocked).toContain('会計の確定');
  });
});
