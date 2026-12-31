import { z } from 'zod';
import { BooksValidationError } from '../../shared/books.js';
import type { InvoiceBookedResponse } from '../../shared/books-invoices.js';
import { LEDGER_LIMITS, validateReason } from '../../shared/books-ledger.js';
import { ORG_KIND_LABELS, type OrgDetailResponse } from '../../shared/organizations.js';
import { INVOICE_FIELDS, invoiceDraftOf } from '../../shared/mcpProposals.js';
import { INVOICE_STATE_LABELS, PAYMENT_LIMITS, PaymentValidationError, validateInvoice, validateNote, yen, type InvoiceDetailResponse, type InvoiceInput, type InvoiceView, type OrgPaymentStatus, type PaymentsMe, type PaymentsOverview } from '../../shared/payments.js';
import { DomainError } from '../domain/types.js';
import type { ConfirmBooksToolDeps } from './confirm-books-tools.js';
import { WRITES, refusalOf } from './tool-kit.js';

// 請求の確認待ち (confirm:prepare with books:records, 2027-01-01, ../../../docs/mcp.md §5.9): an invoice's making, change,
// withdrawal and its way back, and taking a deposit off it, prepared for the member's press on the home screen. As with confirm-books-tools.ts: it
// reads what 請求管理 reads, says early what the route would refuse, and writes nothing. books:records, not books:read:
// the invoices carry the payers' names, which only that scope gives an assistant.

const INVOICE_ID = /^iv_[0-9a-f]{16}$/;

export function registerConfirmInvoiceTools({ server, run, read, propose, press }: ConfirmBooksToolDeps): void {
  const get = async <T>(url: string, what: string): Promise<T> => {
    const res = await read(url);
    if (res.status !== 200) throw refusalOf(res, `${what}を読めませんでした。無いか、このアカウントでは見られません。`);
    return res.body as T;
  };
  /** Only one who may write invoices on the screen has one prepared. */
  const confirmer = async (): Promise<void> => {
    if (!(await get<PaymentsMe>('/api/payments/me', '請求')).canConfirm) throw new DomainError('forbidden', '会計の「請求と入金の確定」の権限が要ります。');
  };
  const checked = <T>(make: () => T): T => {
    try {
      return make();
    } catch (err) {
      if (err instanceof PaymentValidationError) throw new DomainError('validation', err.message, err.field ? { field: err.field } : undefined);
      throw err;
    }
  };
  /** The invoice in the version that was read. */
  const invoiceOf = async (id: string, expectedVersion: number): Promise<InvoiceView> => {
    await confirmer();
    const { invoice } = await get<InvoiceDetailResponse>(`/api/payments/invoices/${id}`, '請求');
    if (invoice.version !== expectedVersion) throw new DomainError('conflict', '読んだあとに変わっています。books_get_invoice で読み直してください。');
    return invoice;
  };
  const version = z.number().int().min(1);
  const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
  const fields = {
    amountYen: z.number().int().min(1).max(PAYMENT_LIMITS.amountMax).optional(),
    issuedOn: day.nullable().optional().describe('請求日（YYYY-MM-DD）。まだ出していないなら null'),
    dueOn: day.nullable().optional().describe('支払の期限'),
    payerKana: z.string().max(PAYMENT_LIMITS.payerKana).optional().describe('振込名義（カナ。入金と突き合わせるため）'),
    number: z.string().max(PAYMENT_LIMITS.number).optional().describe('請求番号'),
    memo: z.string().max(PAYMENT_LIMITS.memo).optional().describe('メモ（委員会の中だけ）'),
  };
  const say = (v: InvoiceInput) => ({ number: v.number || '（自動で付けます）', amountYen: v.amountYen, issuedOn: v.issuedOn, dueOn: v.dueOn, payerKana: v.payerKana, memo: v.memo });

  server.registerTool(
    'invoices_prepare_create',
    {
      title: '請求の作成を用意する',
      description: `団体への請求 1 件の作成を用意して、委員の画面の確認待ちに入れます。作成はしません。請求書を送る機能ではなく、請求管理の台帳に載せるものです。金額を省くと、団体の台帳にある金額を使います。「請求と入金の確定」の権限が要ります。${press}`,
      inputSchema: z.object({
        orgId: z.string().regex(/^og_[0-9a-f]{16}$/).describe('請求先の団体（books_list_invoices の notInvoicedYet の orgId）'),
        ...fields,
        another: z.boolean().optional().describe('もう請求のある団体に、2 つ目を作るときだけ true（分けて請求するとき。利用者（委員）に確かめてから）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('invoices_prepare_create', args.orgId, async () => {
        await confirmer();
        const { org } = await get<OrgDetailResponse>(`/api/organizations/${args.orgId}`, '団体');
        const live = ((await get<OrgPaymentStatus>(`/api/payments/organizations/${args.orgId}`, '団体の請求')).detail?.invoices ?? []).filter((i) => i.state !== 'void');
        if (live.length > 0 && args.another !== true) throw new DomainError('conflict', `この団体には、もう請求 ${live.map((i) => i.number).join('、')} があります。分けて請求するときだけ、another を true にしてください。`, { field: 'another' });
        const amountYen = args.amountYen ?? org.amountYen;
        if (amountYen === null) throw new DomainError('validation', '団体の台帳に金額がありません。amountYen を渡してください。', { field: 'amountYen' });
        // The payer's name as the form fills it in: what the bank showed the last time.
        const hint = args.payerKana ?? (await get<PaymentsOverview>(`/api/payments/overview?fiscalYear=${org.fiscalYear}`, '請求')).invoiceable.find((o) => o.orgId === org.id)?.payerKana ?? '';
        const invoice = checked(() => validateInvoice({ orgId: org.id, number: args.number ?? '', amountYen, issuedOn: args.issuedOn ?? null, dueOn: args.dueOn ?? null, payerKana: hint, memo: args.memo ?? '' }));
        return propose({ kind: 'invoice_create', invoice, another: live.length > 0 }, { to: { org: org.name, kind: ORG_KIND_LABELS[org.kind], fiscalYear: org.fiscalYear, status: org.status }, invoice: say(invoice), ...(live.length > 0 ? { attention: `この団体には、もう請求 ${live.map((i) => i.number).join('、')} があります。` } : {}) });
      }),
  );

  server.registerTool(
    'invoices_prepare_change',
    {
      title: '請求の変更を用意する',
      description: `請求 1 件の変更を用意して、委員の画面の確認待ちに入れます。変更はしません。変える項目だけを渡します（渡さない項目はそのまま。請求先の団体は変えられません）。「請求と入金の確定」の権限が要ります。${press}`,
      inputSchema: z.object({ invoiceId: z.string().regex(INVOICE_ID).describe('books_list_invoices の invoiceId'), expectedVersion: version.describe('読んだときの version'), ...fields }),
      annotations: WRITES,
    },
    async ({ invoiceId, expectedVersion, ...patch }) =>
      run('invoices_prepare_change', invoiceId, async () => {
        const i = await invoiceOf(invoiceId, expectedVersion);
        if (i.state === 'void') throw new DomainError('conflict', 'この請求は取り消されています。直すには、先に取り消しを戻します。');
        const before = invoiceDraftOf(i);
        const next = checked(() => validateInvoice({ ...before, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) }));
        // An empty number keeps the one it has (store.updateInvoice).
        if (!next.number) next.number = before.number;
        const changed = INVOICE_FIELDS.filter((f) => next[f.key] !== before[f.key]);
        if (changed.length === 0) throw new DomainError('validation', '変わる項目がありません。変える項目を渡してください。');
        const word = (v: InvoiceInput, key: (typeof INVOICE_FIELDS)[number]['key']) => (key === 'amountYen' ? yen(v.amountYen) : (v[key] ?? ''));
        return propose({ kind: 'invoice_update', invoiceId: i.id, expectedVersion: i.version, invoice: next }, { invoice: { number: i.number, org: i.orgName, state: INVOICE_STATE_LABELS[i.state] }, changes: changed.map((f) => ({ field: f.label, before: word(before, f.key), after: word(next, f.key) })) });
      }),
  );

  server.registerTool(
    'invoices_prepare_withdraw',
    {
      title: '請求の取り消しを用意する',
      description: `請求 1 件の取り消しか、取り消した請求を戻すことを用意して、委員の画面の確認待ちに入れます。どちらも、まだ行いません。入金を充てた請求は取り消せません（先に画面で確定を解除します）。「請求と入金の確定」の権限が要ります。${press}`,
      inputSchema: z.object({
        invoiceId: z.string().regex(INVOICE_ID).describe('books_list_invoices の invoiceId'),
        expectedVersion: version.describe('読んだときの version'),
        what: z.enum(['withdraw', 'restore']).describe('withdraw=取り消す、restore=取り消した請求を戻す'),
        reason: z.string().max(PAYMENT_LIMITS.note).optional().describe('取り消すとき：理由（必須。履歴に残ります）'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('invoices_prepare_withdraw', args.invoiceId, async () => {
        const i = await invoiceOf(args.invoiceId, args.expectedVersion);
        const invoice = { number: i.number, org: i.orgName, amountYen: i.amountYen, state: INVOICE_STATE_LABELS[i.state] };
        const ref = { invoiceId: i.id, expectedVersion: i.version };
        if (args.what === 'restore') {
          if (i.state !== 'void') throw new DomainError('conflict', 'この請求は取り消されていません。');
          return propose({ kind: 'invoice_restore', ...ref }, { invoice, withdrawnBecause: i.voidNote });
        }
        if (i.state === 'void') throw new DomainError('conflict', 'この請求は、もう取り消されています。');
        if (i.paidYen > 0) throw new DomainError('conflict', `この請求には入金 ${yen(i.paidYen)} が充ててあります。先に画面で、入金の確定を解除します。`);
        const note = checked(() => validateNote(args.reason ?? '', '取り消しの理由'));
        if (!note) throw new DomainError('validation', '取り消す理由が要ります。', { field: 'reason' });
        return propose({ kind: 'invoice_void', ...ref, note }, { invoice, reason: note });
      }),
  );

  server.registerTool(
    'invoices_prepare_undo_receipt',
    {
      title: '入金の確定の解除を用意する',
      description: `請求に充てた入金 1 件の確定を解除する用意をして、委員の画面の確認待ちに入れます。解除はしません。解除すると、請求は入金待ちに戻ります。その入金から帳簿に作った取引も取り消します（keepBooked を true にすると残します。締めた期間の取引は取り消せません）。「請求と入金の確定」の権限が要ります。${press}`,
      inputSchema: z.object({
        invoiceId: z.string().regex(INVOICE_ID).describe('books_list_invoices の invoiceId'),
        expectedVersion: version.describe('読んだときの version'),
        depositId: z.string().regex(/^dp_[0-9a-f]{16}$/).describe('books_get_invoice の deposits の depositId'),
        reason: z.string().min(1).max(LEDGER_LIMITS.reason).describe('解除する理由（履歴に残ります）'),
        keepBooked: z.boolean().optional().describe('帳簿の取引を残すときだけ true'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('invoices_prepare_undo_receipt', args.invoiceId, async () => {
        const i = await invoiceOf(args.invoiceId, args.expectedVersion);
        const deposit = (await get<InvoiceDetailResponse>(`/api/payments/invoices/${i.id}`, '請求')).allocations.find((a) => a.transactionId === args.depositId);
        if (!deposit) throw new DomainError('conflict', 'その入金は、この請求に充てられていません。books_get_invoice で読み直してください。');
        const txs = (await get<InvoiceBookedResponse>(`/api/books/ledger/invoices/${i.id}/booked`, '帳簿の取引')).deposits.find((d) => d.depositId === args.depositId)?.txs ?? [];
        const voidBooked = args.keepBooked !== true && txs.length > 0;
        const closed = txs.filter((t) => t.closed).map((t) => t.number);
        if (voidBooked && closed.length > 0) throw new DomainError('conflict', `帳簿の ${closed.join('・')} は締めた期間の取引なので、取り消せません。確定だけを解除するなら、keepBooked を true にしてください。`);
        let reason: string;
        try {
          reason = validateReason(args.reason);
        } catch (err) {
          if (err instanceof BooksValidationError) throw new DomainError('validation', err.message, { field: 'reason' });
          throw err;
        }
        return propose(
          { kind: 'invoice_unreceive', invoiceId: i.id, expectedVersion: i.version, depositId: args.depositId, voidBooked, reason },
          { invoice: { number: i.number, org: i.orgName, amountYen: i.amountYen }, deposit: { bookedOn: deposit.bookedOn, amountYen: deposit.amountYen }, [voidBooked ? 'withdraws' : 'keeps']: txs.map((t) => t.number), reason },
        );
      }),
  );
}
