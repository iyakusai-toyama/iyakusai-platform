import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ACCOUNT_ID, BOOKS_LIMITS, BooksValidationError, CLAIM_ID, validateNote, yen, type AccountView, type BooksMe, type ClaimsOverview, type ClaimView } from '../../shared/books.js';
import type { ClaimsRefundExtra } from '../../shared/books-claims.js';
import { LEDGER_LIMITS, TX_ID, validateReason, validateTxInput } from '../../shared/books-ledger.js';
import type { TxDetailResponse } from '../../shared/books-ledger-tx.js';
import { CLOSE_STATE_LABELS, MONTH, type MonthCloseView } from '../../shared/books-month-close.js';
import { TX_FIELDS, txDraftOf, type McpProposalBody, type McpTxDraft } from '../../shared/mcpProposals.js';
import { DomainError } from '../domain/types.js';
import { WRITES, refusalOf, type RunTool } from './tool-kit.js';

// お金の確認待ち (confirm:prepare with books:read, 2027-01-01, ../../../docs/mcp.md §5.9): what is decided of a claim (its
// approval or return, its payment back, taking either back), a transaction's change or withdrawal and the close of a month
// or its reopening, prepared for the member's press on the home screen. A tool here reads
// what the screen reads, says early what the route would refuse, and puts one proposal before the member. It writes
// nothing in the books. The press goes to the screen's own route, which checks everything again.

/** The person's reason of a 解除, inside the 締めの日's own (books/month-close/routes.ts REOPEN_REASON). */
const REOPEN_REASON = LEDGER_LIMITS.reason - 100;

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
  const words = <T>(field: string, make: () => T): T => {
    try {
      return make();
    } catch (err) {
      if (err instanceof BooksValidationError) throw new DomainError('validation', err.message, { field: err.field ?? field });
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
    'claims_prepare_payback',
    {
      title: '立替を返金済みにする用意をする',
      description: `承認済み（返金待ち）の立替を、返金済みにする用意をして、委員の画面の確認待ちに入れます。返金済みにはしません。お金を送る機能もありません（振込や現金の手渡しは、委員が別に行います）。返金したと利用者（委員）が言った日と口座だけを使い、分からないときは聞いてください。「会計の確定」の権限が要り、自分の立替は用意できません。${press}`,
      inputSchema: z.object({
        claims: z.array(z.object({ claimId: z.string().regex(CLAIM_ID), expectedVersion: version })).min(1).max(BOOKS_LIMITS.settleMax).describe('books_list_claims の claimId と version（approved のもの）'),
        paidOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('返金した日（YYYY-MM-DD）'),
        moneyAccountId: z.string().regex(ACCOUNT_ID).describe('返金に使った口座（books_list_accounts の「口座」の accountId）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('claims_prepare_payback', undefined, async () => {
        await editor();
        const all = await get<ClaimsOverview & { moneyAccounts: AccountView[] | null } & Partial<ClaimsRefundExtra>>('/api/books/claims', '立替の申請');
        if (new Set(args.claims.map((c) => c.claimId)).size !== args.claims.length) throw new DomainError('validation', '同じ申請が 2 回選ばれています。', { field: 'claims' });
        const claims = args.claims.map((asked) => {
          const c = (all.approved ?? []).find((x) => x.id === asked.claimId);
          if (!c) throw new DomainError('conflict', `${asked.claimId} は返金待ちではありません。books_list_claims で読み直してください。`);
          if (c.version !== asked.expectedVersion) throw CHANGED('books_list_claims');
          if (c.mine) throw new DomainError('forbidden', `${c.number} は自分の立替です。返金済みにするのは、「会計の確定」の権限があるほかの人です。`);
          if (all.refunds?.[c.claimantId]?.setByYou) throw new DomainError('forbidden', `${c.number} は、返金先を自分が代わりに登録した人の立替です。返金済みにするのは、ほかの人です。`);
          return c;
        });
        const money = (all.moneyAccounts ?? []).find((a) => a.id === args.moneyAccountId);
        if (!money) throw new DomainError('validation', '返金に使った口座を moneyAccountId で選んでください（books_list_accounts の「口座」）。', { field: 'moneyAccountId' });
        const at = new Date(`${args.paidOn}T00:00:00Z`);
        if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== args.paidOn) throw new DomainError('validation', '返金した日は、実在する日（YYYY-MM-DD）で指定してください。', { field: 'paidOn' });
        return propose(
          { kind: 'claims_pay', claims: claims.map((c) => ({ id: c.id, expectedVersion: c.version })), paidOn: args.paidOn, moneyAccountId: money.id },
          { claims: claims.map((c) => ({ number: c.number, claimant: c.claimantName, amountYen: c.amountYen })), totalYen: claims.reduce((n, c) => n + c.amountYen, 0), paidOn: args.paidOn, account: money.title },
        );
      }),
  );

  server.registerTool(
    'claims_prepare_undo',
    {
      title: '立替の承認・返金の取り消しを用意する',
      description: `立替の承認か、返金済みにしたことを、取り消す用意をして、委員の画面の確認待ちに入れます。取り消しはしません。承認を取り消すと確認待ちに、返金を取り消すと返金待ちに戻ります（帳簿の記録も取り消されます。動いたお金は戻りません）。「会計の確定」の権限が要ります。${press}`,
      inputSchema: z.object({
        claimId: z.string().regex(CLAIM_ID).describe('books_list_claims の claimId'),
        expectedVersion: version.describe('books_list_claims で読んだときの version'),
        what: z.enum(['approval', 'payment']).describe('approval=承認を取り消す（返金待ちのもの）、payment=返金を取り消す（返金済みのもの）'),
        reason: z.string().min(1).max(BOOKS_LIMITS.note).describe('取り消す理由（履歴に残ります）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('claims_prepare_undo', args.claimId, async () => {
        await editor();
        const { claim: c } = await get<{ claim: ClaimView }>(`/api/books/claims/${args.claimId}`, '立替の申請');
        if (c.version !== args.expectedVersion) throw CHANGED('books_list_claims');
        const payment = args.what === 'payment';
        if (c.state !== (payment ? 'paid' : 'approved')) throw new DomainError('conflict', `この申請は${payment ? '返金済み' : '返金待ち'}ではありません（${c.stateLabel}）。`);
        if (c.imported) throw new DomainError('conflict', '過去分として記録した立替は、ここでは取り消せません（帳簿の取引で直します）。');
        if (payment && c.mine) throw new DomainError('forbidden', '自分の立替の返金は、「会計の確定」の権限があるほかの人が取り消します。');
        const note = words('reason', () => validateNote(args.reason, '取り消しの理由'));
        if (!note) throw new DomainError('validation', '取り消す理由が要ります。', { field: 'reason' });
        const undo = { claimId: c.id, expectedVersion: c.version, note };
        return propose(payment ? { kind: 'claim_unpay', ...undo } : { kind: 'claim_unapprove', ...undo }, { claim: { number: c.number, claimant: c.claimantName, amountYen: c.amountYen, ...(c.paidOn ? { paidOn: c.paidOn } : {}) }, reason: note });
      }),
  );

  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const ref = z.string().regex(ACCOUNT_ID);
  /** The transaction as this screen may change it, in the version that was read. */
  const changeable = async (txId: string, expectedVersion: number): Promise<TxDetailResponse> => {
    await editor();
    const d = await get<TxDetailResponse>(`/api/books/ledger/tx/${txId}`, '取引');
    if (d.tx.version !== expectedVersion) throw CHANGED('books_get_transaction');
    if (d.tx.voided) throw new DomainError('conflict', 'この取引は、もう取り消されています。');
    if (!d.tx.editableHere) throw new DomainError('forbidden', d.tx.editElsewhere ?? 'この取引は、記帳した画面で直します。');
    return d;
  };

  server.registerTool(
    'books_prepare_change',
    {
      title: '取引の変更を用意する',
      description: `帳簿の取引 1 件の変更を用意して、委員の画面の確認待ちに入れます。変更はしません。変える項目だけを渡します（渡さない項目はそのまま。収入・支出・移動・付け替えの種類は変えられません）。「会計の確定」の権限が要ります。立替精算や入金確認から記帳した取引と、締めた期間の取引は用意できません。明細の行と結び付いた取引は、金額・日付・口座を変えられません。${press}`,
      inputSchema: z.object({
        txId: z.string().regex(TX_ID).describe('books_list_transactions の txId'),
        expectedVersion: version.describe('books_get_transaction で読んだときの version'),
        reason: z.string().min(1).max(LEDGER_LIMITS.reason).describe('変える理由（履歴に残ります）'),
        date: day.optional().describe('日付（お金が動いた日。YYYY-MM-DD）'),
        accrualDate: day.optional().describe('発生日'),
        amountYen: z.number().int().min(1).optional().describe('金額（円）'),
        accountId: ref.optional().describe('口座（移動なら、移す元）'),
        toAccountId: ref.optional().describe('移動：移す先の口座'),
        categoryId: ref.optional().describe('科目（付け替えなら、元の科目）'),
        toCategoryId: ref.optional().describe('付け替え：先の科目'),
        counterparty: z.string().max(BOOKS_LIMITS.counterparty).optional().describe('相手先'),
        memo: z.string().max(BOOKS_LIMITS.memo).optional().describe('摘要'),
        department: z.string().max(BOOKS_LIMITS.department).optional().describe('部局'),
      }),
      annotations: WRITES,
    },
    async ({ txId, expectedVersion, reason: why, ...patch }) =>
      run('books_prepare_change', txId, async () => {
        const { tx: t, link } = await changeable(txId, expectedVersion);
        const before = txDraftOf(t);
        const given = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<McpTxDraft>;
        // 移動・付け替え have one day: the other follows it, as the form does.
        if (given.date && !given.accrualDate && (t.kind === 'move' || t.kind === 'reclass')) given.accrualDate = given.date;
        const next = words('tx', () => txDraftOf(validateTxInput({ ...before, ...given, source: t.source, sourceRef: t.sourceRef })));
        const changed = TX_FIELDS.filter((f) => next[f.key] !== before[f.key]);
        if (changed.length === 0) throw new DomainError('validation', '変わる項目がありません。変える項目を渡してください。');
        if (link && changed.some((f) => f.money)) throw new DomainError('conflict', '明細の行と結び付いているため、金額・日付・口座は変えられません。先に画面で、明細との結び付けを解除します。');
        const reason = words('reason', () => validateReason(why));
        const accounts = changed.some((f) => f.account) ? (await get<{ accounts: AccountView[] }>('/api/books/settings', '口座と科目')).accounts : [];
        const say = (f: (typeof TX_FIELDS)[number], v: McpTxDraft): string => (f.account ? (accounts.find((a) => a.id === v[f.key])?.title ?? '（見つかりません）') : f.key === 'amountYen' ? yen(v.amountYen) : String(v[f.key] ?? ''));
        const unknown = changed.filter((f) => f.account && !accounts.some((a) => a.id === next[f.key]));
        if (unknown.length > 0) throw new DomainError('validation', `${unknown.map((f) => f.label).join('・')}が見つかりません。books_list_accounts から選んでください。`, { field: unknown[0]!.key });
        return propose({ kind: 'tx_update', txId: t.id, expectedVersion: t.version, tx: next, reason }, { transaction: { number: t.number, kind: t.kindLabel }, changes: changed.map((f) => ({ field: f.label, before: say(f, before), after: say(f, next) })), reason });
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
        const { tx: t, link, closedThrough } = await changeable(args.txId, args.expectedVersion);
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
        return propose({ kind: 'month_close', month: t.month, expected: v.closedThrough }, { months: t.rangeLabel, closedThroughNow: v.closedThrough, checks });
      }),
  );

  server.registerTool(
    'books_prepare_month_reopen',
    {
      title: '月の締めの解除を用意する',
      description: `最後に締めた分の締めを解除する用意をして、委員の画面の確認待ちに入れます。解除はしません。何か月かを一度に締めたときは、まとめて解除されます。「会計の確定」の権限が要ります。${press}`,
      inputSchema: z.object({
        month: z.string().regex(MONTH).describe('最後に締めた月（YYYY-MM。books_month_close の closedThrough の月）'),
        reason: z.string().min(1).max(REOPEN_REASON).describe('解除する理由（締めの日の記録に残ります）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('books_prepare_month_reopen', args.month, async () => {
        const v = await get<MonthCloseView>('/api/books/ledger/month-close', '月の締め');
        if (!v.canEdit) throw new DomainError('forbidden', '会計の「会計の確定」の権限が要ります。');
        if (!v.last || !v.closedThrough) throw new DomainError('conflict', '締めた月がありません。');
        if (v.last.month !== args.month) throw new DomainError('conflict', `解除できるのは、最後に締めた分（${v.last.month}）だけです。`);
        const reason = words('reason', () => validateReason(args.reason));
        return propose({ kind: 'month_reopen', month: v.last.month, expected: v.closedThrough, reason }, { months: v.last.rangeLabel, closedThroughNow: v.closedThrough, closedThroughAfter: v.last.reopensTo, reason });
      }),
  );
}
