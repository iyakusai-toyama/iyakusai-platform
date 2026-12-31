import { matchLinePeople, type LineBatchRequest } from '../../shared/connect.js';
import type { GasAccount } from '../../shared/gasConnect.js';
import type { OutboxView } from '../../shared/line.js';
import { DomainError, type User } from '../domain/types.js';
import { broadcastOptions, sendingAccount } from '../line/broadcast.js';
import { beginDirect, directIntents, mayHaveArrived, maySend, nextTry, prepareDirect, PUBLIC_ENDED, publicEnded, retryWindowOpen } from '../line/direct.js';
import { shownTitle } from '../line/names.js';
import { beginRetry, isQuotaError, type PreviewQuota, type SendContext } from '../line/reply.js';
import type { LineStore } from '../line/store.js';
import type { OutboxIntent } from '../line/types.js';
import type { BatchBox, KnownOutcome, LineJob, LinePort, PreparedMessage, SendOutcome } from './port.js';

// The official LINE as a batch uses it (2026-12-31): one push for each person, with the same rights, month's count and
// send record as the replies on the screen (line/reply.ts, line/direct.ts). LINE tells a second request with the same
// retry key from a first for 24 hours, so a message whose answer was lost is asked again and never arrives twice.

const GAP_MS = 200;
const UNSURE: KnownOutcome = { kind: 'unknown', reason: '送信できたか確認できませんでした。LINE の管理画面か、相手に確認してください。' };

export interface LinePortDeps {
  store: LineStore;
  clock: () => string;
  inFlight: ReadonlySet<string>;
  /** Asks LINE for an attempt that is already written down, and records its answer (http/line-routes.ts). */
  attempt: (user: User, intentId: string, attemptNo: number) => Promise<{ saved: true; outbox: OutboxView } | { saved: false; intentId: string }>;
  /** LINE's own count of the month; null: not read. */
  quota: (accountId: string) => Promise<PreviewQuota | null>;
  sendContext: () => SendContext;
  gapMs?: number;
}

/** What the last attempt of a send record means for the batch. */
function outcomeOf(intent: OutboxIntent, nowMs: number): SendOutcome {
  const last = intent.attempts.at(-1)!;
  // Once an answer was lost, a later refusal says nothing about that first request.
  const inDoubt = mayHaveArrived(intent);
  if (inDoubt && (intent.status === 'manual_review' || !retryWindowOpen(intent, nowMs))) return UNSURE;
  switch (intent.status) {
    case 'accepted':
      return { kind: 'sent', ref: intent.conversationId };
    case 'manual_review':
      return { kind: 'failed', reason: intent.statusReason ?? 'この相手には送信できませんでした。' };
    case 'pending':
    case 'unknown':
      return { kind: 'later', reason: 'LINE の応答を確認できませんでした。', inDoubt };
    case 'failed':
      switch (last.outcome) {
        case 'permission_denied':
          return { kind: 'blocked', reason: 'LINE が、このアカウントからの送信を受け付けませんでした（権限）。システム課に連絡してください。' };
        case 'not_configured':
          return { kind: 'blocked', reason: 'LINE の送信用の鍵が使えません。システム課に連絡してください。' };
        case 'ineligible':
          return inDoubt ? UNSURE : { kind: 'failed', reason: 'この相手には送信できません（友だち解除など）。' };
        case 'invalid':
          return inDoubt ? UNSURE : { kind: 'failed', reason: 'LINE が、この内容を受け付けませんでした。' };
        case 'rate_limited':
          return { kind: 'later', reason: 'LINE の送信回数か、今月の通数の上限に達しました。', inDoubt };
        default:
          return { kind: 'later', reason: 'LINE に接続できませんでした。', inDoubt };
      }
  }
}

export class OfficialLinePort implements LinePort {
  readonly gapMs: number;

  constructor(private readonly deps: LinePortDeps) {
    this.gapMs = deps.gapMs ?? GAP_MS;
  }

  private get state() {
    return this.deps.store.current;
  }

  private nowMs(): number {
    return Date.parse(this.deps.clock());
  }

  box(id: string): BatchBox | null {
    const account = this.state.accounts.find((a) => a.id === id);
    return account ? { id: account.id, name: account.name, address: null } : null;
  }

  recipientLabel(recipient: string[]): string {
    const conv = this.state.conversations.find((c) => c.id === recipient[0]);
    return conv ? shownTitle(this.state, conv) : '（見つからない会話）';
  }

  integrationAccounts(user: User): GasAccount[] {
    return this.state.accounts.filter((a) => a.kind === 'official_account' && (a.outbound === 'push' || a.outbound === 'push_mock') && maySend(this.state, user, a.id))
      .map((a) => ({ kind: 'line', id: a.id, name: a.name, automatic: true }));
  }

  integrationRecipient(user: User, accountId: string, name: string): string {
    const { recipients } = broadcastOptions(this.state, user, accountId, this.nowMs(), this.deps.sendContext());
    const { exact } = matchLinePeople(name, recipients);
    if (exact.length !== 1) throw new DomainError('validation', exact.length > 1 ? '同じ名前・ラベルの会話が複数あるため、相手が 1 人に決まりません。' : 'この名前・ラベルの、送信できる会話がありません。', { field: 'name' });
    return exact[0]!;
  }

  async prepare(user: User, request: Omit<LineBatchRequest, 'clientToken' | 'rows' | 'source' | 'columns' | 'skipped'>, messages: (Omit<PreparedMessage, 'line'> & { line: number | null; conversationId: string })[]): Promise<{ bodies: string[]; until: string | null }> {
    // Permission first (nothing is asked of LINE for someone who may not send), then LINE's count.
    const account = sendingAccount(this.state, user, request.accountId);
    const quota = await this.deps.quota(account.id);
    return prepareDirect(this.state, user, request, messages, quota, this.nowMs(), this.deps.sendContext());
  }

  async usage(user: User, accountId: string): Promise<{ used: number | null; limit: number | null }> {
    const account = sendingAccount(this.state, user, accountId);
    const quota = await this.deps.quota(account.id);
    return { used: quota?.used ?? null, limit: quota?.limit ?? null };
  }

  private latest(token: string): OutboxIntent | null {
    return directIntents(this.state, token).at(-1) ?? null;
  }

  known(token: string): KnownOutcome | null {
    const intent = this.latest(token);
    if (intent?.status === 'accepted') return { kind: 'sent', ref: intent.conversationId };
    return intent && mayHaveArrived(intent) ? UNSURE : null;
  }

  handBack(token: string): void {
    if (!this.latest(token)) return;
    this.deps.store.transact((s) => {
      directIntents(s, token).at(-1)!.handedBack = true;
    });
  }

  async send(job: LineJob): Promise<SendOutcome> {
    const { store, clock } = this.deps;
    if (!maySend(this.state, job.author, job.accountId)) return { kind: 'blocked', reason: '書いた人に、この公式LINE から送信する権限がなくなったため、送信を止めました。' };
    try {
      const before = this.latest(job.token);
      if (before && this.deps.inFlight.has(before.id)) return { kind: 'later', reason: 'LINE の応答を待っています。', inDoubt: true };
      const inDoubt = before !== null && mayHaveArrived(before);
      const next = before ? nextTry(before, this.nowMs()) : 'new';
      if (before && next === 'none') return outcomeOf(before, this.nowMs());
      if (before?.retryNotBefore && Date.parse(before.retryNotBefore) > this.nowMs()) return { kind: 'later', reason: 'LINE の送信回数の制限中です。', inDoubt };
      let started: { intentId: string; attemptNo: number };
      if (before && next === 'same') {
        if (publicEnded(job.until, this.nowMs())) return inDoubt ? UNSURE : { kind: 'failed', reason: PUBLIC_ENDED };
        const { id, attempts } = before;
        const again = store.transact((s) => beginRetry(s, job.author, id, attempts.length, clock(), false, inDoubt));
        if (again.kind === 'blocked') return outcomeOf(this.latest(job.token)!, this.nowMs());
        started = again;
      } else {
        const intentId = store.transact((s) => beginDirect(s, job.author, { operationId: job.token, accountId: job.accountId, conversationId: job.conversationId, text: job.body, imageIds: job.imageIds, fileIds: job.fileIds, until: job.until }, clock(), this.deps.sendContext()));
        started = { intentId, attemptNo: 1 };
      }
      const done = await this.deps.attempt(job.author, started.intentId, started.attemptNo);
      const known = this.latest(job.token);
      if (!done.saved || !known) return { kind: 'later', reason: '送信の結果を保存できませんでした。', inDoubt: true };
      // LINE says the same for "too fast" and for "the month's messages are used up"; the second is not over in ten minutes.
      if (known.attempts.at(-1)!.outcome === 'rate_limited') {
        const quota = await this.deps.quota(job.accountId);
        if (quota && quota.limit !== null && quota.used >= quota.limit) return { kind: 'blocked', reason: `LINE の今月の通数の上限（${quota.limit} 通）に達しました。残りは、来月か、プランを変えてから続きを送信してください。` };
      }
      return outcomeOf(known, this.nowMs());
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      if (isQuotaError(err) || err.code === 'forbidden') return { kind: 'blocked', reason: err.message };
      const sure = this.known(job.token) === null;
      if (err.code === 'conflict') return { kind: 'later', reason: err.message, inDoubt: !sure };
      return sure ? { kind: 'failed', reason: err.message } : UNSURE;
    }
  }
}
