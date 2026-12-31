import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ACCOUNT_ID, accountTitle, BOOKS_LIMITS, BooksValidationError } from '../../../shared/books.js';
import { isSuspenseAccount, ITEM_KIND_LABELS, LEDGER_LIMITS, TX_ID, TX_KIND_LABELS, TX_KINDS, TX_SOURCE_LABELS, TX_SOURCES, type Tx, type TxInput, type TxSource } from '../../../shared/books-ledger.js';
import {
  ITEM_OWNER_LABELS,
  type TxDetailResponse,
  type TxItemView,
  type TxLinkView,
  type TxListResponse,
  type TxRevisionView,
  type TxUpcoming,
  type TxView,
} from '../../../shared/books-ledger-tx.js';
import { compareDepartments } from '../../../shared/departments.js';
import { DomainError, notFound } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { balancesAfter, bookMode, createTx, LedgerRefused, LedgerStore, listTotals, recategorizeTx, restoreTx, txList, updateTx, voidTx, type RevisionRow } from '../ledger/index.js';
import { attachMadeIn, fileboxRefs } from '../filebox/routes.js';
import { receiptView, type Books } from '../views.js';
import { TX_ACTION_LABELS, txChanges } from './change-words.js';

// The books screen after the switch (帳簿・記帳 on the single-entry book, 版 '2', 担当 P1-4, 2026-12-04). The list of
// transactions (by 発生日's year, with a search and filters), one transaction with its revisions, the item it paid
// and its statement line, and the entry: 収入・支出・移動・付け替え made by hand (source 手入力), 直す・取り消す・取り消し
// を戻す (with the version; only 取り消す asks for a reason), and 科目を直す for a transaction of any source.
// - 会計を見る reads, 会計の確定 writes; then the book's version: while it is '1' (the double-entry journals, until the
//   switch) every route answers 409 ledger_inactive, as the writes would.
// - Writes go through ledger/write.ts only (by 'manual'), lists come from ledger/read.ts (txList).
// The design: _目録/設計/会計機能の拡張_20261203/版2の画面の入口_v1.md.
// 2026-12-20 (記帳テスト B-6・C-5): each transaction says whether its money moves after today (upcoming: 未収・未払 as
// 未収・未払 counts them, or only to come), the list is narrowed to those (upcoming=1) and to those without a 部局
// (noDepartment=1, 残高と予算's 部局なし).

/**
 * Where a transaction is changed when not here: the feature that made it (ledger/write.ts, mayChange, which is not
 * exported: books-p1tx-routes.test.ts checks this table against the writes for every source). This screen (by 'manual')
 * changes what it made, what the switch converted (移行) and what came from 弥生; 科目を直す is for any of them.
 */
const CHANGED_ELSEWHERE: Record<TxSource, string | null> = {
  manual: null,
  migration: null,
  yayoi: null,
  // The names of the screens as the 会計 tab's menu shows them (2026-12-20, 記帳テスト U3; the pane adds a link to each).
  statement: '銀行明細から作った取引です。修正する・取り消すのは銀行明細の画面です（科目はここで変更できます）。',
  payments: '請求の入金から記帳した取引です。取り消すのは「未記帳の入金（移行回収）」の画面、入金の確定を変えるのは請求管理の画面です（科目はここで変更できます）。',
  claim: '立替精算の返金でできた取引です。修正する・取り消すのは「立替の確認・返金」の画面です（科目はここで変更できます）。',
  cash: '現金（金庫）で登録した取引です。修正する・取り消すのは現金（金庫）の画面です（科目はここで変更できます）。',
  purchase: '購入申請から来た取引です。修正する・取り消すのは購入申請の画面です（科目はここで変更できます）。',
};

const LINE_KIND_LABELS: Record<TxLinkView['lineKind'], string> = { statement: '口座の明細', payments_deposit: '入金確認の入金' };

const txParams = z.strictObject({ txId: z.string().regex(TX_ID) });
const clientToken = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const version = z.number().int().min(1);
/** The reason is checked by the writes (one line, its length; required to withdraw only): a longer text is still a 422 there. */
const reason = z.string().max(LEDGER_LIMITS.reason * 2).optional();
const accountRef = z.string().regex(ACCOUNT_ID);

const listQuery = z.strictObject({
  fiscalYear: z.coerce.number().int().min(BOOKS_LIMITS.fiscalYearMin).max(BOOKS_LIMITS.fiscalYearMax).optional(),
  kind: z.enum(TX_KINDS).optional(),
  accountId: accountRef.optional(),
  categoryId: accountRef.optional(),
  department: z.string().max(BOOKS_LIMITS.department).optional(),
  source: z.enum(TX_SOURCES).optional(),
  q: z.string().max(BOOKS_LIMITS.query).optional(),
  voided: z.enum(['0', '1']).optional(),
  /** 証憑 (領収書) on it or not (2026-12-11, R9). */
  receipts: z.enum(['with', 'without']).optional(),
  /** The smallest amount (yen, 2026-12-11, R9: over 50,000 yen without a receipt). */
  minYen: z.coerce.number().int().min(0).max(BOOKS_LIMITS.amountMax).optional(),
  /** 日付 (the day the money moved) from and to, both in (2026-12-20, 記帳テスト N9): txList's own from・to. */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  /** Only those whose money moves after today (2026-12-20, B-6): upcomingOf is not null. */
  upcoming: z.enum(['1']).optional(),
  /** Only those without a 部局 (2026-12-20, C-5: 部局なし of 残高と予算). */
  noDepartment: z.enum(['1']).optional(),
});

/**
 * Whether a transaction's money moves after `today` (2026-12-20, 記帳テスト B-6: one booked as まだ払っていない was not told
 * apart from one paid). 'open' when 未収・未払 counts it today (ledger/read.ts openAt: arisen by today and paid or
 * received after it — the transaction itself, or the item it pays, which stays open until the day it is paid), else
 * 'planned': it arises after today too (前払・前受 to come), it is of 預り金・仮受金・仮払金 (openAt leaves them out), or it
 * is a 移動. None for a 付け替え (no money moves), a withdrawn one, or one whose day has come.
 */
export function upcomingOf(t: Pick<Tx, 'kind' | 'date' | 'accrualDate' | 'categoryId' | 'voided'>, today: string, suspense: ReadonlySet<string>): TxUpcoming | null {
  if (t.voided || t.kind === 'reclass' || t.date <= today) return null;
  if (t.kind === 'move' || (t.categoryId !== null && suspense.has(t.categoryId))) return 'planned';
  return t.accrualDate <= today ? 'open' : 'planned';
}

/**
 * A 収入・支出 whose money has not moved yet (its day is after today) and that this screen may change: 清算済にする puts it
 * on the day it was paid or received (2026-12-28).
 */
export const settlableTx = (t: Pick<Tx, 'kind' | 'date' | 'voided' | 'source'>, today: string): boolean => (t.kind === 'income' || t.kind === 'expense') && !t.voided && t.date > today && !CHANGED_ELSEWHERE[t.source];

/**
 * The entry form's fields (TxDraft). Each is checked by the write (validateTxInput: the fields of another kind, the
 * form of a day or an amount, 422 with the field); the source is always 手入力 here.
 */
const draft = z.strictObject({
  kind: z.unknown(),
  date: z.unknown(),
  accrualDate: z.unknown().optional(),
  amountYen: z.unknown(),
  accountId: z.unknown().optional(),
  toAccountId: z.unknown().optional(),
  categoryId: z.unknown().optional(),
  toCategoryId: z.unknown().optional(),
  counterparty: z.unknown().optional(),
  memo: z.unknown().optional(),
  department: z.unknown().optional(),
});

const byHand = (d: z.infer<typeof draft>): TxInput => ({ ...(d as unknown as TxInput), source: 'manual', sourceRef: null });

export function registerLedgerTxRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { deps, store } = ctx;
  const ledger = () => LedgerStore.of(store);
  /** 409 ledger_inactive until the switch (the same answer and words as the writes give). */
  const switched = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });

  const titleOf = (b: Books, id: string | null) => {
    if (!id) return null;
    const a = b.accounts.get(id);
    return a ? accountTitle(a) : '（不明な科目）';
  };

  /** The 預り金・仮受金・仮払金 accounts (their money is not 未収・未払: upcomingOf). */
  const suspenseIds = () => new Set(store.accounts().filter((a) => isSuspenseAccount(a)).map((a) => a.id));

  const view = (t: Tx, b: Books, upcoming: TxUpcoming | null = null): TxView => {
    const elsewhere = CHANGED_ELSEWHERE[t.source] ?? null;
    return {
      ...(upcoming ? { upcoming } : {}),
      id: t.id,
      number: t.number,
      fiscalYear: t.fiscalYear,
      kind: t.kind,
      kindLabel: TX_KIND_LABELS[t.kind],
      date: t.date,
      accrualDate: t.accrualDate,
      amountYen: t.amountYen,
      accountId: t.accountId,
      accountTitle: titleOf(b, t.accountId),
      toAccountId: t.toAccountId,
      toAccountTitle: titleOf(b, t.toAccountId),
      categoryId: t.categoryId,
      categoryTitle: titleOf(b, t.categoryId),
      toCategoryId: t.toCategoryId,
      toCategoryTitle: titleOf(b, t.toCategoryId),
      counterparty: t.counterparty,
      memo: t.memo,
      department: t.department,
      source: t.source,
      sourceLabel: TX_SOURCE_LABELS[t.source] ?? t.source,
      sourceRef: t.sourceRef,
      itemId: t.itemId,
      voided: t.voided,
      voidReason: t.voidReason,
      voidedAt: t.voidedAt,
      voidedByName: t.voidedBy ? b.nameOf(t.voidedBy) : null,
      version: t.version,
      createdAt: t.createdAt,
      createdByName: b.nameOf(t.createdBy),
      updatedAt: t.updatedAt,
      updatedByName: b.nameOf(t.updatedBy),
      editableHere: elsewhere === null,
      editElsewhere: elsewhere,
      recategorizable: !t.voided && t.kind !== 'move',
    };
  };

  /** `settled`: made by 清算済にする on 未収・未払 (P1-9), whose record says so instead of 記帳しました. */
  const revisionView = (r: RevisionRow, b: Books, settled = false): TxRevisionView => {
    const changes = txChanges(r, (id) => titleOf(b, id) ?? '（なし）');
    const actionLabel = settled && r.action === 'created' ? '清算済にしました（未収・未払の項目から記帳）' : (TX_ACTION_LABELS[r.action] ?? r.action);
    return { id: r.id, at: r.at, actorName: b.nameOf(r.actorId), action: r.action, actionLabel, reason: r.reason, changes };
  };

  const detail = (id: string): TxDetailResponse => {
    const l = ledger();
    const t = l.tx(id);
    if (!t) throw notFound();
    const b = ctx.books();
    const it = t.itemId ? l.item(t.itemId) : null;
    const item: TxItemView | null = it
      ? {
          id: it.id,
          kind: it.kind,
          kindLabel: ITEM_KIND_LABELS[it.kind],
          owner: it.owner,
          ownerLabel: ITEM_OWNER_LABELS[it.owner] ?? it.owner,
          ownerRef: it.ownerRef,
          accrualDate: it.accrualDate,
          amountYen: it.amountYen,
          settledYen: it.settledYen,
          openYen: it.openYen,
          state: it.state,
          counterparty: it.counterparty,
          memo: it.memo,
        }
      : null;
    const ln = l.liveLinkOfTx(t.id);
    const link: TxLinkView | null = ln
      ? { lineKind: ln.lineKind, lineKindLabel: LINE_KIND_LABELS[ln.lineKind], lineDate: ln.lineDate, direction: ln.direction, lineAmountYen: ln.lineAmountYen, note: ln.note, linkedAt: ln.linkedAt, linkedByName: b.nameOf(ln.linkedBy) }
      : null;
    // A transaction of 手入力 that paid an item was made by 清算済にする (the entry form never pays an item).
    const settled = t.source === 'manual' && t.itemId !== null;
    return { tx: view(t, b, upcomingOf(t, ctx.today(), suspenseIds())), revisions: l.revisions('tx', t.id).map((r) => revisionView(r, b, settled)), item, link, closedThrough: l.closedThrough(), receipts: store.receipts('tx', t.id).map(receiptView) };
  };

  /** A transaction there, or 404 (before the write: the write would call a missing one a conflict). */
  const existing = (id: string) => {
    if (!ledger().tx(id)) throw notFound();
  };

  // ---- reading (会計を見る)

  app.get('/api/books/ledger/tx', async (request): Promise<TxListResponse> => {
    ctx.viewer(request);
    switched();
    const q = deps.parse(listQuery, request.query);
    const fiscalYear = q.fiscalYear ?? ctx.thisYear();
    const l = ledger();
    const b = ctx.books();
    const ofYear = txList(l, { fiscalYear, includeVoided: true });
    const departments = [...new Set(ofYear.map((t) => t.department).filter((d) => d !== ''))].sort(compareDepartments);
    ctx.checked(() => {
      if (q.from && q.to && q.to < q.from) throw new BooksValidationError('to', '期間の終わりの日は、始めの日と同じかあとにしてください。');
    });
    // 年度・期間・口座・科目・出どころ・取り消し by txList; 区分 and 部局 narrow what it gives (txList has no such filter).
    let rows = txList(l, { fiscalYear, from: q.from, to: q.to, accountId: q.accountId, categoryId: q.categoryId, source: q.source, includeVoided: q.voided === '1' });
    if (q.kind) rows = rows.filter((t) => t.kind === q.kind);
    if (q.department) rows = rows.filter((t) => t.department === q.department);
    if (q.noDepartment) rows = rows.filter((t) => t.department === '');
    if (q.minYen !== undefined) rows = rows.filter((t) => t.amountYen >= q.minYen!);
    const today = ctx.today();
    const suspense = suspenseIds();
    const upcoming = new Map(rows.map((t) => [t.id, upcomingOf(t, today, suspense)]));
    if (q.upcoming) rows = rows.filter((t) => upcoming.get(t.id) !== null);
    let views = rows.map((t) => view(t, b, upcoming.get(t.id) ?? null));
    // The words as on the journals' screen: the number, 相手先・摘要・部局, the 口座・科目 and the amount (NFKC, any case).
    const text = q.q?.normalize('NFKC').trim().toLowerCase();
    if (text) {
      views = views.filter((v) =>
        [v.number, v.counterparty, v.memo, v.department, v.accountTitle ?? '', v.toAccountTitle ?? '', v.categoryTitle ?? '', v.toCategoryTitle ?? '', String(v.amountYen)].some((s) => s.normalize('NFKC').toLowerCase().includes(text)),
      );
    }
    views.reverse();
    const receipts = store.receiptsOf('tx', views.map((v) => v.id));
    views = views.map((v) => ({ ...v, receiptCount: receipts.get(v.id)?.length ?? 0 }));
    if (q.receipts) views = views.filter((v) => (q.receipts === 'with') === (v.receiptCount ?? 0) > 0);
    // One account: its balance after each row, as its 出納帳 counts it (a fact of the row, whatever else narrows the list).
    if (q.accountId) {
      const after = balancesAfter(l, q.accountId, views.filter((v) => !v.voided));
      views = views.map((v) => (after.has(v.id) ? { ...v, balanceYen: after.get(v.id)! } : v));
    }
    const shown = new Set(views.map((v) => v.id));
    const totals = listTotals(rows.filter((t) => shown.has(t.id)), q.accountId, suspense);
    return { fiscalYear, txs: views, total: views.length, departments, closedThrough: l.closedThrough(), totals, accountId: q.accountId ?? null, today };
  });

  app.get('/api/books/ledger/tx/:txId', async (request): Promise<TxDetailResponse> => {
    ctx.viewer(request);
    switched();
    const { txId } = deps.parse(txParams, request.params);
    return detail(txId);
  });

  // ---- writing (会計の確定)

  app.post('/api/books/ledger/tx', async (request, reply) => {
    const user = ctx.editor(request);
    switched();
    // `filebox` (2026-12-19): files of 証憑 that go on it in the same transaction (記帳して添付 from 証憑, one or several).
    const body = deps.parse(z.strictObject({ clientToken, tx: draft, filebox: fileboxRefs.optional() }), request.body);
    const now = deps.clock();
    const make = () => createTx(ledger(), byHand(body.tx), { by: 'manual', clientToken: body.clientToken, actor: user.id, now });
    const files = body.filebox;
    const tx = ctx.checked(() =>
      files
        ? ctx.store.tx(() => {
            const made = make();
            attachMadeIn(ctx, files, { kind: 'tx', id: made.id }, user.id, now);
            return made;
          })
        : make(),
    );
    ctx.changed();
    return reply.code(201).send(detail(tx.id));
  });

  app.put('/api/books/ledger/tx/:txId', async (request): Promise<TxDetailResponse> => {
    const user = ctx.editor(request);
    switched();
    const { txId } = deps.parse(txParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, reason, tx: draft }), request.body);
    existing(txId);
    ctx.checked(() => updateTx(ledger(), txId, body.expectedVersion, byHand(body.tx), body.reason ?? '', { by: 'manual', actor: user.id, now: deps.clock() }));
    ctx.changed();
    return detail(txId);
  });

  // 清算済にする of a まだ払っていない・まだ受け取っていない transaction (2026-12-28, 練習場の声「後で払うで払ったあとに完了の
  // チェックボックスなりがほしい」): before, its day was to be corrected by hand, with a reason. The day (up to today) and
  // the account it was paid from are put on it with the reason written here; no second transaction is made.
  app.post('/api/books/ledger/tx/:txId/settle', async (request): Promise<TxDetailResponse> => {
    const user = ctx.editor(request);
    switched();
    const { txId } = deps.parse(txParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), accountId: accountRef }), request.body);
    existing(txId);
    ctx.checked(() =>
      store.tx(() => {
        const l = ledger();
        const t = l.tx(txId)!;
        const did = t.kind === 'income' ? '受け取った' : '払った';
        // A change of someone else first (updateTx says so), so that an old screen is not told about its day.
        if (t.version === body.expectedVersion) {
          if (!settlableTx(t, ctx.today())) throw new DomainError('validation', `清算済にできるのは、まだ${t.kind === 'income' ? '受け取って' : '払って'}いない（日付がこれからの）収入・支出だけです。`);
          if (body.date > ctx.today()) throw new DomainError('validation', `${did}日は、今日（${ctx.today()}）までの日付にしてください。`, { field: 'date' });
        }
        const from = titleOf(ctx.books(), t.accountId);
        const to = titleOf(ctx.books(), body.accountId);
        const reason = `清算済にしました：${did}日を ${body.date} にしました（予定は ${t.date}）${body.accountId === t.accountId ? '' : `。口座を「${from}」から「${to}」にしました`}`;
        updateTx(l, txId, body.expectedVersion, { ...t, date: body.date, accountId: body.accountId }, reason, { by: 'manual', actor: user.id, now: deps.clock() });
      }),
    );
    ctx.changed();
    return detail(txId);
  });

  app.post('/api/books/ledger/tx/:txId/recategorize', async (request): Promise<TxDetailResponse> => {
    const user = ctx.editor(request);
    switched();
    const { txId } = deps.parse(txParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, reason, categoryId: accountRef.nullable().optional(), toCategoryId: accountRef.nullable().optional() }), request.body);
    existing(txId);
    ctx.checked(() => recategorizeTx(ledger(), txId, body.expectedVersion, { categoryId: body.categoryId ?? null, toCategoryId: body.toCategoryId ?? null }, body.reason ?? '', { actor: user.id, now: deps.clock() }));
    ctx.changed();
    return detail(txId);
  });

  for (const [path, write] of [
    ['void', voidTx],
    ['restore', restoreTx],
  ] as const) {
    app.post(`/api/books/ledger/tx/:txId/${path}`, async (request): Promise<TxDetailResponse> => {
      const user = ctx.editor(request);
      switched();
      const { txId } = deps.parse(txParams, request.params);
      const body = deps.parse(z.strictObject({ expectedVersion: version, reason }), request.body);
      existing(txId);
      ctx.checked(() => write(ledger(), txId, body.expectedVersion, body.reason ?? '', { by: 'manual', actor: user.id, now: deps.clock() }));
      ctx.changed();
      return detail(txId);
    });
  }
}
