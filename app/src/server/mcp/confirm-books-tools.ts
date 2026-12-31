import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ACCOUNT_ID, BOOKS_LIMITS, BooksValidationError, CLAIM_ID, validateNote, type AccountView, type BooksMe, type ClaimsOverview, type ClaimView } from '../../shared/books.js';
import { LEDGER_LIMITS, TX_ID, validateReason } from '../../shared/books-ledger.js';
import type { TxDetailResponse } from '../../shared/books-ledger-tx.js';
import { CLOSE_STATE_LABELS, MONTH, type MonthCloseView } from '../../shared/books-month-close.js';
import type { McpProposalBody } from '../../shared/mcpProposals.js';
import { DomainError } from '../domain/types.js';
import { WRITES, refusalOf, type RunTool } from './tool-kit.js';

// お金の確認待ち (confirm:prepare with books:read, 2027-01-01, ../../../docs/mcp.md §5.9): a claim's approval or return, a
// transaction's withdrawal and the close of a month, prepared for the member's press on the home screen. A tool here reads
// what the screen reads, says early what the route would refuse, and puts one proposal before the member. It writes
// nothing in the books. The press goes to the screen's own route, which checks everything again.

export interface ConfirmBooksToolDeps {
  server: McpServer;
  run: RunTool;
  read: (url: string) => Promise<{ status: number; body: unknown }>;
  /** Puts one before the member, and says so in words for the assistant (confirm-tools.ts). */
  propose: (body: McpProposalBody, shown: Record<string, unknown>) => Record<string, unknown>;
  /** What every description ends with: nothing happens before the press. */
  press: string;
}

export function registerConfirmBooksTools({ server, run, read, propose, press }: ConfirmBooksToolDeps): void {
  const get = async <T>(url: string, what: string): Promise<T> => {
    const res = await read(url);
    if (res.status !== 200) throw refusalOf(res, `${what}を読めませんでした。このサーバーで使っていないか、このアカウントでは見られません。`);
    return res.body as T;
  };
  /** Only one who may decide it on the screen has it prepared. */
  const editor = async (): Promise<void> => {
    if (!(await get<BooksMe>('/api/books/me', '会計')).canEdit) throw new DomainError('forbidden', '会計の「会計の確定」の権限が要ります。');
  };
  /** The words as the route will keep them (one line, its length), refused here as there. */
  const words = (field: string, make: () => string): string => {
    try {
      return make();
    } catch (err) {
      if (err instanceof BooksValidationError) throw new DomainError('validation', err.message, { field });
      throw err;
    }
  };
  const CHANGED = (tool: string) => new DomainError('conflict', `読んだあとに変わっています。${tool} で読み直してください。`);

  const version = z.number().int().min(1);

  server.registerTool(
    'claims_prepare_decision',
    {
      title: '立替の承認・差し戻しを用意する',
      description: `確認待ちの立替 1 件の承認か差し戻しを用意して、委員の画面の確認待ちに入れます。承認も差し戻しもしません。「会計の確定」の権限が要り、自分の立替と、自分が代わりに登録した立替は用意できません（ほかの人が行います）。領収書の中身は AI からは読めないので、金額と領収書が合っているかは確かめたと言わず、画面で見るよう伝えてください。${press}`,
      inputSchema: z.object({
        claimId: z.string().regex(CLAIM_ID).describe('books_list_claims の claimId（submitted のもの）'),
        expectedVersion: version.describe('books_list_claims で読んだときの version'),
        decision: z.enum(['approve', 'return']).describe('approve=承認して帳簿に登録する、return=差し戻す'),
        categoryId: z.string().regex(ACCOUNT_ID).optional().describe('承認のとき：支出の科目（books_list_accounts の accountId）。省くと、申請に付いている科目'),
        reason: z.string().max(BOOKS_LIMITS.note).optional().describe('差し戻しのとき：理由（必須。申請した人に見えます）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('claims_prepare_decision', args.claimId, async () => {
        await editor();
        const { claim: c } = await get<{ claim: ClaimView }>(`/api/books/claims/${args.claimId}`, '立替の申請');
        if (c.version !== args.expectedVersion) throw CHANGED('books_list_claims');
        if (c.state !== 'submitted') throw new DomainError('conflict', `この申請は確認待ちではありません（${c.stateLabel}）。`);
        if (c.mine || c.recordedByMe) throw new DomainError('forbidden', '自分の立替と、自分が代わりに登録した立替は、「会計の確定」の権限があるほかの人が承認・差し戻しをします。');
        const claim = { number: c.number, claimant: c.claimantName, amountYen: c.amountYen, spentOn: c.spentOn, payee: c.payee, purpose: c.purpose, receipts: c.receipts.length };
        if (args.decision === 'return') {
          const note = words('reason', () => validateNote(args.reason ?? '', '差し戻しの理由'));
          if (!note) throw new DomainError('validation', '差し戻しには理由が要ります（申請した人に見えます）。', { field: 'reason' });
          return propose({ kind: 'claim_reject', claimId: c.id, expectedVersion: c.version, note }, { claim, reason: note });
        }
        const { accounts } = await get<ClaimsOverview & { accounts: AccountView[] }>('/api/books/claims', '立替の申請');
        const account = accounts.find((a) => a.id === (args.categoryId ?? c.accountId));
        if (!account) throw new DomainError('validation', '支出の科目を categoryId で選んでください（books_list_accounts の「支出の科目」）。', { field: 'categoryId' });
        return propose({ kind: 'claim_approve', claimId: c.id, expectedVersion: c.version, accountId: account.id }, { claim, category: account.title, ...(c.receipts.length === 0 ? { attention: '領収書が付いていません。' } : {}) });
      }),
  );

  server.registerTool(
    'books_prepare_void',
    {
      title: '取引の取り消しを用意する',
      description: `帳簿の取引 1 件の取り消しを用意して、委員の画面の確認待ちに入れます。取り消しはしません。「会計の確定」の権限が要ります。立替精算や入金確認から記帳した取引、明細の行と結び付いた取引、締めた期間の取引は用意できません（画面で行います）。${press}`,
      inputSchema: z.object({
        txId: z.string().regex(TX_ID).describe('books_list_transactions の txId'),
        expectedVersion: version.describe('books_get_transaction で読んだときの version'),
        reason: z.string().min(1).max(LEDGER_LIMITS.reason).describe('取り消す理由（履歴に残ります）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('books_prepare_void', args.txId, async () => {
        await editor();
        const { tx: t, link, closedThrough } = await get<TxDetailResponse>(`/api/books/ledger/tx/${args.txId}`, '取引');
        if (t.version !== args.expectedVersion) throw CHANGED('books_get_transaction');
        if (t.voided) throw new DomainError('conflict', 'この取引は、もう取り消されています。');
        if (!t.editableHere) throw new DomainError('forbidden', t.editElsewhere ?? 'この取引は、記帳した画面で取り消します。');
        if (link) throw new DomainError('conflict', '明細の行と結び付いているため、取り消せません。先に画面で、明細との結び付けを解除します。');
        if (closedThrough && (t.date <= closedThrough || (!t.itemId && t.accrualDate <= closedThrough))) throw new DomainError('conflict', `締めた期間（${closedThrough} まで）の取引は取り消せません。`);
        const reason = words('reason', () => validateReason(args.reason));
        return propose({ kind: 'tx_void', txId: t.id, expectedVersion: t.version, reason }, { transaction: { number: t.number, date: t.date, kind: t.kindLabel, amountYen: t.amountYen, counterparty: t.counterparty, memo: t.memo }, reason });
      }),
  );

  server.registerTool(
    'books_prepare_month_close',
    {
      title: '月の締めを用意する',
      description: `月の締めを用意して、委員の画面の確認待ちに入れます。締めはしません。前に締めた月の次の月から、month の月までを一度に締めるものです。締めると、その期間の取引を直せなくなります。「会計の確定」の権限が要ります。答えの checks（残っていること）を利用者（委員）に伝えてください。${press}`,
      inputSchema: z.object({ month: z.string().regex(MONTH).describe('どの月まで締めるか（YYYY-MM）') }),
      annotations: WRITES,
    },
    async (args) =>
      run('books_prepare_month_close', args.month, async () => {
        const v = await get<MonthCloseView>(`/api/books/ledger/month-close?month=${args.month}`, '月の締め');
        if (!v.canEdit) throw new DomainError('forbidden', '会計の「会計の確定」の権限が要ります。');
        const t = v.target;
        // The route answers a month it cannot close with the one it offers (records-tools.ts says so too).
        if (t.month !== args.month) throw new DomainError('conflict', `${args.month} までの締めは、いまは選べません。締められるのは ${v.choices.map((c) => c.month).join('、')} です。`);
        const checks = t.checks.map((c) => ({ label: c.label, state: CLOSE_STATE_LABELS[c.state], text: c.text }));
        if (!t.ended) throw new DomainError('validation', `${t.label}はまだ終わっていません。${t.closableFrom} から締められます。`);
        if (!t.ready) throw new DomainError('conflict', `残っていることがあるため、${t.rangeLabel}は締められません：${t.checks.filter((c) => c.state === 'open').map((c) => `${c.label}（${c.text}）`).join('、')}`);
        return propose({ kind: 'month_close', month: t.month, expected: v.closedThrough }, { months: t.rangeLabel, closedThroughNow: v.closedThrough, checks });
      }),
  );
}
