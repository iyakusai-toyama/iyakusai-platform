import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAIL_APPROVAL_COMMENT_MAX, MAIL_APPROVAL_NOTE_MAX, MAIL_APPROVALS_DONE_STEP, MAIL_ATTACHMENTS_MAX, MAIL_BODY_MAX, MAIL_SUBJECT_MAX, RECIPIENT_MAX } from '../../shared/mailbox.js';
import { DUE_DATE_PATTERN } from '../../shared/mailDue.js';
import type { User } from '../domain/types.js';
import { attachmentDisposition } from '../http/content-disposition.js';
import type { MailApprovals } from './approval.js';
import type { OutgoingAttachment } from './compose.js';

// Routes of the approval before sending (2026-11-11). They exist only when sending is set up, and pass the same
// gate as the other mail routes (sign-in, the trial list, the idle limit).

export interface ApprovalRouteDeps {
  approvals: MailApprovals;
  /** The mail reader of this request (routes.ts); `use` marks mail as used on this device. */
  reader: (request: FastifyRequest, use: boolean) => User;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
  now: () => number;
  /** The "message" part and the files of a multipart send form (routes.ts). */
  readForm: (request: FastifyRequest) => Promise<{ message: unknown; files: OutgoingAttachment[] }>;
  /** A request was made or made again with this send token (its draft goes, 2026-12-04). */
  onAsked?: (user: User, clientToken: string) => void;
}

const requestParams = z.strictObject({ id: z.string().regex(/^ar_[0-9a-f]{16}$/) });
const attachmentParams = z.strictObject({ id: z.string().regex(/^ar_[0-9a-f]{16}$/), idx: z.coerce.number().int().min(0).max(MAIL_ATTACHMENTS_MAX - 1) });
/** 「続きを読む」 asks for the finished ones again, with more of them. */
const listQuery = z.strictObject({ done: z.coerce.number().int().min(1).max(100_000).default(MAIL_APPROVALS_DONE_STEP) });
// The size of a request, as in routes.ts: how many recipients one mail may have is said by the send's own check.
const recipientList = z.array(z.string().max(RECIPIENT_MAX)).max(1000);
const keptAttachments = z.array(z.number().int().min(0).max(MAIL_ATTACHMENTS_MAX - 1)).max(MAIL_ATTACHMENTS_MAX).optional();
const mail = {
  to: recipientList,
  cc: recipientList,
  bcc: recipientList,
  subject: z.string().max(MAIL_SUBJECT_MAX * 2),
  body: z.string().max(MAIL_BODY_MAX * 2),
};
const version = z.number().int().min(1);
/** An instant in UTC ("2026-12-31T15:00:00.000Z"); approval.ts checks that it is a real one, still ahead. */
export const sendAtBody = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/);
/** 個人情報送信モード (2026-12-31), optional: absent or null for any other mail. */
export const privateSendBody = z.strictObject({ memo: z.string() });
const submitBody = z.strictObject({
  ...mail,
  clientToken: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  mailboxId: z.string().min(1).max(40).regex(/^[a-z0-9-]+$/),
  replyToReceiptId: z.string().regex(/^rc_[0-9a-f]{16}$/).nullable(),
  markThreadDone: z.boolean(),
  replyTo: z.string().max(RECIPIENT_MAX).nullable().optional(),
  replyDue: z.string().regex(DUE_DATE_PATTERN).nullable().optional(),
  sendAt: sendAtBody.nullable().optional(),
  privateSend: privateSendBody.nullable().optional(),
  note: z.string().max(MAIL_APPROVAL_NOTE_MAX * 2),
  expectedVersion: version.optional(),
  keepAttachments: keptAttachments,
  direct: z.boolean().optional(),
});
const editBody = z.strictObject({ ...mail, expectedVersion: version, replyTo: z.string().max(RECIPIENT_MAX).nullable(), replyDue: z.string().regex(DUE_DATE_PATTERN).nullable(), keepAttachments: keptAttachments });
const versionBody = z.strictObject({ expectedVersion: version });
// sendAt is absent from a screen opened before the scheduled send (2026-12-31).
const approveBody = z.strictObject({ expectedVersion: version, sendAt: sendAtBody.nullable().optional(), comment: z.string().max(MAIL_APPROVAL_COMMENT_MAX * 2).optional() });
const scheduleBody = z.strictObject({ expectedVersion: version, sendAt: sendAtBody.nullable() });
const returnBody = z.strictObject({ expectedVersion: version, comment: z.string().max(MAIL_APPROVAL_COMMENT_MAX * 2) });

/** The routes with a JSON body or none. */
export function registerApprovalRoutes(app: FastifyInstance, deps: ApprovalRouteDeps): void {
  const { approvals, reader, parse } = deps;
  const at = () => new Date(deps.now());

  app.get('/api/mail/approvals', async (request) => {
    const user = reader(request, true);
    return approvals.list(user, at(), parse(listQuery, request.query).done);
  });

  app.get('/api/mail/approvals/:id', async (request) => {
    const user = reader(request, true);
    return approvals.get(user, parse(requestParams, request.params).id, at());
  });

  app.get('/api/mail/approvals/:id/attachments/:idx', async (request, reply) => {
    const user = reader(request, true);
    const { id, idx } = parse(attachmentParams, request.params);
    const file = approvals.attachment(user, id, idx);
    // Always a download, never rendered by the app's origin (as the attachments of received mail).
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', attachmentDisposition(file.filename, 'attachment.bin'));
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return reply.send(file.content);
  });

  app.post('/api/mail/approvals/:id/approve', async (request) => {
    const user = reader(request, true);
    const { sendAt, comment, expectedVersion } = parse(approveBody, request.body);
    return approvals.approve(user, parse(requestParams, request.params).id, { expectedVersion, ...(sendAt !== undefined ? { sendAt } : {}), ...(comment !== undefined ? { comment } : {}) }, at());
  });

  // Scheduled mail (2026-12-31): another time or now, and cancelling it.
  app.post('/api/mail/approvals/:id/schedule', async (request) => {
    const user = reader(request, true);
    return approvals.schedule(user, parse(requestParams, request.params).id, parse(scheduleBody, request.body), at());
  });

  app.post('/api/mail/approvals/:id/unschedule', async (request) => {
    const user = reader(request, true);
    return approvals.unschedule(user, parse(requestParams, request.params).id, parse(versionBody, request.body).expectedVersion, at());
  });

  app.post('/api/mail/approvals/:id/return', async (request) => {
    const user = reader(request, true);
    const body = parse(returnBody, request.body);
    return approvals.returnToAuthor(user, parse(requestParams, request.params).id, body.expectedVersion, body.comment, at());
  });

  app.post('/api/mail/approvals/:id/withdraw', async (request) => {
    const user = reader(request, true);
    return approvals.withdraw(user, parse(requestParams, request.params).id, parse(versionBody, request.body).expectedVersion, at());
  });
}

/** The routes that carry files: registered in the scope that has the multipart parser (routes.ts). */
export function registerApprovalFormRoutes(scope: FastifyInstance, deps: ApprovalRouteDeps, bodyLimit: number): void {
  const { approvals, reader, parse } = deps;

  scope.post('/api/mail/approvals', { bodyLimit }, async (request, reply) => {
    const user = reader(request, true);
    const { message, files } = await deps.readForm(request);
    const body = parse(submitBody, message);
    const detail = approvals.submit(user, body, files, new Date(deps.now()));
    deps.onAsked?.(user, body.clientToken);
    return reply.code(201).send(detail);
  });

  scope.put('/api/mail/approvals/:id', { bodyLimit }, async (request) => {
    const user = reader(request, true);
    const { id } = parse(requestParams, request.params);
    const { message, files } = await deps.readForm(request);
    const body = parse(submitBody, message);
    const detail = await approvals.resubmit(user, id, body, files, new Date(deps.now()));
    deps.onAsked?.(user, body.clientToken);
    return detail;
  });

  // A reviewer's change: JSON when no file is added (the only form until 2026-12-31), else the same form as above.
  scope.patch('/api/mail/approvals/:id', { bodyLimit }, async (request) => {
    const user = reader(request, true);
    const { id } = parse(requestParams, request.params);
    const { message, files } = request.isMultipart() ? await deps.readForm(request) : { message: request.body, files: [] };
    return approvals.edit(user, id, parse(editBody, message), files, new Date(deps.now()));
  });
}
