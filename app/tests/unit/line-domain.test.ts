import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/server/config.js';
import { ConfigError } from '../../src/server/auth.js';
import { listInbox } from '../../src/server/domain/inbox.js';
import { listThreads } from '../../src/server/domain/queries.js';
import { syntheticCommitteeReader } from '../../src/server/domain/shared-mail-policy.js';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { BOT, LINE_SHOP, LINE_SUPPORT, LINE_USER, UNSENT_TEXT, mockLineId } from '../../src/server/line/fixtures.js';
import { beginBroadcast, previewBroadcast } from '../../src/server/line/broadcast.js';
import { MAX_FILE_BYTES_TOTAL, MAX_FILES, registerAttachment } from '../../src/server/line/files.js';
import { applyEventBatch, applyLegacyBatch } from '../../src/server/line/ingest.js';
import { collectLineItems, lineConversationDetail, namesFrom } from '../../src/server/line/queries.js';
import { beginSend, CONSENT_TTL_MS, discardDraft, evaluateTarget, observeProfile, previewReply, RECENT_DM_WINDOW_MS, saveDraft, USED_CONSENT_KEEP_MS } from '../../src/server/line/reply.js';
import { createLineSeedState, releaseLineBatches } from '../../src/server/line/seed.js';
import { isLineState, LineStore } from '../../src/server/line/store.js';
import type { User } from '../../src/server/domain/types.js';
import { seedState, T0 } from '../helpers.js';
import { CONV, envelope, uuid } from '../line-helpers.js';

const user = (id: string): User => SAMPLE_USERS.find((u) => u.id === id)!;
const EDITOR_C = user('u-editor-c');
const VIEWER_B = user('u-viewer-b');
const EDITOR_A = user('u-editor-a');
const ADMIN = user('u-admin');
const NOACCESS_D = user('u-noaccess-d');

const seed = () => createLineSeedState(T0, { replyGrants: true });
const names = (id: string) => id;
const texts = (s: ReturnType<typeof seed>, conv: string) =>
  s.messages.filter((m) => m.conversationId === conv).sort((a, b) => a.sentAt.localeCompare(b.sentAt)).map((m) => (m.content.kind === 'text' ? m.content.text : `[${m.content.kind}]`));

describe('LINE ingestion: dedup, conflicts, unsend and provenance', () => {
  it('keeps a stable timeline for out-of-order arrival and separates the same external user under two accounts', () => {
    const s = seed();
    expect(texts(s, CONV.l1)).toEqual(['注文した商品の配送状況を教えてください。', '[unsupported]', UNSENT_TEXT]);
    const support = s.conversations.find((c) => c.id === CONV.l1)!;
    const shop = s.conversations.find((c) => c.id === CONV.shopL1)!;
    expect(support.id).not.toBe(shop.id);
    expect(support.accountId).toBe(LINE_SUPPORT);
    expect(shop.accountId).toBe(LINE_SHOP);
    expect(texts(s, CONV.shopL1).join()).toContain('店舗限定キーワード');
    expect(texts(s, CONV.l1).join()).not.toContain('店舗限定キーワード');
  });

  it('treats a redelivery as a duplicate and a changed body under the same event ID as a conflict, without changes', () => {
    const s = seed();
    const first = envelope(900, 'message', { message: { id: '800000000001', type: 'text', text: '最初の本文（合成）' } });
    expect(applyEventBatch(s, 'b', [first], T0)).toMatchObject({ imported: 1 });
    const before = JSON.stringify({ m: s.messages, c: s.conversations });
    const r = applyEventBatch(s, 'b', [
      { ...first, isRedelivery: true, cursor: 'other' },
      { ...first, message: { id: '800000000001', type: 'text', text: '書き換えた本文（合成）' } },
      // Same message ID under a new event ID but different content: also a conflict.
      envelope(901, 'message', { message: { id: '800000000001', type: 'text', text: '別イベントの別本文（合成）' } }),
    ], T0);
    expect(r).toMatchObject({ imported: 0, duplicates: 1, conflicts: 2 });
    expect(JSON.stringify({ m: s.messages, c: s.conversations })).toBe(before);
    expect(JSON.stringify(s)).not.toContain('書き換えた本文');
  });

  it('unsend removes content from the canonical record and no redelivery or new event resurrects it', () => {
    const s = seed();
    releaseLineBatches(s, 2, T0);
    const json = JSON.stringify(s);
    expect(json).not.toContain('SAMPLE-0001');
    const msg = s.messages.find((m) => m.conversationId === CONV.l1 && m.content.kind === 'unsent')!;
    expect(msg.fingerprint).toBeNull();
    expect(s.processedEvents.filter((p) => p.messageId === msg.externalMessageId).every((p) => p.fingerprint === null)).toBe(true);
    // Later replays: the original event, and a fresh event ID carrying the same message ID.
    const again = applyEventBatch(s, 'late', [
      envelope(13, 'message', { message: { id: msg.externalMessageId, type: 'text', text: UNSENT_TEXT } }, { timestamp: '2026-09-02T01:02:00.000Z' }),
      envelope(950, 'message', { message: { id: msg.externalMessageId, type: 'text', text: UNSENT_TEXT } }),
    ], T0);
    expect(again).toMatchObject({ imported: 0, suppressed: 2 });
    expect(JSON.stringify(s)).not.toContain('SAMPLE-0001');
    // Audit and history keep only safe identifiers.
    expect(s.audit.some((a) => a.action === 'line_unsend' && a.detail.includes(msg.id))).toBe(true);
    expect(s.conversations.find((c) => c.id === CONV.l1)!.history.some((h) => h.action === 'message_unsent' && h.to === msg.id)).toBe(true);
    // Search cannot find it either.
    expect(collectLineItems(s, names, EDITOR_C, { q: 'SAMPLE-0001' })).toEqual([]);
  });

  it('applies an unsend that arrives before its message, so the message never appears', () => {
    const s = seed();
    applyEventBatch(s, 'b', [envelope(960, 'unsend', { unsend: { messageId: '800000000077' } })], T0);
    const r = applyEventBatch(s, 'b', [envelope(961, 'message', { message: { id: '800000000077', type: 'text', text: '先に取り消された本文（合成）' } })], T0);
    expect(r).toMatchObject({ imported: 0, suppressed: 1 });
    expect(JSON.stringify(s)).not.toContain('先に取り消された本文');
  });

  it('rejects envelopes carrying a reply token, unknown accounts, mismatched destinations and malformed IDs without storing them', () => {
    const s = seed();
    const r = applyEventBatch(s, 'b', [
      { ...envelope(970, 'message', { message: { id: '800000000100', type: 'text', text: 'トークン付き' } }), replyToken: 'mock-token-970' },
      envelope(971, 'message', { message: { id: '800000000101', type: 'text', text: '未知アカウント' } }, { account: 'line-oa-unknown' }),
      envelope(972, 'message', { message: { id: '800000000102', type: 'text', text: '宛先不一致' } }, { destination: BOT.shop }),
      envelope(973, 'message', { message: { id: '800000000103', type: 'text', text: '名前を ID 扱い' } }, { userId: 'customer1@customer.example' }),
      { ...envelope(974, 'message', { message: { id: '800000000104', type: 'text', text: '検証済み主張' } }), signatureVerified: true },
    ], T0);
    expect(r).toMatchObject({ imported: 0, rejected: 5 });
    const json = JSON.stringify(s);
    for (const marker of ['mock-token-970', 'トークン付き', '未知アカウント', '宛先不一致', '名前を ID 扱い', '検証済み主張']) expect(json).not.toContain(marker);
  });

  it('never lets an older follow/unfollow override a newer one', () => {
    const s = seed();
    applyEventBatch(s, 'b', [
      envelope(980, 'unfollow', {}, { timestamp: '2026-09-30T00:00:00.000Z' }),
      envelope(981, 'follow', {}, { timestamp: '2026-09-29T00:00:00.000Z' }),
    ], T0);
    expect(s.conversations.find((c) => c.id === CONV.l1)!.eligibility.relation).toBe('unfollowed');
  });

  it('imports legacy history read-only: raw payloads dropped, honest placeholders, never a Messaging API target', () => {
    const s = seed();
    const json = JSON.stringify(s);
    expect(json).not.toContain('synthetic raw payload');
    const legacy = s.conversations.find((c) => c.id === CONV.legacy)!;
    expect(legacy.target.kind).toBe('legacy_chat');
    expect(texts(s, CONV.legacy)).toEqual(['以前のやり取りのサンプルです（旧履歴・合成）。', 'こちらは自分が送った旧履歴のサンプルです。', '[unavailable]', '[unsupported]']);
    expect(evaluateTarget(s, legacy, Date.parse(T0))).toMatchObject({ ok: false });
    // Re-importing is idempotent; a changed row under the same ID is a conflict.
    const row = {
      format: 'legacy-snapshot/v1', exportId: 'x', cursor: 'r1',
      chat: { chat_id: 'legacy-chat-001', kind: 'user', name: '旧履歴の会話サンプル' },
      message: { message_id: 'legacy-msg-0001', sent_at: '2026-08-01T01:00:00.000Z', body: '改ざん（合成）', kind: 'text', is_mine: false, e2ee: false, sender_display_name: null },
    };
    expect(applyLegacyBatch(s, 'again', 'line-legacy', [row], T0)).toMatchObject({ imported: 0, conflicts: 1 });
    // Legacy rows are refused for an official account.
    expect(applyLegacyBatch(s, 'x', LINE_SUPPORT, [row], T0)).toMatchObject({ imported: 0, rejected: 1 });
  });
});

describe('LINE push eligibility (stored observations only)', () => {
  it('allows friends, recent 1:1 senders within 7 days and joined groups with a known size; denies everything else', () => {
    const s = seed();
    const now = Date.parse(T0);
    const conv = (id: string) => s.conversations.find((c) => c.id === id)!;
    expect(evaluateTarget(s, conv(CONV.l1), now)).toEqual({ ok: true, billableRecipients: 1 });
    expect(evaluateTarget(s, conv(CONV.group), now)).toEqual({ ok: true, billableRecipients: 4 });
    expect(evaluateTarget(s, conv(CONV.l2Unfollowed), now)).toMatchObject({ ok: false, reason: expect.stringContaining('友だち解除') });
    expect(evaluateTarget(s, conv(CONV.room), now)).toMatchObject({ ok: false, reason: expect.stringContaining('人数が確認できない') });

    // A user who is not a known friend: confirmed within 7 days of their last 1:1 message, unconfirmed after.
    const dm = mockLineId('U', 'c0d1');
    applyEventBatch(s, 'b', [envelope(990, 'message', { message: { id: '800000000200', type: 'text', text: '友だちではない利用者（合成）' } }, { userId: dm, timestamp: '2026-09-20T00:00:00.000Z' })], T0);
    const c = s.conversations.find((x) => x.target.kind === 'messaging_api' && x.target.id === dm)!;
    const sent = Date.parse('2026-09-20T00:00:00.000Z');
    expect(evaluateTarget(s, c, sent + RECENT_DM_WINDOW_MS)).toEqual({ ok: true, billableRecipients: 1 });
    const late = sent + RECENT_DM_WINDOW_MS + 1;
    expect(evaluateTarget(s, c, late)).toEqual({ ok: true, billableRecipients: 1, unconfirmed: true });

    // LINE returned no profile (blocked or deleted): refused, until a newer message from them.
    observeProfile(s, c.id, false, new Date(late).toISOString());
    expect(evaluateTarget(s, c, late)).toMatchObject({ ok: false, reason: expect.stringContaining('プロフィールを返さなかった') });
    observeProfile(s, c.id, true, new Date(late).toISOString());
    expect(evaluateTarget(s, c, late)).toMatchObject({ ok: true, unconfirmed: true });
    observeProfile(s, c.id, false, '2026-09-01T00:00:00.000Z');
    expect(evaluateTarget(s, c, late)).toMatchObject({ ok: true, unconfirmed: true });
    // Only 1:1 users carry the observation.
    observeProfile(s, CONV.group, false, T0);
    expect(conv(CONV.group).eligibility.profile).toBeUndefined();

    // Leaving the group revokes eligibility.
    applyEventBatch(s, 'b', [{ ...envelope(991, 'leave', {}), source: { type: 'group', groupId: (conv(CONV.group).target as { id: string }).id } }], T0);
    expect(evaluateTarget(s, conv(CONV.group), now)).toMatchObject({ ok: false });
  });
});

describe('LINE confirmations: open for a day, as many as there are replies', () => {
  const people = (s: ReturnType<typeof seed>, count: number) =>
    Array.from({ length: count }, (_, i) => {
      const id = mockLineId('U', `c1${i.toString(16).padStart(2, '0')}`);
      applyEventBatch(s, 'cap', [envelope(1200 + i, 'message', { message: { id: String(800_000_000_300 + i), type: 'text', text: `合成の問い合わせ ${i}` } }, { userId: id, timestamp: T0 })], T0);
      return s.conversations.find((c) => c.target.kind === 'messaging_api' && c.target.id === id)!.id;
    });
  const preview = (s: ReturnType<typeof seed>, u: User, conv: string, at: string, body = `合成の返信 ${conv.slice(-4)}`) => {
    const draft = saveDraft(s, u, conv, { body, expectedVersion: s.drafts.find((d) => d.conversationId === conv && d.authorId === u.id)?.version ?? null }, at);
    return previewReply(s, u, conv, { draftId: draft.id, draftVersion: draft.version }, at);
  };
  const send = (s: ReturnType<typeof seed>, u: User, conv: string, p: ReturnType<typeof preview>, n: number, at: string, changes: Record<string, unknown> = {}) =>
    beginSend(s, u, conv, { consentId: p.consentId, operationId: uuid(n), draftId: p.draftId, draftVersion: p.draftVersion, body: p.body, ...changes }, at);
  const after = (ms: number) => new Date(Date.parse(T0) + ms).toISOString();
  const HOUR = 3_600_000;

  it('does not limit how many wait; a new check replaces the one of the same draft, and used and expired ones go', () => {
    const s = seed();
    const convs = people(s, 120);
    const all = convs.map((conv) => preview(s, EDITOR_C, conv, T0));
    expect(s.consents).toHaveLength(120);

    const again = preview(s, EDITOR_C, convs[0]!, T0);
    expect(s.consents).toHaveLength(120);
    expect(() => send(s, EDITOR_C, convs[0]!, all[0]!, 900, T0)).toThrow(/有効期限が切れています/);

    // A used one answers a second press for a few minutes, then leaves with the next check.
    send(s, EDITOR_C, convs[0]!, again, 901, T0);
    expect(() => send(s, EDITOR_C, convs[0]!, again, 902, after(USED_CONSENT_KEEP_MS - 1))).toThrow(/二重送信はしません/);
    preview(s, EDITOR_C, convs[1]!, after(USED_CONSENT_KEEP_MS));
    expect(s.consents).toHaveLength(119);
    expect(s.consents.some((c) => c.consumedByIntentId !== null)).toBe(false);

    // The last one of the first round still works just before its day is over, and not after.
    send(s, EDITOR_C, convs[119]!, all[119]!, 903, after(CONSENT_TTL_MS - 1));
    expect(() => send(s, EDITOR_C, convs[118]!, all[118]!, 904, after(CONSENT_TTL_MS))).toThrow(/有効期限が切れています/);
    expect(s.outbox.filter((o) => o.id.startsWith('lo_')).map((o) => o.operationId)).toEqual([uuid(901), uuid(903)]);
    preview(s, EDITOR_C, convs[2]!, after(CONSENT_TTL_MS));
    // Left: the one just made and the later check of convs[1]. The one just used went with its day.
    expect(s.consents).toHaveLength(2);
  });

  it('hours later, sends only what was confirmed, to whom it was confirmed for, by someone who still may', () => {
    const late = after(20 * HOUR);
    const cases: [string, RegExp, (s: ReturnType<typeof seed>, conv: string) => void, Record<string, unknown>?][] = [
      ['another text in the request', /本文が変更されています/, () => undefined, { body: '確認していない本文（合成）' }],
      ['an empty text in the request', /本文が変更されています/, () => undefined, { body: '' }],
      // Saving the draft again voids the confirmation of the earlier text.
      ['the draft edited since', /有効期限が切れています/, (s, conv) => void saveDraft(s, EDITOR_C, conv, { body: '直した本文（合成）', expectedVersion: 1 }, late)],
      ['the person unfollowed since', /友だち解除/, (s, conv) => {
        const c = s.conversations.find((x) => x.id === conv)!;
        applyEventBatch(s, 'gone', [envelope(1500, 'unfollow', {}, { userId: (c.target as { id: string }).id, timestamp: after(HOUR) })], after(HOUR));
      }],
      ['the conversation pointing elsewhere', /送信先の設定が変わりました/, (s, conv) => {
        const c = s.conversations.find((x) => x.id === conv)!;
        c.target = { kind: 'messaging_api', type: 'user', id: mockLineId('U', 'dead') };
      }],
      ['the account changed', /送信先の設定が変わりました/, (s) => {
        s.accounts.find((a) => a.id === LINE_SUPPORT)!.destination = BOT.shop;
      }],
      ['the right to send taken away', /権限/, (s) => {
        s.grants.find((g) => g.userId === EDITOR_C.id && g.accountId === LINE_SUPPORT)!.reply = false;
      }],
    ];
    for (const [name, message, change, request] of cases) {
      const s = seed();
      const conv = people(s, 1)[0]!;
      const p = preview(s, EDITOR_C, conv, T0);
      change(s, conv);
      expect(() => send(s, EDITOR_C, conv, p, 910, late, request), name).toThrow(message);
      expect(s.outbox.some((o) => o.operationId === uuid(910)), name).toBe(false);
    }
    // Nothing changed: it goes.
    const s = seed();
    const conv = people(s, 1)[0]!;
    const p = preview(s, EDITOR_C, conv, T0);
    expect(send(s, EDITOR_C, conv, p, 911, late).replay).toBe(false);
  });

  it('a broadcast waits as long, and goes only while everyone it was confirmed for can still be sent to', () => {
    const late = after(20 * HOUR);
    const ctx = { imageBaseUrl: null };
    const start = (change: (s: ReturnType<typeof seed>, convs: string[]) => void, body = '合成の一斉連絡') => {
      const s = seed();
      const convs = people(s, 2);
      const p = previewBroadcast(s, EDITOR_C, LINE_SUPPORT, { recipients: convs, body: '合成の一斉連絡' }, T0, null, ctx);
      change(s, convs);
      const before = s.outbox.length;
      return { go: () => beginBroadcast(s, EDITOR_C, { consentId: p.consentId, operationId: uuid(920), body }, late, ctx), added: () => s.outbox.length - before };
    };
    const other = start(() => undefined, '確認していない本文（合成）');
    expect(other.go).toThrow(/本文が変更されています/);
    const gone = start((s, convs) => {
      const c = s.conversations.find((x) => x.id === convs[1])!;
      applyEventBatch(s, 'gone', [envelope(1501, 'unfollow', {}, { userId: (c.target as { id: string }).id, timestamp: after(HOUR) })], after(HOUR));
    });
    expect(gone.go).toThrow(/宛先の状態が変わりました/);
    expect([other.added(), gone.added()]).toEqual([0, 0]);
    const same = start(() => undefined);
    expect(same.go().intentIds).toHaveLength(2);
    expect(same.added()).toBe(2);
  });

  it('keeps as many uploads as people make; only the disk they take together is bounded, and the refusal says how full it is', () => {
    const s = seed();
    const pdf = { file: 'x.pdf', name: '資料.pdf', type: 'application/pdf', bytes: 1000 };
    for (let i = 0; i < 300; i += 1) registerAttachment(s, EDITOR_C, LINE_SUPPORT, pdf, T0);
    expect(s.attachments).toHaveLength(300);
    s.attachments![0]!.bytes = MAX_FILE_BYTES_TOTAL;
    expect(() => registerAttachment(s, EDITOR_C, LINE_SUPPORT, pdf, T0)).toThrow(/置き場がいっぱいです（いま 300 個・1\.0 GB、上限 5,000 個・1\.0 GB）.*7 日/);
    expect(s.attachments).toHaveLength(300);
    // Full by the number of files: the refusal names that limit too, not only the space (which is nearly unused).
    s.attachments = Array.from({ length: MAX_FILES }, () => ({ ...s.attachments![1]! }));
    expect(() => registerAttachment(s, EDITOR_C, LINE_SUPPORT, pdf, T0)).toThrow(/いま 5,000 個・4\.8 MB、上限 5,000 個・1\.0 GB/);
  });

  it('a discarded draft takes its confirmation with it', () => {
    const s = seed();
    const conv = people(s, 1)[0]!;
    preview(s, EDITOR_C, conv, T0);
    discardDraft(s, EDITOR_C, conv);
    expect(s.consents).toEqual([]);
  });
});

describe('LINE ACL, integrated inbox and counts', () => {
  it('filters by account grants before search, counts and paging; administrators and unauthorized users see nothing', async () => {
    const mail = await seedState();
    const s = seed();
    const items = (u: User, q?: string) => collectLineItems(s, names, u, { q }).map((i) => i.conversationId).sort();
    expect(items(EDITOR_C)).toHaveLength(7);
    expect(items(VIEWER_B)).toEqual([CONV.l1, CONV.l2Unfollowed, CONV.group, CONV.room, CONV.legacy, s.conversations.find((c) => c.accountId === 'line-legacy' && c.id !== CONV.legacy)!.id].sort());
    expect(items(VIEWER_B, '店舗限定キーワード')).toEqual([]);
    expect(items(EDITOR_C, '店舗限定キーワード')).toEqual([CONV.shopL1]);
    for (const u of [EDITOR_A, ADMIN, NOACCESS_D]) expect(items(u)).toEqual([]);
    expect(() => lineConversationDetail(s, mail, VIEWER_B, CONV.shopL1, T0, new Set())).toThrow(/閲覧権限/);
    expect(() => lineConversationDetail(s, mail, ADMIN, CONV.l1, T0, new Set())).toThrow(/閲覧権限/);

    // Integrated paging: totals and per-source counts include only permitted, matching items. The mail side needs the
    // request-scoped member proof, given here as the demo composition gives it (current members A〜D only).
    const member = (u: User) => syntheticCommitteeReader(mail, u);
    const page1 = listInbox(mail, s, member(VIEWER_B), { source: 'all', page: 1, pageSize: 5 });
    const all = listInbox(mail, s, member(VIEWER_B), { source: 'all', page: 1, pageSize: 50 });
    expect(page1.total).toBe(all.items.length);
    expect(all.counts.line).toBe(6);
    expect(all.counts.email).toBe(all.items.filter((i) => i.source === 'email').length);
    expect(page1.items).toEqual(all.items.slice(0, 5));
    expect(listInbox(mail, s, member(VIEWER_B), { source: 'line', page: 1, pageSize: 50 }).counts.email).toBe(0);
    expect(() => listInbox(mail, s, member(VIEWER_B), { source: 'all', lineAccountId: LINE_SHOP, page: 1, pageSize: 5 })).toThrow(/閲覧権限/);
    // Without the member proof (the demo administrator) the integrated list is refused as a whole.
    expect(() => listInbox(mail, s, member(ADMIN), { source: 'all', page: 1, pageSize: 50 })).toThrow(/現役委員/);

    // A mail-only user keeps exactly the previous mail list.
    const legacyList = listThreads(mail, member(EDITOR_A), { page: 1, pageSize: 50 });
    const inbox = listInbox(mail, s, member(EDITOR_A), { source: 'all', page: 1, pageSize: 50 });
    expect(inbox.items.map((i) => (i.source === 'email' ? i.threadId : null))).toEqual(legacyList.items.map((i) => i.threadId));
  });

  it('denies a disabled user every LINE path', async () => {
    const mail = await seedState();
    const s = seed();
    const disabled = { ...EDITOR_C, disabled: true };
    expect(collectLineItems(s, namesFrom(mail), disabled, {})).toEqual([]);
    expect(() => lineConversationDetail(s, mail, disabled, CONV.l1, T0, new Set())).toThrow(/閲覧権限/);
  });

  it('shows only the viewer’s own draft and never a reply-capable state without the capability', async () => {
    const mail = await seedState();
    const s = seed();
    s.drafts.push({ id: 'ld_00000000000000aa', conversationId: CONV.l1, accountId: LINE_SUPPORT, authorId: 'u-editor-c', body: '他人の下書き（合成）', version: 1, updatedAt: T0 });
    const viewer = lineConversationDetail(s, mail, VIEWER_B, CONV.l1, T0, new Set());
    expect(viewer.reply).toMatchObject({ available: false, canReply: false, draft: null });
    expect(JSON.stringify(viewer)).not.toContain('他人の下書き');
    expect(JSON.stringify(viewer)).not.toContain(LINE_USER.l1);
  });
});

describe('LINE persistence and configuration', () => {
  it('accepts only its own kind and version (mail state and future versions are invalid)', async () => {
    expect(isLineState(seed())).toBe(true);
    expect(isLineState(await seedState())).toBe(false);
    expect(isLineState({ ...seed(), schemaVersion: 2 })).toBe(false);
    expect(isLineState({ ...seed(), outbox: undefined })).toBe(false);
  });

  it('a failed write leaves memory unchanged', () => {
    const store = new LineStore(seed(), 'mem', () => {
      throw new Error('disk');
    });
    const before = JSON.stringify(store.current);
    expect(() => store.transact((s) => applyEventBatch(s, 'b', [envelope(999, 'follow', {}, { userId: mockLineId('U', 'f001') })], T0))).toThrow('disk');
    expect(JSON.stringify(store.current)).toBe(before);
  });

  it('enables LINE by default only in demo mode and requires a separate file to enable it behind the proxy', () => {
    const demo = loadConfig({ SMM_DATA_FILE: 'tmp/x/state.json' });
    expect(demo.line).toMatchObject({ mode: 'mock' });
    expect(demo.line.mode === 'mock' && demo.line.dataFile.endsWith('state.line.json')).toBe(true);
    expect(loadConfig({ SMM_LINE_MODE: 'off' }).line).toEqual({ mode: 'off' });
    for (const env of [{ SMM_LINE_MODE: 'live' }, { SMM_LINE_MODE: 'off', SMM_LINE_DATA_FILE: 'a.json' }, { SMM_DATA_FILE: 'same.json', SMM_LINE_DATA_FILE: 'same.json' }]) {
      expect(() => loadConfig(env), JSON.stringify(env)).toThrow(ConfigError);
    }
  });
});

describe('LINE list: a send from this app is the latest text (2026-12-04)', () => {
  const sendTo = (s: ReturnType<typeof seed>, conversationId: string, body: string, createdAt: string, status: 'pending' | 'accepted' | 'failed' = 'accepted') => {
    const conv = s.conversations.find((c) => c.id === conversationId)!;
    s.outbox.push({
      id: `lo_test_${s.outbox.length}`, operationId: uuid(970 + s.outbox.length), actorId: EDITOR_C.id, accountId: conv.accountId, conversationId,
      target: { ...conv.target } as never, targetFingerprint: 'x', body, bodyHash: 'x', method: 'push', connector: 'mock', retryKey: 'x',
      createdAt, billableRecipients: 1, status, statusReason: null, retryNotBefore: null, attempts: [],
    });
  };
  const row = (s: ReturnType<typeof seed>, q?: string) => collectLineItems(s, names, EDITOR_C, { q }).find((i) => i.conversationId === CONV.l1)!;

  it('shows the newest send as the snippet and moves the time to it', () => {
    const s = seed();
    const before = row(s);
    sendTo(s, CONV.l1, '配送は明日の予定です（合成）', '2099-01-01T00:00:00.000Z');
    expect(row(s)).toMatchObject({ snippet: '配送は明日の予定です（合成）', latestAt: '2099-01-01T00:00:00.000Z' });
    expect(before.snippet).not.toContain('配送は明日');
  });

  it('leaves out a failed send and a send older than the newest message', () => {
    const s = seed();
    const before = row(s);
    sendTo(s, CONV.l1, '届かなかった送信（合成）', '2099-01-01T00:00:00.000Z', 'failed');
    sendTo(s, CONV.l1, '古い送信（合成）', '2000-01-01T00:00:00.000Z');
    expect(row(s)).toMatchObject({ snippet: before.snippet, latestAt: before.latestAt });
  });

  it('when searching, shows the send only if it matches', () => {
    const s = seed();
    sendTo(s, CONV.l1, '別の話題の送信（合成）', '2099-01-01T00:00:00.000Z');
    expect(row(s, '配送状況').snippet).toContain('配送状況');
  });
});
