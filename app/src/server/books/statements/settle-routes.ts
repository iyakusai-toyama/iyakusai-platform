import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, BOOKS_LIMITS, CLAIM_ID, overAtOnce, yen } from '../../../shared/books.js';
import { REPORT_OWNER_LABELS } from '../../../shared/books-ledger-reports.js';
import { ITEM_ID, ITEM_KIND_LABELS, TX_ID, type Tx } from '../../../shared/books-ledger.js';
import {
  STATEMENT_CANDIDATE_LIMITS,
  STATEMENT_LIMITS,
  STATEMENT_FEE_ACCOUNT_NAME,
  STATEMENT_LINE_ID,
  type StatementDepositTwinsResponse,
  type StatementLegacyDepositsResponse,
  type StatementMatchInvoiceResponse,
  type StatementOpenDepositsResponse,
  type StatementOpenInvoicesResponse,
} from '../../../shared/books-statements.js';
import { depositKey, normalizePayerName, PAYMENT_LIMITS, rankDeposit, rankInvoicesFor, validateNote } from '../../../shared/payments.js';
import { DomainError, notFound } from '../../domain/types.js';
import { confirmInvoicePayment, paymentsChecked } from '../../payments/confirm.js';
import { stateOf } from '../../payments/store.js';
import { tellClaimants } from '../claims/notice.js';
import { requireNotRefundProxy } from '../claims/refund-routes.js';
import { NOT_OWN_PAYMENT } from '../claims/routes.js';
import { claimNumber, claimsStore } from '../claims/store.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { settledElsewhere, settledHere } from '../ledger-screens/item-routes.js';
import { lineKey, linkLine, settleItems, updateTx } from '../ledger/index.js';
import { candidateSources, PLANNED_SOURCES, plannedFits } from './candidates.js';
import { depositLineRef } from '../ledger/payments-links.js';
import { ownedBySelf } from '../not-self.js';
import { openStatements } from './access.js';
import { bookDepositIncome, bookDepositWithFee, conflict, feeAccountOf, openLineOf } from './line-writes.js';
import { apartDeposit, invoiceBlock, itemDirection, looseKey, settleSources } from './settle-sources.js';
import { lineStatuses, statementLineRef } from './state.js';
import { StatementsStore } from './store.js';

// 口座：明細から記帳 A-2b (2026-12-12; 見直し_v1 §5.1・§5.3 (a), 委員長の決定 Q3「照合で取引を作る」) under
// /api/books/ledger/statements, with the part's switch, permission (会計の確定) and version (access.ts):
// - 請求への照合 (match-invoice): a line of money in becomes the payment of an invoice of 入金確認 whose remaining amount
//   is the line's (AI の案: the same amount only; a transfer fee taken off or a part payment is confirmed on 入金確認's
//   screen). 入金確認's own confirmation does it (payments/confirm.ts: the deposit on the invoice, then the
//   organization's stage), on 入金確認's deposit of the same bank line — made from the line when 入金確認 has not
//   imported it. Then the 収入 入金から記帳 makes is booked here, tied to the line. payments.sqlite3 (and
//   organizations.sqlite3) and books.sqlite3 are separate files, so this is two writes in this order: should the second
//   fail, the deposit stays confirmed and not booked — exactly what 入金から記帳 and this line's candidate
//   (入金確認の入金) book from, so nothing is lost and nothing is booked twice.
// - 立替の返金への照合 (match-claims): a line of money out becomes the refund of approved claims adding up to it, paid by
//   立替精算's own payment (ClaimsStore.payClaimsInLedger) on the line's day and account, its 支出 tied to the line in
//   the same write. One's own claim is refused (not-self.ts), as on 立替精算's screen.
// - まとめて照合 (match-bulk): lines each tied to the transactions their candidate names, all or nothing.
// - 未収・未払への照合 (match-item, K1 2026-12-19): a line becomes the payment of a 未払 (money out) or the receipt of a
//   未収 (money in) of 移行・弥生 whose remaining amount is the line's — 清算済 on the line's day and account by the
//   book's own settlement (settleItems: the item's 科目・発生日・相手先・部局), its transaction tied to the line in the
//   same write. The transaction is the line's ('statement', the line as its record), as a registration is: 結び付けを解除
//   withdraws it and the item is owed again (the way back). A part payment, or an item of another feature, is settled
//   where it is kept (未収・未払, 立替精算, 入金確認).
// - 支払予定への照合 (match-planned, K1): a line becomes a 支出・収入 the books planned on another day (発生日 apart: 記帳's
//   「まだ払っていない」, its day the planned one). Its day is moved to the line's (updateTx, with the reason in its
//   record: what the bank says is the day the money moved), then it is tied, in one write. Its 発生日, amount, 科目 stay.
//   結び付けを解除 leaves it on the line's day (only a transaction the line made is withdrawn); 帳簿 changes it back.
// 入金確認's screens and 入金から記帳 are not changed: these are ways from 口座 to the same writes.

const version = z.number().int().min(1);
const lineRef = { lineId: z.string().regex(STATEMENT_LINE_ID), expectedVersion: version };
const invoiceBody = z.strictObject({
  ...lineRef,
  invoiceId: z.string().regex(/^iv_[0-9a-f]{16}$/),
  invoiceVersion: version,
  categoryId: z.string().regex(ACCOUNT_ID),
  allowPartial: z.boolean().optional(),
  /** Sent (even empty): what is short of the invoice is accepted, and the invoice is paid. */
  acceptShortNote: z.string().max(PAYMENT_LIMITS.note * 2).optional(),
  /** N11: with acceptShortNote, book the difference as 支払手数料 (the 収入 is then the invoice's remaining amount). */
  feeAsExpense: z.boolean().optional(),
});
const claimsBody = z.strictObject({
  ...lineRef,
  claims: z.array(z.strictObject({ id: z.string().regex(CLAIM_ID), expectedVersion: version })).min(1),
});
const itemBody = z.strictObject({ ...lineRef, itemId: z.string().regex(ITEM_ID), itemVersion: version });
const plannedBody = z.strictObject({ ...lineRef, txId: z.string().regex(TX_ID), txVersion: version });
const bulkBody = z.strictObject({
  items: z
    .array(z.strictObject({ ...lineRef, txIds: z.array(z.string().regex(TX_ID)).min(1) }))
    .min(1)
    .max(STATEMENT_LIMITS.bulk),
});
/** The lines of one action are more than the app's own limit of a body (64 KB). */
const BULK_BODY = 4 * 1024 * 1024;

/** The label of the import 口座 makes in 入金確認 for a line it confirms (AI の案). */
export const FROM_STATEMENT_LABEL = '口座の明細から（請求に照合）';

export function registerStatementSettleRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  const statements = new StatementsStore(ctx.store);
  const openLine = openLineOf(ctx, statements);

  ctx.addHistoryText((h) => {
    if (h.subject !== 'stmt_line') return null;
    const { s } = historyDetail(h);
    switch (h.action) {
      case 'statement_invoice_matched':
        return `明細の行を請求 ${s('invoiceNumber')} の入金として結び付け、${s('number')} を登録しました`;
      case 'statement_claims_matched':
        return `明細の行を立替 ${s('claims')} の返金として結び付け、立替を返金済みにしました（${s('numbers')}）`;
      case 'statement_item_settled':
        return `明細の行を${s('kind')}「${s('name')}」と結び付けて清算済にし、${s('number')} を登録しました`;
      case 'statement_planned_matched':
        return `明細の行を帳簿の ${s('number')} と結び付け、お金が動いた日を ${s('from')} から ${s('to')} に直しました`;
      default:
        return null;
    }
  });

  // ---- 請求への照合

  app.post('/api/books/ledger/statements/match-invoice', async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(invoiceBody, request.body);
    const payments = deps.payments;
    if (!payments) return conflict('入金確認が使えないので、請求と結び付けられません。');
    // Everything that can be checked first is checked before 入金確認 is written.
    const row = ctx.checked(() => openLine(ledger, body.lineId, body.expectedVersion));
    if (row.direction !== 'in') throw new DomainError('validation', '請求と結び付けられるのは、入金の行だけです。', { field: 'lineId' });
    const closed = ledger.closedThrough();
    if (closed && row.date <= closed) conflict(`${closed} まで締めてあるので、この行は請求と結び付けられません。`);
    // What the book's write gate refuses for certain is refused here, before 入金確認 is written.
    if (ctx.store.account(row.accountId)?.active !== 1) conflict('この口座は無効です。科目の設定で有効に戻してから結び付けてください。');
    const opening = ledger.opening(row.accountId);
    if (opening && row.date < opening.onDate) conflict(`この行は、口座の期首（${opening.onDate}）より前の日付です。`);
    const category = ctx.store.account(body.categoryId);
    if (!category || category.money === 1 || category.kind !== 'income' || category.active !== 1) throw new DomainError('validation', '収入の科目（有効なもの）を選んでください。', { field: 'categoryId' });
    const invoice = payments.invoice(body.invoiceId);
    if (!invoice) throw notFound();
    if (invoice.version !== body.invoiceVersion) conflict('ほかの人が先にこの請求を変更しました。再読み込みしてから、もう一度操作してください。');
    const state = stateOf(invoice);
    if (state !== 'open' && state !== 'partial') conflict('この請求は、もう入金済みか取り消されています。再読み込みしてください。');
    const remaining = invoice.amount_yen - invoice.paid_yen;
    const shortNote = body.acceptShortNote === undefined ? null : paymentsChecked(() => validateNote(body.acceptShortNote, '差額のメモ'));
    const flexible = body.allowPartial === true || shortNote !== null;
    if (!flexible && remaining !== row.amountYen) {
      conflict('この行の金額は、請求の残りの金額と違います。手数料が引かれた入金・一部の入金は、「請求」の画面で確定してください。');
    }
    if (flexible && row.amountYen > remaining) {
      conflict(`この行の金額（${row.amountYen.toLocaleString('ja-JP')}円）が請求の残額（${remaining.toLocaleString('ja-JP')}円）を超えています。`);
    }
    // N11: the difference of an accepted shortfall as 支払手数料, on an active 支払手数料. Without one the 収入 is booked
    // as before, and the answer says why (AI の判断).
    const shortYen = shortNote !== null ? remaining - row.amountYen : 0;
    const feeCategory = body.feeAsExpense === true && shortYen > 0 ? feeAccountOf(ctx) : null;
    const feeNote = body.feeAsExpense === true && shortYen > 0 && !feeCategory ? `科目に「${STATEMENT_FEE_ACCOUNT_NAME}」（有効なもの）が無いので、差額は分けずに、入金の額 ${yen(row.amountYen)} を収入として記帳しました。` : null;
    // 入金確認's deposit of the same bank line, or one made from the line (its key must come out as the line's). The same
    // money under another key there (read without the balance column) is not made twice (settle-sources.ts).
    const sources = settleSources(ctx, user.id);
    const blocked = invoiceBlock(sources, row);
    if (blocked) conflict(blocked);
    // K4: else 入金確認's deposit of this money read on another day, on no invoice (no second deposit of it).
    let deposit = sources.depositsByKey.get(row.lineKey) ?? apartDeposit(sources, row);
    if (!deposit) {
      if (payments.deposits().some((d) => d.invoice_id !== null && depositLineRef(payments, d).key === row.lineKey)) conflict('この行の入金は、入金確認でほかの請求に確定済みです。再読み込みしてください。');
      const fields = { bookedOn: row.date, description: row.description, amountYen: row.amountYen, balanceYen: row.balanceYen };
      const dupKey = depositKey(fields);
      const occurrence = (payments.keyCounts([dupKey]).get(dupKey) ?? 0) + 1;
      if (lineKey({ direction: 'in', date: row.date, description: row.description, amountYen: row.amountYen, balanceYen: row.balanceYen }, occurrence) !== row.lineKey) {
        conflict('入金確認に、同じ日・同じ摘要・同じ金額の入金があり、どれがこの行か見分けられません（残高の列が無い明細）。「請求」の画面で確定してください。');
      }
      const importId = payments.addImport(FROM_STATEMENT_LABEL, [{ line: row.line, ...fields, payerKey: normalizePayerName(row.description), dupKey }], user.id, deps.clock());
      deposit = payments.deposits().find((d) => d.import_id === importId) ?? null;
      if (!deposit) throw new Error('the deposit made from the line is missing');
    }
    // (1) 入金確認: the one confirmation (payments.sqlite3, then the organization's stage).
    const now = deps.clock();
    const acceptShort = shortNote !== null && row.amountYen < remaining ? { note: shortNote } : null;
    const confirmed = paymentsChecked(() => confirmInvoicePayment(payments, deps.organizations, { invoiceId: invoice.id, expectedVersion: body.invoiceVersion, depositIds: [deposit!.id], acceptShort, actor: user.id, now }));
    if (!confirmed) throw notFound();
    // (2) The books: the 収入, tied to the line. A failure here leaves the deposit confirmed and not booked (see above).
    const orgName = deps.organizations?.get(invoice.org_id)?.data.name ?? invoice.org_name;
    const d = { depositId: deposit.id, orgName, invoiceNumber: invoice.number };
    let made: { income: Tx; fee: Tx | null } | undefined;
    try {
      made = ctx.checked(() =>
        ctx.store.tx(() => {
          const line = openLine(ledger, row.id, body.expectedVersion);
          const w = { actor: user.id, now };
          const booked = feeCategory ? bookDepositWithFee(ledger, line, d, category.id, { categoryId: feeCategory, amountYen: shortYen }, w) : { income: bookDepositIncome(ledger, line, d, category.id, w), fee: null };
          statements.touch(line.id);
          ctx.store.addHistory('stmt_line', line.id, user.id, now, 'statement_invoice_matched', { invoiceNumber: invoice.number, number: [booked.income, booked.fee].filter((t): t is Tx => t !== null).map((t) => t.number).join('・') });
          return booked;
        }),
      );
    } catch (err) {
      const why = err instanceof DomainError ? err.message : '予期しないエラー';
      conflict(`請求 ${invoice.number} の入金として入金確認で確定しましたが、帳簿への記帳はできませんでした（${why}）。この行の候補の「入金確認の入金」か、「請求」の「入金から記帳」で記帳できます。`);
    }
    ctx.changed();
    const answer: StatementMatchInvoiceResponse = {
      txId: made!.income.id,
      number: made!.income.number,
      invoiceNumber: invoice.number,
      org: confirmed.org,
      incomeYen: made!.income.amountYen,
      fee: made!.fee ? { txId: made!.fee.id, number: made!.fee.number, amountYen: made!.fee.amountYen } : null,
      feeNote,
    };
    return answer;
  });

  // ---- 立替の返金への照合

  app.post('/api/books/ledger/statements/match-claims', async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(claimsBody, request.body);
    if (body.claims.length > BOOKS_LIMITS.settleMax) throw new DomainError('validation', overAtOnce('明細の行に結び付けられる', BOOKS_LIMITS.settleMax, body.claims.length), { field: 'claims' });
    if (new Set(body.claims.map((c) => c.id)).size !== body.claims.length) throw new DomainError('validation', '同じ申請が 2 回選ばれています。', { field: 'claims' });
    const row = ctx.checked(() => openLine(ledger, body.lineId, body.expectedVersion));
    if (row.direction !== 'out') throw new DomainError('validation', '立替の返金と結び付けられるのは、出金の行だけです。', { field: 'lineId' });
    const claims = claimsStore(ctx.store);
    const rows = body.claims.map((c) => claims.claim(c.id));
    if (rows.some((c) => !c)) throw notFound();
    // One's own claim is paid back by another member (not-self.ts), as on 立替精算's screen.
    const own = ownedBySelf(user.id, rows, (c) => c?.claimant_id);
    if (own.length > 0) throw new DomainError('forbidden', `${own.map((c) => claimNumber(c!.fiscal_year, c!.seq)).join('・')} はご自身の申請です。${NOT_OWN_PAYMENT}`);
    // Nor the members whose 返金先 the person asking saved for them (代わりに登録, 2026-12-20).
    requireNotRefundProxy(ctx, user, rows);
    const total = rows.reduce((n, c) => n + c!.amount_yen, 0);
    if (total !== row.amountYen) throw new DomainError('validation', `選んだ立替の合計（${total.toLocaleString('ja-JP')}円）が、行の金額（${row.amountYen.toLocaleString('ja-JP')}円）と違います。`, { field: 'claims' });
    const now = deps.clock();
    const paid = ctx.checked(() =>
      claims.payClaimsInLedger(body.claims, row.date, row.accountId, user.id, now, {
        line: statementLineRef(row),
        // In the same write: the line as the screen read it, then its version and its record.
        within: (txs) => {
          const line = statements.line(row.id);
          if (!line || line.removedAt || line.version !== body.expectedVersion || line.excludedAt) conflict('ほかの人が先に明細の行を変更しました。再読み込みしてから、もう一度操作してください。');
          statements.touch(row.id);
          ctx.store.addHistory('stmt_line', row.id, user.id, now, 'statement_claims_matched', { claims: rows.map((c) => claimNumber(c!.fiscal_year, c!.seq)).join('・'), numbers: txs.map((t) => t.number).join('・') });
        },
      }),
    );
    ctx.changed();
    tellClaimants(ctx, 'paid', paid.claims, user.id);
    return { paid: paid.claims.map((c) => claimNumber(c.fiscal_year, c.seq)), txs: paid.txs.map((t) => ({ id: t.id, number: t.number })) };
  });

  // ---- 未収・未払への照合 (K1)

  app.post('/api/books/ledger/statements/match-item', async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(itemBody, request.body);
    const now = deps.clock();
    const made = ctx.checked(() =>
      ctx.store.tx(() => {
        const row = openLine(ledger, body.lineId, body.expectedVersion);
        const item = ledger.item(body.itemId);
        if (!item) throw notFound();
        const label = ITEM_KIND_LABELS[item.kind];
        // What the candidate stood on, read again inside the write: the owner, the state, the version, the way, the amount.
        if (!settledHere(item.owner)) conflict(`${REPORT_OWNER_LABELS[item.owner] ?? item.owner}の${label}は、ここでは清算済にできません。${settledElsewhere(item.owner) ?? ''}`);
        if (item.voided || item.state !== 'open') conflict(`この${label}は、もう清算済か取り消されています。再読み込みしてください。`);
        if (item.version !== body.itemVersion) conflict(`ほかの人が先にこの${label}を変更しました。再読み込みしてから、もう一度操作してください。`);
        const way = itemDirection(item.kind);
        if (way === null) throw new DomainError('validation', `${label}は、明細の行から清算済にできません。`, { field: 'itemId' });
        if (way !== row.direction) throw new DomainError('validation', way === 'out' ? '未払と結び付けられるのは、出金の行だけです。' : '未収と結び付けられるのは、入金の行だけです。', { field: 'itemId' });
        if (item.openYen !== row.amountYen) {
          throw new DomainError('validation', `この行の金額（${yen(row.amountYen)}）が、${label}の残り（${yen(item.openYen)}）と違います。一部だけの支払い・受け取りは「未収・未払」で清算済にしてから、この行をその取引と結び付けてください。`, { field: 'itemId' });
        }
        const [tx] = settleItems(ledger, [{ itemId: item.id, expectedVersion: body.itemVersion, sourceRef: row.id }], { date: row.date, accountId: row.accountId, line: statementLineRef(row) }, { actor: user.id, now, by: 'statement' });
        statements.touch(row.id);
        const name = item.counterparty || item.memo || `（相手先なし）の${label}`;
        ctx.store.addHistory('stmt_line', row.id, user.id, now, 'statement_item_settled', { kind: label, name, number: tx!.number });
        return { tx: tx!, label, name };
      }),
    );
    ctx.changed();
    return { txId: made.tx.id, number: made.tx.number, kindLabel: made.label, name: made.name };
  });

  // ---- 支払予定・入金予定への照合 (K1)

  app.post('/api/books/ledger/statements/match-planned', async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(plannedBody, request.body);
    const now = deps.clock();
    const made = ctx.checked(() =>
      ctx.store.tx(() => {
        const row = openLine(ledger, body.lineId, body.expectedVersion);
        const t = ledger.tx(body.txId);
        if (!t) throw notFound();
        // What the candidate stood on, read again inside the write.
        if (t.voided) conflict('この取引は取り消されています。再読み込みしてください。');
        if (t.version !== body.txVersion) conflict('ほかの人が先にこの取引を変更しました。再読み込みしてから、もう一度操作してください。');
        if (ledger.liveLinkOfTx(t.id)) conflict('この取引は、もうほかの明細の行と結び付いています。再読み込みしてください。');
        if (!PLANNED_SOURCES.includes(t.source)) conflict('この取引の日付は、明細の画面からは直せません（ほかの画面で作った取引です）。');
        // The candidate's own terms (candidates.ts plannedFits): a 支出 of the line's account and amount, 発生日 apart.
        if (!plannedFits(ledger, t, row)) {
          throw new DomainError('validation', 'この取引は、この行の支払予定として結び付けられません（出金の行で、口座・金額が同じ、発生日が日付と違う、日付が 2〜45 日離れた支出だけ）。', { field: 'txId' });
        }
        const from = t.date;
        const reason = `銀行の明細の行（${row.date}）に合わせて、お金が動いた日を ${from} から直しました`;
        const moved = from === row.date ? t : updateTx(ledger, t.id, body.txVersion, { ...t, date: row.date }, reason, { actor: user.id, now, by: 'manual' });
        linkLine(ledger, statementLineRef(row), [moved.id], '', { actor: user.id, now });
        statements.touch(row.id);
        ctx.store.addHistory('stmt_line', row.id, user.id, now, 'statement_planned_matched', { number: moved.number, from, to: row.date });
        return { tx: moved, from };
      }),
    );
    ctx.changed();
    return { txId: made.tx.id, number: made.tx.number, from: made.from, to: made.tx.date };
  });

  // ---- まとめて照合 (all or nothing)

  app.post('/api/books/ledger/statements/match-bulk', { bodyLimit: BULK_BODY }, async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(bulkBody, request.body);
    if (new Set(body.items.map((i) => i.lineId)).size !== body.items.length) throw new DomainError('validation', '同じ行が 2 回あります。', { field: 'items' });
    const txIds = body.items.flatMap((i) => i.txIds);
    if (new Set(txIds).size !== txIds.length) throw new DomainError('validation', '同じ取引が 2 つの行に選ばれています。どちらの行の取引か、1 行ずつ確かめてください。', { field: 'items' });
    const now = deps.clock();
    const matched = ctx.checked(() =>
      ctx.store.tx(() =>
        body.items.map((item) => {
          const row = openLine(ledger, item.lineId, item.expectedVersion);
          linkLine(ledger, statementLineRef(row), item.txIds, '', { actor: user.id, now });
          statements.touch(row.id);
          ctx.store.addHistory('stmt_line', row.id, user.id, now, 'statement_matched', { numbers: item.txIds.map((id) => ledger.tx(id)?.number ?? '').join('・') });
          return row.id;
        }),
      ),
    );
    ctx.changed();
    return { matched: matched.length };
  });

  // ---- v2 フロー統合: 銀行明細ドロワーから全未入金請求を選ぶ / 請求詳細から未処理銀行入金を選ぶ

  // ?lineId=: the invoices best for that line first (金額・名義, 入金確認's ranking), with why (N10, 2026-12-20).
  const openInvoicesQuery = z.strictObject({ lineId: z.string().regex(STATEMENT_LINE_ID).optional() });
  app.get('/api/books/ledger/statements/open-invoices', async (request): Promise<StatementOpenInvoicesResponse> => {
    const { user } = openStatements(ctx, request, 'viewer');
    const q = deps.parse(openInvoicesQuery, request.query);
    const sources = settleSources(ctx, user.id);
    const live = sources.invoices.filter((i) => stateOf(i.row) !== 'void');
    const view = (i: (typeof live)[number], reasons?: string[]) => ({
      invoiceId: i.row.id,
      invoiceVersion: i.row.version,
      number: i.row.number,
      orgName: i.orgName,
      amountYen: i.row.amount_yen,
      paidYen: i.row.paid_yen,
      remainingYen: i.remainingYen,
      dueOn: i.row.due_on,
      categoryId: i.categoryId,
      ...(reasons ? { reasons } : {}),
    });
    const line = q.lineId ? statements.line(q.lineId) : null;
    if (!line || line.removedAt) return { invoices: live.map((i) => view(i)) };
    const byId = new Map(live.map((i) => [i.row.id, i]));
    const ranked = rankInvoicesFor({ id: line.id, bookedOn: line.date, amountYen: line.amountYen, payerKey: normalizePayerName(line.description) }, live.map((i) => i.rank));
    return { invoices: ranked.map((r) => view(byId.get(r.invoice.id)!, r.reasons)) };
  });

  // ?invoiceId=: the lines best for that invoice first (金額の合い方・名義, rankDeposit), with why (N10, 2026-12-20: the
  // list was every open line by day, and a payment with the fee taken off was hard to find among them).
  const openDepositsQuery = z.strictObject({ invoiceId: z.string().regex(/^iv_[0-9a-f]{16}$/).optional() });
  app.get('/api/books/ledger/statements/open-deposits', async (request): Promise<StatementOpenDepositsResponse> => {
    const { ledger, user } = openStatements(ctx, request, 'viewer');
    const q = deps.parse(openDepositsQuery, request.query);
    const allIn = statements.liveLines().filter((l) => l.direction === 'in');
    const statusMap = lineStatuses(ledger, statements, allIn);
    const accNames = new Map(ctx.store.accounts().map((a) => [a.id, accountTitle(a)]));
    const deposits = allIn
      .filter((l) => {
        const st = statusMap.get(l.id);
        return st?.state === 'open' && !st.conflict;
      })
      .sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id))
      .map((l) => ({
        lineId: l.id,
        version: l.version,
        accountId: l.accountId,
        accountName: accNames.get(l.accountId) ?? l.accountId,
        date: l.date,
        description: l.description,
        amountYen: l.amountYen,
      }));
    const invoice = q.invoiceId ? (settleSources(ctx, user.id).invoices.find((i) => i.row.id === q.invoiceId) ?? null) : null;
    if (!invoice) return { deposits };
    const ranked = deposits
      .map((d) => ({ d, r: rankDeposit(invoice.rank, { id: d.lineId, bookedOn: d.date, amountYen: d.amountYen, payerKey: normalizePayerName(d.description) }) }))
      .sort((a, b) => b.r.score - a.r.score || b.d.date.localeCompare(a.d.date) || a.d.lineId.localeCompare(b.d.lineId));
    return { deposits: ranked.map(({ d, r }) => ({ ...d, score: r.score, amountFit: r.amountFit, reasons: r.reasons })) };
  });

  // ---- K5: 入金確認's deposits on no invoice that no statement line has (imported there before the statements)

  app.get('/api/books/ledger/statements/legacy-deposits', async (request): Promise<StatementLegacyDepositsResponse> => {
    openStatements(ctx, request, 'viewer');
    const payments = deps.payments;
    if (!payments) return { depositIds: [] };
    const lines = statements.liveLines();
    const keys = new Set(lines.map((l) => l.lineKey));
    const loose = new Set(lines.filter((l) => l.direction === 'in').map((l) => looseKey(l.date, l.description, l.amountYen)));
    const depositIds = payments
      .deposits()
      .filter((d) => d.invoice_id === null && d.excluded === 0 && d.removed_at === null)
      .filter((d) => !keys.has(depositLineRef(payments, d).key) && !loose.has(looseKey(d.booked_on, d.description, d.amount_yen)))
      .map((d) => d.id);
    return { depositIds };
  });

  // ---- K4: the open lines a deposit 入金から記帳 waits to book may be (its amount, within depositApartDays)

  app.get('/api/books/ledger/statements/deposit-twins', async (request): Promise<StatementDepositTwinsResponse> => {
    const { ledger, user } = openStatements(ctx, request, 'viewer');
    const toBook = [...candidateSources(ctx, ledger, statements, user.id).deposits.values()];
    if (toBook.length === 0) return { twins: {} };
    const allIn = statements.liveLines().filter((l) => l.direction === 'in');
    const statuses = lineStatuses(ledger, statements, allIn);
    const open = allIn.filter((l) => statuses.get(l.id)?.state === 'open' && !statuses.get(l.id)?.conflict);
    const accNames = new Map(ctx.store.accounts().map((a) => [a.id, accountTitle(a)]));
    const days = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;
    const twins: StatementDepositTwinsResponse['twins'] = {};
    for (const d of toBook) {
      const same = open
        .filter((l) => l.amountYen === d.amountYen && days(l.date, d.bookedOn) <= STATEMENT_CANDIDATE_LIMITS.depositApartDays)
        .sort((a, b) => days(a.date, d.bookedOn) - days(b.date, d.bookedOn) || a.id.localeCompare(b.id))
        .slice(0, 3)
        .map((l) => ({ lineId: l.id, accountId: l.accountId, accountName: accNames.get(l.accountId) ?? '', date: l.date, description: l.description }));
      if (same.length > 0) twins[d.depositId] = same;
    }
    return { twins };
  });
}
