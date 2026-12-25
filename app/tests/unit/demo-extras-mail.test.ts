import { describe, expect, it } from 'vitest';
import { SYNTHETIC_NOTICE } from '../../src/server/connector/fixtures.js';
import { MockInboundConnector } from '../../src/server/connector/mock.js';
import { FULL_USER, FULL_USER_ID, type DemoExtrasContext } from '../../src/server/demo-extras/context.js';
import { addMailDemoExtras, buildMailExtraFeed } from '../../src/server/demo-extras/mail.js';
import { editableReceipt, permittedReceipts, readAccessLevel } from '../../src/server/domain/access.js';
import { createSeedState } from '../../src/server/domain/seed.js';
import { isApprovedSharedReceipt } from '../../src/server/domain/shared-mail-policy.js';
import { StateStore } from '../../src/server/domain/store.js';
import { applyBatches, fetchAll, type SyncMode } from '../../src/server/domain/sync.js';
import { DomainError, type AppState, type Receipt } from '../../src/server/domain/types.js';
import { buildApp, SESSION_COOKIE } from '../../src/server/http/app.js';
import { memberOf, T0, TEST_HOST, TEST_PORT } from '../helpers.js';

// デモの追加層（メール）: 合成の共有受信箱に足すメールと対応状況。主担当の配線（u-full の利用者・現役委員の印・
// 3 箱の編集の付与）は、ここでは試験の中で先に入れてから呼ぶ。

const NOW = '2026-12-16T03:00:00.000Z';
const DAY_MS = 24 * 3_600_000;
const EXTRA_RECEIPTS = { 'mbx-support': 8, 'mbx-sales': 8, 'mbx-billing': 7 };
const RESERVED = /^[^\s@<>]+@([a-z0-9-]+\.)*[a-z0-9-]+\.(example|invalid)$/;

/** 主担当が入れるものを、試験の中で入れる（u-full を利用者の最後に、現役委員の印、3 箱の編集）。 */
function withFullUser(state: AppState): AppState {
  state.users.push(structuredClone(FULL_USER));
  state.committeeSharedMailReadPolicy!.syntheticCurrentMemberIds!.push(FULL_USER_ID);
  for (const m of state.mailboxes) state.grants.push({ userId: FULL_USER_ID, mailboxId: m.id, level: 'edit' });
  return state;
}

const prepared = async () => withFullUser(await createSeedState(T0));
const ctxOf = (state: AppState, now = NOW): DemoExtrasContext => ({ now, users: state.users });
const isExtra = (r: Receipt) => r.delivery.providerMessageId.startsWith('demo-extra-');

async function withExtras(): Promise<AppState> {
  const state = await prepared();
  await addMailDemoExtras(state, ctxOf(state));
  return state;
}

function messageOf(state: AppState, r: Receipt) {
  const m = state.messages.find((x) => x.id === r.messageId);
  if (!m) throw new Error('missing message');
  return m;
}

describe('demo extras: synthetic shared mail', () => {
  it('adds 23 receipts (22 messages) to the three shared mailboxes through the mock import, with threads, attachments and handling', async () => {
    const state = await prepared();
    const before = { receipts: state.receipts.length, messages: state.messages.length };
    await addMailDemoExtras(state, ctxOf(state));

    expect(state.receipts.length - before.receipts).toBe(23);
    expect(state.messages.length - before.messages).toBe(22);
    const extras = state.receipts.filter(isExtra);
    expect(extras).toHaveLength(23);
    for (const [mailboxId, n] of Object.entries(EXTRA_RECEIPTS)) expect(extras.filter((r) => r.mailboxId === mailboxId), mailboxId).toHaveLength(n);
    // Readable through the existing delivery evidence: the mock connector and the mailbox's own address.
    for (const r of extras) {
      expect(r.delivery.connectorId).toBe('mock-inbound');
      expect(isApprovedSharedReceipt(state, r)).toBe(true);
    }
    // Threads joined by replies, and one message delivered to two mailboxes.
    const threadSizes = new Map<string, number>();
    for (const r of extras) threadSizes.set(r.threadId, (threadSizes.get(r.threadId) ?? 0) + 1);
    expect([...threadSizes.values()].filter((n) => n >= 2).length).toBeGreaterThanOrEqual(5);
    expect(Math.max(...threadSizes.values())).toBe(3);
    expect(new Set(extras.map((r) => r.messageId)).size).toBe(22);
    expect(extras.filter((r) => messageOf(state, r).attachments.length > 0).length).toBe(6);
    // Handling on 11 receipts, four of them assigned to u-full; the newest mail stays unhandled.
    const handled = extras.filter((r) => r.triage.status !== 'unhandled' || r.triage.labels.length > 0 || r.triage.assigneeId);
    expect(handled).toHaveLength(11);
    expect(extras.filter((r) => r.triage.assigneeId === FULL_USER_ID)).toHaveLength(4);
    expect(new Set(handled.map((r) => r.triage.status))).toEqual(new Set(['done', 'in_progress', 'on_hold', 'unhandled']));
    const newest = [...extras].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt)).slice(0, 3);
    for (const r of newest) expect(r.triage).toMatchObject({ status: 'unhandled', assigneeId: null, labels: [] });
    // Assignees hold a grant on the mailbox; the u-full history shows the persona's name.
    for (const r of handled.filter((x) => x.triage.assigneeId)) {
      expect(state.grants.some((g) => g.userId === r.triage.assigneeId && g.mailboxId === r.mailboxId)).toBe(true);
    }
    const fullAssigned = extras.find((r) => r.triage.assigneeId === FULL_USER_ID)!;
    expect(fullAssigned.history.find((h) => h.action === 'assignee')?.to).toBe(FULL_USER.displayName);
    expect(state.audit.at(-1)).toMatchObject({ action: 'sync', actorId: 'system', at: NOW, detail: 'デモの追加データを取り込み: 23 件' });
  });

  it('dates everything within the three weeks before now, handling after receipt and not after now', async () => {
    const state = await withExtras();
    const now = Date.parse(NOW);
    for (const r of state.receipts.filter(isExtra)) {
      const received = Date.parse(r.receivedAt);
      expect(received).toBeLessThanOrEqual(now);
      expect(received).toBeGreaterThanOrEqual(now - 21 * DAY_MS);
      expect(Date.parse(messageOf(state, r).sentAt)).toBeLessThanOrEqual(received);
      for (const at of [...r.history.map((h) => h.at), ...r.notes.map((n) => n.createdAt)]) {
        expect(Date.parse(at)).toBeGreaterThanOrEqual(received);
        expect(Date.parse(at)).toBeLessThanOrEqual(now);
      }
    }
    // Relative to now: another day moves every date with it.
    const later = buildMailExtraFeed('2027-01-10T00:00:00.000Z');
    const first = buildMailExtraFeed(NOW);
    expect(Date.parse(later[0]!.raw.receivedAt) - Date.parse(first[0]!.raw.receivedAt)).toBe(Date.parse('2027-01-10T00:00:00.000Z') - now);
  });

  it('uses reserved domains only, no links or IP addresses, and the synthetic notice at the end of every body', async () => {
    const state = await withExtras();
    for (const r of state.receipts.filter(isExtra)) {
      const m = messageOf(state, r);
      for (const a of [m.from, ...m.to, ...m.cc]) expect(a.address).toMatch(RESERVED);
      expect(m.text?.endsWith(SYNTHETIC_NOTICE)).toBe(true);
      expect(m.html).toBeNull();
      const all = [m.subject, m.text ?? '', ...m.attachments.map((x) => `${x.filename}\n${x.content}`)].join('\n');
      expect(all).not.toMatch(/https?:\/\/|www\.|\b\d{1,3}(?:\.\d{1,3}){3}\b|[A-Za-z]:\\|\/Users\/|\/home\//);
      for (const address of all.match(/[^\s@<>,]+@[^\s@<>,]+/g) ?? []) expect(address).toMatch(RESERVED);
      for (const x of m.attachments) {
        expect(['text/plain', 'text/csv', 'application/pdf']).toContain(x.contentType);
        // A PDF stays plain ASCII, so the checks above read all of it.
        if (x.contentType === 'application/pdf') expect(x.content).toMatch(/^%PDF-1\.\d[\t\n\r\x20-\x7e]*$/);
      }
    }
  });

  it('is idempotent: a second call, even at another time, changes nothing', async () => {
    const state = await withExtras();
    const snapshot = JSON.stringify(state);
    await addMailDemoExtras(state, ctxOf(state));
    expect(JSON.stringify(state)).toBe(snapshot);
    await addMailDemoExtras(state, ctxOf(state, '2026-12-20T00:00:00.000Z'));
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  it('leaves the mock connector cursors and released batch untouched', async () => {
    const state = await prepared();
    const connector = structuredClone(state.mockConnector);
    await addMailDemoExtras(state, ctxOf(state));
    expect(state.mockConnector).toEqual(connector);
  });

  it('adds nothing where the shared-mail acquisition list is absent (an empty inbox)', async () => {
    const state = await prepared();
    delete state.committeeSharedMailReadPolicy;
    const snapshot = JSON.stringify(state);
    await addMailDemoExtras(state, ctxOf(state));
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  it('lets u-full read and edit all three mailboxes, with mail assigned to them; u-admin still cannot read mail', async () => {
    const state = await withExtras();
    for (const m of state.mailboxes) expect(readAccessLevel(state, memberOf(state, FULL_USER_ID), m.id), m.id).toBe('edit');
    expect(permittedReceipts(state, memberOf(state, FULL_USER_ID))).toHaveLength(state.receipts.length);
    for (const r of state.receipts.filter(isExtra)) expect(editableReceipt(state, memberOf(state, FULL_USER_ID), r.id).id).toBe(r.id);
    expect(permittedReceipts(state, memberOf(state, FULL_USER_ID)).filter((r) => r.triage.assigneeId === FULL_USER_ID).length).toBeGreaterThanOrEqual(3);
    // The other members read the added mail too (every member reads every shared mailbox).
    expect(permittedReceipts(state, memberOf(state, 'u-noaccess-d'))).toHaveLength(state.receipts.length);

    let refused: unknown = null;
    try {
      permittedReceipts(state, memberOf(state, 'u-admin'));
    } catch (err) {
      refused = err;
    }
    expect(refused).toBeInstanceOf(DomainError);
    expect((refused as DomainError).code).toBe('forbidden');
  });

  it('keeps the mock sync as without the extras: release, incremental and full resync neither duplicate nor drop them', async () => {
    const run = async (state: AppState) => {
      const connector = new MockInboundConnector({ releasedBatch: () => state.mockConnector.releasedBatch, failingSourceKey: () => null });
      const sync = async (mode: SyncMode) => applyBatches(state, connector.id, await fetchAll(state, connector, mode), 'u-admin', NOW);
      const reports = [await sync('incremental')];
      state.mockConnector.releasedBatch = 2;
      reports.push(await sync('incremental'), await sync('incremental'), await sync('full'));
      return reports;
    };
    const base = await prepared();
    const ext = await withExtras();
    const extras = structuredClone(ext.receipts.filter(isExtra));
    const baseReports = await run(base);
    expect(baseReports[1]!.imported).toBeGreaterThan(0);
    expect(await run(ext)).toEqual(baseReports);
    expect(ext.receipts.length).toBe(base.receipts.length + 23);
    expect(ext.receipts.filter(isExtra)).toEqual(extras);
  });

  it('through the app: u-admin is refused mail, u-full lists it all, and the admin sync and release behave as without the extras', async () => {
    const open = async (state: AppState) => {
      const store = new StateStore(state, null);
      let tick = 0;
      const app = await buildApp({ store, listenPort: TEST_PORT, clock: () => new Date(Date.parse(NOW) + ++tick * 1000).toISOString() });
      const call = async (userId: string, method: 'GET' | 'POST', url: string, body?: object) => {
        const res = await app.inject({ method, url, headers: { host: TEST_HOST, cookie: `${SESSION_COOKIE}=${userId}` }, ...(body !== undefined ? { payload: body } : {}) });
        return { status: res.statusCode, json: res.json() as Record<string, unknown> };
      };
      return { app, store, call };
    };
    const base = await open(await prepared());
    const ext = await open(await withExtras());
    try {
      expect((await ext.call('u-admin', 'GET', '/api/threads')).status).toBe(403);
      const full = await ext.call(FULL_USER_ID, 'GET', '/api/threads');
      expect(full.status).toBe(200);
      expect(full.json.total).toBe((await ext.call('u-noaccess-d', 'GET', '/api/threads')).json.total);
      expect(full.json.total as number).toBeGreaterThan((await base.call(FULL_USER_ID, 'GET', '/api/threads')).json.total as number);

      const steps = async (t: typeof base) => [
        (await t.call('u-admin', 'POST', '/api/admin/sync', { mode: 'incremental' })).json,
        (await t.call('u-admin', 'POST', '/api/admin/mock/release')).json,
        (await t.call('u-admin', 'POST', '/api/admin/sync', {})).json,
        (await t.call('u-admin', 'POST', '/api/admin/sync', { mode: 'full' })).json,
      ];
      expect(await steps(ext)).toEqual(await steps(base));
      expect(ext.store.current.receipts.length).toBe(base.store.current.receipts.length + 23);
      expect(ext.store.current.receipts.filter(isExtra)).toHaveLength(23);
    } finally {
      await base.app.close();
      await ext.app.close();
    }
  });
});
