import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, BOOKS_LIMITS, oneLine } from '../../../shared/books.js';
import { LEDGER_LIMITS, optionalReason, TX_ID, validateReason, type Tx, type TxInput } from '../../../shared/books-ledger.js';
import { FILEBOX_ID } from '../../../shared/books-filebox.js';
import {
  STATEMENT_FEE_ACCOUNT_NAME,
  STATEMENT_LIMITS,
  STATEMENT_LINE_ID,
  STATEMENT_YAYOI_NOTE,
  type StatementCandidatesResponse,
  type StatementLineCandidates,
  type StatementMatchDepositResponse,
  type StatementRegisterResponse,
} from '../../../shared/books-statements.js';
import { DomainError } from '../../domain/types.js';
import { depositFee } from '../../payments/fee.js';
import { historyDetail, type BooksRouteContext } from '../context.js';
import { returnToFilebox } from '../filebox/routes.js';
import { fileboxStore } from '../filebox/store.js';
import { createTx, linkLine, unlinkLine, updateTx, voidTx } from '../ledger/index.js';
import { settlableTx } from '../ledger-screens/tx-routes.js';
import { openStatements } from './access.js';
import { bookDepositIncome, bookDepositWithFee, conflict, feeAccountOf, openLineOf } from './line-writes.js';
import { apartFits, candidateSources, lineCandidates } from './candidates.js';
import { lineStatus, lineStatuses, statementLineRef } from './state.js';
import { StatementsStore, type StatementLineRow } from './store.js';

// 口座：明細から記帳 A-2a (2026-12-12, 見直し_v1 §5.3 (a)・§10 Q3/Q4): the candidates of the open lines and the ways a line
// goes into the book, under /api/books/ledger/statements (the same switch, permission and version as A-1: access.ts).
// - 登録 (register): a 収入・支出 (or a move to or from another account) made from the line through the book's write
//   gate (createTx, source 'statement', its record the line) and tied to the line in the same write. One line or many,
//   all or nothing. The values are the ones the screen sends (Q4: a candidate or a rule never registers by itself). A
//   証憑 is attached after the registration is kept, as 帳簿's 記帳 form does (its failure leaves the registration).
// - 照合 (match): the line tied to existing transactions (their amounts add up to it), or to 入金確認's deposit of the
//   same bank line, confirmed and not in the books yet: then its 収入 is made here as 入金から記帳 makes it (source
//   'payments', the deposit's id, the same 相手先 and 摘要), tied to this line. 入金確認 and 入金から記帳 are not
//   changed: this is a second way, and the line's key stops the second of the two ways (the write gate refuses a second
//   tie of the key; 入金から記帳 lists the deposit as booked).
// - 弥生で記帳済み (mark): the line tied to no transaction with a note (並走中; 入金確認's 別に記帳済み).
// - 解除 (unlink): only this line's own tie, with the reason when one is written. A transaction made from the line (source 'statement') or a
//   deposit booked from it (source 'payments') is withdrawn with it, in the same SQLite transaction; transactions it
//   was only matched to stay. A 証憑 on a withdrawn transaction goes back to the box afterwards. A tie made by
//   入金から記帳 is taken back there.
// The line's version moves with each of these (a screen's check), and every write is refused for a line set aside,
// already in the books, or whose key another account's line holds (state.ts), with its own words before the write gate.

const version = z.number().int().min(1);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const lineRef = { lineId: z.string().regex(STATEMENT_LINE_ID), expectedVersion: version };
const registerBody = z.strictObject({
  items: z
    .array(
      z.strictObject({
        ...lineRef,
        categoryId: z.string().regex(ACCOUNT_ID).nullable().optional(),
        otherAccountId: z.string().regex(ACCOUNT_ID).nullable().optional(),
        counterparty: z.string().max(400),
        memo: z.string().max(BOOKS_LIMITS.memo * 2),
        department: z.string().max(200),
        accrualDate: day.nullable().optional(),
        fileboxId: z.string().regex(FILEBOX_ID).nullable().optional(),
        fileboxVersion: version.nullable().optional(),
      }),
    )
    .min(1)
    .max(STATEMENT_LIMITS.bulk),
});
/** The lines of one action with their 摘要 are more than the app's own limit of a body (64 KB). */
const REGISTER_BODY = 8 * 1024 * 1024;
const matchBody = z.strictObject({ ...lineRef, txIds: z.array(z.string().regex(TX_ID)).min(1).max(LEDGER_LIMITS.settleMax), settleAhead: z.boolean().optional() });
const depositBody = z.strictObject({
  ...lineRef,
  depositId: z.string().regex(/^dp_[0-9a-f]{16}$/),
  categoryId: z.string().regex(ACCOUNT_ID),
  /** N11: book the difference the payer took off (its shortfall accepted on 入金確認) as 支払手数料 with the 収入. */
  feeAsExpense: z.boolean().optional(),
});
const markBody = z.strictObject({ ...lineRef, note: z.string().max(LEDGER_LIMITS.note * 2).optional() });
const unlinkBody = z.strictObject({ ...lineRef, reason: z.string().max(LEDGER_LIMITS.reason * 2).optional() });
const candidatesQuery = z.strictObject({ accountId: z.string().regex(ACCOUNT_ID), lineId: z.string().regex(STATEMENT_LINE_ID).optional() });

export function registerStatementBookRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps } = ctx;
  const statements = new StatementsStore(ctx.store);
  const w = (actor: string) => ({ actor, now: deps.clock() });

  ctx.addHistoryText((h) => {
    if (h.subject !== 'stmt_line') return null;
    const { s, n, withNote } = historyDetail(h);
    const withReason = (text: string) => (s('reason') ? `${text}（${s('reason')}）` : text);
    switch (h.action) {
      case 'statement_registered':
        return `明細の行から登録しました（${s('number')}）`;
      case 'statement_matched':
        return `明細の行を帳簿の取引と結び付けました（${s('numbers')}）`;
      case 'statement_marked':
        return withNote('明細の行に「帳簿に別に記帳済み」の印を付けました');
      case 'statement_unlinked':
        return withReason(n('voided') > 0 ? `明細の行の登録を解除し、取引 ${n('voided')} 件を取り消しました` : '明細の行と帳簿の取引の結び付けを解除しました');
      default:
        return null;
    }
  });

  /** A line the writes may tie (line-writes.ts). */
  const openLine = openLineOf(ctx, statements);

  const stmtTxInput = (row: StatementLineRow, item: z.infer<typeof registerBody>['items'][number]): TxInput => {
    const base = { counterparty: item.counterparty, memo: item.memo, department: item.department, source: 'statement' as const, sourceRef: row.id, amountYen: row.amountYen };
    if (item.otherAccountId) {
      if (item.categoryId) throw new DomainError('validation', '口座の移動には科目を入力しません。', { field: 'categoryId' });
      // The money leaves this account on an out line, and comes in from the other one on an in line.
      const [from, to] = row.direction === 'out' ? [row.accountId, item.otherAccountId] : [item.otherAccountId, row.accountId];
      return { ...base, kind: 'move', date: row.date, accrualDate: row.date, accountId: from, toAccountId: to, categoryId: null, toCategoryId: null };
    }
    return {
      ...base,
      kind: row.direction === 'in' ? 'income' : 'expense',
      date: row.date,
      accrualDate: item.accrualDate ?? row.date,
      accountId: row.accountId,
      toAccountId: null,
      categoryId: item.categoryId ?? null,
      toCategoryId: null,
    };
  };

  // ---- candidates (会計を見る)

  app.get('/api/books/ledger/statements/candidates', async (request): Promise<StatementCandidatesResponse> => {
    const { user, ledger } = openStatements(ctx, request, 'viewer');
    const q = deps.parse(candidatesQuery, request.query);
    const account = ctx.store.account(q.accountId);
    if (!account || account.money !== 1) throw new DomainError('validation', '口座には「口座（現金・預金）」の印がある科目を選んでください。', { field: 'accountId' });
    const rows = q.lineId ? [statements.line(q.lineId)].filter((r): r is StatementLineRow => r !== null && r.removedAt === null && r.accountId === q.accountId) : statements.linesOf(q.accountId);
    const statuses = lineStatuses(ledger, statements, rows);
    const open = rows.filter((r) => statuses.get(r.id)!.state === 'open' && statuses.get(r.id)!.conflict === null);
    const sources = candidateSources(ctx, ledger, statements, user.id);
    const lines: StatementLineCandidates[] = open.map((r) => ({ lineId: r.id, version: r.version, ...lineCandidates(ctx, ledger, statements, sources, r) }));
    return { accountId: q.accountId, lines };
  });

  // ---- 登録 (one line or many)

  app.post('/api/books/ledger/statements/register', { bodyLimit: REGISTER_BODY }, async (request): Promise<StatementRegisterResponse> => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(registerBody, request.body);
    if (new Set(body.items.map((i) => i.lineId)).size !== body.items.length) throw new DomainError('validation', '同じ行が 2 回あります。', { field: 'items' });
    const boxes = body.items.filter((i) => i.fileboxId);
    if (boxes.length > 0 && !ctx.featureOn('filebox')) throw new DomainError('validation', '証憑の機能が有効になっていないので、証憑を添付できません。', { field: 'fileboxId' });
    if (boxes.some((i) => !i.fileboxVersion)) throw new DomainError('validation', '証憑の版がありません。再読み込みしてください。', { field: 'fileboxVersion' });
    if (new Set(boxes.map((i) => i.fileboxId)).size !== boxes.length) throw new DomainError('validation', '同じ証憑が 2 回あります。', { field: 'fileboxId' });
    const opts = w(user.id);
    const registered = ctx.checked(() =>
      ctx.store.tx(() =>
        body.items.map((item) => {
          const row = openLine(ledger, item.lineId, item.expectedVersion);
          const tx = createTx(ledger, stmtTxInput(row, item), { ...opts, by: 'statement', line: statementLineRef(row) });
          statements.touch(row.id);
          ctx.store.addHistory('stmt_line', row.id, user.id, opts.now, 'statement_registered', { number: tx.number });
          return { lineId: row.id, txId: tx.id, number: tx.number };
        }),
      ),
    );
    // The 証憑 after the registration is kept (its own transaction; 帳簿's 記帳 form does the same).
    const files = fileboxStore(ctx.store);
    const fileboxFailed: StatementRegisterResponse['fileboxFailed'] = [];
    for (const item of boxes) {
      const made = registered.find((r) => r.lineId === item.lineId)!;
      try {
        if (!files.attach(item.fileboxId!, item.fileboxVersion!, { kind: 'tx', id: made.txId }, user.id, deps.clock())) throw new Error('missing');
      } catch {
        fileboxFailed.push({ lineId: item.lineId, fileboxId: item.fileboxId!, message: `${made.number} は登録しましたが、証憑を添付できませんでした（ほかの人が先に添付した・帳簿に付けない証憑にしたなど）。証憑の画面で確かめてください。` });
      }
    }
    ctx.changed();
    return { registered, fileboxFailed };
  });

  // ---- 照合: existing transactions, or 入金確認's confirmed deposit of the same bank line

  app.post('/api/books/ledger/statements/match', async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(matchBody, request.body);
    const opts = w(user.id);
    // The transactions tied, with their numbers (2026-12-21: the AI connections' 照合 answers them; the screen reads the count).
    const txs = ctx.checked(() =>
      ctx.store.tx(() => {
        const row = openLine(ledger, body.lineId, body.expectedVersion);
        // Chosen from the book's list (2026-12-28, UntiedPick): one entered as まだ払っていない is paid by this line, so its
        // day is moved to the line's, as 照合 with a 支払予定 does. The AI connection's 照合 does not ask for it.
        if (body.settleAhead) {
          for (const id of body.txIds) {
            const t = ledger.tx(id);
            if (!t || t.accountId !== row.accountId || ledger.liveLinkOfTx(id) || !settlableTx(t, ctx.today())) continue;
            updateTx(ledger, id, t.version, { ...t, date: row.date }, `銀行の明細の行（${row.date}）に合わせて、お金が動いた日を ${t.date} から直しました`, { ...opts, by: 'manual' });
          }
        }
        linkLine(ledger, statementLineRef(row), body.txIds, '', opts);
        statements.touch(row.id);
        const tied = body.txIds.map((id) => ledger.tx(id)!);
        ctx.store.addHistory('stmt_line', row.id, user.id, opts.now, 'statement_matched', { numbers: tied.map((t) => t.number).join('・') });
        return tied.map((t) => ({ id: t.id, number: t.number, date: t.date, amountYen: t.amountYen }));
      }),
    );
    ctx.changed();
    return { matched: body.txIds.length, txs };
  });

  app.post('/api/books/ledger/statements/match-deposit', async (request): Promise<StatementMatchDepositResponse> => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(depositBody, request.body);
    if (!deps.payments) conflict('入金確認が使えないので、この行を入金確認の入金と結び付けられません。');
    const opts = w(user.id);
    // N11: the difference that can be a fee (payments/fee.ts, the reading the candidate gave), refused when there is
    // none; without an active 支払手数料 the 収入 is booked as before and the answer says why (as match-invoice does).
    let feeYen: number | null = null;
    if (body.feeAsExpense === true) {
      const fee = depositFee(deps.payments!, body.depositId);
      if (fee.feeYen === null) throw new DomainError('validation', `${fee.why}差額を分けずに結び付けるときは、印を外してください。`, { field: 'feeAsExpense' });
      feeYen = fee.feeYen;
    }
    const feeCategory = feeYen !== null ? feeAccountOf(ctx) : null;
    const feeNote = feeYen !== null && !feeCategory ? `科目に「${STATEMENT_FEE_ACCOUNT_NAME}」（有効なもの）が無いので、差額は分けずに、入金の額を収入として記帳しました。` : null;
    const made = ctx.checked(() =>
      ctx.store.tx(() => {
        const row = openLine(ledger, body.lineId, body.expectedVersion);
        if (row.direction !== 'in') throw new DomainError('validation', '入金確認の入金と結び付けられるのは、入金の行だけです。', { field: 'lineId' });
        const sources = candidateSources(ctx, ledger, statements, user.id);
        // The deposit of the same bank line, or one of another day the line's candidates offer (K4: apartFits).
        const same = sources.deposits.get(row.lineKey);
        const d = same?.depositId === body.depositId ? same : (sources.apart.find((x) => x.depositId === body.depositId && apartFits(sources, x, row)) ?? null);
        if (!d) conflict('この入金は、この明細の行と結び付けられる「確定済みで、まだ帳簿にない入金」ではありません（同じ金額・名前の近い入金だけ）。再読み込みしてください。');
        // The 収入 入金から記帳 makes for the deposit (deposit-routes.ts), on this line's day and account, tied to this line;
        // with its 支払手数料 when asked (N11: the 収入 is then the line's amount and the difference, line-writes.ts).
        const booked = feeYen !== null && feeCategory ? bookDepositWithFee(ledger, row, d!, body.categoryId, { categoryId: feeCategory, amountYen: feeYen }, opts) : { income: bookDepositIncome(ledger, row, d!, body.categoryId, opts), fee: null };
        statements.touch(row.id);
        ctx.store.addHistory('stmt_line', row.id, user.id, opts.now, 'statement_registered', { number: [booked.income, booked.fee].filter((t): t is Tx => t !== null).map((t) => t.number).join('・') });
        return booked;
      }),
    );
    ctx.changed();
    return {
      txId: made.income.id,
      number: made.income.number,
      incomeYen: made.income.amountYen,
      fee: made.fee ? { txId: made.fee.id, number: made.fee.number, amountYen: made.fee.amountYen } : null,
      feeNote,
    };
  });

  // ---- 弥生で記帳済み (並走中)

  app.post('/api/books/ledger/statements/mark', async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(markBody, request.body);
    const note = ctx.checked(() => oneLine(body.note ?? '', LEDGER_LIMITS.note, 'メモ', 'note')) || STATEMENT_YAYOI_NOTE;
    const opts = w(user.id);
    ctx.checked(() =>
      ctx.store.tx(() => {
        const row = openLine(ledger, body.lineId, body.expectedVersion);
        linkLine(ledger, statementLineRef(row), [], note, opts);
        statements.touch(row.id);
        ctx.store.addHistory('stmt_line', row.id, user.id, opts.now, 'statement_marked', { note });
      }),
    );
    ctx.changed();
    return { marked: true };
  });

  // ---- 解除: this line's own tie

  app.post('/api/books/ledger/statements/unlink', async (request) => {
    const { user, ledger } = openStatements(ctx, request, 'editor');
    const body = deps.parse(unlinkBody, request.body);
    const reason = ctx.checked(() => optionalReason(body.reason));
    const opts = w(user.id);
    const withdrawn = ctx.checked(() =>
      ctx.store.tx(() => {
        const row = statements.line(body.lineId);
        if (!row || row.removedAt) return conflict('この明細の行が見つかりません（取り込みが取り消されたなど）。再読み込みしてください。');
        if (row.version !== body.expectedVersion) conflict('ほかの人が先に明細の行を変更しました。再読み込みしてから、もう一度操作してください。');
        const status = lineStatus(ledger, statements, row);
        if (!status.own || !status.link) {
          conflict(status.link?.lineKind === 'payments_deposit' ? 'この行は、入金確認の「入金から記帳」で帳簿に入っています。取り消すときは、入金から記帳の画面で取り消してください。' : 'この行は帳簿に結び付いていません。再読み込みしてください。');
        }
        const made = status.link!.txIds
          .map((id) => ledger.tx(id)!)
          .filter((t) => !t.voided && ((t.source === 'statement' && t.sourceRef === row.id) || t.source === 'payments'));
        if (made.length > 0) validateReason(reason);
        unlinkLine(ledger, row.lineKey, reason, opts);
        for (const t of made) voidTx(ledger, t.id, t.version, reason, { ...opts, by: t.source });
        statements.touch(row.id);
        ctx.store.addHistory('stmt_line', row.id, user.id, opts.now, 'statement_unlinked', { reason, voided: made.length });
        return made.map((t) => t.id);
      }),
    );
    // A 証憑 attached to a withdrawn transaction goes back to the box (未処理), so the line can be registered again with
    // it: from 口座 the way to correct a registration is to untie and register again (its transaction is changed
    // nowhere else). After the commit, as attaching is (FileboxStore opens its own transaction).
    let fileboxReturned = 0;
    for (const txId of withdrawn) {
      for (const receipt of ctx.store.receipts('tx', txId)) {
        try {
          if (returnToFilebox(ctx, receipt.id, user.id)) fileboxReturned += 1;
        } catch {
          // Left on the withdrawn transaction: 証憑 shows it there, and it can be taken off by hand.
        }
      }
    }
    ctx.changed();
    return { unlinked: true, voided: withdrawn.length, fileboxReturned };
  });
}
