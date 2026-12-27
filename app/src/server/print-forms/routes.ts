import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PrintFormsResponse } from '../../shared/print-forms.js';
import type { ToolAccess } from '../bundled-tool/routes.js';
import { DomainError } from '../domain/types.js';
import { attachmentDisposition } from '../http/content-disposition.js';
import { readPrintForm, readPrintForms } from './store.js';

/**
 * 印刷 › 申請用紙 (2026-12-25): the list of blank forms and their PDFs, for committee members who are signed in (the same
 * people as GATCHAN and the envelope tool). Read only: the files are put in the folder from outside (store.ts).
 */

export interface PrintFormRoutesOptions {
  /** The folder of the forms; null or missing: there are none, and the screen shows nothing about them. */
  dir: string | null;
  access: (request: FastifyRequest) => ToolAccess;
}

export function registerPrintFormRoutes(app: FastifyInstance, options: PrintFormRoutesOptions): void {
  const requireMember = (request: FastifyRequest) => {
    const access = options.access(request);
    if (access === 'signed_out') throw new DomainError('unauthenticated', 'ログインしてください。');
    if (access !== 'member') throw new DomainError('forbidden', 'このアカウントでは使えません。');
  };

  // Said in the log once, not on every opening of the tab.
  let said = '';
  app.get('/api/print-forms', async (request): Promise<PrintFormsResponse> => {
    requireMember(request);
    const { forms, problems } = readPrintForms(options.dir);
    const now = problems.join(' ');
    if (now !== said && now) console.warn(`[print-forms] ${now}`);
    said = now;
    return { forms: forms.map(({ id, title, note, sides, fill }) => ({ id, title, note, sides, fill })), broken: problems.length > 0 };
  });

  app.get<{ Params: { id: string } }>('/api/print-forms/:id/file', async (request, reply) => {
    requireMember(request);
    const form = readPrintForm(options.dir, request.params.id);
    if (!form) throw new DomainError('not_found', '用紙が見つかりません。画面を読み込み直してください。');
    return reply
      .type('application/pdf')
      .header('Content-Disposition', attachmentDisposition(`${form.title}.pdf`, 'form.pdf'))
      .send(form.data);
  });
}
