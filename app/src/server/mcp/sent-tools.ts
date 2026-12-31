import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { LIMITS } from '../../shared/api.js';
import { MAIL_SENT_STATE_LABELS, type MailSentItem } from '../../shared/mailbox.js';
import type { User } from '../domain/types.js';
import type { MailForAssistants } from '../mailbox/routes.js';
import { MAIL_NOTICE, READ_ONLY, type RunTool } from './tool-kit.js';

// 送信箱, for an assistant to read (mail:read, 2027-01-01, ../../../docs/mcp.md §5): what the committee sent, newest
// first, as the screen lists it. The text is mail_get_thread's: what is listed here is in the threads the scope already
// reads. The exception is a mail sent in 個人情報送信モード (docs/mail-private.md), which is in no thread: only that it was
// sent, when and from where is given, never its subject, its recipients or the memo.

const VIA: Record<MailSentItem['via'], string> = { app: 'このアプリから', gmail: '委員会の Gmail から', personal: '委員のアドレスから' };

export function registerSentTools({ server, run, mail, reader }: { server: McpServer; run: RunTool; mail: MailForAssistants; reader: User }): void {
  server.registerTool(
    'mail_list_sent',
    {
      title: '送ったメールの一覧',
      description: [
        '委員会が送ったメールを、新しい順に返します（いつ・どの受信箱から・だれが書いたか・宛先・件名・届けられたか）。語句（件名・本文）、受信箱、自分が送ったもの、送れなかったかもしれないもので絞れます。',
        '本文は、threadId で mail_get_thread を使って読みます。personalInformationMode の付いたメール（個人情報送信モード）は、送ったことだけを返します（画面で見ます）。',
        MAIL_NOTICE,
      ].join('\n'),
      inputSchema: z.object({
        query: z.string().max(LIMITS.queryMaxLength).optional().describe('探す語句（空白で区切ると、すべてを含むもの）'),
        mailboxId: z.string().regex(/^[a-z0-9-]{1,40}$/).optional().describe('受信箱の ID（mail_list_mailboxes の mailboxId）'),
        mine: z.boolean().optional().describe('接続した委員が送ったものだけ'),
        problemsOnly: z.boolean().optional().describe('送れなかったもの・送れたか分からないものだけ'),
        page: z.number().int().min(1).max(1000).optional(),
        pageSize: z.number().int().min(1).max(50).optional(),
      }),
      annotations: READ_ONLY,
    },
    async (args) =>
      run('mail_list_sent', undefined, () => {
        const query = args.query?.trim();
        const list = mail.service.listSent(
          reader,
          { ...(query ? { q: query } : {}), ...(args.mailboxId ? { mailboxId: args.mailboxId } : {}), ...(args.mine ? { mine: '1' as const } : {}), ...(args.problemsOnly ? { state: 'problem' as const } : {}), page: args.page ?? 1, pageSize: args.pageSize ?? 20 },
          // The member an own address belongs to is the signatures' to say; here the name the mail gives stands.
          () => null,
        );
        return {
          notice: MAIL_NOTICE,
          total: list.total,
          page: list.page,
          pageSize: list.pageSize,
          sent: list.items.map((m) => ({
            at: m.at,
            state: MAIL_SENT_STATE_LABELS[m.state],
            from: m.mailbox?.name ?? null,
            via: VIA[m.via],
            sender: m.senderName,
            ...(m.privateSend
              ? { personalInformationMode: true }
              : { threadId: m.threadId, subject: m.subject, to: m.to, attachments: m.attachments, ...(m.replyTo ? { replyToThreadId: m.replyTo.threadId } : {}) }),
            recipients: m.recipients,
            ...(m.reason ? { reason: m.reason } : {}),
          })),
        };
      }),
  );
}
