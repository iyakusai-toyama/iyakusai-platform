import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ReceiptView } from '../../../shared/api.js';
import { BOOKS_LIMITS, receiptName, sniffReceiptType } from '../../../shared/books.js';
import { FILEBOX_FEATURE, type FileboxFields, type MailFileboxSent, type MailFileboxSentResponse, type MailFileboxView } from '../../../shared/books-filebox.js';
import { namesAddress } from '../../../shared/mailAddress.js';
import { DomainError, type User } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { fileboxPdfPages } from './pdf.js';
import type { FileboxRow, FileboxStore } from './store.js';

// 会計に渡す on a mail's attachment (2026-12-26, 会計とUIの見直し §5): a bill or a receipt that came by mail goes into 証憑
// in one press, instead of being saved to the device and put in again.
// - The file is copied here, from the mail to the box; the browser only names it. Who may: 証憑を入れる (会計の確定 holds
//   it too), and the mail must be open to them now, under the mail's own lock. So the paths are the mail's, and the 12
//   hour confirmation of the 会計 tab (http/confirm-gate.ts) is not asked: nothing of the books is read, only the number.
// - An attachment goes in once (`origin_ref`, as the intake keeps where a file came from). Everyone who reads the mail
//   sees that it was handed over, by whom and its number, so that two people do not both do it.
// - The mail's subject and the sender's name go into the memo: 会計課 finds the mail again from the file.

/** The mail of this server, as the request may read it now (its lock and its grants; both throw as the mail's own routes do). */
export interface MailFiles {
  mail(request: FastifyRequest, receiptId: string): ReceiptView;
  file(request: FastifyRequest, receiptId: string, attachmentId: string): Buffer;
}

export interface FromMailHelpers {
  files: FileboxStore;
  refusing: <T>(fn: () => T) => T;
}

const mailParams = z.strictObject({ receiptId: z.string().regex(/^rc_[\w-]{1,80}$/) });
const sendBody = z.strictObject({ attachmentId: z.string().regex(/^att\d{1,3}$/) });

const refOf = (receiptId: string, attachmentId: string) => `mail:${receiptId}:${attachmentId}`;

const cut = (text: string, max: number) => {
  const chars = [...text.normalize('NFC').replace(/\s+/g, ' ').trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : chars.join('');
};

/** The most of a subject and of a sender's name in the memo: far more than a mail has, and together under FILEBOX_LIMITS.memo. */
const SUBJECT_MAX = 1500;
const SENDER_MAX = 200;

/**
 * 「件名」（差出人） of the mail, whole (one longer than any real one ends with 「…」). The address is left out: the memo is
 * read by more people than the mail. So is a sender whose address could not be read: its name holds the address as written.
 */
export function mailMemo(mail: Pick<ReceiptView, 'subject' | 'from' | 'originalFrom'>): string {
  const author = mail.originalFrom ?? mail.from;
  const sender = author.address === '' && namesAddress(author.name ?? '') ? '' : cut(author.name ?? '', SENDER_MAX);
  return `メール「${cut(mail.subject, SUBJECT_MAX)}」${sender ? `（${sender}）` : ''}の添付`;
}

export function registerFileboxFromMailRoutes(app: FastifyInstance, ctx: BooksRouteContext, h: FromMailHelpers): void {
  const { deps } = ctx;
  const mails = deps.mailFiles;
  if (!mails) return;
  const { files } = h;

  const sentOf = (user: User, attachmentId: string, row: FileboxRow): MailFileboxSent => ({
    attachmentId,
    no: row.no,
    byName: ctx.nameOf(row.created_by),
    at: row.created_at,
    canOpen: ctx.can(user, 'accounting.view') || (row.created_by === user.id && ctx.can(user, 'accounting.filebox')),
  });

  app.get('/api/receipts/:receiptId/filebox', async (request): Promise<MailFileboxView> => {
    const user = ctx.member(request);
    const { receiptId } = deps.parse(mailParams, request.params);
    const mail = mails.mail(request, receiptId);
    ctx.requireFeature(FILEBOX_FEATURE);
    return {
      canSend: ctx.can(user, 'accounting.filebox'),
      sent: mail.attachments.flatMap((a) => {
        const row = files.itemOfOrigin(refOf(receiptId, a.id));
        return row ? [sentOf(user, a.id, row)] : [];
      }),
    };
  });

  app.post('/api/receipts/:receiptId/filebox', async (request, reply): Promise<MailFileboxSentResponse> => {
    const user = ctx.member(request);
    const { receiptId } = deps.parse(mailParams, request.params);
    const { attachmentId } = deps.parse(sendBody, request.body);
    const mail = mails.mail(request, receiptId);
    ctx.requireFeature(FILEBOX_FEATURE);
    if (!ctx.can(user, 'accounting.filebox')) throw new DomainError('forbidden', '証憑を入れる権限がありません。権限管理者に「証憑を入れる」の権限を依頼してください。');
    const data = mails.file(request, receiptId, attachmentId);
    const ref = refOf(receiptId, attachmentId);
    const already = (): MailFileboxSentResponse | null => {
      const row = files.itemOfOrigin(ref);
      return row ? { sent: sentOf(user, attachmentId, row), already: true } : null;
    };
    const known = already();
    if (known) return known;
    if (data.length > BOOKS_LIMITS.receiptBytes) throw new DomainError('validation', `会計に渡せるのは ${BOOKS_LIMITS.receiptBytes / 1024 / 1024} MB までのファイルです。`);
    const type = sniffReceiptType(data);
    if (!type) throw new DomainError('validation', '会計に渡せるのは写真（JPEG・PNG・WebP）か PDF だけです。このファイルは中身がどちらでもありません。');
    const pages = type === 'application/pdf' ? await fileboxPdfPages(data) : null;
    // Someone else may have pressed while the PDF was read.
    const meanwhile = already();
    if (meanwhile) return meanwhile;
    const filename = mail.attachments.find((a) => a.id === attachmentId)?.filename ?? '';
    const fields: FileboxFields = { kind: null, docDate: null, amountYen: null, partner: '', memo: mailMemo(mail) };
    const row = h.refusing(() => files.add({ name: receiptName(filename, type), type, data }, fields, user.id, deps.clock(), null, ref, pages));
    ctx.changed();
    reply.code(201);
    return { sent: sentOf(user, attachmentId, row), already: false };
  });
}
