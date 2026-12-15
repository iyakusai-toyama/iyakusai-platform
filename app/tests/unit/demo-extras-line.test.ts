import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SAMPLE_USERS } from '../../src/server/connector/fixtures.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { addLineDemoExtras, buildLineExtraEvents } from '../../src/server/demo-extras/line.js';
import type { User } from '../../src/server/domain/types.js';
import { canEditLine, canReadLine, canReplyLine, permittedConversations, readableConversation } from '../../src/server/line/access.js';
import { LINE_LEGACY, LINE_SHOP, LINE_SUPPORT } from '../../src/server/line/fixtures.js';
import { applyEventBatch } from '../../src/server/line/ingest.js';
import { collectLineItems, lineConversationDetail, namesFrom } from '../../src/server/line/queries.js';
import { beginSend, previewReply, saveDraft } from '../../src/server/line/reply.js';
import { createLineSeedState, releaseLineBatches } from '../../src/server/line/seed.js';
import type { LineState } from '../../src/server/line/types.js';
import { T0 } from '../helpers.js';

// デモの追加層（公式LINE・模擬）: u-full の付与と、足す会話・返信済みの記録。

const NOW = '2026-12-16T03:00:00.000Z';
const DAY_MS = 24 * 3_600_000;
const USERS: User[] = [...structuredClone(SAMPLE_USERS), structuredClone(FULL_USER)];
const ADMIN = USERS.find((u) => u.id === 'u-admin')!;
const ACCOUNTS = [LINE_SUPPORT, LINE_SHOP, LINE_LEGACY];
const ctx = (now = NOW): DemoExtrasContext => ({ now, users: USERS });
const seed = () => createLineSeedState(T0, { replyGrants: true });

function withExtras(): { state: LineState; added: string[] } {
  const state = seed();
  const before = new Set(state.conversations.map((c) => c.id));
  addLineDemoExtras(state, ctx());
  return { state, added: state.conversations.filter((c) => !before.has(c.id)).map((c) => c.id) };
}

describe('demo extras: mock LINE official accounts', () => {
  it('adds nine conversations through the normal import, with no rejected or conflicting event', () => {
    const report = applyEventBatch(seed(), 'check', buildLineExtraEvents(NOW), NOW);
    expect(report).toEqual({ imported: 13, duplicates: 0, conflicts: 0, suppressed: 0, rejected: 0, unsent: 0, stateEvents: 9 });

    const base = seed();
    const { state, added } = withExtras();
    expect(added).toHaveLength(9);
    const accountOf = (id: string) => state.conversations.find((c) => c.id === id)!.accountId;
    expect(added.filter((id) => accountOf(id) === LINE_SUPPORT)).toHaveLength(6);
    expect(added.filter((id) => accountOf(id) === LINE_SHOP)).toHaveLength(3);
    expect(state.messages.length - base.messages.length).toBe(13);
    expect(state.audit.some((a) => a.action === 'line_import' && a.detail.includes('demo-extras-line') && a.detail.includes('拒否 0') && a.detail.includes('競合 0'))).toBe(true);
  });

  it('records three accepted mock replies from u-full and spreads statuses and assignees', () => {
    const { state, added } = withExtras();
    expect(state.outbox).toHaveLength(3);
    for (const o of state.outbox) {
      expect(o).toMatchObject({ status: 'accepted', connector: 'mock', actorId: FULL_USER_ID, billableRecipients: 1 });
      expect(o.attempts).toHaveLength(1);
      expect(o.attempts[0]).toMatchObject({ outcome: 'accepted', httpStatus: 200 });
      const conv = state.conversations.find((c) => c.id === o.conversationId)!;
      expect(conv.history.map((h) => h.action)).toEqual(expect.arrayContaining(['reply_started', 'reply_result']));
    }
    // Nothing is left half-way: no drafts, and every consent was used by its send.
    expect(state.drafts).toHaveLength(0);
    expect(state.consents.every((c) => c.consumedByIntentId !== null)).toBe(true);

    const convs = added.map((id) => state.conversations.find((c) => c.id === id)!);
    const statuses = convs.map((c) => c.triage.status);
    expect(statuses.filter((s) => s === 'done')).toHaveLength(2);
    expect(statuses.filter((s) => s === 'in_progress')).toHaveLength(4);
    expect(statuses.filter((s) => s === 'on_hold')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'unhandled')).toHaveLength(2);
    expect(convs.filter((c) => c.triage.assigneeId === FULL_USER_ID)).toHaveLength(5);
    // Assignees can read the account (the rule of the assignee picker).
    for (const c of convs.filter((x) => x.triage.assigneeId)) expect(canReadLine(state, USERS.find((u) => u.id === c.triage.assigneeId)!, c.accountId)).toBe(true);
    // A group with a known member count, and a friend who wrote again after the reply.
    expect(convs.some((c) => c.target.kind === 'messaging_api' && c.target.type === 'group' && c.eligibility.memberCount === 6)).toBe(true);
  });

  it('dates everything within the three weeks before now', () => {
    const { state, added } = withExtras();
    const now = Date.parse(NOW);
    const inRange = (at: string) => Date.parse(at) <= now && Date.parse(at) >= now - 21 * DAY_MS;
    for (const m of state.messages.filter((x) => added.includes(x.conversationId))) expect(inRange(m.sentAt), m.sentAt).toBe(true);
    for (const c of state.conversations.filter((x) => added.includes(x.id))) {
      for (const h of c.history) expect(inRange(h.at), h.at).toBe(true);
      for (const n of c.notes) expect(inRange(n.createdAt)).toBe(true);
    }
    for (const o of state.outbox) expect(inRange(o.createdAt)).toBe(true);
  });

  it('gives u-full edit and reply on all three accounts, and u-full can reply to an open conversation', () => {
    const { state, added } = withExtras();
    for (const accountId of ACCOUNTS) {
      expect(canReadLine(state, FULL_USER, accountId), accountId).toBe(true);
      expect(canEditLine(state, FULL_USER, accountId), accountId).toBe(true);
      expect(canReplyLine(state, FULL_USER, accountId), accountId).toBe(true);
    }
    expect(state.grants.filter((g) => g.userId === FULL_USER_ID)).toHaveLength(3);
    expect(permittedConversations(state, FULL_USER)).toHaveLength(state.conversations.length);
    expect(collectLineItems(state, namesFrom({ users: USERS }), FULL_USER, { assignee: 'me' }).length).toBeGreaterThanOrEqual(3);

    const replied = state.outbox[0]!.conversationId;
    const detail = lineConversationDetail(state, { users: USERS }, FULL_USER, replied, NOW, new Set());
    expect(detail.outbox.map((o) => o.status)).toEqual(['accepted']);

    const open = state.conversations.find((c) => added.includes(c.id) && c.triage.status === 'unhandled' && c.accountId === LINE_SUPPORT)!;
    const draft = saveDraft(state, FULL_USER, open.id, { body: '整理券は不要です（合成の返信）。', expectedVersion: null }, NOW);
    const preview = previewReply(state, FULL_USER, open.id, { draftId: draft.id, draftVersion: draft.version }, NOW);
    const sent = beginSend(state, FULL_USER, open.id, { consentId: preview.consentId, operationId: randomUUID(), draftId: draft.id, draftVersion: draft.version, body: preview.body }, NOW);
    expect(state.outbox.find((o) => o.id === sent.intentId)?.status).toBe('pending');
  });

  it('leaves u-admin without LINE access', () => {
    const { state, added } = withExtras();
    for (const accountId of ACCOUNTS) expect(canReadLine(state, ADMIN, accountId)).toBe(false);
    expect(permittedConversations(state, ADMIN)).toHaveLength(0);
    expect(() => permittedConversations(state, ADMIN, LINE_SUPPORT)).toThrow();
    expect(() => readableConversation(state, ADMIN, added[0]!)).toThrow();
    expect(collectLineItems(state, namesFrom({ users: USERS }), ADMIN, {})).toHaveLength(0);
  });

  it('is idempotent: a second call, even at another time, changes nothing', () => {
    const { state } = withExtras();
    const snapshot = JSON.stringify(state);
    addLineDemoExtras(state, ctx());
    expect(JSON.stringify(state)).toBe(snapshot);
    addLineDemoExtras(state, ctx('2026-12-20T00:00:00.000Z'));
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  it('keeps the mock feed: cursors untouched and releasing batch 2 reports as without the extras', () => {
    const base = seed();
    const cursors = structuredClone(base.feed);
    const { state } = withExtras();
    expect(state.feed).toEqual(cursors);
    const baseReport = releaseLineBatches(base, 2, NOW);
    expect(baseReport.imported).toBeGreaterThan(0);
    expect(releaseLineBatches(state, 2, NOW)).toEqual(baseReport);
  });

  it('does nothing when the mock official accounts are not all there', () => {
    const state = seed();
    state.accounts = state.accounts.filter((a) => a.id !== LINE_SHOP);
    const snapshot = JSON.stringify(state);
    addLineDemoExtras(state, ctx());
    expect(JSON.stringify(state)).toBe(snapshot);
  });
});
