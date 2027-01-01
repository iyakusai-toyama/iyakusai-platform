import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { BULLETIN_LIMITS, defaultBulletinEndsOn, type BulletinInput, type BulletinMetaResponse } from '../../shared/bulletin.js';
import { MAIL_APPROVAL_COMMENT_MAX } from '../../shared/mailbox.js';
import { sendAtFromLocal, sendAtLabel } from '../../shared/mailSchedule.js';
import { PROPOSAL_HOURS, PROPOSAL_KIND_LABELS, type McpProposalBody, type McpProposalView } from '../../shared/mcpProposals.js';
import { normalizeBulletinInput } from '../bulletin/routes.js';
import { DomainError, type User } from '../domain/types.js';
import type { MailForAssistants } from '../mailbox/routes.js';
import { registerConfirmAdminTools } from './confirm-admin-tools.js';
import { registerConfirmBooksTools } from './confirm-books-tools.js';
import { registerConfirmInvoiceTools } from './confirm-invoice-tools.js';
import { registerConfirmLineTools } from './confirm-line-tools.js';
import type { McpProposals, McpProposalState } from './proposals.js';
import { READ_ONLY, WRITES, refusalOf, type RunTool } from './tool-kit.js';

// 確認待ちを作る (confirm:prepare, 2027-01-01, ../../../docs/mcp.md §5.9): a notice for the board, and the decision on a mail
// that waits for an approval, prepared for the member to press on the screen (shared/mcpProposals.ts); the decisions about
// money are in confirm-books-tools.ts, confirm-invoice-tools.ts and confirm-line-tools.ts, and those about the committee's
// organization, settings and permissions in confirm-admin-tools.ts. A tool here checks
// what it can (the member may post, the mail still waits in the version that was read) and puts one proposal before the
// member. It posts, approves, returns and sends nothing, and no tool presses.

const PRESS = `委員が、アプリのホームの「AI からの確認待ち」で内容を確かめて押すまで、何も起きません（${PROPOSAL_HOURS} 時間で消えます）。「実行しました」とは伝えず、画面で押すよう利用者（委員）に伝えてください。`;
const STATE_LABELS: Record<McpProposalState, string> = { waiting: '確認待ち', changed: '対象がもう済んだか、変わった（画面には出ない）', expired: '時間切れ', done: '委員が実行した', dismissed: '委員が取りやめた' };

export interface ConfirmToolDeps {
  server: McpServer;
  run: RunTool;
  read: (url: string) => Promise<{ status: number; body: unknown }>;
  proposals: McpProposals;
  discordUserId: string;
  clientName: string;
  /** The requests that wait for an approval, with the member who reads them; null: none here, or not without mail:outgoing. */
  approvals: { of: NonNullable<MailForAssistants['approvals']>; reader: User } | null;
  /** The books are here and the connection reads them (books:read): the decisions about money too. */
  books: boolean;
  /** … and the invoices, with the payers' names (books:records). */
  invoices: boolean;
  /** … and the lines of the bank's statement (books:read with books:write, as they are read). */
  lines: boolean;
  /** The connection reads 組織と設定 (admin:read): a member's departments, 機能の設定 and the permissions too. */
  admin: boolean;
  clock: () => string;
  origin: string;
}

export function registerConfirmTools({ server, run, read, proposals, discordUserId, clientName, approvals, books, invoices, lines, admin, clock, origin }: ConfirmToolDeps): void {
  const prepared = (p: McpProposalView, shown: Record<string, unknown>) => ({ confirmId: p.id, what: PROPOSAL_KIND_LABELS[p.body.kind], state: STATE_LABELS.waiting, ...shown, expiresAt: p.expiresAt, openOnScreen: `${origin}/#/home`, next: PRESS });

  server.registerTool(
    'confirm_list',
    {
      title: '確認待ちの状況',
      description: 'この委員のために作った確認待ち（この 2 日の分）が、今どうなっているかを返します。中身は返しません。',
      annotations: READ_ONLY,
    },
    async () => run('confirm_list', undefined, () => ({ confirmations: proposals.states(discordUserId).map((p) => ({ confirmId: p.id, what: PROPOSAL_KIND_LABELS[p.kind], state: STATE_LABELS[p.state], createdAt: p.createdAt, endedAt: p.endedAt })) })),
  );

  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  server.registerTool(
    'board_prepare_post',
    {
      title: '掲示板への投稿を用意する',
      description: `掲示板のお知らせ 1 件を用意して、委員の画面の確認待ちに入れます。投稿はしません。${PRESS}`,
      inputSchema: z.object({
        title: z.string().min(1).max(BULLETIN_LIMITS.title).describe('件名（1 行）'),
        body: z.string().max(BULLETIN_LIMITS.body).describe('本文（改行はそのまま。書式は使えません）'),
        important: z.boolean().optional().describe('重要の印（ホームの上に出続ける。既定は付けない）'),
        departments: z.array(z.string().min(1).max(BULLETIN_LIMITS.department)).max(BULLETIN_LIMITS.departments).optional().describe('あて先の部局の名前。省くか空なら全委員'),
        startsOn: day.nullable().optional().describe('掲載を始める日（YYYY-MM-DD）。省くと、投稿したとき'),
        endsOn: day.nullable().optional().describe('掲載の最後の日。省くと画面と同じく 2 週間後、null なら終わりなし'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('board_prepare_post', undefined, async () => {
        const res = await read('/api/bulletin/meta');
        if (res.status !== 200) throw refusalOf(res, '掲示板を確かめられませんでした。');
        const meta = res.body as BulletinMetaResponse;
        if (!meta.enabled || !meta.canPost) throw new DomainError('forbidden', '掲示板を使っていないか、このアカウントでは投稿できません。');
        const unknown = (args.departments ?? []).filter((d) => !meta.departments.includes(d));
        if (unknown.length > 0) throw new DomainError('validation', `部局の名前が見つかりません：${unknown.join('、')}。使える名前：${meta.departments.join('、')}`, { field: 'departments' });
        const notice: BulletinInput = normalizeBulletinInput({ title: args.title, body: args.body, important: args.important ?? false, departments: args.departments ?? [], startsOn: args.startsOn ?? null, endsOn: args.endsOn === undefined ? defaultBulletinEndsOn(args.startsOn ?? meta.today) : args.endsOn }, meta.today);
        return prepared(proposals.add(discordUserId, { kind: 'board_post', notice }, clientName), { notice: { ...notice, departments: notice.departments.length > 0 ? notice.departments : '全委員' } });
      }),
  );

  const kit = { server, run, read, press: PRESS, propose: (body: McpProposalBody, shown: Record<string, unknown>) => prepared(proposals.add(discordUserId, body, clientName), shown) };
  if (books) registerConfirmBooksTools(kit);
  if (lines) registerConfirmLineTools(kit);
  if (invoices) registerConfirmInvoiceTools(kit);
  if (admin) registerConfirmAdminTools(kit);

  if (!approvals) return;
  server.registerTool(
    'mail_prepare_decision',
    {
      title: '承認待ちのメールの承認・差し戻しを用意する',
      description: `承認待ちのメール 1 件の承認（送信か、日時を決めた予約）か差し戻しを用意して、委員の画面の確認待ちに入れます。承認も送信も差し戻しもしません。その受信箱を校閲する委員の接続だけが使えます。personalInformationMode の付いたメール（個人情報送信モード）は用意できません（画面で行います）。${PRESS}`,
      inputSchema: z.object({
        approvalId: z.string().regex(/^ar_[0-9a-f]{16}$/).describe('mail_list_approvals の approvalId'),
        expectedVersion: z.number().int().min(1).describe('mail_get_approval で読んだときの version'),
        decision: z.enum(['approve', 'return']).describe('approve=承認する、return=差し戻す'),
        sendAt: z.string().max(40).nullable().optional().describe('承認のとき：送る日時（日本時間。例 2027-01-04T09:00）。null ならすぐ送る。省くと、書いた人の希望日時（無ければすぐ）'),
        comment: z.string().max(MAIL_APPROVAL_COMMENT_MAX).optional().describe('承認なら書いた人への申し送り（任意）、差し戻しなら理由（必須）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('mail_prepare_decision', args.approvalId, () => {
        const now = new Date(clock());
        const d = approvals.of.get(approvals.reader, args.approvalId, now);
        if (d.state !== 'pending' || !d.canReview) throw new DomainError('forbidden', 'このメールは承認待ちでないか、このアカウントでは承認・差し戻しができません。');
        // Its text is kept from assistants (outgoing-tools.ts), so what it would decide on is nothing it has read.
        if (d.message.privateSend) throw new DomainError('forbidden', '個人情報送信モードのメールは、AI の接続からは用意できません。委員がメールの画面で確かめて、承認・差し戻しをします。');
        if (d.version !== args.expectedVersion) throw new DomainError('conflict', 'このメールは、読んだあとに変わっています。mail_get_approval で読み直してください。');
        const comment = (args.comment ?? '').trim();
        const mail = { subject: d.subject, to: d.to };
        if (args.decision === 'return') {
          if (!comment) throw new DomainError('validation', '差し戻しには理由が要ります。', { field: 'comment' });
          return prepared(proposals.add(discordUserId, { kind: 'mail_return', approvalId: d.id, expectedVersion: d.version, comment }, clientName), { mail, comment });
        }
        const wished = args.sendAt === undefined ? (d.sendAt ?? null) : args.sendAt === null ? null : sendAtFromLocal(args.sendAt);
        if (typeof args.sendAt === 'string' && !wished) throw new DomainError('validation', '送る日時は 2027-01-04T09:00 の形の、実在する日時（日本時間）で指定してください。', { field: 'sendAt' });
        if (wished && Date.parse(wished) <= now.getTime()) throw new DomainError('validation', '送る日時は、今より後にしてください。', { field: 'sendAt' });
        return prepared(proposals.add(discordUserId, { kind: 'mail_approve', approvalId: d.id, expectedVersion: d.version, sendAt: wished, comment }, clientName), { mail, sendAt: wished ? sendAtLabel(wished, now) : 'すぐ送る', ...(comment ? { comment } : {}) });
      }),
  );
}
