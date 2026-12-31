import { createHash } from 'node:crypto';
import { accountTitle, BOOKS_LIMITS, fiscalRange, isCalendarDate, tokyoDate, yen } from '../../../shared/books.js';
import { BACKUP_COLUMNS, BACKUP_LIMITS, type BackupChoice, type BackupPlan, type BackupRowState, type BackupRowView, type BackupTxView, type BackupWritten } from '../../../shared/books-backup.js';
import type { CashEntryInput } from '../../../shared/books-cash.js';
import { isSuspenseAccount, ITEM_KIND_LABELS, TX_SOURCE_LABELS, type Item, type Tx, type TxInput } from '../../../shared/books-ledger.js';
import { spreadsheetUrl } from '../../../shared/books-master.js';
import { MONTH_CLOSE_FEATURE } from '../../../shared/books-month-close.js';
import { DomainError, type User } from '../../domain/types.js';
import { cashWitnesses, enterCash } from '../cash/enter.js';
import { CashStore } from '../cash/store.js';
import { requireNotRefundProxy } from '../claims/refund-routes.js';
import { NOT_OWN_PAYMENT } from '../claims/routes.js';
import { claimNumber, claimsStore, type ClaimRow } from '../claims/store.js';
import type { BooksRouteContext } from '../context.js';
import { settledElsewhere, settledHere } from '../ledger-screens/item-routes.js';
import { createTx, LedgerRefused, LedgerStore, settleItems, updateTx } from '../ledger/index.js';
import { addDays, flowOn } from '../ledger/read.js';
import { backupBook } from '../master/backup.js';
import { masterFiles, type MasterFile } from '../master/files.js';
import { slash } from '../master/figures.js';
import { waitingInvoices } from '../master/invoices.js';
import { isSelf } from '../not-self.js';
import { PLANNED_SOURCES } from '../statements/candidates.js';
import type { AccountRow } from '../store.js';
import { isBlank, sameWritten, sheetRows, type SheetRow } from './sheet.js';
import { backupRows, backupTxs, type BackupRow } from './store.js';
import { targetIndex, type InvoiceTarget, type Target } from './targets.js';

// What each row of 「記帳」 comes to (控えの取り込み, 2026-12-26). The sheet's own 「確認」 is not relied on: its checks are
// made again here in the same order and words, against the book as it is now, and then every row that could be taken in
// is put in the book on trial — with the very writes that take it in, inside a transaction that is always rolled back.
// So 「取り込めます」 means the book does take it: the closed months, the day an account begins, its own rules for each kind
// of transaction are the book's answers, not a second copy of its rules here.

/** What taking a row in writes. */
type Act =
  | { kind: 'tx'; input: Omit<TxInput, 'source' | 'sourceRef'> }
  | { kind: 'cash'; input: Omit<CashEntryInput, 'witnessId'>; accrualDate: string }
  | { kind: 'claim'; claimId: string; itemId: string; date: string; accountId: string }
  | { kind: 'item'; itemId: string; amountYen: number; date: string; accountId: string; memo: string }
  | { kind: 'planned'; txId: string; input: TxInput }
  /** Paid just as it was planned: the book has it already. */
  | { kind: 'as_planned'; txId: string };

export interface PlannedRow {
  row: SheetRow;
  act: Act | null;
  /** The account and the way the money went, when both can be told: a transaction it may be moves it the same way. */
  money: { accountId: string; sign: 1 | -1 } | null;
  saved: BackupRow | null;
  view: BackupRowView;
}

export interface BackupReading {
  file: MasterFile;
  readAt: string;
  values: unknown[][];
}

export interface Judged {
  plan: BackupPlan;
  rows: PlannedRow[];
}

/** In the book, whose record a row's transaction is: which row of which file. ASCII, short enough for the book. */
export const rowRef = (file: Pick<MasterFile, 'fiscalYear' | 'spreadsheetId'>, number: string) =>
  `backup-${file.fiscalYear}-${createHash('sha256').update(file.spreadsheetId).digest('hex').slice(0, 6)}:${number}`;

interface Judgement {
  state: BackupRowState;
  message: string | null;
  what: string | null;
  go: BackupRowView['go'];
  act: Act | null;
  money: PlannedRow['money'];
  notes: string[];
  similar: Tx[];
  witness: BackupRowView['witness'];
}

const NOTHING: Omit<Judgement, 'state' | 'message'> = { what: null, go: null, act: null, money: null, notes: [], similar: [], witness: 'none' };
const quote = (s: string) => `「${s}」`;
/** Who and what a record is, in a few words. */
const nameOf = (x: Pick<Item, 'counterparty' | 'memo'>) => [x.counterparty, x.memo].filter(Boolean).join('・') || '相手先なし';

/** Puts a row in the book. Inside a transaction. */
export function applyAct(ctx: BooksRouteContext, file: MasterFile, number: string, act: Act, who: { actor: string; now: string; witnessId: string | null }): Tx {
  const ledger = LedgerStore.of(ctx.store);
  const opts = { actor: who.actor, now: who.now };
  const sourceRef = rowRef(file, number);
  switch (act.kind) {
    case 'tx':
      return createTx(ledger, { ...act.input, source: 'manual', sourceRef }, { by: 'manual', ...opts });
    case 'cash': {
      const cash = new CashStore(ctx.store);
      return enterCash(ledger, cash, { ...act.input, witnessId: who.witnessId }, { clientToken: null, checkYen: cash.checkYen(), accrualDate: act.accrualDate, detail: { backup: number }, ...opts }).tx;
    }
    case 'claim': {
      const claims = claimsStore(ctx.store);
      return claims.payClaimsInLedgerIn([{ id: act.claimId, expectedVersion: claims.claim(act.claimId)!.version }], act.date, act.accountId, who.actor, who.now).txs[0]!;
    }
    case 'item':
      return settleItems(ledger, [{ itemId: act.itemId, expectedVersion: ledger.item(act.itemId)!.version, amountYen: act.amountYen, sourceRef }], { date: act.date, accountId: act.accountId, memo: act.memo }, { by: 'manual', ...opts })[0]!;
    case 'planned':
      return updateTx(ledger, act.txId, ledger.tx(act.txId)!.version, act.input, `控えの ${number} のとおり、実際にお金が動いた日と口座に変更しました`, { by: 'manual', ...opts });
    case 'as_planned':
      return ledger.tx(act.txId)!;
  }
}

const ROLLED_BACK = Symbol('rolled back');
const OTHER_MONEY = '別のお金なら、「帳簿に取り込む」を選んでください。';
const SAME_MONEY: readonly (keyof BackupWritten)[] = ['date', 'way', 'account', 'amount'];
const ALL_BUT_PAPERS = BACKUP_COLUMNS.map(([key]) => key).filter((key) => key !== 'receipt' && key !== 'writer');

export function judge(ctx: BooksRouteContext, user: User, reading: BackupReading): Judged {
  const { store, deps } = ctx;
  const { file } = reading;
  const ledger = LedgerStore.of(store);
  const today = ctx.today();
  const cash = new CashStore(store);
  const cashOn = ctx.featureOn('cash');
  const cashIds = new Set(cash.cashAccountIds());
  const checkYen = cash.checkYen();
  const statementsOn = ctx.featureOn('statements');
  const closedThrough = ledger.closedThrough();
  const { rows, notes } = sheetRows(reading.values);
  if (rows.length > BACKUP_LIMITS.rows) throw new DomainError('validation', `「記帳」の行が多すぎます（${BACKUP_LIMITS.rows} 行まで）。システム課に連絡してください。`);

  const invoices = deps.payments ? waitingInvoices(store, deps.payments, deps.organizations) : [];
  const book = backupBook(store, { fiscalYear: file.fiscalYear, today, invoices, originalUrl: null });
  if (!book) throw new DomainError('validation', `${file.fiscalYear}年度はまだ始まっていません。`);
  // As the sheet finds them (XMATCH): capitals and small letters are the same.
  const accounts = new Map([...book.accounts].reverse().map(([title, a]) => [title.toLowerCase(), a]));
  const targets = targetIndex(store, ledger, deps.payments, file.fiscalYear);
  const saved = new Map(backupRows(store, file.spreadsheetId).map((r) => [r.number, r]));
  const tied = backupTxs(store);
  /** The book before the trial below puts anything in it. */
  const before = ledger.liveTxs();
  const { from, to } = fiscalRange(file.fiscalYear, ledger.startMonth());
  const firstDay = `${Number(from.slice(0, 4)) - 5}-01-01`;
  const lastDay = `${Number(to.slice(0, 4)) + 1}-12-31`;
  const isDay = (s: string) => isCalendarDate(s) && firstDay <= s && s <= lastDay;
  const titleOf = (id: string | null) => {
    const a = id ? store.account(id) : null;
    return a ? accountTitle(a) : '（なし）';
  };
  const screen = {
    claims: { section: 'claims-review', label: '立替の確認・返金' },
    ledger: { section: 'ledger', label: '取引の記帳・修正' },
    payments: { section: 'payments', label: '請求管理' },
    accounts: { section: 'accounts', label: '銀行明細' },
    openItems: { section: 'open-items', label: '未収・未払' },
    close: ctx.featureOn(MONTH_CLOSE_FEATURE) ? { section: 'month-close', label: '月次締め' } : { section: 'settings', label: '会計設定' },
  };

  /** What earlier rows of this sheet pay of an item, or the row that has a transaction planned. */
  const paidBy = new Map<string, { yen: number; number: string }>();

  // ---- a row that pays under a number

  const settle = (r: SheetRow, t: Target, v: { date: string; way: '入金' | '出金'; account: AccountRow; category: AccountRow | null; amount: number }): Judgement => {
    const money: PlannedRow['money'] = { accountId: v.account.id, sign: v.way === '入金' ? 1 : -1 };
    const base = { ...NOTHING, money };
    const fix = (message: string): Judgement => ({ ...base, state: 'fix', message });
    const waysOff = (kind: string) => (kind === 'receivable' || kind === 'income' ? '入金' : '出金') !== v.way;
    const notes: string[] = [];
    /** The 科目 of what is paid is its own. */
    const categoryKept = (categoryId: string | null) => {
      if (v.category && v.category.id !== categoryId) notes.push(`科目は、番号の記録の${quote(titleOf(categoryId))}になります。`);
    };

    if ('invoice' in t) return invoice(t.invoice, r, base, v);

    if ('item' in t) {
      const { item } = t;
      const label = ITEM_KIND_LABELS[item.kind];
      if (waysOff(item.kind)) return fix('番号と入金・出金が合いません');
      if (item.openYen === 0) return { ...base, state: 'similar', message: `この${label}は、もう清算済みです。同じお金なら、その取引と結び付けてください。`, similar: ledger.txsOfItem(item.id) };
      const earlier = paidBy.get(item.id);
      if (v.amount > item.openYen - (earlier?.yen ?? 0)) return fix(earlier ? `番号の残高より多い金額です（${earlier.number} でも同じ番号を使っています）` : '番号の残高より多い金額です');
      if (r.written.accrualDate !== '' && r.written.accrualDate !== item.accrualDate) notes.push(`発生日は、番号の記録の ${slash(item.accrualDate)} のままです。`);
      categoryKept(item.categoryId);

      if (item.owner === 'claim') {
        const claim = claimsStore(store).claim(item.ownerRef);
        const number = claim ? claimNumber(claim.fiscal_year, claim.seq) : r.written.settles;
        const what = `立替 ${number}（${claim?.claimant_name ?? item.counterparty}さん・${claim?.purpose ?? item.memo}）の返金として登録します。`;
        const refused = claim ? notForMe(user, claim) : null;
        if (refused) return { ...base, state: 'other', message: refused, what, notes };
        if (!claim || claim.state !== 'approved') return { ...base, state: 'screen', message: `立替 ${number} は返金待ちではありません。「立替の確認・返金」で申請の状態を確認してください。`, go: screen.claims };
        if (v.amount !== item.openYen) return { ...base, state: 'screen', message: `立替の返金は、申請の全額（${yen(item.openYen)}）でだけ登録できます。控えの金額を確認してください。`, go: screen.claims };
        return { ...base, state: 'ready', message: null, what, notes, act: { kind: 'claim', claimId: claim.id, itemId: item.id, date: v.date, accountId: v.account.id } };
      }
      if (!settledHere(item.owner)) return { ...base, state: 'screen', message: settledElsewhere(item.owner), go: item.owner === 'payments' ? screen.payments : null };
      const part = v.amount < item.openYen ? `の一部（残り ${yen(item.openYen)} のうち ${yen(v.amount)}）` : '';
      return {
        ...base,
        state: 'ready',
        message: null,
        what: `${label} ${r.written.settles}（${nameOf(item)}）${part}を清算済みにします。`,
        notes,
        act: { kind: 'item', itemId: item.id, amountYen: v.amount, date: v.date, accountId: v.account.id, memo: r.written.memo },
      };
    }

    // A transaction of the book under its own number: a payment put in for a day to come.
    const { tx } = t;
    if (waysOff(tx.kind)) return fix('番号と入金・出金が合いません');
    if (!(tx.date > tokyoDate(tx.createdAt)) || ledger.liveLinkOfTx(tx.id)) {
      // Not planned (any more): it is in the book as something that has happened.
      const same = tx.amountYen === v.amount;
      return same ? { ...base, state: 'similar', message: `${tx.number} は、もう帳簿に記帳済みの取引です。同じお金なら、その取引と結び付けてください。`, similar: [tx] } : fix(`${tx.number} は、予定の取引ではありません。番号を確認してください`);
    }
    const holder = tied.get(tx.id);
    if (holder) return fix(`${tx.number} は、控えの ${holder.number} で取り込み済みです。番号を確認してください`);
    const earlier = paidBy.get(tx.id);
    if (earlier) return fix(`${earlier.number} でも同じ番号を使っています`);
    if (v.amount > tx.amountYen) return fix('番号の残高より多い金額です');
    if (!PLANNED_SOURCES.includes(tx.source)) return { ...base, state: 'screen', message: `${tx.number} は「${TX_SOURCE_LABELS[tx.source]}」から作った取引なので、作った画面で日付を変更してください。`, go: null };
    if (v.amount !== tx.amountYen) return { ...base, state: 'screen', message: `${tx.number} は ${yen(tx.amountYen)} の予定です。金額が違うので、「取引の記帳・修正」でその取引を実際の内容に修正してください。`, go: screen.ledger };
    // A transaction of a single day arises on the day it is paid; one with a 発生日 of its own keeps it.
    const accrualDate = r.written.accrualDate !== '' ? r.written.accrualDate : tx.accrualDate === tx.date && ctx.yearOf(tx.date) === ctx.yearOf(v.date) ? v.date : tx.accrualDate;
    categoryKept(tx.categoryId);
    if (tx.date === v.date && tx.accountId === v.account.id && tx.accrualDate === accrualDate) {
      return { ...base, state: 'ready', message: null, what: `予定の取引 ${tx.number}（${nameOf(tx)}）のとおりなので、帳簿は変えずに結び付けます。`, notes, act: { kind: 'as_planned', txId: tx.id } };
    }
    const changes = [
      tx.date === v.date ? null : `日付 ${slash(tx.date)} → ${slash(v.date)}`,
      tx.accountId === v.account.id ? null : `口座 ${titleOf(tx.accountId)} → ${titleOf(v.account.id)}`,
      tx.accrualDate === accrualDate ? null : `発生日 ${slash(tx.accrualDate)} → ${slash(accrualDate)}`,
    ].filter(Boolean);
    return {
      ...base,
      state: 'ready',
      message: null,
      what: `予定の取引 ${tx.number}（${nameOf(tx)}）を変更します：${changes.join('、')}`,
      notes,
      act: { kind: 'planned', txId: tx.id, input: { ...inputOf(tx), date: v.date, accrualDate, accountId: v.account.id } },
    };
  };

  const invoice = (i: InvoiceTarget, r: SheetRow, base: Omit<Judgement, 'state' | 'message'>, v: { way: string; account: AccountRow }): Judgement => {
    if (v.way !== '入金') return { ...base, state: 'fix', message: '番号と入金・出金が合いません' };
    const what = `請求 ${i.number}（${i.orgName}）`;
    if (!i.waiting) return { ...base, state: 'screen', message: `${what}は、もう入金待ちではありません。同じお金なら、その取引と結び付けてください。`, go: screen.payments };
    const bank = !cashIds.has(v.account.id) && statementsOn;
    return {
      ...base,
      state: 'screen',
      message: bank ? `${what}の入金は、「銀行明細」で明細の行を請求に結び付けて登録します。登録したら、その取引と結び付けてください。` : `${what}の入金は、「請求管理」でこの請求を開いて登録します。登録したら、その取引と結び付けてください。`,
      go: bank ? screen.accounts : screen.payments,
    };
  };

  /** A member's own claim, or one of a member whose 返金先 this person saved, is paid back by another. */
  const notForMe = (who: User, claim: ClaimRow): string | null => {
    if (isSelf(who.id, claim.claimant_id)) return `${NOT_OWN_PAYMENT.replace('返金済みにできません', '取り込めません')}その人が、この行だけを取り込めます。`;
    try {
      requireNotRefundProxy(ctx, who, [claim]);
      return null;
    } catch (err) {
      if (err instanceof DomainError) return err.message;
      throw err;
    }
  };

  // ---- a row on its own: the sheet's checks, in its order and words, then what it comes to

  const read = (r: SheetRow): Judgement => {
    const w = r.written;
    const account = w.account === '' ? undefined : accounts.get(w.account.toLowerCase());
    // Known for a row that does not fit, too: a transaction it is said to be is held against it.
    const money: PlannedRow['money'] = account?.money === 1 && (w.way === '入金' || w.way === '出金' || w.way === '振替') ? { accountId: account.id, sign: w.way === '入金' ? 1 : -1 } : null;
    const fix = (message: string): Judgement => ({ ...NOTHING, money, state: 'fix', message });
    if (r.problem) return fix(r.problem);
    if (!isDay(w.date)) return fix('日付を書いてください');
    if (w.way !== '入金' && w.way !== '出金' && w.way !== '振替') return fix('入金・出金・振替を選んでください');
    if (w.account === '') return fix('口座を選んでください');
    if (!account || account.money !== 1) return fix('口座を一覧から選んでください');
    const category = w.category === '' ? null : (accounts.get(w.category.toLowerCase()) ?? null);
    if (w.category !== '' && !category) return fix('科目を一覧から選んでください');
    const amount = w.amount;
    if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) return fix('金額を 1 以上の整数で書いてください');
    const move = w.way === '振替';
    if (move && category?.money !== 1) return fix('移した先の口座を選んでください');
    if (move && category!.id === account.id) return fix('移した先が同じ口座です');
    if (move && w.settles !== '') return fix('振替に番号は付けません');
    if (!move && category?.money === 1) return fix('口座どうしの移動は「振替」です');
    const found = w.settles === '' ? [] : targets(w.settles);
    if (w.settles !== '' && found.length === 0) return { ...unknownNumber(w.settles), money };
    if (!category && w.settles === '') return fix('科目か番号を選んでください');
    if (w.accrualDate !== '' && !isDay(w.accrualDate)) return fix('発生日を日付で書いてください');
    if (w.accrualDate !== '' && category && isSuspenseAccount(category) && w.accrualDate !== w.date) return fix('預り金・仮受金・仮払金に発生日は付けません');
    if (w.memo === '' || w.writer === '') return fix('摘要と書いた人を書いてください');
    // More than the sheet can tell.
    if (w.date > today) return fix('日付が今日より後です。日付を確認してください');
    if (amount > BOOKS_LIMITS.amountMax) return fix(`金額が大きすぎます（${yen(BOOKS_LIMITS.amountMax)}まで）`);

    if (found.length > 1) return { ...NOTHING, money, state: 'screen', message: `${w.settles} という番号の記録が 2 つ以上あるので、どれのことか決められません。画面で清算し、その取引と結び付けてください。`, go: screen.openItems };
    if (found[0]) return settle(r, found[0], { date: w.date, way: w.way as '入金' | '出金', account, category, amount });

    const onCash = cashOn && (cashIds.has(account.id) || (move && cashIds.has(category!.id)));
    const accrualDate = move || w.accrualDate === '' ? w.date : w.accrualDate;
    const kind = move ? 'move' : w.way === '入金' ? 'income' : 'expense';
    const common = { kind, date: w.date, amountYen: amount, accountId: account.id, toAccountId: move ? category!.id : null, categoryId: move ? null : category!.id, counterparty: w.counterparty, memo: w.memo, department: '' } as const;
    const watched = onCash && amount >= checkYen;
    return {
      ...NOTHING,
      state: 'ready',
      message: null,
      money,
      what: onCash ? '現金の出し入れとして登録します。' : move ? '口座の移動として登録します。' : '新しい取引として登録します。',
      notes: [
        ...(move && w.accrualDate !== '' && w.accrualDate !== w.date ? ['振替の発生日は使いません。'] : []),
        ...(watched ? [`${yen(checkYen)}以上なので、ほかの人の確認を待つ記録になります（「会計を見る」の権限がある人が確認します）。`] : []),
      ],
      witness: onCash ? 'optional' : 'none',
      act: onCash ? { kind: 'cash', input: common, accrualDate } : { kind: 'tx', input: { ...common, accrualDate, toCategoryId: null } },
    };
  };

  /** A number nothing of the book has now: withdrawn since, a claim not approved, or a slip of the pen. */
  const unknownNumber = (number: string): Judgement => {
    const same = (n: string) => n.toLowerCase() === number.toLowerCase();
    const claim = claimsStore(store).allClaims().find((c) => same(claimNumber(c.fiscal_year, c.seq)));
    if (claim) return { ...NOTHING, state: 'screen', message: `立替 ${number} は、返金を待つ状態ではありません（承認されていないか、取り下げられています）。「立替の確認・返金」で確認してください。`, go: screen.claims };
    const gone = ledger.txs('voided=1').some((t) => same(t.number));
    return { ...NOTHING, state: 'fix', message: gone ? `${number} の取引は取り消されています。番号を確認してください` : 'この番号は帳簿にありません。番号を確認してください' };
  };

  /** Whether a transaction moves the same money as the row within a few days. */
  const closeTo = (r: SheetRow, j: Judgement): ((t: Tx) => boolean) => {
    const { date, amount } = r.written;
    if (!j.money || !isDay(date) || typeof amount !== 'number') return () => false;
    const toAccountId = j.act && 'input' in j.act ? j.act.input.toAccountId : null;
    const planned = j.act && 'txId' in j.act ? j.act.txId : null;
    const { accountId, sign } = j.money;
    const [first, last] = [addDays(date, -BACKUP_LIMITS.similarDays), addDays(date, BACKUP_LIMITS.similarDays)];
    return (t) => first <= t.date && t.date <= last && t.kind !== 'reclass' && t.amountYen === amount && t.id !== planned && Math.sign(flowOn(t, accountId)) === sign && (t.kind !== 'move' || toAccountId === null || t.toAccountId === toAccountId);
  };
  /** Those of the book that no row stands for yet. */
  const similarTo = (r: SheetRow, j: Judgement): Tx[] => {
    const close = closeTo(r, j);
    return before.filter((t) => !tied.has(t.id) && close(t));
  };

  // ---- the trial: every row that can go in goes in, in the sheet's order, and all of it is taken back at the end

  const trial = (r: SheetRow, act: Act): { message: string; go: BackupRowView['go'] } | null => {
    try {
      ctx.checked(() => {
        try {
          applyAct(ctx, file, r.number, act, { actor: user.id, now: reading.readAt, witnessId: null });
        } catch (err) {
          if (err instanceof LedgerRefused && err.reason === 'closed_period') throw new DomainError('conflict', '', { closed: true });
          throw err;
        }
      });
      return null;
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      if ((err.details as { closed?: boolean } | undefined)?.closed) {
        const which = closedThrough !== null && r.written.date <= closedThrough ? '締めた月の日付です' : '発生日が締めた月の日付です';
        return { message: `${which}（${slash(closedThrough ?? '')} まで締めています）。締めを解除してから取り込んでください。解除できるのは、最後に締めた月からです。`, go: screen.close };
      }
      return { message: err.message, go: null };
    }
  };

  const txView = (t: Tx): BackupTxView => ({
    id: t.id,
    number: t.number,
    date: t.date,
    amountYen: t.amountYen,
    title: t.kind === 'move' ? `${titleOf(t.accountId)} → ${titleOf(t.toAccountId)}` : `${titleOf(t.accountId)}・${titleOf(t.categoryId)}`,
    counterparty: t.counterparty,
    memo: t.memo,
    sourceLabel: TX_SOURCE_LABELS[t.source],
  });

  const judged: PlannedRow[] = [];
  const add = (r: SheetRow, was: BackupRow | null, j: Judgement, choices: BackupChoice[], more: Partial<BackupRowView> = {}) => {
    const tx = was?.txId ? ledger.tx(was.txId) : null;
    const importable = choices.includes('import');
    judged.push({
      row: r,
      act: importable ? j.act : null,
      money: j.money,
      saved: was,
      view: {
        number: r.number,
        sheetRow: r.sheetRow,
        written: r.written,
        state: j.state,
        selected: j.state === 'ready' && !was,
        what: j.what,
        message: j.message,
        notes: j.notes,
        go: j.go,
        choices,
        similar: j.similar.map(txView),
        witness: importable ? j.witness : 'none',
        done: was ? { result: was.result, tx: tx ? { id: tx.id, number: tx.number } : null, at: was.at, byName: ctx.nameOf(was.actorId), reason: was.reason, before: sameWritten(was.content, r.written) ? null : was.content } : null,
        ...more,
      },
    });
  };

  /**
   * Rows that are in the book but no longer say so on the sheet: emptied, written over, or taken out. What was cut from
   * one and pasted at another number would else come in a second time.
   */
  const now = new Map(rows.map((r) => [r.number, r.written]));
  const left = [...saved.values()].flatMap((was) => {
    const written = now.get(was.number);
    const tx = was.result === 'skipped' || !was.txId ? null : ledger.tx(was.txId);
    return tx && !tx.voided && !(written && sameWritten(was.content, written) && written.amount === tx.amountYen) ? [{ name: was.number, content: was.content as BackupWritten | null, tx }] : [];
  });
  // And those of another year's 控え: the end of a year may be written on both.
  for (const [txId, at] of tied) {
    if (at.file === file.spreadsheetId) continue;
    const tx = ledger.tx(txId);
    const other = masterFiles(store).files.find((f) => f.spreadsheetId === at.file);
    if (tx && !tx.voided) left.push({ name: `${other ? `${other.fiscalYear}年度の` : 'ほかの'}控えの ${at.number}`, content: null, tx });
  }
  /** A new row with the content, or the money, of such a row: said, and never chosen beforehand. */
  const moved = (r: SheetRow, j: Judgement): Judgement => {
    const close = closeTo(r, j);
    const from = left.find((m) => m.content && sameWritten(m.content, r.written)) ?? left.find((m) => close(m.tx));
    if (!from) return j;
    return { ...j, state: 'similar', similar: [], go: null, message: `${from.name}（帳簿の ${from.tx.number}）として取り込み済みのお金と、同じに見えます。行を移しただけか、2 回書いたのなら、「取り込まない」を選んでください。${j.act ? OTHER_MONEY : ''}` };
  };

  /**
   * The same money written on two rows of the sheet: with the same words it waits for a choice, with other words it is
   * only said (several people may pay in the same amount on one day). Of two new rows, the second waits.
   */
  const stands = (o: SheetRow) => {
    const was = saved.get(o.number);
    return o.number !== '' && !o.problem && !o.blank && !(was?.result === 'skipped' && sameWritten(was.content, o.written)) && !(was?.txId && ledger.tx(was.txId)?.voided);
  };
  const twice = (r: SheetRow, j: Judgement): Judgement => {
    if (j.state !== 'ready') return j;
    const at = rows.indexOf(r);
    const alike = (keys: readonly (keyof BackupWritten)[]) => rows.filter((o, i) => o !== r && (i < at || saved.has(o.number)) && stands(o) && keys.every((k) => o.written[k] === r.written[k]));
    const twin = alike(ALL_BUT_PAPERS)[0];
    if (twin) return { ...j, state: 'similar', message: `控えの ${twin.number} と同じ内容です。同じお金を 2 回書いたのなら、「取り込まない」を選んでください。${OTHER_MONEY}` };
    const near = alike(r.written.way === '振替' ? [...SAME_MONEY, 'category'] : SAME_MONEY).map((o) => o.number);
    return near.length === 0 ? j : { ...j, notes: [...j.notes, `同じ日付・口座・金額の行が、控えにほかにもあります（${near.slice(0, 5).join('・')}${near.length > 5 ? ` ほか ${near.length - 5} 行` : ''}）。同じお金を 2 回書いていないか確認してください。`] };
  };

  const look = (): void => {
    for (const r of rows) {
      const was = r.number !== '' && r.problem === null ? (saved.get(r.number) ?? null) : null;
      const inBook = was && was.result !== 'skipped' ? (was.txId ? ledger.tx(was.txId) : null) : null;
      if (r.blank && !inBook) continue;
      if (was && inBook && !inBook.voided) {
        const same = sameWritten(was.content, r.written);
        const message = same ? null : `取り込んだあとに${isBlank(r.written) ? '中身が消されています' : '書き換えられています'}。帳簿の ${inBook.number} は、取り込んだときのままです。帳簿を合わせるときは、先に帳簿の取引を修正してから「帳簿はこのままにする」を選んでください。別の記帳なら、控えの空いている行に書いてください。`;
        add(r, was, { ...NOTHING, state: same ? 'taken' : 'changed', message, go: same ? null : screen.ledger }, same ? [] : ['keep']);
        continue;
      }
      if (r.blank) {
        add(r, was, { ...NOTHING, state: 'voided', message: `取り込んだ取引 ${inBook!.number} は取り消され、控えの中身も消されています。` }, ['skip']);
        continue;
      }

      let j = read(r);
      if (j.similar.length === 0) j = { ...j, similar: similarTo(r, j) };
      if (j.state === 'ready' && j.similar.length > 0) j = { ...j, state: 'similar', message: '日付・口座・金額が近い取引が帳簿にあります。同じお金なら、その取引と結び付けてください。' };
      if (!was && r.problem === null) j = twice(r, moved(r, j));
      const willTry = j.act !== null;
      // Counted as taken in by the rows after it: only one that comes out chosen.
      const stays = j.state === 'ready' && was === null;
      if (j.act) {
        store.db.exec('SAVEPOINT backup_row');
        const refused = trial(r, j.act);
        if (refused || !stays) store.db.exec('ROLLBACK TO backup_row');
        store.db.exec('RELEASE backup_row');
        if (refused) j = { ...j, act: null, state: j.state === 'ready' ? 'fix' : j.state, message: j.state === 'ready' ? refused.message : `${j.message ?? ''}別の取引としては取り込めません：${refused.message}`, go: refused.go };
        else if (stays) {
          const id = 'itemId' in j.act! ? j.act.itemId : 'txId' in j.act! ? j.act.txId : null;
          if (id) paidBy.set(id, { yen: (paidBy.get(id)?.yen ?? 0) + (r.written.amount as number), number: r.number });
        }
      }
      const usable = r.number !== '' && r.problem === null;
      const choices: BackupChoice[] = !usable ? [] : willTry && j.act ? ['import', 'same', 'skip'] : ['same', 'skip'];
      if (was?.result === 'skipped' && sameWritten(was.content, r.written)) add(r, was, { ...j, state: 'skipped', message: null, go: null }, choices);
      else if (was?.result === 'skipped') add(r, was, { ...j, notes: [...j.notes, `前は「取り込まない」にしていました${was.reason ? `（${was.reason}）` : ''}。そのあと書き換えられています。`] }, choices);
      else if (was) add(r, was, { ...j, state: 'voided', message: `取り込んだ取引 ${inBook?.number ?? ''} は取り消されています。もう一度取り込むか、取り込まないかを選んでください。${j.act ? '' : `もう一度は取り込めません：${j.message ?? ''}`}` }, choices);
      else add(r, was, j, choices);
    }
  };
  try {
    store.tx(() => {
      look();
      throw ROLLED_BACK;
    });
  } catch (err) {
    if (err !== ROLLED_BACK) throw err;
  }

  const views = judged.map((r) => r.view);
  return {
    rows: judged,
    plan: {
      fiscalYear: file.fiscalYear,
      url: spreadsheetUrl(file.spreadsheetId),
      readAt: reading.readAt,
      token: createHash('sha256').update(JSON.stringify([file.spreadsheetId, views, notes])).digest('hex'),
      rows: views,
      notes,
      people: cashWitnesses(ctx).filter((p) => p.id !== user.id),
      checkYen,
    },
  };
}

const inputOf = (t: Tx): TxInput => ({
  kind: t.kind,
  date: t.date,
  accrualDate: t.accrualDate,
  amountYen: t.amountYen,
  accountId: t.accountId,
  toAccountId: t.toAccountId,
  categoryId: t.categoryId,
  toCategoryId: t.toCategoryId,
  counterparty: t.counterparty,
  memo: t.memo,
  department: t.department,
  source: t.source,
  sourceRef: t.sourceRef,
});
