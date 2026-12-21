import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { accountTitle, BooksValidationError, yen } from '../../../shared/books.js';
import { ITEM_ID, ITEM_KIND_LABELS, LEDGER_LIMITS, type Item, type ItemOwner } from '../../../shared/books-ledger.js';
import { REPORT_OWNER_LABELS, type ClosedItemLine, type OpenItemActionResult, type OpenItemNow } from '../../../shared/books-ledger-reports.js';
import { DomainError, notFound } from '../../domain/types.js';
import type { BooksRouteContext } from '../context.js';
import { bookMode, closeItemRemainder, LEDGER_REFUSALS, LedgerRefused, LedgerStore, settleItems, voidItem, type LedgerRefusal } from '../ledger/index.js';

// 未収・未払の項目を片付ける, after the switch (版 '2', P1-9, 2026-12-07): on the screen 未収・未払 (分析・レポート's list until
// 2026-12-21, when the chair made that screen read only), 会計の確定
// marks an item 清算済 (the money was paid or received: settleItems makes the transaction, 支出 for 未払 and 収入 for
// 未収, with the item's 科目・発生日・相手先 and the day and account chosen) or withdraws it (取り消す: not owed after all,
// with a reason; what was already paid on it stays and only the rest is withdrawn). The chair's word on the screens is
// 清算済 (not 返金). Only the items no other screen keeps: 移行 (the switch) and 弥生 (its import). An item of 立替精算・
// 入金確認・現金… is refused with where it is settled, since that screen's own rows (返金待ち, the invoice…) would no
// longer match the book. The transaction is 手入力's ('manual'): 帳簿 opens it, and withdrawing it there makes the item
// owed again (the way back).
// - 会計の確定 only; then the book's version (409 ledger_inactive while it is '1'); then the body; then the item (404) and
//   its owner (409). The writes are ledger/write.ts's, with the version read (409 on someone else's change) and, for
//   清算済にする, the click's clientToken (the same click sent again makes one transaction).

/** What a 清算済にする or 取り消す of another feature's item is answered with: that feature's screen. */
const ELSEWHERE: Record<ItemOwner, { settle: string; void: string } | null> = {
  migration: null,
  yayoi: null,
  claim: { settle: '「立替の確認・返金」の画面で返金してください。', void: '「立替の確認・返金」の画面で承認を取り消してください。' },
  payments: { settle: '入金確認で入金を確認し、「入金から記帳」で帳簿に登録してください。', void: '入金確認の画面で請求を取り消してください。' },
  bill: { settle: '届いた請求書の機能で払ってください。', void: '届いた請求書の機能で取り消してください。' },
  cash: { settle: '現金の画面で片付けてください。', void: '現金の画面で片付けてください。' },
  purchase: { settle: '購入申請の機能で片付けてください。', void: '購入申請の機能で片付けてください。' },
};

/** 清算済にする・取り消す here: the items of 移行 and 弥生. */
export const settledHere = (owner: ItemOwner) => ELSEWHERE[owner] === null;

/** Where an item of another feature is settled, in words (null: here, or on a statement line: 移行・弥生). */
export const settledElsewhere = (owner: ItemOwner): string | null => ELSEWHERE[owner]?.settle ?? null;

/** An item as it is now, for its line on the list of a day (which may be before it was settled). */
export function itemNow(ledger: LedgerStore, item: Item): OpenItemNow {
  const txs = ledger.txsOfItem(item.id);
  const last = txs[txs.length - 1] ?? null;
  return {
    version: item.version,
    state: item.state === 'open' ? 'open' : 'settled',
    openYen: item.openYen,
    settledYen: item.settledYen,
    here: settledHere(item.owner),
    elsewhere: ELSEWHERE[item.owner]?.settle ?? null,
    lastTx: last ? { number: last.number, date: last.date } : null,
  };
}

/** Who or what an item is, in a sentence: its 相手先, else its 摘要. */
const nameOfItem = (item: Pick<Item, 'counterparty' | 'memo' | 'kind'>) => item.counterparty || item.memo || `（相手先なし）の${ITEM_KIND_LABELS[item.kind]}`;

const num = (v: unknown) => (typeof v === 'number' ? v : 0);

/**
 * 清算済にした・取り消した on this screen, newest first: the items of 移行 and 弥生 settled by a transaction of 手入力 (the
 * switch's and 弥生's own settlements are not this screen's), withdrawn, or whose rest was withdrawn.
 */
export function closedItems(ledger: LedgerStore, nameOf: (userId: string) => string, titleOf: (id: string | null) => string, limit = 20): ClosedItemLine[] {
  const out: ClosedItemLine[] = [];
  for (const r of ledger.revisionsOfActions('item', ['settled', 'voided', 'remainder_closed'], 500)) {
    if (out.length >= limit) break;
    const item = ledger.item(r.subjectId);
    if (!item || !settledHere(item.owner)) continue;
    const kindLabel = ITEM_KIND_LABELS[item.kind];
    let amountYen: number;
    let text: string;
    if (r.action === 'settled') {
      const t = typeof r.after?.tx === 'string' ? ledger.tx(r.after.tx) : null;
      if (!t || t.source !== 'manual') continue;
      amountYen = num(r.after?.amountYen) || t.amountYen;
      text = `清算済にしました（${t.date}・${titleOf(t.accountId)}・取引 ${t.number}）`;
      if (t.voided) text += `。あとで帳簿でこの取引を取り消したので、${kindLabel}に戻っています`;
    } else if (r.action === 'voided') {
      amountYen = num(r.before?.openYen) || num(r.before?.amountYen);
      text = '取り消しました';
    } else {
      amountYen = num(r.before?.amountYen) - num(r.after?.amountYen);
      text = `残りを取り消しました（${item.kind === 'payable' ? '払った' : '受け取った'} ${yen(num(r.after?.amountYen))} はそのまま）`;
    }
    out.push({ id: r.id, itemId: item.id, at: r.at, actorName: nameOf(r.actorId), kindLabel, counterparty: item.counterparty, memo: item.memo, amountYen, text, reason: r.reason });
  }
  return out;
}

const itemParams = z.strictObject({ itemId: z.string().regex(ITEM_ID) });
const clientToken = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const version = z.number().int().min(1);
/** The reason is checked by the write (required, one line, 200 characters): a longer text is still a 422 there. */
const reason = z.string().max(LEDGER_LIMITS.reason * 2).optional();

/** The refusals said next to a field of the form (the rest above it). */
const FIELD_OF: Partial<Record<LedgerRefusal, string>> = { account_unknown: 'accountId', account_inactive: 'accountId', account_not_money: 'accountId', before_opening: 'date' };

export function registerLedgerItemRoutes(app: FastifyInstance, ctx: BooksRouteContext): void {
  const { store, deps } = ctx;
  const ledger = () => LedgerStore.of(store);
  /** 409 ledger_inactive until the switch (the same answer and words as the writes give). */
  const switched = () =>
    ctx.checked(() => {
      if (bookMode(store) !== 'ledger') throw new LedgerRefused('ledger_inactive');
    });

  /** The item, or 404; an item another feature keeps is refused with where it is settled (409). */
  const ours = (itemId: string, what: 'settle' | 'void'): Item => {
    const item = ledger().item(itemId);
    if (!item) throw notFound();
    const elsewhere = ELSEWHERE[item.owner];
    if (elsewhere) {
      const label = REPORT_OWNER_LABELS[item.owner] ?? item.owner;
      throw new DomainError('conflict', what === 'settle' ? `${label}の項目は、ここでは清算済にできません。${elsewhere.settle}` : `${label}の項目は、ここでは取り消せません。${elsewhere.void}`);
    }
    return item;
  };

  /** The write, with a refusal about the account or the day said next to that field. */
  const write = <T>(fn: () => T): T =>
    ctx.checked(() => {
      try {
        return fn();
      } catch (err) {
        const field = err instanceof LedgerRefused ? FIELD_OF[err.reason] : undefined;
        if (err instanceof LedgerRefused && field) throw new BooksValidationError(field, LEDGER_REFUSALS[err.reason].message);
        throw err;
      }
    });

  const titleOf = (id: string | null) => {
    const a = id ? store.account(id) : null;
    return a ? accountTitle(a) : '（不明な口座）';
  };

  app.post('/api/books/ledger/items/:itemId/settle', async (request): Promise<OpenItemActionResult> => {
    const user = ctx.editor(request);
    switched();
    const { itemId } = deps.parse(itemParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, clientToken, date: z.string().max(20), accountId: z.string().max(40) }), request.body);
    ours(itemId, 'settle');
    const made = write(() => {
      if (body.accountId === '') throw new BooksValidationError('accountId', 'お金が動いた口座を選んでください。');
      // The whole rest: a part is not settled here (要件 P1-9). The same click sent again gives back its transaction.
      return settleItems(ledger(), [{ itemId, expectedVersion: body.expectedVersion }], { date: body.date, accountId: body.accountId }, { by: 'manual', clientToken: body.clientToken, actor: user.id, now: deps.clock() });
    });
    ctx.changed();
    const tx = made[0]!;
    const item = ledger().item(itemId)!;
    const kindLabel = ITEM_KIND_LABELS[item.kind];
    return {
      notice: `「${nameOfItem(item)}」の${kindLabel} ${yen(tx.amountYen)} を清算済にしました（${tx.date}・${titleOf(tx.accountId)}・取引 ${tx.number}）。間違えたときは、帳簿でこの取引を取り消すと${kindLabel}に戻ります。`,
      tx: { id: tx.id, number: tx.number },
    };
  });

  app.post('/api/books/ledger/items/:itemId/void', async (request): Promise<OpenItemActionResult> => {
    const user = ctx.editor(request);
    switched();
    const { itemId } = deps.parse(itemParams, request.params);
    const body = deps.parse(z.strictObject({ expectedVersion: version, reason }), request.body);
    ours(itemId, 'void');
    const l = ledger();
    const { before, after } = write(() =>
      l.run(() => {
        const now = l.item(itemId)!;
        const opts = { actor: user.id, now: deps.clock() };
        if (now.voided) throw new LedgerRefused('voided');
        if (now.state === 'settled') throw new DomainError('conflict', 'この項目はもう清算済です。間違えて清算済にしたときは、帳簿でその取引を取り消してください。');
        // Nothing paid on it: the whole item is withdrawn. Something paid: only the rest (its amount becomes what was paid).
        const done = now.settledYen > 0 ? closeItemRemainder(l, itemId, body.expectedVersion, body.reason ?? '', opts) : voidItem(l, itemId, body.expectedVersion, body.reason ?? '', opts);
        return { before: now, after: done };
      }),
    );
    ctx.changed();
    const kindLabel = ITEM_KIND_LABELS[before.kind];
    const notice = after.voided
      ? `「${nameOfItem(before)}」の${kindLabel} ${yen(before.openYen)} を取り消し、一覧と科目の実績から除外しました（理由とともに記録されます）。`
      : `「${nameOfItem(before)}」の${kindLabel}の残り ${yen(before.openYen)} を取り消しました（${before.kind === 'payable' ? '払った' : '受け取った'} ${yen(after.settledYen)} はそのままです）。`;
    return { notice, tx: null };
  });
}
