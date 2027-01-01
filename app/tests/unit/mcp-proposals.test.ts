import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { shownAssignment, shownPermission, shownSetting, shownChange, shownClaim, shownClose, shownInvoice, shownLine, shownMail, shownNewInvoice, shownNotice, shownPayback, shownReopen, shownUnreceive, shownVoid, type LineFacts } from '../../src/client/components/mcpProposals.js';
import { McpProposals } from '../../src/server/mcp/proposals.js';
import type { AssignmentsResponse } from '../../src/shared/assignments.js';
import type { ClaimView } from '../../src/shared/books.js';
import type { FeatureSettingsResponse } from '../../src/shared/feature-settings.js';
import type { TxDetailResponse } from '../../src/shared/books-ledger-tx.js';
import type { MonthCloseView } from '../../src/shared/books-month-close.js';
import type { MailAccessResponse, MailApprovalDetail } from '../../src/shared/mailbox.js';
import type { StatementCandidate, StatementLineView } from '../../src/shared/books-statements.js';
import type { AccountingAccessResponse, InvoiceView } from '../../src/shared/payments.js';
import type { RentalAccessResponse } from '../../src/shared/rental-access.js';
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
    later.add('100', notice('三つ目'), 'A');
    expect(readFileSync(file, 'utf8')).not.toContain('二つ目');
    // The limit is counted in memory: a file written (and flushed) for each would take seconds.
    const full = McpProposals.memory({ now });
    for (let i = 0; i < PROPOSALS_MAX; i++) full.add('100', notice(`件 ${i}`), 'A');
    expect(() => full.add('100', notice('あふれる'), 'A')).toThrow('たまっています');
    writeFileSync(file, '{"version":1,"proposals":[{"id":"x"}]}');
    const broken = new McpProposals(file, { now });
    expect(broken.unreadable).not.toBeNull();
    expect(broken.waiting('100')).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('a proposal whose target moved on', () => {
  const claimId = (n: number) => `cl_000000000000000${n}`;
  const mail: McpProposalBody = { kind: 'mail_approve', approvalId: 'ar_0123456789abcdef', expectedVersion: 1, sendAt: null, comment: '' };
  const notice: McpProposalBody = { kind: 'board_post', notice: { title: '合成', body: '', important: false, departments: [], startsOn: null, endsOn: null } };
  const pay: McpProposalBody = { kind: 'claims_pay', claims: [{ id: claimId(1), expectedVersion: 2 }, { id: claimId(2), expectedVersion: 5 }], paidOn: '2026-12-20', moneyAccountId: 'ac_0123456789abcdef' };
  const line: McpProposalBody = { kind: 'line_invoice', line: { lineId: 'sl_0123456789abcdef', expectedVersion: 1, accountId: 'ac_0123456789abcdef', date: '2026-12-20' }, invoiceId: 'iv_0123456789abcdef', invoiceVersion: 3, categoryId: 'ac_1123456789abcdef', short: null };

  it('is not shown, says so to the assistant, and can still be settled by the press that moved it', () => {
    const store = McpProposals.memory();
    const versions: Record<string, number | null> = { 'mail ar_0123456789abcdef': 1, [`claim ${claimId(1)}`]: 2, [`claim ${claimId(2)}`]: 5, 'line sl_0123456789abcdef': 1, 'invoice iv_0123456789abcdef': 3 };
    store.versionOf = (of, id) => versions[`${of} ${id}`];
    const made = [mail, notice, pay, line].map((b) => store.add('100', b, 'A'));
    const shown = () => store.waiting('100').map((p) => p.body.kind);
    expect(shown()).toEqual(['mail_approve', 'board_post', 'claims_pay', 'line_invoice']);
    versions['mail ar_0123456789abcdef'] = 2;
    expect(shown()).toEqual(['board_post', 'claims_pay', 'line_invoice']);
    // One claim of several is enough (the route takes all or none), and so is the invoice of a line.
    versions[`claim ${claimId(2)}`] = 6;
    versions['invoice iv_0123456789abcdef'] = null;
    expect(shown()).toEqual(['board_post']);
    // Prepared again on what it is now: a new one.
    const again = store.add('100', { ...mail, expectedVersion: 2 }, 'A');
    expect(again.id).not.toBe(made[0]!.id);
    expect(shown()).toEqual(['board_post', 'mail_approve']);
    expect(store.states('100').map((p) => p.state)).toEqual(['waiting', 'changed', 'changed', 'waiting', 'changed']);
    expect(store.settle('100', made[0]!.id, 'done')).toBe(true);
    expect(store.states('100').at(-1)).toMatchObject({ id: made[0]!.id, state: 'done' });
  });

  it('is shown while the server cannot tell', () => {
    const store = McpProposals.memory();
    store.add('100', mail, 'A');
    store.versionOf = () => undefined;
    expect(store.waiting('100')).toHaveLength(1);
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

describe('the press about money that was booked', () => {
  it('sends a payback, its undoing, a change and a 解除 to the routes of their screens', () => {
    const claimId = 'cl_0123456789abcdef';
    const claims = [{ id: claimId, expectedVersion: 3 }];
    expect(proposalRequest(proposal({ kind: 'claims_pay', claims, paidOn: '2026-12-20', moneyAccountId: 'ac_0123456789abcdef' }))).toEqual({ method: 'POST', url: '/api/books/claims/pay', body: { claims, paidOn: '2026-12-20', moneyAccountId: 'ac_0123456789abcdef' } });
    expect(proposalRequest(proposal({ kind: 'claim_unapprove', claimId, expectedVersion: 3, note: '理由' }))).toEqual({ method: 'POST', url: `/api/books/claims/${claimId}/unapprove`, body: { expectedVersion: 3, note: '理由' } });
    expect(proposalRequest(proposal({ kind: 'claim_unpay', claimId, expectedVersion: 4, note: '理由' }))).toEqual({ method: 'POST', url: `/api/books/claims/${claimId}/unpay`, body: { expectedVersion: 4, note: '理由' } });
    const tx = { kind: 'expense', date: '2026-11-02', accrualDate: '2026-11-01', amountYen: 3000, accountId: 'ac_m', toAccountId: null, categoryId: 'ac_1', toCategoryId: null, counterparty: '', memo: '', department: '' } as const;
    expect(proposalRequest(proposal({ kind: 'tx_update', txId: 'tx_0123456789abcdef', expectedVersion: 4, tx, reason: '理由' }))).toEqual({ method: 'PUT', url: '/api/books/ledger/tx/tx_0123456789abcdef', body: { expectedVersion: 4, tx, reason: '理由' } });
    expect(proposalRequest(proposal({ kind: 'month_reopen', month: '2026-11', expected: '2026-11-30', reason: '理由' }))).toEqual({ method: 'POST', url: '/api/books/ledger/month-close/reopen', body: { month: '2026-11', expected: '2026-11-30', reason: '理由' } });
    const invoice = { orgId: 'og_0123456789abcdef', number: '', amountYen: 50000, issuedOn: null, dueOn: '2027-01-31', payerKana: '', memo: '' };
    const invoiceId = 'iv_0123456789abcdef';
    const clientToken = `mcp-confirm-${'a'.repeat(32)}`;
    expect(proposalRequest(proposal({ kind: 'invoice_create', invoice, another: false }))).toEqual({ method: 'POST', url: '/api/payments/invoices', body: { clientToken, invoice } });
    expect(proposalRequest(proposal({ kind: 'invoice_create', invoice, another: true })).body).toEqual({ clientToken, invoice, allowAnother: true });
    expect(proposalRequest(proposal({ kind: 'invoice_update', invoiceId, expectedVersion: 2, invoice }))).toEqual({ method: 'PUT', url: `/api/payments/invoices/${invoiceId}`, body: { expectedVersion: 2, invoice } });
    expect(proposalRequest(proposal({ kind: 'invoice_void', invoiceId, expectedVersion: 2, note: '理由' }))).toEqual({ method: 'POST', url: `/api/payments/invoices/${invoiceId}/void`, body: { expectedVersion: 2, note: '理由' } });
    expect(proposalRequest(proposal({ kind: 'invoice_restore', invoiceId, expectedVersion: 3 }))).toEqual({ method: 'POST', url: `/api/payments/invoices/${invoiceId}/restore`, body: { expectedVersion: 3 } });
    const depositId = 'dp_0123456789abcdef';
    expect(proposalRequest(proposal({ kind: 'invoice_unreceive', invoiceId, expectedVersion: 3, depositId, voidBooked: true, reason: '理由' }))).toEqual({ method: 'POST', url: '/api/books/ledger/invoices/unconfirm', body: { invoiceId, expectedVersion: 3, depositIds: [depositId], voidBooked: true, reason: '理由' } });
    // The account and the day of a line only find it again: the route takes neither.
    const line = { lineId: 'sl_0123456789abcdef', expectedVersion: 5, accountId: 'ac_0123456789abcdef', date: '2026-12-20' };
    const sent = { lineId: line.lineId, expectedVersion: 5 };
    const categoryId = 'ac_1123456789abcdef';
    const url = (name: string) => ({ method: 'POST', url: `/api/books/ledger/statements/${name}` });
    const byInvoice = { kind: 'line_invoice', line, invoiceId, invoiceVersion: 2, categoryId } as const;
    expect(proposalRequest(proposal({ ...byInvoice, short: null }))).toEqual({ ...url('match-invoice'), body: { ...sent, invoiceId, invoiceVersion: 2, categoryId } });
    expect(proposalRequest(proposal({ ...byInvoice, short: { as: 'partial' } })).body).toEqual({ ...sent, invoiceId, invoiceVersion: 2, categoryId, allowPartial: true });
    expect(proposalRequest(proposal({ ...byInvoice, short: { as: 'accepted', note: '手数料', fee: true } })).body).toEqual({ ...sent, invoiceId, invoiceVersion: 2, categoryId, acceptShortNote: '手数料', feeAsExpense: true });
    expect(proposalRequest(proposal({ kind: 'line_claims', line, claims }))).toEqual({ ...url('match-claims'), body: { ...sent, claims } });
    expect(proposalRequest(proposal({ kind: 'line_item', line, itemId: 'it_0123456789abcdef', itemVersion: 1 }))).toEqual({ ...url('match-item'), body: { ...sent, itemId: 'it_0123456789abcdef', itemVersion: 1 } });
    expect(proposalRequest(proposal({ kind: 'line_planned', line, txId: 'tx_0123456789abcdef', txVersion: 1 }))).toEqual({ ...url('match-planned'), body: { ...sent, txId: 'tx_0123456789abcdef', txVersion: 1 } });
    expect(proposalRequest(proposal({ kind: 'line_deposit', line, depositId, categoryId, fee: false }))).toEqual({ ...url('match-deposit'), body: { ...sent, depositId, categoryId } });
    expect(proposalRequest(proposal({ kind: 'line_unlink', line, reason: '理由' }))).toEqual({ ...url('unlink'), body: { ...sent, reason: '理由' } });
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

  it('shows what an undoing of an approval or a payback takes back', () => {
    const undo = { kind: 'claim_unapprove', claimId: approve.claimId, expectedVersion: 2, note: '科目の誤り' } as const;
    const approved = shownClaim(undo, claim({ state: 'approved' }), accounts, rules);
    expect(row(approved, '理由')).toMatchObject({ value: '科目の誤り', strong: true });
    expect(approved).toMatchObject({ blocked: null, press: '承認を取り消す' });
    expect(shownClaim(undo, claim({ state: 'submitted' }), accounts, rules).blocked).toContain('変わったか');
    const unpay = { ...undo, kind: 'claim_unpay' } as const;
    const paid = shownClaim(unpay, claim({ state: 'paid', paidOn: '2026-12-20', paidFromTitle: '普通預金' }), accounts, rules);
    expect(row(paid, '返金した日')?.value).toBe('2026-12-20（普通預金）');
    expect(paid.says).toContain('渡したお金は戻りません');
    expect(shownClaim(unpay, claim({ state: 'paid', mine: true }), accounts, rules).blocked).toContain('ほかの人');
  });

  it('shows whom a payback is to, how much in all, and blocks one with a claim that changed or is one\'s own', () => {
    const one = claim({ state: 'approved', claimantId: 'u1' });
    const two = claim({ id: 'cl_1123456789abcdef', number: 'R-2026-002', state: 'approved', claimantId: 'u2', claimantName: '合成 次郎', amountYen: 800 });
    const b = { kind: 'claims_pay', claims: [{ id: one.id, expectedVersion: 2 }, { id: two.id, expectedVersion: 2 }], paidOn: '2026-12-20', moneyAccountId: 'ac_m' } as const;
    const money = [{ id: 'ac_m', title: '普通預金' }];
    const ask = (approved: ClaimView[], over: Partial<{ paidOn: string; moneyAccountId: string }> = {}, refunds = {}) => shownPayback({ ...b, claims: [...b.claims], ...over }, approved, money, refunds, '2027-01-01');
    const shown = ask([one, two]);
    expect(row(shown, '合計')).toMatchObject({ value: '2,000円（2 件・2 人）', strong: true });
    expect(row(shown, '返金した口座')).toMatchObject({ value: '普通預金', strong: true });
    expect(row(shown, '合成 次郎（R-2026-002）')?.value).toBe('800円（合成の用途）');
    expect(shown.text).toContain('お金は動きません');
    expect(shown).toMatchObject({ blocked: null, warnings: [], press: '返金済みにする' });
    expect(ask([one]).blocked).toMatch(/^1 件の申請は、/);
    expect(ask([one, { ...two, version: 3 }]).blocked).toContain('変わったか');
    expect(ask([one, { ...two, mine: true }]).blocked).toContain('自分の立替');
    expect(ask([one, two], {}, { u2: { setByYou: true } }).blocked).toContain('代わりに登録');
    expect(ask([one, two], { moneyAccountId: 'ac_x' }).blocked).toContain('口座が見つかりません');
    expect(ask([one, two], { paidOn: '2027-01-02' }).warnings).toHaveLength(1);
  });

  it('shows each field a change touches, from what to what, and blocks one that may not be changed here', () => {
    const tx = { kind: 'expense', date: '2026-11-02', accrualDate: '2026-11-01', amountYen: 3000, accountId: 'ac_m', toAccountId: null, categoryId: 'ac_1', toCategoryId: null, counterparty: '合成商店', memo: '合成の摘要', department: '' } as const;
    const detail = (over: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) => ({ tx: { ...tx, number: 'T-2026-000001', kindLabel: '支出', version: 4, voided: null, editableHere: true, editElsewhere: null, ...over }, link: null, closedThrough: null, ...rest }) as unknown as TxDetailResponse;
    const b = { kind: 'tx_update', txId: 'tx_0123456789abcdef', expectedVersion: 4, tx: { ...tx, categoryId: 'ac_2', memo: '' }, reason: '科目の誤り' } as const;
    const shown = shownChange(b, detail(), accounts);
    expect(row(shown, '変える：科目')).toMatchObject({ value: '消耗品費 → 会議費', strong: true });
    expect(row(shown, '変える：摘要')).toMatchObject({ value: '合成の摘要 → （空）', strong: true });
    expect(shown.rows.filter((r) => r.label.startsWith('変える'))).toHaveLength(2);
    expect(shown).toMatchObject({ blocked: null, press: '変更する' });
    expect(shown.says).toContain('科目・摘要');
    // Linked to a line of the bank: the money's own fields stay, the rest may change.
    expect(shownChange(b, detail({}, { link: {} }), accounts).blocked).toBeNull();
    expect(shownChange({ ...b, tx: { ...tx, amountYen: 3100 } }, detail({}, { link: {} }), accounts).blocked).toContain('結び付いている');
    expect(row(shownChange({ ...b, tx: { ...tx, amountYen: 3100 } }, detail(), accounts), '変える：金額')?.value).toBe('3,000円 → 3,100円');
    expect(shownChange(b, detail({ version: 5 }), accounts).blocked).toContain('変わったか');
    expect(shownChange(b, detail({ editableHere: false, editElsewhere: '立替精算で直します。' }), accounts).blocked).toBe('立替精算で直します。');
    expect(shownChange(b, detail({}, { closedThrough: '2026-11-30' }), accounts).blocked).toContain('締めた期間');
  });

  it('shows where a 解除 puts the 締めの日, and blocks it once another month was closed', () => {
    const view = (over: Record<string, unknown> = {}) => ({ closedThrough: '2026-11-30', canEdit: true, last: { month: '2026-11', rangeLabel: '2026年10月〜11月', reopensTo: '2026-09-30' }, ...over }) as unknown as MonthCloseView;
    const b = { kind: 'month_reopen', month: '2026-11', expected: '2026-11-30', reason: '記帳もれ' } as const;
    const shown = shownReopen(b, view());
    expect(row(shown, '締めの日')).toMatchObject({ value: '2026-11-30 → 2026-09-30', strong: true });
    expect(row(shown, '理由')).toMatchObject({ value: '記帳もれ', strong: true });
    expect(shown).toMatchObject({ blocked: null, press: '締めを解除する' });
    expect(shownReopen(b, view({ closedThrough: '2026-12-31' })).blocked).toContain('変わったか');
    expect(shownReopen(b, view({ last: null })).blocked).toContain('変わったか');
    expect(shownReopen(b, view({ canEdit: false })).blocked).toContain('会計の確定');
  });
});

describe('what is read before a press about an invoice', () => {
  const row = (shown: { rows: { label: string; value: string; strong?: true }[] }, label: string) => shown.rows.find((r) => r.label === label);
  const org = { name: '合成商事', kind: 'sponsor', fiscalYear: 2026, status: '依頼済み', amountYen: 50000 } as const;
  const draft = { orgId: 'og_0123456789abcdef', number: '', amountYen: 50000, issuedOn: null, dueOn: '2027-01-31', payerKana: 'ゴウセイシヨウジ', memo: '' };
  const invoice = (over: Partial<InvoiceView> = {}) => ({ ...draft, id: 'iv_0123456789abcdef', orgName: '合成商事', number: '2026-001', state: 'open', paidYen: 0, shortAccepted: false, voidNote: '', version: 2, ...over }) as InvoiceView;
  const ref = { invoiceId: 'iv_0123456789abcdef', expectedVersion: 2 };

  it('shows a new one with whom it is to and how much, and points out another amount or another invoice', () => {
    const shown = shownNewInvoice({ kind: 'invoice_create', invoice: draft, another: false }, org, []);
    expect(row(shown, '請求先')).toMatchObject({ value: '合成商事（協賛・2026年度・依頼済み）', strong: true });
    expect(row(shown, '請求額')).toMatchObject({ value: '50,000円', strong: true });
    expect(row(shown, '請求番号')?.value).toBe('（自動で付けます）');
    expect(shown).toMatchObject({ warnings: [], blocked: null, press: '請求を作成' });
    expect(shown.says).toContain('請求書は送られません');
    const live = [{ number: '2026-001', amountYen: 50000 }];
    expect(shownNewInvoice({ kind: 'invoice_create', invoice: { ...draft, amountYen: 40000 }, another: true }, org, live).warnings).toHaveLength(2);
    expect(shownNewInvoice({ kind: 'invoice_create', invoice: draft, another: false }, org, live).blocked).toContain('2026-001');
  });

  it('shows each field a change touches, and what a new amount does to an invoice with a deposit', () => {
    const b = { kind: 'invoice_update', ...ref, invoice: { ...draft, number: '2026-001', amountYen: 60000, dueOn: null } } as const;
    const shown = shownInvoice(b, invoice(), []);
    expect(row(shown, '変える：請求額')).toMatchObject({ value: '50,000円 → 60,000円', strong: true });
    expect(row(shown, '変える：支払の期限')?.value).toBe('2027-01-31 → （空）');
    expect(shown.rows.filter((r) => r.label.startsWith('変える'))).toHaveLength(2);
    expect(shown).toMatchObject({ warnings: [], blocked: null, press: '変更する' });
    expect(shownInvoice(b, invoice({ paidYen: 49560, shortAccepted: true, state: 'paid' }), []).warnings[0]).toContain('不足の承認は外れます');
    expect(shownInvoice(b, invoice({ version: 3 }), []).blocked).toContain('変わったか');
    expect(shownInvoice(b, invoice({ state: 'void' }), []).blocked).toContain('変わったか');
  });

  it('withdraws only one without a deposit, and says what else the organization has before one comes back', () => {
    const b = { kind: 'invoice_void', ...ref, note: '二重に作成' } as const;
    expect(shownInvoice(b, invoice(), [])).toMatchObject({ blocked: null, press: '請求を取り消す' });
    expect(row(shownInvoice(b, invoice(), []), '理由')).toMatchObject({ value: '二重に作成', strong: true });
    expect(shownInvoice(b, invoice({ paidYen: 100 }), []).blocked).toContain('入金の確定を解除');
    const back = { kind: 'invoice_restore', ...ref } as const;
    const shown = shownInvoice(back, invoice({ state: 'void', voidNote: '二重に作成' }), [{ number: '2026-002', amountYen: 50000 }]);
    expect(row(shown, '取り消した理由')?.value).toBe('二重に作成');
    expect(shown).toMatchObject({ blocked: null, press: '取り消しを戻す' });
    expect(shown.warnings[0]).toContain('2026-002');
    expect(shownInvoice(back, invoice(), []).blocked).toContain('変わったか');
  });
});

describe('what is read before a press about a line of the bank', () => {
  const row = (shown: { rows: { label: string; value: string; strong?: true }[] }, label: string) => shown.rows.find((r) => r.label === label);
  const ref = { lineId: 'sl_0123456789abcdef', expectedVersion: 5, accountId: 'ac_bank', date: '2026-12-20' };
  const bank = (over: Partial<StatementLineView> = {}) => ({ id: ref.lineId, accountId: 'ac_bank', date: '2026-12-20', direction: 'in', description: 'ｺﾞｳｾｲｼﾖｳｼﾞ', amountYen: 50000, state: 'open', version: 5, excluded: null, booked: null, conflict: null, ...over }) as StatementLineView;
  const accounts = [{ id: 'ac_bank', title: '普通預金', active: true }, { id: 'ac_in', title: '協賛金', active: true }, { id: 'ac_off', title: '旧協賛金', active: false }];
  const facts = (over: Partial<LineFacts> = {}): LineFacts => ({ line: bank(), accounts, candidates: [], ...over });
  const invoice = (over: Partial<InvoiceView> = {}) => ({ id: 'iv_0123456789abcdef', orgName: '合成商事', number: '2026-001', amountYen: 50000, paidYen: 0, state: 'open', version: 2, ...over }) as InvoiceView;
  const byInvoice = { kind: 'line_invoice', line: ref, invoiceId: 'iv_0123456789abcdef', invoiceVersion: 2, categoryId: 'ac_in', short: null } as const;

  it('shows the money of the bank beside the invoice it pays, and says how a shortfall is taken', () => {
    const shown = shownLine(byInvoice, facts({ invoice: invoice() }));
    expect(row(shown, '銀行の行')).toMatchObject({ value: '2026-12-20 の入金 50,000円', strong: true });
    expect(row(shown, '請求')).toMatchObject({ value: '2026-001（合成商事・残り 50,000円）', strong: true });
    expect(row(shown, '差額')).toBeUndefined();
    expect(shown).toMatchObject({ text: 'ｺﾞｳｾｲｼﾖｳｼﾞ', blocked: null, press: '入金を確定して記帳する' });
    const less = facts({ line: bank({ amountYen: 49560 }), invoice: invoice() });
    expect(shownLine(byInvoice, less).blocked).toContain('合いません');
    const accepted = shownLine({ ...byInvoice, short: { as: 'accepted', note: '振込手数料差し引き', fee: true } }, less);
    expect(row(accepted, '差額')).toMatchObject({ value: '440円：不足を認めて、入金済みにする（振込手数料差し引き）', strong: true });
    expect(row(accepted, '収入の科目')?.value).toBe('協賛金（差額は支払手数料に記帳）');
    expect(accepted.blocked).toBeNull();
    expect(row(shownLine({ ...byInvoice, short: { as: 'partial' } }, less), '差額')?.value).toContain('一部の入金');
  });

  it('cannot be pressed once the line or the invoice changed, or the 科目 is not in use', () => {
    const has = { invoice: invoice() };
    for (const line of [null, bank({ version: 6 }), bank({ state: 'booked' })]) expect(shownLine(byInvoice, facts({ ...has, line })).blocked).toContain('変わったか');
    expect(shownLine(byInvoice, facts({ invoice: invoice({ version: 3 }) })).blocked).toContain('変わったか');
    expect(shownLine(byInvoice, facts({ invoice: invoice({ state: 'paid' }) })).blocked).toContain('変わったか');
    expect(shownLine({ ...byInvoice, categoryId: 'ac_off' }, facts(has)).blocked).toContain('使われていません');
  });

  it('shows whose claims a line pays back, and blocks a total that is not the line’s or one’s own', () => {
    const c = (over: Partial<ClaimView> = {}) => ({ id: 'cl_0123456789abcdef', number: '立替-2026-001', claimantId: 'u1', claimantName: '合成 花子', amountYen: 1200, purpose: '合成の用途', mine: false, version: 3, ...over }) as ClaimView;
    const b = { kind: 'line_claims', line: ref, claims: [{ id: 'cl_0123456789abcdef', expectedVersion: 3 }] } as const;
    const ask = (claim: ClaimView, amountYen = 1200) => shownLine({ ...b, claims: [...b.claims] }, facts({ line: bank({ direction: 'out', amountYen }), approved: [claim] }));
    expect(row(ask(c()), '合成 花子（立替-2026-001）')?.value).toBe('1,200円（合成の用途）');
    expect(ask(c())).toMatchObject({ blocked: null, press: '返金済みにする' });
    expect(ask(c(), 1300).blocked).toContain('合いません');
    expect(ask(c({ mine: true })).blocked).toContain('自分の立替');
    expect(ask(c({ version: 4 })).blocked).toMatch(/^1 件の申請は、/);
  });

  it('shows the item, the planned payment and the deposit the screen offers now, and blocks one it no longer offers', () => {
    const out = bank({ direction: 'out', amountYen: 3000 });
    const item = { kind: 'item', source: 'match', itemId: 'it_1', itemVersion: 1, itemKind: 'payable', counterparty: '合成音響', memo: '機材', categoryTitle: '賃借料', accrualDate: '2026-11-01', openYen: 3000 } as unknown as StatementCandidate;
    const byItem = { kind: 'line_item', line: ref, itemId: 'it_1', itemVersion: 1 } as const;
    expect(row(shownLine(byItem, facts({ line: out, candidates: [item] })), '未払')).toMatchObject({ value: '合成音響・機材（残り 3,000円）', strong: true });
    expect(shownLine(byItem, facts({ line: out })).blocked).toContain('変わったか');
    const planned = { kind: 'planned', source: 'match', txVersion: 2, accrualDate: '2026-11-01', reasons: [], tx: { id: 'tx_1', number: 'T-2026-000001', date: '2026-12-25', title: '会議費', counterparty: '合成商店', memo: '' } } as unknown as StatementCandidate;
    const byPlan = { kind: 'line_planned', line: ref, txId: 'tx_1', txVersion: 2 } as const;
    expect(row(shownLine(byPlan, facts({ line: out, candidates: [planned] })), '日付')).toMatchObject({ value: '2026-12-25 → 2026-12-20', strong: true });
    expect(shownLine({ ...byPlan, txVersion: 1 }, facts({ line: out, candidates: [planned] })).blocked).toContain('変わったか');
    const deposit = { kind: 'deposit', source: 'match', depositId: 'dp_1', orgName: '合成商事', invoiceNumber: '2026-001', categoryId: 'ac_in', reasons: [], apart: { bookedOn: '2026-12-18', description: 'ｺﾞｳｾｲ', dayDiff: 2 }, feeYen: 440 } as unknown as StatementCandidate;
    const byDeposit = { kind: 'line_deposit', line: ref, depositId: 'dp_1', categoryId: 'ac_in', fee: true } as const;
    const shown = shownLine(byDeposit, facts({ candidates: [deposit] }));
    expect(row(shown, '支払手数料')).toMatchObject({ value: '440円', strong: true });
    expect(shown.warnings[0]).toContain('2026-12-18');
    expect(shown).toMatchObject({ blocked: null, press: '記帳する' });
  });

  it('says which transactions an untying withdraws and which stay, and blocks one in a closed period', () => {
    const b = { kind: 'line_unlink', line: ref, reason: '行の選び違い' } as const;
    const tx = (over: Record<string, unknown>, closedThrough: string | null = null) => ({ tx: { number: 'T-2026-000001', kindLabel: '支出', amountYen: 3000, counterparty: '合成商店', date: '2026-12-20', source: 'statement', sourceRef: ref.lineId, voided: null, ...over }, closedThrough }) as unknown as TxDetailResponse;
    const booked = bank({ state: 'booked' });
    const shown = shownLine(b, facts({ line: booked, txs: [tx({}), tx({ number: 'T-2026-000002', source: 'claim', sourceRef: 'cl_1' })] }));
    expect(row(shown, '取り消す取引')).toMatchObject({ value: 'T-2026-000001（支出 3,000円・合成商店）', strong: true });
    expect(row(shown, '残る取引')?.value).toContain('T-2026-000002');
    expect(shown.warnings[0]).toContain('立替の返金済みは、そのまま残ります');
    expect(shown).toMatchObject({ blocked: null, press: '結び付けを解除する' });
    expect(shownLine(b, facts({ line: booked, txs: [tx({}, '2026-12-31')] })).blocked).toContain('締めた期間');
    expect(shownLine(b, facts({ txs: [] })).blocked).toContain('変わったか');
  });

  it('shows the deposit taken off an invoice, with what the books made of it', () => {
    const b = { kind: 'invoice_unreceive', invoiceId: 'iv_0123456789abcdef', expectedVersion: 2, depositId: 'dp_1', voidBooked: true, reason: '別の団体の入金' } as const;
    const paid = invoice({ state: 'paid', paidYen: 50000 });
    const deposit = { transactionId: 'dp_1', bookedOn: '2026-12-20', description: 'ｺﾞｳｾｲ', amountYen: 50000, confirmedAt: '', confirmedByName: '' };
    const txs = [{ id: 'tx_1', number: 'T-2026-000001', date: '2026-12-20', amountYen: 50000, kind: 'income' as const, closed: false, onLine: true }];
    const shown = shownUnreceive(b, paid, deposit, txs);
    expect(row(shown, '入金')).toMatchObject({ value: '50,000円（2026-12-20）', strong: true });
    expect(row(shown, '取り消す取引')?.value).toContain('T-2026-000001');
    expect(shown).toMatchObject({ warnings: [], blocked: null, press: '確定を解除する' });
    expect(shown.says).toContain('受け取ったお金は動きません');
    const kept = shownUnreceive({ ...b, voidBooked: false }, paid, deposit, txs);
    expect(row(kept, '残す取引')?.value).toContain('T-2026-000001');
    expect(kept.warnings).toHaveLength(1);
    expect(shownUnreceive(b, paid, deposit, [{ ...txs[0]!, closed: true }]).blocked).toContain('締めた期間');
    expect(shownUnreceive(b, paid, null, []).blocked).toContain('変わったか');
  });
});

describe('what is read before a press about the organization, the settings and the permissions', () => {
  const row = (s: { rows: { label: string; value: string; strong?: true }[] }, label: string) => s.rows.find((r) => r.label === label);

  it('sends each to the route of its own settings screen', () => {
    const request = (body: McpProposalBody) => proposalRequest(proposal(body));
    expect(request({ kind: 'org_assignment', userId: 'u-1', unitIds: ['a'], positionIds: [], expectedVersion: 3 })).toEqual({ method: 'PUT', url: '/api/assignments/people/u-1', body: { unitIds: ['a'], positionIds: [], expectedVersion: 3 } });
    const setting = (change: Extract<McpProposalBody, { kind: 'feature_setting' }>['change']) => request({ kind: 'feature_setting', change, expectedVersion: 2 });
    expect(setting({ item: 'minutesAudioRetentionDays', value: null })).toEqual({ method: 'PUT', url: '/api/feature-settings/minutes-retention', body: { value: null, expectedVersion: 2 } });
    expect(setting({ item: 'restrictedSenderDomains', domain: 'a.example', add: true }).url).toBe('/api/feature-settings/restricted-senders');
    expect(setting({ item: 'restrictedSenderDomains', domain: 'a.example', add: false }).url).toBe('/api/feature-settings/restricted-senders/remove');
    const permission = (change: Extract<McpProposalBody, { kind: 'permission_change' }>['change']) => request({ kind: 'permission_change', change });
    expect(permission({ part: 'mail', holder: { department: '合成部' }, mailboxId: 'contact', permission: 'review', on: true })).toEqual({ method: 'PUT', url: '/api/mail/admin/access', body: { department: '合成部', mailboxId: 'contact', review: true } });
    expect(permission({ part: 'line', holder: { userId: 'u-1' }, mailboxId: 'oa', permission: 'send', on: false })).toEqual({ method: 'PUT', url: '/api/line/admin/access', body: { userId: 'u-1', mailboxId: 'oa', send: false } });
    expect(permission({ part: 'books', holder: { userId: 'u-1' }, permission: 'accounting.view', on: true, expectedRevision: 4 }).body).toEqual({ expectedRevision: 4, userId: 'u-1', permission: 'accounting.view', on: true });
    expect(permission({ part: 'items', userId: 'u-1', permissions: ['rental.loan'], expectedRevision: 1 }).body).toEqual({ kind: 'account', userId: 'u-1', permissions: ['rental.loan'], expectedRevision: 1 });
  });

  it('shows a member’s departments and posts before and after, by name', () => {
    const now = { version: 3, units: [{ id: 'a', name: '合成課' }, { id: 'b', name: '別の課' }], positions: [{ id: 'p', name: '合成課長' }], people: [{ id: 'u-1', name: '合成 花子', unitIds: ['b'], positionIds: [] }] } as unknown as AssignmentsResponse;
    const b = { kind: 'org_assignment', userId: 'u-1', unitIds: ['a'], positionIds: [], expectedVersion: 3 } as const;
    const ask = (over: Partial<{ userId: string; expectedVersion: number }> = {}) => shownAssignment({ ...b, unitIds: ['a'], positionIds: [], ...over }, now);
    expect(row(ask(), '所属')).toMatchObject({ value: '別の課 → 合成課', strong: true });
    expect(row(ask(), '役職')).toEqual({ label: '役職', value: 'なし（変わりません）' });
    expect(ask()).toMatchObject({ blocked: null, press: '変更する' });
    expect(ask({ expectedVersion: 2 }).blocked).toContain('ほかの変更がありました');
    expect(ask({ userId: 'u-9' }).blocked).toContain('見つかりません');
  });

  it('warns about what a setting costs, deletes or hides', () => {
    const now = { version: 1, canEdit: true, line: { monthlyLimit: { value: 200, file: 200 }, groups: { allowed: false } }, minutes: { retention: { value: 30, file: 30 } }, restrictedSenders: { file: [], added: ['old.example'], own: [] } } as unknown as FeatureSettingsResponse;
    const ask = (change: Extract<McpProposalBody, { kind: 'feature_setting' }>['change'], more = {}, expectedVersion = 1) => shownSetting({ kind: 'feature_setting', change, expectedVersion }, now, more);
    const more = ask({ item: 'lineMonthlyLimit', value: 5000 });
    expect(row(more, '変更')).toMatchObject({ value: '200 通 → 5,000 通', strong: true });
    expect(more.warnings[0]).toContain('追加の料金');
    expect(ask({ item: 'lineMonthlyLimit', value: 100 })).toMatchObject({ warnings: [], blocked: null });
    expect(ask({ item: 'lineMonthlyLimit', value: null }).blocked).toContain('もう、その状態です');
    expect(ask({ item: 'minutesAudioRetentionDays', value: 7 }, { deleted: 2 }).warnings[0]).toMatch(/いま 2 件.*戻せません/);
    expect(ask({ item: 'restrictedSenderDomains', domain: 'new.example', add: true }, { sender: { domain: 'new.example', problem: null, messages: 12 } }).warnings[0]).toMatch(/12 通.*見えなくなります/);
    expect(ask({ item: 'restrictedSenderDomains', domain: 'old.example', add: false }).warnings[0]).toContain('委員全員に見える');
    expect(ask({ item: 'lineGroupSending', stopped: true }).blocked).toContain('もう、その状態です');
    expect(ask({ item: 'lineGroupSending', stopped: false }, {}, 0).blocked).toContain('ほかの変更がありました');
  });

  it('shows whose permission changes and what it lets them do, and warns when it is more', () => {
    const mail = { people: [{ id: 'u-1', displayName: '合成 花子', roleLabel: '委員' }], mailboxes: [{ id: 'contact', name: 'お問い合わせ', address: 'contact@committee.example' }], grants: [], sendGrants: [{ userId: 'u-1', mailboxId: 'contact' }], departmentGrants: [] } as unknown as MailAccessResponse;
    const ask = (change: Extract<McpProposalBody, { kind: 'permission_change' }>['change'], access: MailAccessResponse = mail) => shownPermission({ kind: 'permission_change', change }, { part: 'mail', access }, '意味');
    const one = { part: 'mail', holder: { userId: 'u-1' }, mailboxId: 'contact' } as const;
    const send = ask({ ...one, permission: 'send', on: false });
    expect(row(send, '対象')).toMatchObject({ value: '合成 花子（委員）', strong: true });
    expect(row(send, '変更')).toMatchObject({ value: 'あり → なし', strong: true });
    expect(send).toMatchObject({ text: '意味', warnings: [], blocked: null, press: '権限を外す' });
    expect(ask({ ...one, permission: 'send', on: true }).blocked).toContain('もう、その状態です');
    expect(ask({ ...one, permission: 'review', on: true })).toMatchObject({ warnings: [expect.stringContaining('できることが増える')], press: '権限を付ける' });
    // The mark that holds mail back: taking it off is what lets more through.
    expect(ask({ ...one, permission: 'approval', on: true }).warnings).toEqual([]);
    expect(ask({ ...one, permission: 'approval', on: false }, { ...mail, approvalRequired: [{ userId: 'u-1', mailboxId: 'contact' }] }).warnings).toHaveLength(1);
    const all = ask({ part: 'mail', holder: { department: '合成部' }, mailboxId: 'contact', permission: 'edit', on: true });
    expect(row(all, '対象')?.value).toBe('合成部（部局）');
    expect(all.warnings[0]).toContain('あとから入った人も');
    expect(ask({ ...one, holder: { userId: 'u-9' }, permission: 'edit', on: true }).blocked).toContain('見つかりません');
    expect(ask({ ...one, mailboxId: 'gone', permission: 'edit', on: true }).blocked).toContain('受信箱が見つかりません');

    const books = { revision: 4, people: [{ id: 'u-1', displayName: '合成 花子', roleLabel: '委員', stored: [], effective: [] }], departments: [], departmentGrants: [], history: [] } as AccountingAccessResponse;
    const book = (expectedRevision: number) => shownPermission({ kind: 'permission_change', change: { part: 'books', holder: { userId: 'u-1' }, permission: 'accounting.confirm', on: true, expectedRevision } }, { part: 'books', access: books }, '');
    expect(book(4)).toMatchObject({ blocked: null, says: '合成 花子 さんの「請求と入金の確定」を付けます' });
    expect(book(3).blocked).toContain('ほかの変更がありました');
    const items = { revision: 1, allMembersAdmin: true, people: [{ id: 'u-1', displayName: '合成 花子', roleLabel: '委員', storedPermissions: ['rental.loan'] }], history: [] } as unknown as RentalAccessResponse;
    const item = shownPermission({ kind: 'permission_change', change: { part: 'items', userId: 'u-1', permissions: ['rental.admin', 'rental.issue', 'rental.loan'], expectedRevision: 1 } }, { part: 'items', access: items }, '');
    expect(row(item, '権限')?.value).toBe('貸出・返却 → 物品管理者');
    expect(item.warnings[0]).toContain('全員設定');
  });
});
