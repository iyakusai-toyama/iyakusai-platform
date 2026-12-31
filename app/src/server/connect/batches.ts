import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { batchLeft, BATCHES_DONE_STEP, mergedLength, mergeText, type AlreadyMadeDetails, type BatchChecksResponse, type BatchCounts, type BatchDetail, type BatchKind, type BatchListResponse, type BatchMessage, type BatchState, type BatchSummary, type LineBatchRequest, type MailBatchRequest } from '../../shared/connect.js';
import { LINE_LIMITS } from '../../shared/line.js';
import { MAIL_APPROVAL_COMMENT_MAX, MAIL_APPROVAL_NOTE_MAX, MAIL_BODY_MAX, MAIL_SUBJECT_MAX, parseRecipient } from '../../shared/mailbox.js';
import { screenMail } from '../../shared/mailScreen.js';
import { rowsFindings } from '../../shared/mergeChecks.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import type { ApprovalNoticeKind, ApprovalNotifier } from '../mailbox/approval-notice.js';
import type { OutgoingAttachment } from '../mailbox/compose.js';
import { BATCH_TOKEN_PREFIX } from '../mailbox/send.js';
import type { People } from '../mailbox/service.js';
import { KIND_LABELS, type BatchPorts, type KnownOutcome, type PreparedMessage, type SendOutcome } from './port.js';
import { APP_ACTOR, type BatchContent, type BatchItemRow, type BatchOptions, type BatchRow, type ConnectStore, type NewFile, type NewHistory, type NewItem } from './store.js';

// 差し込み送信 (2026-12-31, ../../../docs/connect.md): one message for each row of a table, with the row's cells in the
// subject and the text. The server writes every message when the batch is made, by the same rules the screen showed them
// with, and sends them one after another, whether or not a screen is open; after a restart it goes on where it was.
//
// - A message goes out at most once: it is marked before the mail server (or LINE) is asked, under a name of its own
//   (token) that both know it by. One that may have gone out is said so and never sent again by the app.
// - A refusal for now (the server away or busy) waits and tries again by itself, the messages not tried yet first. What
//   a person has to settle (a right taken back, the month's or the day's limit, several refusals in a row) pauses the batch, and its author is told.
// - Mail that needs an approval (mailbox/approval.ts) needs one here too: one for the whole batch. The reviewers of the
//   mailbox read the text and every row, and approve or return it. Who reads a batch: its author and, when it needed an
//   approval, those reviewers. Anyone else gets "not found".

/** How often the lanes are looked at: waits that are over, and what a restart left. */
export const BATCH_ROUND_MS = 5_000;
const RETRY_FIRST_MS = 60_000;
const RETRY_LAST_MS = 10 * 60_000;
/** Its author is told once it was refused for now this many times in a row. */
const TELL_AFTER = 3;
/** This many refusals in a row are not about the messages (the sending account itself, likely): the batch pauses. */
const REFUSALS_TO_PAUSE = 3;

const validation = (message: string, field: string) => new DomainError('validation', message, { field });
/** The form's first request was taken (its answer was lost) and it was changed since: the person must learn which one went. */
const alreadyMade = (row: BatchRow) =>
  new DomainError('conflict', `1 回目の操作で、すでに${row.state === 'pending' || row.state === 'returned' ? '承認を依頼して' : '送信を始めて'}います。そのあとで変更した内容は、送信していません。`, { batchId: row.id } satisfies AlreadyMadeDetails);
const conflict = () => new DomainError('conflict', 'ほかの画面か、ほかの人が先に更新しました。最新の内容を確認してから、もう一度操作してください。');

/**
 * Whoever hands over a batch of one message and takes the message back when it did not go out (a request of the
 * committee's Google Apps Script, gas.ts, 2027-01-01). Such a batch is never left paused, returned or refused: its
 * message waits where it came from, with the reason, and a person corrects, sends or discards it there.
 */
export interface BatchOrigin {
  owns(submitToken: string): boolean;
  /** Why it may not go out now; null: it may. Asked before each try. */
  stopReason(submitToken: string): string | null;
  /** Keeps the message, inside the step that ends the batch. */
  takeBack(row: BatchRow, item: BatchItemRow, reason: string): void;
  tookBack(row: BatchRow): void;
  /** It is delayed, or it may or may not have gone out. */
  trouble(row: BatchRow): void;
}

export interface BatchDeps {
  store: ConnectStore;
  people: People;
  ports: BatchPorts;
  /** Tells the reviewers and the author (mailbox/approval-notice.ts); absent: the counts on the screens only. */
  notifier?: ApprovalNotifier | null;
  now: () => number;
  origin?: BatchOrigin;
}

interface Streak {
  refused: number;
  later: number;
  wait: number;
}

export class Batches {
  private readonly lanes = new Map<BatchKind, Promise<void>>();
  /** A batch was made or went on while its lane was already ending. */
  private readonly again = new Set<BatchKind>();
  private readonly streaks = new Map<string, Streak>();
  /** The messages of each batch that were refused for now, the last refused at the end. */
  private readonly putOff = new Map<string, number[]>();
  private readonly turns = new Map<string, number>();
  private turn = 0;
  private readonly stopping = new AbortController();

  constructor(private readonly deps: BatchDeps) {}

  private get store(): ConnectStore {
    return this.deps.store;
  }

  private at(): string {
    return new Date(this.deps.now()).toISOString();
  }

  private name(userId: string): string {
    return userId === APP_ACTOR ? 'システム' : (this.deps.people.lookup(userId)?.displayName ?? '（不明な利用者）');
  }

  // ---- who may do what

  private canReview(user: User, row: BatchRow): boolean {
    return row.approval === 1 && this.deps.ports.mail !== null && this.deps.ports.mail.canReview(user, row.box_id, row.author_id);
  }

  private readable(user: User, id: string): BatchRow {
    const row = this.store.batch(id);
    if (!row || user.disabled || !this.deps.ports[row.kind] || (row.author_id !== user.id && !this.canReview(user, row))) throw notFound();
    return row;
  }

  private asked(row: BatchRow): boolean {
    return this.deps.origin?.owns(row.submit_token) === true;
  }

  // ---- views

  private box(row: BatchRow): BatchSummary['from'] {
    return this.deps.ports[row.kind]?.box(row.box_id) ?? { id: row.box_id, name: '（今は使えない送信元）', address: null };
  }

  private summary(user: User, row: BatchRow, counts: BatchCounts = this.store.counts(row.id)): BatchSummary {
    return {
      id: row.id,
      kind: row.kind,
      state: row.state,
      version: row.version,
      from: this.box(row),
      title: row.kind === 'mail' ? row.subject : (row.body.trim().split('\n')[0] ?? '').slice(0, 60) || '（本文なし）',
      source: row.source,
      count: Object.values(counts).reduce((n, c) => n + c, 0),
      counts,
      authorName: this.name(row.author_id),
      mine: row.author_id === user.id,
      asked: this.asked(row),
      canReview: row.state === 'pending' && this.canReview(user, row),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      reason: row.state === 'sending' || row.state === 'paused' ? row.reason : null,
      retryAt: row.state === 'sending' ? row.next_at : null,
    };
  }

  private detail(user: User, row: BatchRow): BatchDetail {
    const port = this.deps.ports[row.kind]!;
    const items = this.store.items(row.id);
    const options = JSON.parse(row.options_json) as BatchOptions;
    const recipient = (i: BatchItemRow) => JSON.parse(i.recipient_json) as string[];
    const mine = row.author_id === user.id;
    return {
      ...this.summary(user, row),
      subject: row.subject,
      body: row.body,
      columns: JSON.parse(row.columns_json) as string[],
      cc: options.mail?.cc ?? [],
      bcc: options.mail?.bcc ?? [],
      replyTo: options.mail?.replyTo ?? null,
      replyDue: options.mail?.replyDue ?? null,
      note: row.note,
      returnComment: row.state === 'returned' ? row.comment : null,
      approvalComment: row.approval === 1 && ['sending', 'paused', 'stopped', 'done'].includes(row.state) ? row.comment : null,
      decidedByName: row.decided_by ? this.name(row.decided_by) : null,
      canControl: !this.asked(row) && (mine || this.canReview(user, row)),
      attachments: this.store.files(row.id).map((f) => ({ idx: f.idx, filename: f.filename, size: f.size })),
      attached: options.line ? { images: options.line.imageIds.length, files: options.line.fileIds.length } : null,
      skipped: JSON.parse(row.skipped_json) as BatchDetail['skipped'],
      items: items.map((i) => ({
        idx: i.idx,
        line: i.line,
        title: i.title,
        to: port.recipientLabel(recipient(i)),
        status: i.status,
        error: i.error,
        sentAt: i.at,
        threadId: row.kind === 'mail' ? i.ref : null,
        conversationId: row.kind === 'line' ? (recipient(i)[0] ?? null) : null,
      })),
      form: mine && row.state === 'returned' ? { rows: items.map((i) => ({ line: i.line, title: i.title, to: recipient(i), cells: JSON.parse(i.cells_json) as string[] })) } : null,
      history: this.store.history(row.id).map((h) => ({ at: h.at, actorName: this.name(h.actor_id), action: h.action, detail: h.detail })),
    };
  }

  list(user: User, kind: BatchKind, doneCount = BATCHES_DONE_STEP): BatchListResponse {
    if (user.disabled || !this.deps.ports[kind]) return { review: [], open: [], done: [], doneMore: false };
    // Of the batches this person approved, the ones that go out or went out (not one they sent back). A connection's
    // are here while they wait for an approval; the rest of their way is in 「連携からの送信待ち」 and the 送信箱.
    const view = (rows: BatchRow[]) => rows.filter((r) => r.author_id === user.id || (this.canReview(user, r) && !['returned', 'withdrawn'].includes(r.state))).map((r) => this.summary(user, r));
    const done = this.store.ofPerson(kind, user.id, ['done', 'stopped', 'withdrawn'], doneCount + 1);
    return {
      review: view(kind === 'mail' ? this.store.inStates('mail', ['pending']).filter((r) => this.canReview(user, r)) : []),
      open: view(this.store.ofPerson(kind, user.id, ['pending', 'returned', 'sending', 'paused'], 1000)),
      done: view(done.slice(0, doneCount)),
      doneMore: done.length > doneCount,
    };
  }

  /** For the counts beside 「承認待ち・予約」: to approve, sent back, and paused by the app. */
  counts(user: User): { toReview: number; returned: number; failed: number } {
    if (user.disabled || !this.deps.ports.mail) return { toReview: 0, returned: 0, failed: 0 };
    const own = this.store.ofPerson('mail', user.id, ['returned', 'paused'], 1000).filter((r) => r.author_id === user.id && !this.asked(r));
    return {
      toReview: this.store.inStates('mail', ['pending']).filter((r) => this.canReview(user, r)).length,
      returned: own.filter((r) => r.state === 'returned').length,
      failed: own.filter((r) => r.state === 'paused' && r.reason !== null).length,
    };
  }

  get(user: User, id: string): BatchDetail {
    return this.detail(user, this.readable(user, id));
  }

  message(user: User, id: string, idx: number): BatchMessage {
    const row = this.readable(user, id);
    const item = this.store.item(row.id, idx);
    if (!item) throw notFound();
    return { to: this.deps.ports[row.kind]!.recipientLabel(JSON.parse(item.recipient_json) as string[]), subject: row.kind === 'mail' ? item.subject : null, body: item.body };
  }

  /** The checks before sending, over every message: what the reviewer goes by, since no one looks at 100 mails alike. */
  checks(user: User, id: string): BatchChecksResponse {
    const row = this.readable(user, id);
    if (row.kind !== 'mail' || !this.canReview(user, row)) return { findings: [] };
    const mail = (JSON.parse(row.options_json) as BatchOptions).mail!;
    const parsed = (values: string[]) => values.flatMap((v) => parseRecipient(v) ?? []);
    const every = { cc: parsed(mail.cc), replyTo: mail.replyTo ? parseRecipient(mail.replyTo) : null, fromAddress: this.box(row).address ?? '', fromName: this.deps.ports.mail!.fromName, attachments: this.store.files(row.id).length, now: new Date(this.deps.now()) };
    const rows = this.store.items(row.id).map((i) => ({ key: String(i.idx), line: i.line, title: i.title, item: i }));
    return { findings: rowsFindings(rows, ({ item }) => screenMail({ ...every, subject: item.subject, body: item.body, to: parsed(JSON.parse(item.recipient_json) as string[]) })) };
  }

  file(user: User, id: string, idx: number): { filename: string; content: Buffer } {
    const row = this.readable(user, id);
    const file = this.store.fileContents(row.id).find((f) => f.idx === idx);
    if (!file) throw notFound();
    return file;
  }

  // ---- making one

  /**
   * Every row's subject and text, or why the batch cannot be made (a {…} that is no column of the table). `check` sees
   * each before the next is written, so a text that gets too long is refused before thousands of them fill the memory.
   * `literal`: the text of a connection, sent as it is (gas.ts).
   */
  private merged<R extends { line: number; title: string; cells: string[] }>(request: { columns: string[]; subject?: string; body: string }, rows: readonly R[], how: { bodyMax: number; literal?: boolean; check?: (message: R & PreparedMessage) => void }): (R & PreparedMessage)[] {
    const { bodyMax, literal, check } = how;
    if (rows.length === 0) throw validation('送信する行を 1 行以上選んでください。', 'rows');
    if (rows.some((r) => r.cells.length !== request.columns.length)) throw validation('表の列の数が合いません。シートをもう一度選んでください。', 'rows');
    const texts = [['subject', '件名', request.subject ?? '', MAIL_SUBJECT_MAX], ['body', '本文', request.body, bodyMax]] as const;
    return rows.map((r) => {
      if (literal) {
        const message = { ...r, subject: request.subject ?? '', body: request.body };
        check?.(message);
        return message;
      }
      for (const [field, name, text, max] of texts) {
        if (mergedLength(text, request.columns, r.cells) > max + text.length) throw validation(`${r.line} 行目「${r.title}」：${name}は、列の内容を入れたあとで ${max.toLocaleString('ja-JP')} 文字以内にしてください。`, field);
      }
      const subject = mergeText(request.subject ?? '', request.columns, r.cells, true);
      const body = mergeText(request.body, request.columns, r.cells);
      const unknown = [...new Set([...subject.unknown, ...body.unknown])];
      if (unknown.length > 0) throw validation(`${unknown.join('、')} という列は、読み込んだ表にありません。列の名前を修正してください。この文字のまま送信したいときは、全角の｛ ｝で書いてください。`, subject.unknown.length > 0 ? 'subject' : 'body');
      const message = { ...r, subject: subject.text, body: body.text };
      check?.(message);
      return message;
    });
  }

  private note(value: string): string {
    const note = value.replace(/\r\n/g, '\n').trim();
    if (note.length > MAIL_APPROVAL_NOTE_MAX) throw validation(`校閲者への申し送りは ${MAIL_APPROVAL_NOTE_MAX.toLocaleString('ja-JP')} 文字以内にしてください。`, 'note');
    return note;
  }

  /** A mail batch as it is kept, checked message by message with the rules of a send. */
  private mailContent(user: User, request: MailBatchRequest, files: NewFile[], approval: boolean, literal?: { automated: boolean }): { content: BatchContent; items: NewItem[] } {
    const port = this.deps.ports.mail!;
    const now = new Date(this.deps.now());
    const contents = files.map((f) => ({ content: Buffer.from(f.content) }));
    const check = (m: MailBatchRequest['rows'][number] & PreparedMessage) => {
      try {
        port.check(user, request, m, contents, now);
      } catch (err) {
        // Which row it is; the fields every mail shares (添付, CC, 期限) are said as they are.
        if (literal) throw err;
        const field = err instanceof DomainError ? (err.details as { field?: string } | undefined)?.field : undefined;
        if (err instanceof DomainError && err.code === 'validation' && (field === 'to' || field === 'subject' || field === 'body')) throw validation(`${m.line} 行目「${m.title}」：${err.message}`, field);
        throw err;
      }
    };
    const messages = this.merged(request, request.rows, { bodyMax: MAIL_BODY_MAX, literal: !!literal, check });
    return {
      content: {
        source: request.source,
        columns: request.columns,
        subject: request.subject.trim(),
        body: request.body,
        options: { mail: mailOptions(request, literal?.automated) },
        skipped: request.skipped,
        note: approval ? this.note(request.note) : '',
        submitToken: request.clientToken,
      },
      items: messages.map((m, idx) => ({ idx, line: m.line, title: m.title, recipient_json: JSON.stringify(m.to), cells_json: JSON.stringify(m.cells), subject: m.subject, body: m.body, token: `${BATCH_TOKEN_PREFIX}${randomBytes(24).toString('hex')}` })),
    };
  }

  /** The batch this form already made (its answer was lost on the way), unless the form asks for something else by now. */
  private known(user: User, kind: BatchKind, clientToken: string, same: (row: BatchRow) => boolean): BatchDetail | null {
    const known = this.store.byToken(clientToken);
    if (!known) return null;
    if (known.author_id !== user.id || known.kind !== kind) throw conflict();
    if (!same(known)) throw alreadyMade(known);
    return this.detail(user, known);
  }

  private sameRows(row: BatchRow, request: { columns: string[]; body: string }, rows: readonly { line: number; to: string[]; cells: string[] }[]): boolean {
    const items = this.store.items(row.id);
    return (
      row.body === request.body &&
      row.columns_json === JSON.stringify(request.columns) &&
      items.length === rows.length &&
      items.every((i, n) => i.line === rows[n]!.line && i.recipient_json === JSON.stringify(rows[n]!.to) && i.cells_json === JSON.stringify(rows[n]!.cells))
    );
  }

  private sameMail(row: BatchRow, request: MailBatchRequest, attachments: readonly OutgoingAttachment[], automated?: boolean): boolean {
    const files = this.store.files(row.id);
    const added = files.slice(files.length - attachments.length);
    return (
      row.box_id === request.mailboxId &&
      row.subject === request.subject.trim() &&
      JSON.stringify((JSON.parse(row.options_json) as BatchOptions).mail) === JSON.stringify(mailOptions(request, automated)) &&
      (row.approval === 0 || row.note === this.note(request.note)) &&
      files.length === (request.keepAttachments?.length ?? 0) + attachments.length &&
      added.every((f, n) => f.filename === attachments[n]!.filename && f.size === attachments[n]!.content.length) &&
      this.sameRows(row, request, request.rows)
    );
  }

  private sameLine(row: BatchRow, request: LineBatchRequest): boolean {
    const { imageIds, fileIds, publicDays } = (JSON.parse(row.options_json) as BatchOptions).line!;
    return (
      row.box_id === request.accountId &&
      JSON.stringify([imageIds, fileIds]) === JSON.stringify([request.imageIds, request.fileIds]) &&
      (imageIds.length + fileIds.length === 0 || publicDays === request.publicDays) &&
      this.sameRows(row, request, request.rows.map((r) => ({ line: r.line, to: [r.conversationId], cells: r.cells })))
    );
  }

  createMail(user: User, request: MailBatchRequest, attachments: OutgoingAttachment[], literal?: { automated: boolean }): BatchDetail {
    const port = this.deps.ports.mail;
    if (!port) throw notFound();
    const known = this.known(user, 'mail', request.clientToken, (row) => this.sameMail(row, request, attachments, literal?.automated));
    if (known) return known;
    const approval = port.mode(user, request.mailboxId) === 'approval';
    const files = attachments.map(newFile);
    const { content, items } = this.mailContent(user, request, files, approval, literal);
    const id = `cb_${randomBytes(8).toString('hex')}`;
    this.store.insert({ id, kind: 'mail', state: approval ? 'pending' : 'sending', authorId: user.id, boxId: request.mailboxId, approval }, content, items, files, [{ actorId: user.id, action: approval ? 'submitted' : 'started', detail: content.note || null }], this.at());
    if (approval) this.notify('requested', user, id);
    else this.kick('mail');
    return this.get(user, id);
  }

  /** The author's new version of a returned batch (its From mailbox too), asked again, or sent when their mail from there needs no approval. */
  resubmit(user: User, id: string, request: MailBatchRequest, attachments: OutgoingAttachment[]): BatchDetail {
    const port = this.deps.ports.mail;
    const row = this.readable(user, id);
    if (!port || row.kind !== 'mail') throw notFound();
    if (row.author_id !== user.id) throw new DomainError('forbidden', '出し直せるのは、書いた本人だけです。');
    if (row.submit_token === request.clientToken) {
      if (!this.sameMail(row, request, attachments)) throw alreadyMade(row);
      return this.detail(user, row);
    }
    if (row.state !== 'returned' || request.expectedVersion !== row.version) throw conflict();
    const approval = port.mode(user, request.mailboxId) === 'approval';
    const keep = new Set(request.keepAttachments ?? []);
    const files: NewFile[] = [...this.store.fileContents(row.id).filter((f) => keep.has(f.idx)), ...attachments.map(newFile)];
    const { content, items } = this.mailContent(user, request, files, approval);
    const history: NewHistory[] = [{ actorId: user.id, action: approval ? 'resubmitted' : 'started', detail: content.note || null }];
    if (!this.store.replace(row.id, row.version, { state: approval ? 'pending' : 'sending', boxId: request.mailboxId, approval }, content, items, files, history, this.at())) throw conflict();
    if (approval) this.notify('requested', user, row.id);
    else this.kick('mail');
    return this.get(user, row.id);
  }

  async createLine(user: User, request: LineBatchRequest, literal = false): Promise<BatchDetail> {
    const port = this.deps.ports.line;
    if (!port) throw notFound();
    const made = () => this.known(user, 'line', request.clientToken, (row) => this.sameLine(row, request));
    const known = made();
    if (known) return known;
    const messages = this.merged(request, request.rows, { bodyMax: LINE_LIMITS.replyMaxLength, literal });
    const { bodies, until } = await port.prepare(user, request, literal ? messages.map((m) => ({ ...m, line: null })) : messages);
    const id = `cb_${randomBytes(8).toString('hex')}`;
    const content: BatchContent = {
      source: request.source,
      columns: request.columns,
      subject: '',
      body: request.body,
      options: { line: { imageIds: request.imageIds, fileIds: request.fileIds, publicDays: request.publicDays, until } },
      skipped: request.skipped,
      note: '',
      submitToken: request.clientToken,
    };
    const items: NewItem[] = messages.map((m, idx) => ({ idx, line: m.line, title: m.title, recipient_json: JSON.stringify([m.conversationId]), cells_json: JSON.stringify(m.cells), subject: '', body: bodies[idx]!, token: randomUUID() }));
    // The same form twice at once: LINE was asked for its count between the look above and here.
    const meanwhile = made();
    if (meanwhile) return meanwhile;
    this.store.insert({ id, kind: 'line', state: 'sending', authorId: user.id, boxId: request.accountId, approval: false }, content, items, [], [{ actorId: user.id, action: 'started' }], this.at());
    this.kick('line');
    return this.get(user, id);
  }

  // ---- a person's steps

  private reviewable(user: User, id: string, version: number): BatchRow {
    const row = this.readable(user, id);
    if (!this.canReview(user, row)) throw new DomainError('forbidden', row.author_id === user.id ? '自分が書いたメールは、自分では承認・差し戻しできません。ほかの校閲者に頼んでください。' : 'この受信箱の校閲権限がありません。');
    if (row.state !== 'pending' || row.version !== version) throw conflict();
    return row;
  }

  private comment(value: string, label: string): string {
    const text = value.replace(/\r\n/g, '\n').trim();
    if (text.length > MAIL_APPROVAL_COMMENT_MAX) throw validation(`${label}は ${MAIL_APPROVAL_COMMENT_MAX.toLocaleString('ja-JP')} 文字以内にしてください。`, 'comment');
    return text;
  }

  approve(user: User, id: string, version: number, words = ''): BatchDetail {
    const row = this.reviewable(user, id, version);
    const comment = this.comment(words, '申し送り') || null;
    const author = this.deps.people.lookup(row.author_id);
    if (!author || author.disabled) throw new DomainError('forbidden', '書いた人のアカウントが利用できないため、送信できません。差し戻すか、書いた人に確認してください。');
    if (!this.store.change(row.id, version, ['pending'], { state: 'sending', comment, decided_by: user.id }, [{ actorId: user.id, action: 'approved', detail: comment }], this.at())) throw conflict();
    this.notify('approved', user, row.id);
    this.kick(row.kind);
    return this.get(user, row.id);
  }

  returnToAuthor(user: User, id: string, version: number, comment: string): BatchDetail {
    const row = this.reviewable(user, id, version);
    const text = this.comment(comment, '差し戻しの理由');
    if (this.asked(row)) {
      if (!this.giveBack(row, version, ['pending'], `${user.displayName} さんから差し戻し${text ? `：${text}` : '（理由は書かれていません）'}`, { actorId: user.id, action: 'returned', detail: text || null })) throw conflict();
      this.notify('returned', user, row.id);
      return this.get(user, row.id);
    }
    if (!this.store.change(row.id, version, ['pending'], { state: 'returned', comment: text || null, decided_by: user.id }, [{ actorId: user.id, action: 'returned', detail: text || null }], this.at())) throw conflict();
    this.notify('returned', user, row.id);
    return this.get(user, row.id);
  }

  withdraw(user: User, id: string, version: number): BatchDetail {
    const row = this.readable(user, id);
    if (row.author_id !== user.id) throw new DomainError('forbidden', '取り下げられるのは、書いた本人だけです。');
    if (this.asked(row)) {
      if (!this.giveBack(row, version, ['pending'], '承認の依頼を取り下げました。', { actorId: user.id, action: 'withdrawn' })) throw conflict();
      return this.get(user, row.id);
    }
    if (!this.store.change(row.id, version, ['pending', 'returned'], { state: 'withdrawn', finished_at: this.at() }, [{ actorId: user.id, action: 'withdrawn' }], this.at(), { items: [['waiting', 'canceled']], dropFiles: true })) throw conflict();
    return this.get(user, row.id);
  }

  /** A connection's one message is not paused: it goes, or it comes back. */
  private controllable(user: User, id: string): BatchRow {
    const row = this.readable(user, id);
    if (this.asked(row)) throw conflict();
    return row;
  }

  /** Stops after the message now being handed over; the rest waits. */
  pause(user: User, id: string, version: number): BatchDetail {
    const row = this.controllable(user, id);
    if (!this.store.change(row.id, version, ['sending'], { state: 'paused', reason: null, next_at: null }, [{ actorId: user.id, action: 'paused' }], this.at())) throw conflict();
    return this.get(user, row.id);
  }

  /** Goes on with a paused batch, or with the rest of one that was stopped. */
  resume(user: User, id: string, version: number): BatchDetail {
    const row = this.controllable(user, id);
    if (!this.store.change(row.id, version, ['paused', 'stopped'], { state: 'sending', reason: null, next_at: null, finished_at: null }, [{ actorId: user.id, action: 'resumed' }], this.at(), { items: [['canceled', 'waiting']] })) throw conflict();
    this.fresh(row.id);
    this.kick(row.kind);
    return this.get(user, row.id);
  }

  /** The rest is not sent. It can still be gone on with later, except for a message that may have gone out. */
  stopRest(user: User, id: string, version: number): BatchDetail {
    const row = this.controllable(user, id);
    const at = this.at();
    const asked = this.store.items(row.id).flatMap((i) => {
      const known = i.status === 'waiting' ? this.deps.ports[row.kind]!.known(i.token) : null;
      return known ? [{ idx: i.idx, known }] : [];
    });
    const also = () => asked.forEach(({ idx, known }) => this.settleKnown(row.id, idx, known));
    if (!this.store.change(row.id, version, ['sending', 'paused'], { state: 'stopped', reason: null, next_at: null, finished_at: at }, [{ actorId: user.id, action: 'stopped' }], at, { items: [['waiting', 'canceled']], also })) throw conflict();
    this.finish(row.id, ['stopped']);
    return this.get(user, row.id);
  }

  /** The refused ones once more (never the ones that may have gone out). */
  retryFailed(user: User, id: string, version: number): BatchDetail {
    const row = this.controllable(user, id);
    if (this.store.counts(row.id).failed === 0) throw conflict();
    if (!this.store.change(row.id, version, ['done', 'paused', 'stopped'], { state: 'sending', reason: null, next_at: null, finished_at: null }, [{ actorId: user.id, action: 'retried' }], this.at(), { items: [['failed', 'waiting']] })) throw conflict();
    this.fresh(row.id);
    this.kick(row.kind);
    return this.get(user, row.id);
  }

  /** The message of a connection's batch goes back to where it waited, as it is now. */
  private giveBack(row: BatchRow, version: number | null, from: BatchState[], reason: string, step: NewHistory): boolean {
    const item = this.store.item(row.id, 0)!;
    const at = this.at();
    const origin = this.deps.origin!;
    // First: were the app to stop right here, the batch would go on and send it itself.
    this.deps.ports[row.kind]?.handBack(item.token);
    return this.store.change(row.id, version, from, { state: 'withdrawn', reason: null, next_at: null, finished_at: at }, [step], at, { items: [['waiting', 'canceled'], ['sending', 'canceled']], dropFiles: true, also: () => origin.takeBack(row, item, reason) });
  }

  /** A person went on with it, or it is over: what was refused before counts no more. */
  private fresh(id: string): void {
    this.streaks.delete(id);
    this.putOff.delete(id);
  }

  // ---- telling people

  private notify(kind: ApprovalNoticeKind, actor: User, id: string, trouble?: string): void {
    if (!this.deps.notifier) return;
    try {
      const row = this.store.batch(id);
      if (!row) return;
      const author = this.deps.people.lookup(row.author_id);
      const targets = (kind === 'requested' ? (this.deps.ports.mail?.reviewers(row.box_id, row.author_id) ?? []) : author ? [author] : []).filter((u) => !u.disabled);
      if (targets.length === 0) return;
      const { from, title, count } = this.summary(actor, row);
      // The progress of its messages does not raise the version: two troubles are told apart by their time.
      const version = kind === 'batch_trouble' ? Math.floor(this.deps.now() / 1000) : row.version;
      this.deps.notifier({ kind, requestId: row.id, version, actor, targets, mailboxName: from.name, authorName: this.name(row.author_id), subject: title, hasComment: kind === 'requested' ? row.note !== '' : kind === 'approved' && row.comment !== null, batch: { kind: row.kind, count, boxId: row.box_id, ...(trouble ? { trouble } : {}), ...(this.asked(row) ? { asked: true } : {}) } });
    } catch {
      // The step is done; the screens show it.
    }
  }

  private tellTrouble(row: BatchRow, trouble: string): void {
    if (this.asked(row)) return this.deps.origin!.trouble(row);
    const author = this.deps.people.lookup(row.author_id);
    if (author) this.notify('batch_trouble', author, row.id, trouble);
  }

  // ---- the lanes: one message at a time for the mail, and one for LINE

  /** Looks for work in both lanes (every few seconds, and after each step that makes some). */
  tick(): void {
    for (const kind of ['mail', 'line'] as const) this.kick(kind);
  }

  kick(kind: BatchKind): void {
    if (this.stopping.signal.aborted || !this.deps.ports[kind]) return;
    this.again.add(kind);
    if (this.lanes.has(kind)) return;
    const run = async () => {
      while (this.again.delete(kind)) await this.lane(kind);
    };
    const lane = run()
      .catch((err: unknown) => console.warn(`差し込み送信（${KIND_LABELS[kind]}）の処理が止まりました（${err instanceof Error ? err.name : 'error'}）。次の回にもう一度確かめます。`))
      .finally(() => this.lanes.delete(kind));
    this.lanes.set(kind, lane);
  }

  /** Waits until nothing is being sent now (tests). */
  async idle(): Promise<void> {
    while (this.lanes.size > 0) await Promise.all(this.lanes.values());
  }

  /** The app closes: no further message is taken up, and the one being handed over is waited for. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.idle();
  }

  private async lane(kind: BatchKind): Promise<void> {
    this.takeUpCutOff(kind);
    const passed = new Set<string>();
    for (;;) {
      if (this.stopping.signal.aborted) return;
      const row = this.next(kind, passed);
      if (!row) return;
      const item = this.store.take(row.id, this.putOff.get(row.id));
      if (!item) {
        // A step changed it just now: the others go on, and it is looked at again in the next round.
        if (!this.finish(row.id)) passed.add(row.id);
        continue;
      }
      this.record(row.id, item, await this.sendOne(row, item));
      await sleep(this.deps.ports[kind]!.gapMs, undefined, { signal: this.stopping.signal }).catch(() => undefined);
    }
  }

  /** The batch whose turn it is: they take turns, so a long one does not hold a short one back. */
  private next(kind: BatchKind, passed: ReadonlySet<string>): BatchRow | null {
    const now = this.at();
    const due = this.store.inStates(kind, ['sending']).filter((b) => !passed.has(b.id) && (b.next_at === null || b.next_at <= now));
    const row = due.sort((a, b) => (this.turns.get(a.id) ?? 0) - (this.turns.get(b.id) ?? 0))[0] ?? null;
    if (row) this.turns.set(row.id, (this.turn += 1));
    return row;
  }

  private takeUpCutOff(kind: BatchKind): void {
    for (const item of this.store.cutOff(kind)) {
      // LINE tells a second request with the same retry key from a first (line/direct.ts): it is simply asked again,
      // unless the rest is not to be sent any more.
      const stopped = this.store.batch(item.batch_id)?.state === 'stopped';
      const known = kind === 'mail' || stopped ? this.deps.ports[kind]!.known(item.token) : null;
      if (known) this.settleKnown(item.batch_id, item.idx, known);
      else this.store.settle(item.batch_id, item.idx, 'waiting', this.at());
      if (stopped) this.finish(item.batch_id, ['stopped']);
    }
  }

  private settleKnown(id: string, idx: number, known: KnownOutcome): void {
    this.store.settle(id, idx, known.kind, this.at(), known.kind === 'sent' ? { ref: known.ref } : { error: known.reason });
  }

  private async sendOne(row: BatchRow, item: BatchItemRow): Promise<SendOutcome> {
    const stop = this.deps.origin?.stopReason(row.submit_token);
    if (stop) return { kind: 'blocked', reason: stop };
    const author = this.deps.people.lookup(row.author_id);
    if (!author || author.disabled) return { kind: 'blocked', reason: '書いた人のアカウントが利用できないため、送信を止めました。' };
    if (row.approval === 1 && row.decided_by === null) return { kind: 'blocked', reason: '承認した人の記録が無いため、送信を止めました。システム課に連絡してください。' };
    const recipient = JSON.parse(item.recipient_json) as string[];
    const options = JSON.parse(row.options_json) as BatchOptions;
    try {
      if (row.kind === 'line') {
        const line = options.line!;
        return await this.deps.ports.line!.send({ token: item.token, author, accountId: row.box_id, conversationId: recipient[0]!, body: item.body, imageIds: line.imageIds, fileIds: line.fileIds, until: line.until });
      }
      const mail = options.mail!;
      const files = this.store.fileContents(row.id).map((f) => ({ filename: f.filename, contentType: f.content_type, content: f.content }));
      const approver = row.approval === 1 ? { approver: row.decided_by ? (this.deps.people.lookup(row.decided_by) ?? null) : null } : {};
      return await this.deps.ports.mail!.send({ token: item.token, author, ...approver, mailboxId: row.box_id, to: recipient, cc: mail.cc, bcc: mail.bcc, replyTo: mail.replyTo, replyDue: mail.replyDue, subject: item.subject, body: item.body, files, now: new Date(this.deps.now()), dueFrom: new Date(row.created_at), ...(mail.automated ? { automated: true } : {}) });
    } catch {
      return { kind: 'later', reason: '送信の途中で問題が起きました。' };
    }
  }

  private record(id: string, item: BatchItemRow, answer: SendOutcome): void {
    const now = this.at();
    const streak = this.streaks.get(id) ?? { refused: 0, later: 0, wait: 0 };
    this.streaks.set(id, streak);
    const row = this.store.batch(id)!;
    const asked = this.asked(row);
    // The rest was stopped while it was being handed over, or a person is to send it anew (gas.ts): one that may have
    // gone out is neither of those.
    const over = asked ? answer.kind === 'failed' || answer.kind === 'blocked' : row.state === 'stopped' && (answer.kind === 'later' || answer.kind === 'blocked');
    const outcome = over ? (this.deps.ports[row.kind]!.known(item.token) ?? answer) : answer;
    if (asked && (outcome.kind === 'failed' || outcome.kind === 'blocked')) {
      this.fresh(id);
      this.turns.delete(id);
      if (this.giveBack(row, null, ['sending'], outcome.reason, { actorId: APP_ACTOR, action: 'given_back', detail: outcome.reason })) this.deps.origin!.tookBack(row);
      return;
    }
    // One in doubt stays the next: it is asked again while LINE still knows its key, and no second one gets in doubt.
    const others = (this.putOff.get(id) ?? []).filter((idx) => idx !== item.idx);
    this.putOff.set(id, outcome.kind === 'later' && !outcome.inDoubt ? [...others, item.idx] : others);
    switch (outcome.kind) {
      case 'sent':
        this.store.settle(id, item.idx, 'sent', now, { ref: outcome.ref });
        this.streaks.delete(id);
        if (row.reason !== null) this.store.setWait(id, null, null);
        break;
      case 'later': {
        this.store.settle(id, item.idx, 'waiting', now, { error: outcome.reason });
        streak.later += 1;
        streak.wait = streak.wait === 0 ? RETRY_FIRST_MS : Math.min(streak.wait * 2, RETRY_LAST_MS);
        this.store.setWait(id, outcome.reason, new Date(this.deps.now() + streak.wait).toISOString());
        if (streak.later === TELL_AFTER && row.state === 'sending') this.tellTrouble(row, `${outcome.reason}間をあけて、自動で送信を続けます。`);
        return;
      }
      case 'failed':
      case 'unknown':
        this.store.settle(id, item.idx, outcome.kind, now, { error: outcome.reason });
        streak.refused += 1;
        if (streak.refused >= REFUSALS_TO_PAUSE && this.store.counts(id).waiting > 0) this.pauseByApp(id, `続けて ${streak.refused} 件を送信できなかったため、一時停止しました。最後の理由：${outcome.reason}`);
        break;
      case 'blocked':
        this.store.settle(id, item.idx, 'waiting', now, { error: outcome.reason });
        this.pauseByApp(id, outcome.reason);
        return;
    }
    // Paused or stopped while its last message was being handed over: nothing is left to go on with.
    if (row.state === 'paused' || row.state === 'stopped') this.finish(id, [row.state]);
  }

  private pauseByApp(id: string, reason: string): void {
    if (!this.store.change(id, null, ['sending'], { state: 'paused', reason, next_at: null }, [{ actorId: APP_ACTOR, action: 'paused_by_app', detail: reason }], this.at())) return;
    this.streaks.delete(id);
    this.tellTrouble(this.store.batch(id)!, `一時停止しました。${reason}`);
  }

  /** Nothing waits any more: done, or stopped again when some are not to be sent. False: something still waits. */
  private finish(id: string, from: BatchState[] = ['sending']): boolean {
    const counts = this.store.counts(id);
    if (batchLeft(counts) > 0) return false;
    const rest = counts.canceled > 0;
    if (rest && from.includes('stopped')) return true;
    const at = this.at();
    const history: NewHistory = { actorId: APP_ACTOR, action: 'finished', detail: rest ? `残りの ${counts.canceled} 件は送信していません。` : null };
    if (!this.store.change(id, null, from, { state: rest ? 'stopped' : 'done', reason: null, next_at: null, finished_at: at }, [history], at, { dropFiles: !rest && counts.failed === 0 })) return false;
    this.fresh(id);
    this.turns.delete(id);
    if (counts.failed + counts.unknown > 0) {
      const parts = [...(counts.failed > 0 ? [`送信できなかった分が ${counts.failed} 件`] : []), ...(counts.unknown > 0 ? [`送信できたか確認できない分が ${counts.unknown} 件`] : [])];
      this.tellTrouble(this.store.batch(id)!, `${counts.sent} 件を送信しました。${parts.join('、')}あります。`);
    }
    return true;
  }
}

const mailOptions = (r: MailBatchRequest, automated = false): NonNullable<BatchOptions['mail']> => ({ cc: r.cc, bcc: r.bcc, replyTo: r.replyTo?.trim() || null, replyDue: r.replyDue, ...(automated ? { automated: true } : {}) });
const newFile = (f: OutgoingAttachment): NewFile => ({ filename: f.filename, content_type: f.contentType, size: f.content.length, content: f.content });
