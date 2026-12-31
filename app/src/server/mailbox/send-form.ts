import type { FastifyRequest } from 'fastify';
import { MAIL_ATTACHMENTS_MAX } from '../../shared/mailbox.js';
import { DomainError } from '../domain/types.js';
import { HttpError } from '../http/http-error.js';
import type { OutgoingAttachment } from './compose.js';

// The multipart form of a mail: the "message" part (JSON) and the "attachments" files. The mail screens' send and
// approval (routes.ts) and the batches (connect/routes.ts) read it the same way.

// eslint-disable-next-line no-control-regex
const FILENAME_CONTROL = /[\u0000-\u001f\u007f]/g;
// 255: the longest name a file can have, so its extension is never cut off.
const attachmentName = (name: string | undefined) => (name ?? '').replace(FILENAME_CONTROL, '').replace(/[\\/]/g, '_').trim().slice(0, 255) || 'attachment';
const attachmentType = (type: string | undefined) => {
  const t = (type ?? '').toLowerCase().trim();
  return /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/.test(t) ? t : 'application/octet-stream';
};

export interface SendFormLimits {
  /** The files together. */
  attachmentBytes: number;
  /** The "message" part. */
  messageBytes: number;
  /** Said when the "message" part is longer. */
  tooLong?: string;
}

/** For @fastify/multipart, where the form's route is registered. */
export const sendFormParser = (limits: SendFormLimits) => ({
  limits: { fileSize: limits.attachmentBytes, files: MAIL_ATTACHMENTS_MAX, fields: 1, fieldSize: limits.messageBytes, parts: MAIL_ATTACHMENTS_MAX + 1 },
});

/** The route's bodyLimit. */
export const sendFormBytes = (limits: SendFormLimits) => limits.attachmentBytes + limits.messageBytes + 512 * 1024;

const megabytes = (bytes: number) => Math.floor(bytes / 1024 / 1024);

/** Multipart errors of the form, as validation answers the screen shows. */
function formError(err: unknown, limits: SendFormLimits): never {
  if (err instanceof DomainError || err instanceof HttpError) throw err;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'FST_REQ_FILE_TOO_LARGE' || code === 'FST_FILES_LIMIT' || code === 'FST_PARTS_LIMIT') {
    throw new DomainError('validation', `添付ファイルは ${MAIL_ATTACHMENTS_MAX} 個・合わせて ${megabytes(limits.attachmentBytes)} MB までです。`, { field: 'attachments' });
  }
  throw new DomainError('validation', '送信データを読み取れませんでした。画面を再読み込みしてから、もう一度送信してください。');
}

export async function readSendForm(request: FastifyRequest, limits: SendFormLimits): Promise<{ message: unknown; files: OutgoingAttachment[] }> {
  if (!request.isMultipart()) throw new DomainError('validation', 'multipart/form-data 形式で送信してください。');
  let message: unknown;
  const files: OutgoingAttachment[] = [];
  let total = 0;
  try {
    for await (const part of request.parts()) {
      if (part.fieldname === 'message' && part.type === 'field' && part.valueTruncated && limits.tooLong) throw new DomainError('validation', limits.tooLong);
      if (part.fieldname === 'message' && part.type === 'field' && message === undefined && !part.valueTruncated) {
        try {
          message = JSON.parse(String(part.value));
        } catch {
          throw new DomainError('validation', '送信データを読み取れませんでした。');
        }
      } else if (part.fieldname === 'attachments' && part.type === 'file') {
        const content = await part.toBuffer();
        total += content.length;
        if (total > limits.attachmentBytes) throw new DomainError('validation', `添付ファイルは合わせて ${megabytes(limits.attachmentBytes)} MB までです。`, { field: 'attachments' });
        files.push({ filename: attachmentName(part.filename), contentType: attachmentType(part.mimetype), content });
      } else {
        throw new DomainError('validation', '送信フィールドを確認してください。');
      }
    }
  } catch (err) {
    formError(err, limits);
  }
  if (message === undefined) throw new DomainError('validation', '送信データ（message）がありません。');
  return { message, files };
}
