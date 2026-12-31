import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { LIMITS } from '../../shared/api.js';
import { BATCHES_DONE_STEP, BATCH_ID_PATTERN, COLUMN_NAME_MAX, TABLE_CELL_MAX, TABLE_COLUMNS_MAX, TABLE_ROWS_MAX, type LineUsageResponse } from '../../shared/connect.js';
import { LINE_ATTACH_LIMITS } from '../../shared/line.js';
import { MAIL_APPROVAL_COMMENT_MAX, MAIL_APPROVAL_NOTE_MAX, MAIL_ATTACHMENTS_MAX, MAIL_BODY_MAX, MAIL_SUBJECT_MAX, RECIPIENT_MAX } from '../../shared/mailbox.js';
import { DUE_DATE_PATTERN } from '../../shared/mailDue.js';
import { DomainError, notFound, type User } from '../domain/types.js';
import { attachmentDisposition } from '../http/content-disposition.js';
import { readSendForm, sendFormBytes, sendFormParser, type SendFormLimits } from '../mailbox/send-form.js';
import { BATCH_ROUND_MS, type Batches } from './batches.js';
import { isGasToken } from './gas.js';
import type { LinePort } from './port.js';
import type { SheetSource } from './sheet-source.js';

// Routes of the tables and the batches (2026-12-31, ../../../docs/connect.md). They exist when connect.json is there and
// pass the same gate as the mail screens (sign-in, the trial list, the idle limit). Who may do what with a batch is
// decided in batches.ts; reading a spreadsheet needs a right to send mail or official LINE messages.

export interface ConnectRouteDeps {
  batches: Batches;
  /** Reads the spreadsheets shared with the app; null: only pasted tables (their rows never come here before a batch). */
  sheets: SheetSource | null;
  line: LinePort | null;
  /** The mail reader of this request (mailbox/routes.ts); `use` marks mail as used on this device. */
  reader: (request: FastifyRequest, use: boolean) => User;
  /** Whether this person writes mail or official LINE messages at all. */
  maySend: (user: User) => boolean;
  parse: <T>(schema: z.ZodType<T>, value: unknown) => T;
  /** The attachments of a mail batch together; null: no mail is sent on this server. */
  maxAttachmentBytes: number | null;
  /** A batch was made with this send token (its draft goes). */
  onMade?: (user: User, clientToken: string) => void;
  /** How often the lanes are looked at (tests). */
  roundMs?: number;
}

/** The rows of a batch as JSON: 5,000 rows of 800 bytes. */
const ROWS_BYTES = 4 * 1024 * 1024;
const ROWS_TOO_LONG = '表のデータが大きすぎて送信できませんでした。本文と件名に使う列を減らすか、行を分けてください。';

const shortId = z.string().min(1).max(40).regex(/^[a-z0-9-]+$/);
const version = z.number().int().min(1);
const batchParams = z.strictObject({ id: z.string().regex(BATCH_ID_PATTERN) });
const itemParams = z.strictObject({ id: z.string().regex(BATCH_ID_PATTERN), idx: z.coerce.number().int().min(0).max(TABLE_ROWS_MAX) });
const listQuery = z.strictObject({ kind: z.enum(['mail', 'line']), done: z.coerce.number().int().min(1).max(100_000).default(BATCHES_DONE_STEP) });
/** `watch`: the screen looks again by itself while a batch goes out, which does not count as using the mail. */
const detailQuery = z.strictObject({ watch: z.literal('1').optional() });
const accountParams = z.strictObject({ accountId: shortId });
const sheetBody = z.strictObject({ url: z.string().min(1).max(2000), tab: z.number().int().min(0).max(2 ** 31).optional() });
const versionBody = z.strictObject({ expectedVersion: version });
const commentText = z.string().max(MAIL_APPROVAL_COMMENT_MAX * 2);
const approveBody = z.strictObject({ expectedVersion: version, comment: commentText.optional() });
const returnBody = z.strictObject({ expectedVersion: version, comment: commentText });

const line = z.number().int().min(1).max(10_000_000);
const title = z.string().max(TABLE_CELL_MAX);
const cells = z.array(z.string().max(TABLE_CELL_MAX)).max(TABLE_COLUMNS_MAX);
// The size of a request, as in mailbox/routes.ts: how many recipients one mail may have is said by the send's own check.
const recipientList = z.array(z.string().max(RECIPIENT_MAX)).max(1000);
const table = {
  clientToken: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).refine((token) => !isGasToken(token)),
  source: z.string().max(400),
  // A repeated name has its number after it (columnNames).
  columns: z.array(z.string().min(1).max(COLUMN_NAME_MAX + 10)).max(TABLE_COLUMNS_MAX),
  skipped: z.array(z.strictObject({ line, title, reason: z.string().max(1000) })).max(TABLE_ROWS_MAX),
};
const mailBody = z.strictObject({
  ...table,
  mailboxId: shortId,
  rows: z.array(z.strictObject({ line, title, to: recipientList, cells })).max(TABLE_ROWS_MAX),
  subject: z.string().max(MAIL_SUBJECT_MAX * 2),
  body: z.string().max(MAIL_BODY_MAX * 2),
  cc: recipientList,
  bcc: recipientList,
  replyTo: z.string().max(RECIPIENT_MAX).nullable(),
  replyDue: z.string().regex(DUE_DATE_PATTERN).nullable(),
  note: z.string().max(MAIL_APPROVAL_NOTE_MAX * 2),
  expectedVersion: version.optional(),
  keepAttachments: z.array(z.number().int().min(0).max(MAIL_ATTACHMENTS_MAX - 1)).max(MAIL_ATTACHMENTS_MAX).optional(),
});
const lineBody = z.strictObject({
  ...table,
  accountId: shortId,
  rows: z.array(z.strictObject({ line, title, conversationId: z.string().regex(/^lc_[0-9a-f]{16}$/), cells })).max(TABLE_ROWS_MAX),
  body: z.string().max(LIMITS.noteMaxLength * 5),
  imageIds: z.array(z.string().regex(/^lmd_[0-9a-f]{16}$/)).max(LINE_ATTACH_LIMITS.imagesMax),
  fileIds: z.array(z.string().regex(/^lfl_[0-9a-f]{16}$/)).max(LINE_ATTACH_LIMITS.filesMax),
  publicDays: z.union([z.literal(1), z.literal(7), z.literal(30)]),
});

export function registerConnectRoutes(app: FastifyInstance, deps: ConnectRouteDeps): void {
  const { batches, sheets, reader, parse } = deps;

  app.post('/api/connect/sheet', async (request) => {
    const user = reader(request, true);
    if (!deps.maySend(user)) throw new DomainError('forbidden', 'シートを読み込めるのは、メールか公式LINE を送信できる人だけです。');
    const body = parse(sheetBody, request.body);
    if (!sheets) throw new DomainError('validation', 'このサーバーでは、スプレッドシートの URL から読み込めません。表をコピーして貼り付けてください。', { field: 'url' });
    return sheets.read(body);
  });

  app.get('/api/connect/batches', async (request) => {
    const user = reader(request, false);
    const { kind, done } = parse(listQuery, request.query);
    return batches.list(user, kind, done);
  });

  app.get('/api/connect/batches/:id', async (request) => {
    const user = reader(request, parse(detailQuery, request.query).watch === undefined);
    return batches.get(user, parse(batchParams, request.params).id);
  });

  app.get('/api/connect/batches/:id/checks', async (request) => {
    const user = reader(request, true);
    return batches.checks(user, parse(batchParams, request.params).id);
  });

  app.get('/api/connect/batches/:id/items/:idx', async (request) => {
    const user = reader(request, true);
    const { id, idx } = parse(itemParams, request.params);
    return batches.message(user, id, idx);
  });

  app.get('/api/connect/batches/:id/files/:idx', async (request, reply) => {
    const user = reader(request, true);
    const { id, idx } = parse(itemParams, request.params);
    const file = batches.file(user, id, idx);
    // Always a download, never rendered by the app's origin (as the attachments of received mail).
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Content-Disposition', attachmentDisposition(file.filename, 'attachment.bin'));
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    return reply.send(file.content);
  });

  app.post('/api/connect/batches/line', { bodyLimit: ROWS_BYTES }, async (request, reply) => {
    const user = reader(request, true);
    return reply.code(201).send(await batches.createLine(user, parse(lineBody, request.body)));
  });

  app.get('/api/connect/line/:accountId/usage', async (request): Promise<LineUsageResponse> => {
    const user = reader(request, true);
    if (!deps.line) throw notFound();
    return deps.line.usage(user, parse(accountParams, request.params).accountId);
  });

  const steps = {
    withdraw: (user: User, id: string, v: number) => batches.withdraw(user, id, v),
    pause: (user: User, id: string, v: number) => batches.pause(user, id, v),
    resume: (user: User, id: string, v: number) => batches.resume(user, id, v),
    stop: (user: User, id: string, v: number) => batches.stopRest(user, id, v),
    retry: (user: User, id: string, v: number) => batches.retryFailed(user, id, v),
  };
  for (const [name, step] of Object.entries(steps)) {
    app.post(`/api/connect/batches/:id/${name}`, async (request) => {
      const user = reader(request, true);
      return step(user, parse(batchParams, request.params).id, parse(versionBody, request.body).expectedVersion);
    });
  }
  app.post('/api/connect/batches/:id/approve', async (request) => {
    const user = reader(request, true);
    const body = parse(approveBody, request.body);
    return batches.approve(user, parse(batchParams, request.params).id, body.expectedVersion, body.comment);
  });
  app.post('/api/connect/batches/:id/return', async (request) => {
    const user = reader(request, true);
    const body = parse(returnBody, request.body);
    return batches.returnToAuthor(user, parse(batchParams, request.params).id, body.expectedVersion, body.comment);
  });

  if (deps.maxAttachmentBytes !== null) {
    const limits: SendFormLimits = { attachmentBytes: deps.maxAttachmentBytes, messageBytes: ROWS_BYTES, tooLong: ROWS_TOO_LONG };
    void app.register(async (scope) => {
      await scope.register(multipart, sendFormParser(limits));
      const bodyLimit = sendFormBytes(limits);
      scope.post('/api/connect/batches/mail', { bodyLimit }, async (request, reply) => {
        const user = reader(request, true);
        const { message, files } = await readSendForm(request, limits);
        const body = parse(mailBody, message);
        const detail = batches.createMail(user, body, files);
        deps.onMade?.(user, body.clientToken);
        return reply.code(201).send(detail);
      });
      scope.put('/api/connect/batches/:id/mail', { bodyLimit }, async (request) => {
        const user = reader(request, true);
        const { id } = parse(batchParams, request.params);
        const { message, files } = await readSendForm(request, limits);
        const body = parse(mailBody, message);
        const detail = batches.resubmit(user, id, body, files);
        deps.onMade?.(user, body.clientToken);
        return detail;
      });
    });
  }

  const every = setInterval(() => batches.tick(), deps.roundMs ?? BATCH_ROUND_MS);
  every.unref();
  // What a restart left goes on without waiting for the first round.
  app.addHook('onReady', async () => batches.tick());
  // Before the stores close: the message being handed over is waited for and its result kept.
  app.addHook('preClose', async () => {
    clearInterval(every);
    await batches.stop();
  });
}
