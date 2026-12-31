import { randomBytes } from 'node:crypto';
import {
  MAIL_ATTACHMENTS_MAX,
  MAIL_BODY_MAX,
  MAIL_SUBJECT_MAX,
  parseRecipient,
  APPROVAL_NEEDED,
  MANY_SENDS_AN_HOUR,
  SEND_DUPLICATE,
  SEND_UNKNOWN,
  splitRecipients,
  toMissing,
  tooManyRecipients,
  toOrSender,
  type MailPrivateSend,
  type MailSendOptions,
  type MailSendRequest,
  type MailSendResponse,
} from '../../shared/mailbox.js';
import { isDueDate, jstDay } from '../../shared/mailDue.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { CommitteeAddresses } from './addresses.js';
import { buildRawMail, ComposeError, isMessageId, newMessageId, type OutgoingAddress, type OutgoingAttachment } from './compose.js';
import type { MailboxConfig, MailboxDefinition, MailSendConfig } from './config.js';
import { loadDue, startReplyWait } from './due.js';
import { parseRawMail } from './parse.js';
import { isPrivateSend, privateMemo, type PrivateSendFacts } from './private-send.js';
import type { MailboxService } from './service.js';
import { SmtpError, type MailTransport } from './smtp.js';
import { messageIdFor, type MailboxStore } from './store.js';

// Sending from the committee mailbox: new mail, replies and attachments,
// From a committee address the person holds a send grant for, through the committee's Gmail account.
// Every message also goes as BCC to the archive address (draftBccAddress), so it reaches the mail record
// as mail sent from personal accounts with that BCC does. A sent message is stored at once (status 完了)
// in its thread; the account's own copy, collected later, has the same Message-ID and only links to it.
// 個人情報送信モード (2026-12-31, private-send.ts) is the one exception: it goes through a mail server that keeps no copy
// in the account, without the BCC, and is not stored; only the record that it was sent is.
// Server logs never get addresses, subjects or text: the audit row has the send's ID, mailbox and count.

const TOKEN = /^[A-Za-z0-9_-]{16,64}$/;
/** The mails of a batch (connect/batches.ts, 2026-12-31): each is known by a token of this form. */
export const BATCH_TOKEN_PREFIX = 'connect-';
const MAX_REFERENCES = 20;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const BODY_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

const validation = (message: string, field: string) => new DomainError('validation', message, { field });

/** Steps before the mail itself is named: a refusal there is about the connection or the account, never about this mail. */
const ACCOUNT_STEPS: readonly SmtpError['step'][] = ['connect', 'greeting', 'starttls', 'auth'];

/** The mail server did not take the mail; nothing went out. */
export class SendRefusedError extends HttpError {
  constructor(
    /** What the mail server or the connection said, as a sentence. */
    readonly reason: string,
    /** Not reached, the sign-in refused, or refused for now (4xx): the same mail may go out later. Otherwise this mail was refused for good. */
    readonly temporary: boolean,
    /** The committee's account sent all it may in a day: no mail goes out until that is over. */
    readonly dailyLimit = false,
  ) {
    super(502, { error: 'send_failed', message: `${reason} メールは送られていません。入力はそのまま残っているので、もう一度送れます。` });
  }
}

export class MailSender {
  constructor(
    private readonly store: MailboxStore,
    private readonly addresses: CommitteeAddresses,
    private readonly config: MailboxConfig & { send: MailSendConfig },
    private readonly transport: MailTransport,
    private readonly service: MailboxService,
    /** The way out for 個人情報送信モード (mail-private.json); null: this server does not have the mode. */
    private readonly privateTransport: MailTransport | null = null,
  ) {}

  private get send(): MailSendConfig {
    return this.config.send;
  }

  get fromName(): string {
    return this.send.fromName;
  }

  /**
   * Mailboxes this person sends from at once, in mailbox order: a send grant (theirs or a department's), the server's
   * list, and not marked 承認必須 there (2026-11-11: such mail goes through approval.ts).
   */
  private fromMailboxes(user: User): MailboxDefinition[] {
    if (user.disabled) return [];
    const { direct } = this.service.writeMailboxes(user);
    return this.addresses.mailboxes.filter((m) => direct.has(m.id));
  }

  /** A mailbox the server can send from, whoever asks (approval.ts checks the people). */
  sendableMailbox(mailboxId: string): MailboxDefinition | null {
    return this.addresses.mailboxes.find((m) => m.id === mailboxId && this.send.mailboxIds.includes(m.id)) ?? null;
  }

  options(user: User): MailSendOptions {
    const from = this.fromMailboxes(user);
    const due = this.service.dueMailboxes(user);
    return {
      enabled: true,
      from: from.map((m) => ({ mailboxId: m.id, name: m.name, address: m.address })),
      dueMailboxIds: from.filter((m) => due.has(m.id)).map((m) => m.id),
      fromName: this.send.fromName,
      bcc: this.config.draftBccAddress,
      maxAttachmentBytes: this.send.maxAttachmentBytes,
      maxRecipients: this.send.maxRecipients,
      senderName: user.displayName,
      ...(this.privateTransport ? { privateSend: { committeeDomains: this.addresses.domainsWithAliases() } } : {}),
    };
  }

  /**
   * 個人情報送信モード of a mail, checked: its memo and the way out; null for an ordinary mail. What such a mail cannot
   * have is refused rather than dropped: a scheduled send would keep its text here until then, and a reply deadline
   * needs the stored message.
   */
  private privately(request: { privateSend?: MailPrivateSend | null; sendAt?: string | null; replyDue?: string | null }): { memo: string; transport: MailTransport } | null {
    if (!request.privateSend) return null;
    if (!this.privateTransport) {
      throw new HttpError(503, { error: 'send_unavailable', message: '個人情報送信モードは、いまこのシステムでは使えません（写しを残さない送信の経路が設定されていません）。画面を再読み込みして確認し、システム課に連絡してください。' });
    }
    if (request.sendAt) throw validation('個人情報送信モードでは、送信する日時を指定できません。', 'sendAt');
    if (request.replyDue) throw validation('個人情報送信モードでは、回答期限を付けられません。', 'replyDue');
    return { memo: privateMemo(request.privateSend), transport: this.privateTransport };
  }

  private recipients(values: string[], field: 'to' | 'cc' | 'bcc'): OutgoingAddress[] {
    const label = field === 'to' ? '宛先' : field === 'cc' ? 'CC' : 'BCC';
    return values.map((v) => {
      const parsed = parseRecipient(v);
      if (!parsed) throw validation(`${label}の「${v.slice(0, 80)}」はメールアドレスとして読めません。`, field);
      return parsed;
    });
  }

  /** Reply-To: one address answers should go to instead of From. None when empty or From itself. */
  private replyTo(value: string | null | undefined, fromAddress: string): OutgoingAddress | null {
    const v = value?.trim();
    if (!v) return null;
    if (splitRecipients(v).length > 1) throw validation('返信先は 1 件だけ指定できます。', 'replyTo');
    const parsed = parseRecipient(v);
    if (!parsed) throw validation(`返信先の「${v.slice(0, 80)}」はメールアドレスとして読めません。`, 'replyTo');
    return parsed.address.toLowerCase() === fromAddress.toLowerCase() ? null : parsed;
  }

  /** The message answered: its Message-ID (In-Reply-To) and the references of its thread. */
  private replyContext(receiptId: string): { threadId: string; inReplyTo: string | null; references: string[] } {
    const row = this.store.message(receiptId);
    const linked = row ? (this.store.links([row.id]).get(row.id) ?? []) : [];
    const configured = new Set(this.addresses.mailboxes.map((m) => m.id));
    if (!row || !linked.some((id) => configured.has(id))) throw notFound();
    // Messages without a Message-ID are stored under a made-up one ("noid:"), and stored mail may carry IDs
    // that cannot be written back (non-ASCII, too long): neither goes out.
    const own = isMessageId(row.internet_message_id) ? row.internet_message_id : null;
    const earlier = (JSON.parse(row.references_json) as string[]).filter(isMessageId);
    const all = [...new Set([...earlier, ...(own ? [own] : [])])];
    // The first (the thread's root) and the newest ones, as RFC 5322 suggests for long threads.
    const references = all.length > MAX_REFERENCES ? [all[0]!, ...all.slice(-(MAX_REFERENCES - 1))] : all;
    return { threadId: row.thread_id, inReplyTo: own, references };
  }

  /** `dueFrom`: the day a reply deadline is checked against, when it is not today (scheduled mail that goes out late). */
  async sendMail(user: User, request: MailSendRequest, attachments: OutgoingAttachment[], now: Date, dueFrom: Date = now): Promise<MailSendResponse> {
    if (user.disabled) throw new DomainError('forbidden', 'このアカウントは利用できません。');
    // A name of the batches' mail (sendOfBatch) is not the screen's to use: such mail is not counted among a person's own (sendsSince).
    if (!TOKEN.test(request.clientToken) || request.clientToken.startsWith(BATCH_TOKEN_PREFIX)) throw validation('送信の識別子が正しくありません。画面を再読み込みしてください。', 'clientToken');
    // The same message again (an answer lost on the way): the earlier result first, before any check that
    // could now refuse it (the grant may be gone).
    const known = this.known(user, request.clientToken, now);
    if (known) return known;
    const result = await this.deliver(user, [user], this.directMailbox(user, request.mailboxId), request, attachments, now, dueFrom);
    const recentSends = this.store.sendsSince(user.id, new Date(now.getTime() - 3_600_000).toISOString());
    return recentSends > MANY_SENDS_AN_HOUR ? { ...result, recentSends } : result;
  }

  /** The earlier result of this message (its clientToken), or null when it was never sent (or the server refused it). */
  known(user: User, clientToken: string, now: Date): MailSendResponse | null {
    const known = this.store.outgoingByToken(clientToken);
    return known && known.status !== 'failed' ? this.answerKnown(user, clientToken, now) : null;
  }

  /** The mailbox this person sends from at once; otherwise why not. */
  directMailbox(user: User, mailboxId: string): MailboxDefinition {
    const from = this.fromMailboxes(user).find((m) => m.id === mailboxId);
    if (from) return from;
    // Their mail from this mailbox waits for a reviewer (a screen opened before the mark was set still sends here).
    if (this.service.writeMailboxes(user).approval.has(mailboxId)) {
      throw new HttpError(403, { error: APPROVAL_NEEDED, message: 'この受信箱から送信するメールは、校閲者の承認が要ります。画面を再読み込みして、「承認を依頼する」から出してください。' });
    }
    throw new DomainError('forbidden', 'この受信箱のアドレスから送信する権限がありません。権限管理者に、受信箱の送信権限を依頼してください。');
  }

  /**
   * The one send of an approved request (approval.ts): From a mailbox the server can send from, with the author as
   * the sender of record (the send's row, the thread's status and the reply wait are theirs). `request.clientToken` is
   * the request's own token, so approving twice never sends twice. `approver`: null when their account is gone by the time a scheduled mail goes.
   * `dueFrom` as in sendMail.
   */
  async sendApproved(author: User, approver: User | null, request: MailSendRequest, attachments: OutgoingAttachment[], now: Date, dueFrom: Date = now): Promise<MailSendResponse> {
    if (author.disabled) throw new DomainError('forbidden', '書いた人のアカウントが利用できないため、送れません。差し戻すか、書いた人に確かめてください。');
    const known = this.store.outgoingByToken(request.clientToken);
    if (known && known.status !== 'failed') return this.answerKnown(author, request.clientToken, now);
    const from = this.sendableMailbox(request.mailboxId);
    if (!from) throw new DomainError('forbidden', 'この受信箱のアドレスからは送信できない設定です。');
    return this.deliver(author, [author, ...(approver ? [approver] : [])], from, request, attachments, now, dueFrom);
  }

  /**
   * One mail of a batch (差し込み送信, connect/, 2026-12-31) that needed no approval: by the author's own right, looked
   * at again for each.
   */
  async sendOfBatch(author: User, request: MailSendRequest, attachments: OutgoingAttachment[], now: Date, dueFrom: Date, automated = false): Promise<MailSendResponse> {
    if (author.disabled) throw new DomainError('forbidden', '書いた人のアカウントが利用できないため、送信できません。');
    const known = this.known(author, request.clientToken, now);
    if (known) return known;
    return this.deliver(author, [author], this.directMailbox(author, request.mailboxId), request, attachments, now, dueFrom, automated);
  }

  /**
   * Checks a mail that is only kept for now (a request for approval) by the rules of a send; nothing is sent.
   * `dueHolders`: a reply deadline needs one of them to hold the mailbox's edit or send grant.
   */
  check(dueHolders: User[], from: MailboxDefinition, request: Omit<MailSendRequest, 'clientToken'>, attachments: Pick<OutgoingAttachment, 'content'>[], now: Date): void {
    this.privately(request);
    this.checkDue(dueHolders, from, request.replyDue ?? null, now);
    this.prepare(from, request, attachments);
    if (request.replyToReceiptId) this.replyContext(request.replyToReceiptId);
  }

  /**
   * A reply deadline is checked before anything is sent: it must be a real day from today, and the sender (or, for
   * an approved request, its author or approver) must hold the mailbox's edit or send grant, the same right as the
   * deadlines on the screen.
   */
  private checkDue(holders: User[], from: MailboxDefinition, replyDue: string | null, now: Date): void {
    if (replyDue === null) return;
    if (!isDueDate(replyDue)) throw validation('回答期限は、実在する日付（例：2026-11-10）で指定してください。', 'replyDue');
    if (replyDue < jstDay(now)) throw validation('回答期限は今日以降の日付にしてください。', 'replyDue');
    if (!holders.some((u) => this.service.dueMailboxes(u).has(from.id))) {
      throw new DomainError('forbidden', 'この受信箱で回答期限を付ける権限がありません。期限を付けずに送信するか、権限管理者に編集権限か送信権限を依頼してください。');
    }
  }

  /** The recipients, subject, text and files of a mail, checked and as they go out. */
  private prepare(from: MailboxDefinition, request: Omit<MailSendRequest, 'clientToken'>, attachments: Pick<OutgoingAttachment, 'content'>[]) {
    const to = this.recipients(toOrSender(request.to, request.bcc, from.address, !!request.privateSend), 'to');
    const cc = this.recipients(request.cc, 'cc');
    const bcc = this.recipients(request.bcc, 'bcc');
    if (to.length === 0) throw validation(toMissing(!!request.privateSend), 'to');
    const replyTo = this.replyTo(request.replyTo, from.address);
    // The same address twice is sent once, in the first field it appears in.
    const seen = new Set<string>();
    const once = (list: OutgoingAddress[]) =>
      list.filter((a) => {
        const k = a.address.toLowerCase();
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
    const toOnce = once(to);
    const ccOnce = once(cc);
    const bccOnce = once(bcc);
    const count = toOnce.length + ccOnce.length + bccOnce.length;
    if (count > this.send.maxRecipients) throw validation(tooManyRecipients(count, this.send.maxRecipients), 'to');

    const subject = request.subject.trim();
    if (!subject) throw validation('件名を入力してください。', 'subject');
    if (CONTROL.test(subject)) throw validation('件名に改行や制御文字は使えません。', 'subject');
    if (subject.length > MAIL_SUBJECT_MAX) throw validation(`件名は ${MAIL_SUBJECT_MAX} 文字までです（いま ${subject.length.toLocaleString('ja-JP')} 文字）。`, 'subject');
    if (request.body.length > MAIL_BODY_MAX) throw validation(`本文は ${MAIL_BODY_MAX.toLocaleString('ja-JP')} 文字までです（いま ${request.body.length.toLocaleString('ja-JP')} 文字）。`, 'body');
    if (BODY_CONTROL.test(request.body)) throw validation('本文に使えない制御文字があります。', 'body');
    if (!request.body.trim() && attachments.length === 0) throw validation('本文を入力してください。', 'body');
    if (attachments.length > MAIL_ATTACHMENTS_MAX) throw validation(`添付ファイルは ${MAIL_ATTACHMENTS_MAX} 個までです。`, 'attachments');
    const size = attachments.reduce((n, a) => n + a.content.length, 0);
    if (size > this.send.maxAttachmentBytes) throw validation(`添付ファイルは合わせて ${Math.floor(this.send.maxAttachmentBytes / 1024 / 1024)} MB までです。`, 'attachments');
    return { toOnce, ccOnce, bccOnce, count, subject, replyTo };
  }

  /** Sends one checked mail with `user` as the sender of record. */
  private async deliver(user: User, dueHolders: User[], from: MailboxDefinition, request: MailSendRequest, attachments: OutgoingAttachment[], now: Date, dueFrom: Date, automated = false): Promise<MailSendResponse> {
    const privately = this.privately(request);
    const replyDue = request.replyDue ?? null;
    this.checkDue(dueHolders, from, replyDue, dueFrom);
    const { toOnce, ccOnce, bccOnce, count, subject, replyTo } = this.prepare(from, request, attachments);

    const reply = request.replyToReceiptId ? this.replyContext(request.replyToReceiptId) : null;

    const messageId = newMessageId(from.address, privately !== null);
    let raw: Buffer;
    try {
      raw = buildRawMail({
        from: { name: this.send.fromName, address: from.address },
        replyTo,
        to: toOnce,
        cc: ccOnce,
        subject,
        text: request.body,
        messageId,
        inReplyTo: reply?.inReplyTo ?? null,
        references: reply?.references ?? [],
        date: now,
        attachments,
        automated,
      });
    } catch (err) {
      if (err instanceof ComposeError) throw validation(err.message, 'body');
      throw err;
    }

    const nowIso = now.toISOString();
    const archive = privately ? null : this.config.draftBccAddress;
    // The configuration requires it with "send"; never send without the record.
    if (!archive && !privately) throw new HttpError(503, { error: 'send_unavailable', message: '送ったメールの記録先（BCC）が設定されていないため、送れません。システム課に連絡してください。' });
    const addresses = (list: OutgoingAddress[]) => list.map((a) => a.address);
    const facts: PrivateSendFacts | null = privately ? { subject, to: addresses(toOnce), cc: addresses(ccOnce), bcc: addresses(bccOnce), attachments: attachments.length, memo: privately.memo } : null;
    const claim = this.store.claimOutgoing(
      {
        id: `og_${randomBytes(8).toString('hex')}`,
        client_token: request.clientToken,
        user_id: user.id,
        mailbox_id: from.id,
        internet_message_id: messageId,
        reply_to_id: request.replyToReceiptId,
        recipients: count,
        bcc_json: JSON.stringify([...addresses(bccOnce), ...(archive ? [archive] : [])]),
        size: raw.length,
        created_at: nowIso,
      },
      facts,
    );
    if (!claim) return this.answerKnown(user, request.clientToken, now);

    const envelope = [...new Set([...addresses([...toOnce, ...ccOnce, ...bccOnce]), ...(archive ? [archive] : [])])];
    try {
      await (privately?.transport ?? this.transport).send({ from: this.send.smtp.user, to: envelope }, raw);
    } catch (err) {
      const smtp = err instanceof SmtpError ? err : new SmtpError('connect', null, 'no', 'メールを送れませんでした。');
      if (smtp.delivered === 'unknown') {
        this.store.finishOutgoing(claim.id, { status: 'unknown', error: `${smtp.step}:${smtp.code ?? '-'}` }, user.id, nowIso);
        throw new HttpError(502, {
          error: SEND_UNKNOWN,
          message: privately
            ? '送信できたか確認できませんでした。届いている可能性があるため、再送信せず相手に確認してください。送信箱には試行の記録が残ります。'
            : '送信できたか確認できませんでした。届いている可能性があるため、再送信せず委員会の Gmail の送信済みか相手に確認してください。',
        });
      }
      this.store.finishOutgoing(claim.id, { status: 'failed', error: `${smtp.step}:${smtp.code ?? '-'}` }, user.id, nowIso);
      throw new SendRefusedError(smtp.message, smtp.code === null || smtp.code < 500 || ACCOUNT_STEPS.includes(smtp.step), smtp.dailyLimit);
    }

    // Accepted by the mail server: from here on the answer is "sent", whatever happens to the copy here.
    let receiptId: string | null = null;
    let threadId: string | null = reply?.threadId ?? null;
    if (!privately) {
      try {
        const parsed = await parseRawMail(raw);
        const stored = this.store.store({ source: 'sent', providerId: claim.id, receivedAt: nowIso, parsed, mailboxIds: this.addresses.withForwards([from]).map((m) => m.id), now: nowIso, status: 'done' });
        receiptId = stored.id;
        threadId = this.store.message(stored.id)?.thread_id ?? threadId;
      } catch {
        // The account's own copy is collected within minutes and shows the message then.
      }
    }
    try {
      this.store.finishOutgoing(claim.id, { status: 'sent', messageId: receiptId }, user.id, nowIso);
    } catch {
      // The message is sent: the answer says so (the row stays "sending", which a later look reads as "may have gone out").
    }
    let threadDone = false;
    if (reply && request.markThreadDone) {
      try {
        this.service.setThreadStatus(user, reply.threadId, 'done', nowIso);
        threadDone = true;
      } catch {
        // The message is sent; the status stays as it was and can be set on the screen.
      }
    }
    // The reply wait is keyed by the Message-ID (the same ID whether or not the copy was stored above).
    let replyWait: MailSendResponse['replyWait'] = replyDue === null ? 'none' : 'failed';
    if (replyDue !== null) {
      try {
        startReplyWait(this.store, messageIdFor(messageId), replyDue, nowIso, user.id);
        replyWait = 'set';
      } catch {
        // The message is sent; the answer says the wait was not kept, and the screen can set it again.
      }
    }
    return { status: 'sent', receiptId, threadId, threadDone, replyWait, ...(privately ? { privateSend: true as const } : {}) };
  }

  /** The same message (clientToken) again: the earlier result, or why it cannot be sent now. */
  private answerKnown(user: User, token: string, now: Date): MailSendResponse {
    const known = this.store.outgoingByToken(token);
    if (!known || known.user_id !== user.id) throw new HttpError(409, { error: SEND_DUPLICATE, message: 'このメールは送信の受付が重なりました。画面を読み込み直してください。' });
    const privately = isPrivateSend(this.store, known.id);
    if (known.status === 'sent' && privately) {
      const answered = known.reply_to_id ? this.store.message(known.reply_to_id) : null;
      return { status: 'sent', receiptId: null, threadId: answered?.thread_id ?? null, threadDone: false, privateSend: true };
    }
    if (known.status === 'sent') {
      const row = known.message_id ? this.store.message(known.message_id) : null;
      // The reply wait is keyed by the Message-ID (as in sendMail). It is named only when it is kept: the outgoing
      // record does not say whether a deadline was asked for, so a wait that failed is not claimed here.
      const key = messageIdFor(known.internet_message_id);
      const waiting = (loadDue(this.store, [key]).get(key)?.replySince ?? null) !== null;
      return { status: 'sent', receiptId: row?.id ?? null, threadId: row?.thread_id ?? null, threadDone: false, ...(waiting ? { replyWait: 'set' as const } : {}) };
    }
    // A send still "sending" after ten minutes was cut off (the app stopped): it may have gone out.
    if (known.status === 'unknown' || now.getTime() - Date.parse(known.created_at) > 10 * 60_000) {
      throw new HttpError(409, {
        error: SEND_UNKNOWN,
        message: privately ? '前回の送信が届いたか確認できていません。もう一度は送信せず、相手に確認してください。' : '前回の送信が届いたか確認できていません。もう一度は送信せず、委員会の Gmail の送信済みか、相手への確認で確かめてください。',
      });
    }
    throw new HttpError(409, { error: SEND_DUPLICATE, message: 'このメールはいま送信中です。少し待ってから画面を確かめてください。' });
  }
}
