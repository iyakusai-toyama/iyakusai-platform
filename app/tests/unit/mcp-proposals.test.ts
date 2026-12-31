import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { shownMail, shownNotice } from '../../src/client/components/mcpProposals.js';
import { McpProposals } from '../../src/server/mcp/proposals.js';
import type { MailApprovalDetail } from '../../src/shared/mailbox.js';
import { proposalRequest, type McpProposalBody, type McpProposalView } from '../../src/shared/mcpProposals.js';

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
    for (let i = 0; i < 20; i++) later.add('100', notice(`件 ${i}`), 'A');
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
