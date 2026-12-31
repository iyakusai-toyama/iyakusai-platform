import { randomBytes, randomUUID } from 'node:crypto';
import type { LinePublicDays } from '../../shared/line.js';
import { DomainError, type User } from '../domain/types.js';
import { evaluateTarget, attachedLabel, attachedText, checkLineQuota, checkMonthlyLimit, filesOf, imagesOf, normalizeReplyBody, RETRYABLE, RETRY_KEY_SAFE_WINDOW_MS, targetFingerprint, type PreviewQuota, type SendContext } from './reply.js';
import { canReplyLine } from './access.js';
import { broadcastTargets, sendingAccount } from './broadcast.js';
import { markFilesSent } from './files.js';
import { extendMedia } from './media.js';
import { sha256 } from './normalize.js';
import { nextLineId, type LineState, type OutboxIntent } from './types.js';

// One text to one 1:1 conversation without a draft or a confirmation of its own (2026-12-31): the messages of a batch
// (connect/batches.ts), whose texts were confirmed together. The person's right, the recipient and the month's count
// are checked as in reply.ts, and the send record is the same, so the conversation shows it and it can be tried again
// with the same retry key. `operationId` names the message: a second one with it answers with the first record.

export interface DirectBatchInput {
  accountId: string;
  imageIds: string[];
  fileIds: string[];
  publicDays: LinePublicDays;
}

/**
 * Checks a whole batch before anything goes out, and answers with the texts as they are sent (the file links added).
 * `line` null: the one message of a connection's request, which is no row of a table.
 */
export function prepareDirect(state: LineState, user: User, input: DirectBatchInput, messages: { title: string; line: number | null; conversationId: string; body: string }[], quota: PreviewQuota | null, nowMs: number, ctx: SendContext): { bodies: string[]; until: string | null } {
  const a = sendingAccount(state, user, input.accountId);
  const images = imagesOf(state, user, a.id, input.imageIds, nowMs, ctx);
  const files = filesOf(state, user, a.id, input.fileIds, nowMs, ctx);
  const targets = new Set(broadcastTargets(state, a.id).map((c) => c.id));
  let until: string | null = null;
  const bodies = messages.map((m) => {
    if (!targets.has(m.conversationId)) throw new DomainError('validation', m.line === null ? 'この相手には送信できません（友だち解除など）。' : `${m.line} 行目「${m.title}」の相手には送信できません（友だち解除など）。画面を再読み込みして、選び直してください。`, { field: 'rows' });
    try {
      const out = attachedText(normalizeReplyBody(m.body, images.length + files.length > 0), images, files, input.publicDays, nowMs);
      until = out.until;
      return out.text;
    } catch (err) {
      if (m.line !== null && err instanceof DomainError && err.code === 'validation') throw new DomainError('validation', `${m.line} 行目「${m.title}」：${err.message}`, { field: 'body' });
      throw err;
    }
  });
  checkMonthlyLimit(state, a, messages.length, nowMs);
  checkLineQuota(quota, messages.length);
  return { bodies, until };
}

/** The records of this message, the newest last: another follows only one that surely did not arrive (nextTry). */
export const directIntents = (state: LineState, operationId: string): OutboxIntent[] => state.outbox.filter((o) => o.operationId === operationId || o.operationId.startsWith(`${operationId}:`));

export const retryWindowOpen = (intent: OutboxIntent, nowMs: number) => nowMs - Date.parse(intent.attempts[0]!.startedAt) < RETRY_KEY_SAFE_WINDOW_MS;

/** The answer to one of its attempts was lost: it may have arrived, whatever LINE said to a later one. */
export const mayHaveArrived = (intent: OutboxIntent) => intent.status !== 'accepted' && intent.attempts.some((a) => a.outcome === null || a.outcome === 'unknown');

/**
 * How a message that has a record already is asked for again. 'same': with its retry key, which LINE answers once; also
 * after a refusal for now, so that the conversation's own 再試行 and the batch never make two messages of one.
 * 'new': it surely did not arrive and that record cannot be tried again. 'none': it arrived, or no one can tell any more.
 */
export function nextTry(intent: OutboxIntent, nowMs: number): 'same' | 'new' | 'none' {
  if (intent.status === 'accepted') return 'none';
  if (intent.handedBack) return 'new';
  const open = retryWindowOpen(intent, nowMs);
  if (mayHaveArrived(intent)) return open && intent.status !== 'manual_review' ? 'same' : 'none';
  const last = intent.attempts.at(-1)!.outcome;
  return open && intent.status === 'failed' && last !== null && RETRYABLE.has(last) ? 'same' : 'new';
}

export const PUBLIC_ENDED = '本文に書いたファイル・画像の公開期限が過ぎています。残りを送信しないで、新しく作成してください。';
export const publicEnded = (until: string | null, nowMs: number) => until !== null && Date.parse(until) <= nowMs;

/** Writes the send record before LINE is asked (inside one store transaction). `text` is what prepareDirect answered. */
export function beginDirect(
  state: LineState,
  user: User,
  input: { operationId: string; accountId: string; conversationId: string; text: string; imageIds: string[]; fileIds: string[]; until: string | null },
  now: string,
  ctx: SendContext,
): string {
  const nowMs = Date.parse(now);
  const a = sendingAccount(state, user, input.accountId);
  const conv = state.conversations.find((c) => c.id === input.conversationId && c.accountId === a.id);
  if (!conv || conv.target.kind !== 'messaging_api' || conv.target.type !== 'user') throw new DomainError('validation', 'この相手の会話が見つかりません。');
  if (publicEnded(input.until, nowMs)) throw new DomainError('validation', PUBLIC_ENDED);
  const check = evaluateTarget(state, conv, nowMs);
  if (!check.ok) throw new DomainError('validation', check.reason);
  const images = imagesOf(state, user, a.id, input.imageIds, nowMs, ctx);
  const files = filesOf(state, user, a.id, input.fileIds, nowMs, ctx);
  checkMonthlyLimit(state, a, check.billableRecipients, nowMs);
  const earlier = directIntents(state, input.operationId).length;
  const intent: OutboxIntent = {
    id: `lo_${randomBytes(8).toString('hex')}`,
    operationId: earlier === 0 ? input.operationId : `${input.operationId}:${earlier + 1}`,
    actorId: user.id,
    accountId: a.id,
    conversationId: conv.id,
    target: { ...conv.target },
    targetFingerprint: targetFingerprint(a, conv),
    body: input.text,
    bodyHash: sha256(input.text),
    method: 'push',
    connector: a.outbound === 'push' ? 'messaging_api' : 'mock',
    retryKey: randomUUID(),
    createdAt: now,
    billableRecipients: check.billableRecipients,
    status: 'pending',
    statusReason: null,
    retryNotBefore: null,
    attempts: [{ n: 1, actorId: user.id, startedAt: now, finishedAt: null, outcome: null, requestId: null, httpStatus: null, retryAfterSeconds: null }],
    image: images[0] ?? null,
    images,
    files,
    publicUntil: input.until,
  };
  state.outbox.push(intent);
  if (input.until) {
    extendMedia(state, input.imageIds, input.until);
    markFilesSent(state, input.fileIds, input.until);
  }
  conv.history.push({ id: nextLineId(state, 'lhist'), at: now, actorId: user.id, action: 'reply_started', from: null, to: `差し込み送信${attachedLabel(images.length, files.length)}・操作 ${intent.operationId.slice(0, 8)}` });
  return intent.id;
}

/** Whether this person still may send from the account (a grant taken back while a batch goes out). */
export const maySend = (state: LineState, user: User, accountId: string) => !user.disabled && canReplyLine(state, user, accountId);
