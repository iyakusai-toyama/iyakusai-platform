import { z } from 'zod';
import { ACCOUNT_ID, BooksValidationError, type AccountView, type BooksMe } from '../../shared/books.js';
import type { TxDetailResponse } from '../../shared/books-ledger-tx.js';
import { ITEM_KIND_LABELS, LEDGER_LIMITS, validateReason } from '../../shared/books-ledger.js';
import { STATEMENT_LINE_ID, STATEMENT_LINE_STATE_LABELS, type StatementCandidate, type StatementCandidatesResponse, type StatementLinesResponse, type StatementLineView, type StatementOpenInvoicesResponse } from '../../shared/books-statements.js';
import { madeByLine } from '../../shared/mcpProposals.js';
import { FEE_NOTE, feeSized, PAYMENT_LIMITS, PaymentValidationError, validateNote, yen } from '../../shared/payments.js';
import { DomainError } from '../domain/types.js';
import type { ConfirmBooksToolDeps } from './confirm-books-tools.js';
import { WRITES, refusalOf } from './tool-kit.js';

// 銀行明細の行の確認待ち (confirm:prepare with books:read and books:write, 2027-01-01, ../../../docs/mcp.md §5.9): what a
// line of the bank settles — an invoice, approved claims, an item of 未収・未払, a payment planned for another day, a
// deposit confirmed before — and taking a line's tie back, prepared for the member's press on the home screen. The
// assistant names one of the candidates the screen itself offers for the line (books_statement_candidates), or an open
// invoice of another amount; the amounts, the versions and the names are read here, never taken from it. Nothing is
// written: the press goes to 銀行明細's own route. (A plain 照合・登録 has its own tools under books:write.)

/** How an assistant names a candidate to books_prepare_line_match; null: it is not one of these. */
export function candidateRef(c: StatementCandidate): string | null {
  switch (c.kind) {
    case 'invoice':
      return `invoice:${c.invoiceId}`;
    case 'claims':
      return `claims:${c.claims.map((x) => x.id).join(',')}`;
    case 'item':
      return `item:${c.itemId}`;
    case 'planned':
      return `planned:${c.tx.id}`;
    case 'deposit':
      return `deposit:${c.depositId}`;
    default:
      return null;
  }
}

const BASE = '/api/books/ledger/statements';

export function registerConfirmLineTools({ server, run, read, propose, press }: ConfirmBooksToolDeps): void {
  const get = async <T>(url: string, what: string): Promise<T> => {
    const res = await read(url);
    if (res.status !== 200) throw refusalOf(res, `${what}を読めませんでした。このサーバーで使っていないか、このアカウントでは見られません。`);
    return res.body as T;
  };
  const editor = async (): Promise<void> => {
    if (!(await get<BooksMe>('/api/books/me', '会計')).canEdit) throw new DomainError('forbidden', '会計の「会計の確定」の権限が要ります。');
  };
  /** The line in the version that was read. */
  const lineOf = async (accountId: string, lineId: string, expectedVersion: number, state: 'open' | 'booked'): Promise<StatementLineView> => {
    await editor();
    const line = (await get<StatementLinesResponse>(`${BASE}/lines?accountId=${accountId}&state=${state}`, '銀行明細')).lines.find((l) => l.id === lineId);
    if (!line) throw new DomainError('not_found', `この口座の${STATEMENT_LINE_STATE_LABELS[state]}の行に、この lineId がありません。books_list_statement_lines で確かめてください。`);
    if (line.version !== expectedVersion) throw new DomainError('conflict', '読んだあとに変わっています。books_list_statement_lines で読み直してください。');
    return line;
  };
  const refOf = (l: StatementLineView) => ({ lineId: l.id, expectedVersion: l.version, accountId: l.accountId, date: l.date });
  const shownLine = (l: StatementLineView) => ({ date: l.date, direction: l.direction === 'in' ? '入金' : '出金', amountYen: l.amountYen });
  /** The 収入 it is booked under: the one asked for, else the one the screen starts with. */
  const income = async (id: string | null | undefined): Promise<AccountView> => {
    const a = id ? (await get<{ accounts: AccountView[] }>('/api/books/settings', '科目')).accounts.find((x) => x.id === id) : undefined;
    if (!a || !a.active || a.money || a.kind !== 'income') throw new DomainError('validation', '収入の科目を categoryId で選んでください（books_list_accounts の「収入の科目」）。', { field: 'categoryId' });
    return a;
  };

  const version = z.number().int().min(1);
  const line = {
    accountId: z.string().regex(ACCOUNT_ID).describe('行の口座の ID（行の accountId）'),
    lineId: z.string().regex(STATEMENT_LINE_ID).describe('books_list_statement_lines の lineId'),
    expectedVersion: version.describe('読んだときの行の version'),
  };

  server.registerTool(
    'books_prepare_line_match',
    {
      title: '明細の行の照合（請求・立替・未収未払）を用意する',
      description: [
        `銀行明細の未処理の行 1 つを、請求の入金・立替の返金・未収未払の清算・支払予定・入金確認の入金と結び付ける用意をして、委員の画面の確認待ちに入れます。結び付けも記帳もしません。${press}`,
        'candidate には、books_statement_candidates の答えの ref をそのまま渡します。金額の違う請求（openInvoices）を選ぶときは、差額の扱いを short で決めます（利用者（委員）に確かめてから）。「会計の確定」の権限が要ります。',
      ].join('\n'),
      inputSchema: z.object({
        ...line,
        candidate: z.string().regex(/^(invoice|claims|item|planned|deposit):[a-z0-9_,]+$/).max(40_000).describe('books_statement_candidates の ref'),
        categoryId: z.string().regex(ACCOUNT_ID).optional().describe('請求・入金確認の入金のとき：収入の科目。省くと、候補の科目'),
        short: z.enum(['partial', 'accepted']).optional().describe('入金が請求より少ないとき：partial=一部の入金（残りは請求したまま）、accepted=不足を認めて入金済みにする'),
        shortNote: z.string().max(PAYMENT_LIMITS.note).optional().describe('accepted のとき：不足を認める理由（省くと「振込手数料差し引き」）'),
        feeAsExpense: z.boolean().optional().describe('不足の額を支払手数料として記帳するか。省くと、振込手数料くらいの額なら分ける'),
      }),
      annotations: WRITES,
    },
    async (args) =>
      run('books_prepare_line_match', args.lineId, async () => {
        const l = await lineOf(args.accountId, args.lineId, args.expectedVersion, 'open');
        const offered = (await get<StatementCandidatesResponse>(`${BASE}/candidates?accountId=${args.accountId}&lineId=${args.lineId}`, '明細の行の候補')).lines.find((x) => x.lineId === l.id);
        if (!offered) throw new DomainError('conflict', 'この行は、ほかの口座の行と食い違っているため、結び付けられません。画面の「銀行明細」で確かめてください。');
        const c = offered.candidates.find((x) => candidateRef(x) === args.candidate) ?? null;
        const ref = refOf(l);
        const shown = { line: shownLine(l) };

        if (args.candidate.startsWith('invoice:')) {
          const invoiceId = args.candidate.slice('invoice:'.length);
          const i = (await get<StatementOpenInvoicesResponse>(`${BASE}/open-invoices?lineId=${l.id}`, '請求')).invoices.find((x) => x.invoiceId === invoiceId);
          if (l.direction !== 'in' || !i || i.remainingYen <= 0) throw new DomainError('conflict', '入金を待っている請求の中に、この請求がありません。books_statement_candidates で読み直してください。');
          const shortYen = i.remainingYen - l.amountYen;
          if (shortYen < 0) throw new DomainError('validation', `行の金額が、請求の残り（${yen(i.remainingYen)}）より多いので、結び付けられません。画面で確かめてください。`);
          if (shortYen > 0 && !args.short) throw new DomainError('validation', `入金が、請求の残りより ${yen(shortYen)} 少ないです。一部の入金（partial）か、不足を認める（accepted）かを short で選んでください。利用者（委員）に確かめてから決めてください。`, { field: 'short' });
          if (shortYen === 0 && args.short) throw new DomainError('validation', '金額が請求の残りと同じなので、short は要りません。', { field: 'short' });
          const category = await income(args.categoryId ?? (c?.kind === 'invoice' ? c.categoryId : null) ?? i.categoryId);
          let short: null | { as: 'partial' } | { as: 'accepted'; note: string; fee: boolean } = null;
          if (args.short === 'partial') short = { as: 'partial' };
          if (args.short === 'accepted') {
            try {
              short = { as: 'accepted', note: validateNote(args.shortNote ?? FEE_NOTE, '差額のメモ') || FEE_NOTE, fee: args.feeAsExpense ?? feeSized(shortYen) };
            } catch (err) {
              if (err instanceof PaymentValidationError) throw new DomainError('validation', err.message, { field: 'shortNote' });
              throw err;
            }
          }
          return propose(
            { kind: 'line_invoice', line: ref, invoiceId: i.invoiceId, invoiceVersion: i.invoiceVersion, categoryId: category.id, short },
            { ...shown, invoice: { number: i.number, org: i.orgName, remainingYen: i.remainingYen }, category: category.title, ...(short ? { shortYen, short: short.as === 'partial' ? '一部の入金（残りは請求したまま）' : `不足を認めて入金済みにする（${short.note}${short.fee ? '・支払手数料に記帳' : ''}）` } : {}) },
          );
        }
        if (!c) throw new DomainError('conflict', 'この行の候補に、これがありません。books_statement_candidates で読み直してください。');
        switch (c.kind) {
          case 'claims':
            if (c.own) throw new DomainError('forbidden', '自分の立替が入っています。返金済みにするのは、「会計の確定」の権限があるほかの人です。');
            return propose({ kind: 'line_claims', line: ref, claims: c.claims.map((x) => ({ id: x.id, expectedVersion: x.version })) }, { ...shown, claims: c.claims.map((x) => ({ number: x.number, claimant: x.claimantName, amountYen: x.amountYen })), totalYen: c.totalYen });
          case 'item':
            return propose({ kind: 'line_item', line: ref, itemId: c.itemId, itemVersion: c.itemVersion }, { ...shown, item: { kind: ITEM_KIND_LABELS[c.itemKind], counterparty: c.counterparty, memo: c.memo, category: c.categoryTitle, accrualDate: c.accrualDate, openYen: c.openYen } });
          case 'planned':
            return propose({ kind: 'line_planned', line: ref, txId: c.tx.id, txVersion: c.txVersion }, { ...shown, transaction: { number: c.tx.number, counterparty: c.tx.counterparty, memo: c.tx.memo, title: c.tx.title }, dateNow: c.tx.date, dateAfter: l.date });
          case 'deposit': {
            const category = await income(args.categoryId ?? c.categoryId);
            const fee = c.feeYen !== null && (args.feeAsExpense ?? feeSized(c.feeYen));
            return propose({ kind: 'line_deposit', line: ref, depositId: c.depositId, categoryId: category.id, fee }, { ...shown, invoice: { number: c.invoiceNumber, org: c.orgName }, category: category.title, ...(fee ? { feeYen: c.feeYen } : {}) });
          }
          default:
            throw new DomainError('validation', 'この候補は、この道具では結び付けられません。', { field: 'candidate' });
        }
      }),
  );

  server.registerTool(
    'books_prepare_line_unlink',
    {
      title: '明細の行の結び付けの解除を用意する',
      description: `登録済みの明細の行 1 つの結び付けを解除して、未処理に戻す用意をして、委員の画面の確認待ちに入れます。解除はしません。この行から登録した取引は、解除すると取り消されます（もとからあった取引は残ります）。請求の入金の確定や、立替の返金済みは、そのまま残ります。「会計の確定」の権限が要ります。${press}`,
      inputSchema: z.object({ ...line, reason: z.string().min(1).max(LEDGER_LIMITS.reason).describe('解除する理由（履歴に残ります）') }),
      annotations: WRITES,
    },
    async (args) =>
      run('books_prepare_line_unlink', args.lineId, async () => {
        const l = await lineOf(args.accountId, args.lineId, args.expectedVersion, 'booked');
        if (!l.booked) throw new DomainError('conflict', 'この行は、登録済みではありません。');
        if (!l.booked.sameLine) throw new DomainError('conflict', 'この行は、入金確認の「入金から記帳」で帳簿に入っています。解除は、請求の画面で行います。');
        let reason: string;
        try {
          reason = validateReason(args.reason);
        } catch (err) {
          if (err instanceof BooksValidationError) throw new DomainError('validation', err.message, { field: 'reason' });
          throw err;
        }
        const txs = await Promise.all(l.booked.txs.map((t) => get<TxDetailResponse>(`/api/books/ledger/tx/${t.id}`, '取引')));
        const made = txs.filter((d) => madeByLine(d.tx, l.id));
        const closed = made.filter((d) => d.closedThrough !== null && d.tx.date <= d.closedThrough);
        if (closed.length > 0) throw new DomainError('conflict', `${closed.map((d) => d.tx.number).join('・')} は締めた期間の取引なので、取り消せません。`);
        return propose({ kind: 'line_unlink', line: refOf(l), reason }, { line: shownLine(l), withdraws: made.map((d) => d.tx.number), keeps: txs.filter((d) => !made.includes(d)).map((d) => d.tx.number), reason });
      }),
  );
}
