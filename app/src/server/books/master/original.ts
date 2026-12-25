import { ACCOUNT_KIND_LABELS, accountTitle, fiscalRange, yen } from '../../../shared/books.js';
import { ITEM_KIND_LABELS, type Item, type Tx } from '../../../shared/books-ledger.js';
import { BRIDGE_DEFAULT_NAMES, type BridgeRole } from '../../../shared/books-yayoi.js';
import { fmtDate } from '../../../shared/fmtDate.js';
import { CashStore } from '../cash/store.js';
import { claimNumber, claimsStore } from '../claims/store.js';
import { txChanges } from '../ledger-screens/change-words.js';
import {
  balanceSheet,
  budgetStatus,
  doubleEntries,
  generalLedger,
  LedgerStore,
  onOwnSide,
  openAt,
  prepaidAt,
  sideInfo,
  surplus,
  yearCheck,
  type BridgeChoice,
  type DoubleEntry,
  type GeneralAccount,
  type GeneralLedger,
  type RevisionRow,
} from '../ledger/index.js';
import type { BooksStore } from '../store.js';
import { bridgeSource } from '../yayoi-ledger/bridge-source.js';
import type { MasterColumn, MasterRow, MasterSheet } from './grid.js';

// 会計帳簿（原本） of a fiscal year: the single-entry book in the form of ordinary account books (2026-12-25). Nothing is
// counted here: 出納帳, 仕訳帳, 総勘定元帳 and 合計残高試算表 are the journals of ledger/double-entry.ts, 収支計算書,
// 貸借対照表 and 未収・未払帳 the figures of ledger/read.ts, and where the two do not say the same the cover does.
// - The figures are those at the end of the day it is written (of the fiscal year's last day once it is over): a payment
//   put in for a day to come is not there as money yet, but as what is owed, under its number (T-…).
// - 訂正・取消の記録 has every change of the year's transactions, those made after the year's end too.
// - 返金先 of the claims is never here (it is kept apart from the book).
// Values only, no formula: what people read is what the app counted.

export interface OriginalOptions {
  fiscalYear: number;
  /** Today in Japan. */
  today: string;
  nameOf: (userId: string) => string;
}

export const ORIGINAL_TITLES = ['表紙', '収支計算書', '貸借対照表', '現金出納帳', '預金出納帳', '未収・未払帳', '仕訳帳', '総勘定元帳', '合計残高試算表', '訂正・取消の記録', '勘定科目表'] as const;
type OriginalTitle = (typeof ORIGINAL_TITLES)[number];

/** What each sheet is, on the cover. */
const ABOUT: Record<Exclude<OriginalTitle, '表紙'>, string> = {
  収支計算書: '1 年の収入と支出。予算と比べる',
  貸借対照表: '資産・負債・正味財産の残高',
  現金出納帳: '現金の出入りと残高',
  預金出納帳: '預金の出入りと残高（口座ごと）',
  '未収・未払帳': 'まだ受け取っていない・払っていない額',
  仕訳帳: 'すべての取引を日付順に',
  総勘定元帳: 'すべての取引を科目ごとに',
  合計残高試算表: '科目ごとの合計と残高。借方と貸方の一致を確かめる',
  '訂正・取消の記録': '訂正・取り消した取引と理由',
  勘定科目表: '使う科目と、期首の残高・予算',
};

/** The last day whose figures the book of a fiscal year has; null before its first day. */
export function originalAsOf(fiscalYear: number, startMonth: number, today: string): string | null {
  const { from, to } = fiscalRange(fiscalYear, startMonth);
  return today < from ? null : today < to ? today : to;
}

const slash = (day: string) => day.replaceAll('-', '/');
const col = (head: string, kind: MasterColumn['kind'], width: number): MasterColumn => ({ head, kind, width });
const sum = (xs: readonly number[]) => xs.reduce((s, n) => s + n, 0);
const NOTHING: MasterRow = { cells: ['記録はありません'] };

/** The equity the year began with: the books have no account for it, so the trial balance names it. */
const NET_START = '前期繰越正味財産';

interface Mismatch {
  what: string;
  yen: number;
}

/** The sheets of a fiscal year's book, or null before the year's first day. */
export function originalSheets(store: BooksStore, opts: OriginalOptions): MasterSheet[] | null {
  const { fiscalYear, today, nameOf } = opts;
  const ledger = LedgerStore.of(store);
  const { from, to } = fiscalRange(fiscalYear, ledger.startMonth());
  const asOf = originalAsOf(fiscalYear, ledger.startMonth(), today);
  if (asOf === null) return null;

  const bridges = bridgeSource(store);
  const entries = doubleEntries(ledger, bridges);
  const general = generalLedger(ledger, entries, { fiscalYear, from, to: asOf });
  const numberOf = itemNumbers(store);
  const entryNumber = (e: DoubleEntry) => e.tx?.number ?? numberOf(e.item!);
  const wrong: Mismatch[] = general.differences.map((d) => ({ what: `仕訳帳・総勘定元帳の「${d.title}」と帳簿`, yen: d.hereYen - d.bookYen }));
  const compare = (what: string, a: number, b: number) => {
    if (a !== b) wrong.push({ what, yen: a - b });
  };

  const md = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
  const note = `${fiscalYear}年度（${md(from)}〜${md(to)}）\u3000${slash(asOf)} までの記帳\u3000単位：円`;

  // ---- 収支計算書
  const budget = budgetStatus(ledger, fiscalYear, { through: asOf });
  const hasBudget = budget.some((b) => b.budgetYen !== null);
  const income: MasterRow[] = [];
  const parts = (kind: 'income' | 'expense', name: string) => {
    const rows = budget.filter((b) => b.kind === kind);
    income.push({ cells: [`${name}の部`], look: 'section' });
    for (const b of rows) {
      income.push({ cells: [`\u3000${b.accountName}`, b.budgetYen, b.actualYen, hasBudget ? b.actualYen - (b.budgetYen ?? 0) : null, hasBudget && b.budgetYen === null ? '予算なし' : null] });
    }
    const planned = sum(rows.map((b) => b.budgetYen ?? 0));
    const actual = sum(rows.map((b) => b.actualYen));
    income.push({ cells: [`${name}合計`, hasBudget ? planned : null, actual, hasBudget ? actual - planned : null], look: 'total' }, { cells: [] });
    return { planned, actual };
  };
  const ins = parts('income', '収入');
  const outs = parts('expense', '支出');
  const surplusYen = ins.actual - outs.actual;
  const netYen = general.net.startYen + surplusYen;
  income.push(
    { cells: ['当期収支差額（収入合計−支出合計）', hasBudget ? ins.planned - outs.planned : null, surplusYen], look: 'total' },
    { cells: [NET_START, null, general.net.startYen, null, '前年度末の、資産から負債を引いた額'] },
    { cells: ['次期繰越正味財産', null, netYen, null, '貸借対照表の「正味財産合計」と一致する'], look: 'grand' },
  );
  compare('収支計算書の合計と帳簿の収支差額', surplusYen, surplus(ledger, fiscalYear, { through: asOf }).surplusYen);
  // Σ of the check of the year (検算): 0 unless something is wrong.
  compare('正味財産の増減と当期収支差額', yearCheck(ledger, fiscalYear, asOf).unexplainedYen, 0);

  // ---- 貸借対照表
  const sheet = balanceSheet(ledger, asOf);
  const owed = owedByAccount(ledger, asOf, bridges);
  const assets: [string, number][] = [...sheet.byAccount.filter((r) => r.balanceYen !== 0 || store.account(r.accountId)?.active === 1).map((r): [string, number] => [r.title, r.balanceYen]), ...owed.assets, ...sheet.byAdvance.map((r): [string, number] => [r.title, r.balanceYen])];
  const debts: [string, number][] = [...owed.liabilities, ...sheet.byHeld.map((r): [string, number] => [r.title, r.balanceYen])];
  compare('貸借対照表の資産の行と合計', sum(assets.map((a) => a[1])), sheet.assetsYen);
  compare('貸借対照表の負債の行と合計', sum(debts.map((a) => a[1])), sheet.liabilitiesYen);
  compare('貸借対照表の借方と貸方', sheet.assetsYen, sheet.liabilitiesYen + netYen);
  const right: [string, number][] = [...debts, ['負債合計', sheet.liabilitiesYen], [NET_START, general.net.startYen], ['当期収支差額', surplusYen], ['正味財産合計', netYen]];
  const balance: MasterRow[] = Array.from({ length: Math.max(assets.length, right.length) }, (_, i) => ({ cells: [assets[i]?.[0] ?? null, assets[i]?.[1] ?? null, right[i]?.[0] ?? null, right[i]?.[1] ?? null] }));
  balance.push({ cells: ['資産合計', sheet.assetsYen, '負債・正味財産合計', sheet.liabilitiesYen + netYen], look: 'grand' });

  // ---- 未収・未払帳
  const owedRows = owedBook(ledger, { fiscalYear, from, asOf, numberOf, titleOf: (id) => titleOf(store, id) });
  compare('未収・未払帳の未収と貸借対照表', owedRows.receivableYen, sheet.receivableYen);
  compare('未収・未払帳の未払と貸借対照表', owedRows.payableYen, sheet.payableYen);

  // ---- 仕訳帳
  const journal = entries.filter((e) => from <= e.date && e.date <= asOf);
  const journalYen = sum(journal.map((e) => e.amountYen));

  // ---- 合計残高試算表
  const trial = trialBalance(general);
  compare('合計残高試算表の借方合計と貸方合計', trial.debitYen, trial.creditYen);
  compare('合計残高試算表の借方残高と貸方残高', trial.debitLeftYen, trial.creditLeftYen);

  const cashIds = new Set(new CashStore(store).cashAccountIds());
  const money = general.accounts.filter((a) => a.info.role === 'money');
  const starts = new Map(ledger.openings().map((o) => [o.accountId, o.onDate]));
  const moneyBook = (title: OriginalTitle, accounts: GeneralAccount[], withName: boolean): MasterSheet => ({
    title,
    note,
    filter: withName,
    columns: [...(withName ? [col('口座', 'text', 170)] : []), col('日付', 'day', 100), col('伝票番号', 'text', 130), col('相手科目', 'text', 190), col('摘要', 'text', 300), col('相手先', 'text', 200), col('入金', 'yen', 110), col('出金', 'yen', 110), col('残高', 'yen', 120)],
    rows: accounts.length === 0 ? [NOTHING] : accounts.flatMap((a) => moneyRows(a, withName ? [a.info.title] : [], { from, startOn: starts.get(a.info.key) ?? null, entryNumber })),
  });

  const sheets: Record<Exclude<OriginalTitle, '表紙'>, MasterSheet> = {
    収支計算書: { title: '収支計算書', note, columns: [col('科目', 'text', 260), col('予算額', 'yen', 120), col('決算額', 'yen', 120), col('差異（決算−予算）', 'signed', 140), col('備考', 'text', 300)], rows: income },
    貸借対照表: { title: '貸借対照表', note: `${slash(asOf)} 現在\u3000単位：円`, columns: [col('資産の部', 'text', 260), col('金額', 'yen', 130), col('負債・正味財産の部', 'text', 260), col('金額', 'yen', 130)], rows: balance },
    現金出納帳: moneyBook('現金出納帳', money.filter((a) => cashIds.has(a.info.key)), cashIds.size > 1),
    預金出納帳: moneyBook('預金出納帳', money.filter((a) => !cashIds.has(a.info.key)), true),
    '未収・未払帳': {
      title: '未収・未払帳',
      note,
      filter: true,
      foot: owedRows.foot,
      columns: [col('区分', 'center', 70), col('発生日', 'day', 100), col('番号', 'text', 130), col('相手先', 'text', 180), col('摘要', 'text', 300), col('科目', 'text', 180), col('発生額', 'yen', 110), col('決済額', 'yen', 110), col('残高', 'yen', 110), col('期日', 'day', 100)],
      rows: owedRows.rows,
    },
    仕訳帳: {
      title: '仕訳帳',
      note,
      filter: true,
      foot: 1,
      columns: [col('日付', 'day', 100), col('伝票番号', 'text', 130), col('借方科目', 'text', 190), col('借方金額', 'yen', 110), col('貸方科目', 'text', 190), col('貸方金額', 'yen', 110), col('摘要', 'text', 300), col('相手先', 'text', 200)],
      rows: [
        ...journal.map((e): MasterRow => ({ cells: [e.date, entryNumber(e), sideInfo(e.debit).title, e.amountYen, sideInfo(e.credit).title, e.amountYen, (e.tx ?? e.item!).memo, (e.tx ?? e.item!).counterparty] })),
        { cells: [null, null, '合計', journalYen, '合計', journalYen], look: 'grand' },
      ],
    },
    総勘定元帳: {
      title: '総勘定元帳',
      note,
      filter: true,
      columns: [col('勘定科目', 'text', 190), col('日付', 'day', 100), col('伝票番号', 'text', 130), col('相手科目', 'text', 190), col('摘要', 'text', 300), col('借方', 'yen', 110), col('貸方', 'yen', 110), col('残高', 'yen', 120)],
      rows: general.accounts.length === 0 ? [NOTHING] : general.accounts.flatMap((a) => generalRows(a, from, entryNumber)),
    },
    合計残高試算表: { title: '合計残高試算表', note, columns: [col('借方残高', 'yen', 130), col('借方合計', 'yen', 130), col('勘定科目', 'center', 240), col('貸方合計', 'yen', 130), col('貸方残高', 'yen', 130)], rows: trial.rows },
    '訂正・取消の記録': {
      title: '訂正・取消の記録',
      note: `${fiscalYear}年度の取引`,
      columns: [col('日時', 'text', 130), col('番号', 'text', 130), col('内容', 'text', 110), col('前', 'text', 260), col('後', 'text', 260), col('理由', 'text', 280), col('操作した人', 'text', 120)],
      rows: changeRows(ledger, { fiscalYear, from, to, numberOf, titleOf: (id) => titleOf(store, id), nameOf }),
    },
    勘定科目表: {
      title: '勘定科目表',
      note,
      columns: [col('勘定科目', 'text', 240), col('区分', 'center', 80), col('見出し', 'text', 180), col('期首残高', 'yen', 120), col('予算額', 'yen', 120)],
      rows: accountRows(store, general, fiscalYear),
    },
  };

  const figure = (name: string, yen: number, about = ''): MasterRow => ({ cells: [name, yen, about] });
  const cover: MasterSheet = {
    title: '表紙',
    heading: '医薬祭実行委員会　会計帳簿（原本）',
    note: '',
    heads: false,
    rules: false,
    columns: [col('', 'text', 260), col('', 'open', 150), col('', 'text', 460)],
    rows: [
      { cells: [] },
      { cells: ['年度', `${fiscalYear}年度（${slash(from)}〜${slash(to)}）`] },
      { cells: ['数字の範囲', `${slash(asOf)} までの記帳`] },
      { cells: ['システムが最後に書いた時刻', { written: true }] },
      { cells: ['編集', 'できません。修正は、医薬祭の基盤システムの「会計」で行います'] },
      { cells: [] },
      { cells: [`${slash(asOf)} の数字`, '金額'], look: 'total' },
      figure('現金・預金の残高', sheet.moneyYen),
      figure('収入合計', ins.actual, '未収を含む'),
      figure('支出合計', outs.actual, '未払を含む'),
      figure('当期収支差額', surplusYen),
      figure('まだ受け取っていない額（未収）', sheet.receivableYen),
      figure('まだ払っていない額（未払）', sheet.payableYen),
      { cells: [] },
      { cells: ['帳簿どうしの確かめ', '差額'], look: 'total' },
      ...(wrong.length === 0 ? [{ cells: ['すべて一致しています', 0] } satisfies MasterRow] : wrong.map((w): MasterRow => ({ cells: [w.what, w.yen, '一致していません。会計課とシステム課に連絡してください'] }))),
      { cells: [] },
      { cells: ['帳簿の一覧', null, '内容'], look: 'total' },
      ...(Object.entries(ABOUT) as [string, string][]).map(([name, about]): MasterRow => ({ cells: [{ link: name }, null, about] })),
    ],
  };
  return [cover, ...ORIGINAL_TITLES.filter((t) => t !== '表紙').map((t) => sheets[t as Exclude<OriginalTitle, '表紙'>])];
}

const titleOf = (store: BooksStore, id: string | null): string => {
  const a = id ? store.account(id) : null;
  return a ? accountTitle(a) : '（なし）';
};

/** An item's number as people know it: the claim's (TK-2026-001), the old journal's (J-000123); none otherwise. */
function itemNumbers(store: BooksStore): (item: Pick<Item, 'owner' | 'ownerRef'>) => string {
  const claims = new Map(claimsStore(store).allClaims().map((c) => [c.id, claimNumber(c.fiscal_year, c.seq)]));
  return (item) => {
    if (item.owner === 'claim') return claims.get(item.ownerRef) ?? '';
    return /^J-\d+(?:#\d+)?$/.test(item.ownerRef) ? item.ownerRef : '';
  };
}

/** 未収・前払 and 未払・前受 of a day, each on the account the journals put it on (balanceSheet's sums, by account). */
function owedByAccount(ledger: LedgerStore, asOf: string, bridges: ReturnType<typeof bridgeSource>): { assets: [string, number][]; liabilities: [string, number][] } {
  const sums = { assets: new Map<string, number>(), liabilities: new Map<string, number>() };
  const txs = new Map(ledger.liveTxs().map((t) => [t.id, t]));
  const items = new Map(ledger.items({ includeVoided: true }).map((i) => [i.id, i]));
  const choiceOf = (tx: Tx) => bridges.ofTx(tx, tx.itemId ? (items.get(tx.itemId) ?? null) : null);
  const add = (role: BridgeRole, choice: BridgeChoice, yen: number) => {
    const asset = role === 'receivable' || role === 'prepaid';
    // An account of the other side (an item paid before it arose sits on 未払金): named for what it is on the day.
    const fits = choice.account && (choice.account.kind === 'asset') === asset;
    const name = fits ? accountTitle(choice.account!) : BRIDGE_DEFAULT_NAMES[role];
    const side = asset ? sums.assets : sums.liabilities;
    side.set(name, (side.get(name) ?? 0) + yen);
  };
  for (const r of openAt(ledger, asOf)) add(r.kind === 'receivable' ? 'receivable' : 'payable', r.via === 'item' ? bridges.ofItem(items.get(r.id)!) : choiceOf(txs.get(r.id)!), r.openYen);
  for (const r of prepaidAt(ledger, asOf)) add(r.kind, choiceOf(txs.get(r.txId)!), r.amountYen);
  return { assets: [...sums.assets], liabilities: [...sums.liabilities] };
}

const counterOf = (r: GeneralAccount['rows'][number]) => sideInfo(r.side === 'debit' ? r.entry.credit : r.entry.debit).title;
const wordsOf = (e: DoubleEntry) => (e.tx ?? e.item!) as Pick<Tx, 'memo' | 'counterparty'>;

/** 出納帳 of one money account: what it began with, its rows with the balance, each month's sums and the whole's. */
function moneyRows(a: GeneralAccount, lead: string[], ctx: { from: string; startOn: string | null; entryNumber: (e: DoubleEntry) => string }): MasterRow[] {
  const startsInside = ctx.startOn !== null && ctx.startOn > ctx.from;
  const out: MasterRow[] = [{ cells: [...lead, startsInside ? ctx.startOn! : ctx.from, null, null, startsInside ? '開始残高' : '前期繰越', null, null, null, a.opening] }];
  let month = '';
  let inYen = 0;
  let outYen = 0;
  const close = () => {
    if (month) out.push({ cells: [...lead, null, null, null, `${Number(month.slice(5))}月計`, null, inYen, outYen], look: 'total' });
    inYen = 0;
    outYen = 0;
  };
  for (const r of a.rows) {
    if (r.entry.date.slice(0, 7) !== month) {
      close();
      month = r.entry.date.slice(0, 7);
    }
    const amount = r.entry.amountYen;
    if (r.side === 'debit') inYen += amount;
    else outYen += amount;
    out.push({ cells: [...lead, r.entry.date, ctx.entryNumber(r.entry), counterOf(r), wordsOf(r.entry).memo, wordsOf(r.entry).counterparty, r.side === 'debit' ? amount : null, r.side === 'credit' ? amount : null, r.balance] });
  }
  close();
  out.push({ cells: [...lead, null, null, null, '合計・残高', null, a.debitYen, a.creditYen, a.closing], look: 'grand' });
  return out;
}

/** 総勘定元帳 of one account, its balance on the side it grows on. A 科目 of income or spending begins from 0. */
function generalRows(a: GeneralAccount, from: string, entryNumber: (e: DoubleEntry) => string): MasterRow[] {
  const { title, kind, role } = a.info;
  const out: MasterRow[] = role === 'category' ? [] : [{ cells: [title, from, null, null, '前期繰越', null, null, onOwnSide(kind, a.opening)] }];
  for (const r of a.rows) {
    const amount = r.entry.amountYen;
    out.push({ cells: [title, r.entry.date, entryNumber(r.entry), counterOf(r), wordsOf(r.entry).memo, r.side === 'debit' ? amount : null, r.side === 'credit' ? amount : null, onOwnSide(kind, r.balance)] });
  }
  out.push({ cells: [title, null, null, null, '合計・残高', a.debitYen, a.creditYen, onOwnSide(kind, a.closing)], look: 'grand' });
  return out;
}

/** 合計残高試算表: the sums with what each account began with, and the balance on the side that has it. */
function trialBalance(general: GeneralLedger) {
  const lines = general.accounts.map((a) => ({ kind: a.info.kind, title: a.info.title, debit: a.debitYen + Math.max(a.opening, 0), credit: a.creditYen + Math.max(-a.opening, 0) }));
  const net = { kind: 'equity' as const, title: NET_START, debit: Math.max(-general.net.startYen, 0), credit: Math.max(general.net.startYen, 0) };
  const at = lines.findIndex((l) => l.kind === 'income' || l.kind === 'expense');
  lines.splice(at === -1 ? lines.length : at, 0, net);
  const debitYen = sum(lines.map((l) => l.debit));
  const creditYen = sum(lines.map((l) => l.credit));
  const debitLeftYen = sum(lines.map((l) => Math.max(l.debit - l.credit, 0)));
  const creditLeftYen = sum(lines.map((l) => Math.max(l.credit - l.debit, 0)));
  const rows: MasterRow[] = lines.map((l) => {
    const left = l.debit - l.credit;
    return { cells: [left > 0 ? left : null, l.debit || null, l.title, l.credit || null, left < 0 ? -left : null] };
  });
  rows.push({ cells: [debitLeftYen, debitYen, '合計', creditYen, creditLeftYen], look: 'grand' });
  return { rows, debitYen, creditYen, debitLeftYen, creditLeftYen };
}

interface OwedContext {
  fiscalYear: number;
  from: string;
  asOf: string;
  numberOf: (item: Item) => string;
  titleOf: (id: string | null) => string;
}

/**
 * 未収・未払帳: the items that arose in the year or were still open when it began, with what was paid on them by the day,
 * and the transactions that have arisen and whose money moves after the day (under their own number, while they wait).
 */
function owedBook(ledger: LedgerStore, ctx: OwedContext): { rows: MasterRow[]; foot: number; receivableYen: number; payableYen: number } {
  const paid = new Map<string, { before: number; by: number }>();
  for (const t of ledger.liveTxs()) {
    if (!t.itemId || t.date > ctx.asOf) continue;
    const p = paid.get(t.itemId) ?? { before: 0, by: 0 };
    p.by += t.amountYen;
    if (t.date < ctx.from) p.before += t.amountYen;
    paid.set(t.itemId, p);
  }
  const lines: { kind: 'receivable' | 'payable'; day: string; cells: MasterRow['cells']; leftYen: number }[] = [];
  const line = (kind: 'receivable' | 'payable', day: string, number: string, of: Pick<Tx, 'counterparty' | 'memo' | 'categoryId'>, amountYen: number, paidYen: number, due: string | null) => {
    const leftYen = amountYen - paidYen;
    lines.push({ kind, day, leftYen, cells: [ITEM_KIND_LABELS[kind], day, number, of.counterparty, of.memo, ctx.titleOf(of.categoryId), amountYen, paidYen || null, leftYen, due] });
  };
  for (const i of ledger.items()) {
    if (i.accrualDate > ctx.asOf || (i.kind !== 'receivable' && i.kind !== 'payable')) continue;
    const p = paid.get(i.id) ?? { before: 0, by: 0 };
    if (i.fiscalYear !== ctx.fiscalYear && p.before >= i.amountYen) continue;
    line(i.kind, i.accrualDate, ctx.numberOf(i), i, i.amountYen, p.by, i.dueDate);
  }
  const txs = new Map(ledger.liveTxs().map((t) => [t.id, t]));
  for (const r of openAt(ledger, ctx.asOf)) {
    if (r.via !== 'tx') continue;
    const t = txs.get(r.id)!;
    line(t.kind === 'income' ? 'receivable' : 'payable', t.accrualDate, t.number, t, t.amountYen, 0, t.date);
  }
  const order = (l: (typeof lines)[number]) => (l.kind === 'receivable' ? 0 : 1);
  lines.sort((x, y) => order(x) - order(y) || x.day.localeCompare(y.day));
  const left = (kind: 'receivable' | 'payable') => sum(lines.filter((l) => l.kind === kind).map((l) => l.leftYen));
  const receivableYen = left('receivable');
  const payableYen = left('payable');
  const foot: MasterRow[] = [
    { cells: [null, null, null, null, '未収の残高の合計', null, null, null, receivableYen], look: 'total' },
    { cells: [null, null, null, null, '未払の残高の合計', null, null, null, payableYen], look: 'total' },
  ];
  return { rows: [...lines.map((l) => ({ cells: l.cells })), ...foot], foot: foot.length, receivableYen, payableYen };
}

const ACTIONS: Record<string, string> = { updated: '訂正', recategorized: '科目の訂正', voided: '取り消し', restored: '取り消しの解除', remainder_closed: '残額の打ち切り' };
const MANY = 1_000_000;

interface ChangeContext {
  fiscalYear: number;
  from: string;
  to: string;
  numberOf: (item: Item) => string;
  titleOf: (id: string | null) => string;
  nameOf: (userId: string) => string;
}

/**
 * 訂正・取消の記録, oldest first: every change and withdrawal of a transaction or an item that was the year's before or
 * after it (by its 発生日 or, for a transaction, by the day its money moved), and of an account's 期首残高 in it.
 */
function changeRows(ledger: LedgerStore, ctx: ChangeContext): MasterRow[] {
  const inYear = (x: Record<string, unknown> | null) => x !== null && [x.accrualDate, x.date, x.onDate].some((d) => typeof d === 'string' && ctx.from <= d && d <= ctx.to);
  const title = (id: string) => ctx.titleOf(id);
  const amount = (x: Record<string, unknown> | null) => (typeof x?.amountYen === 'number' ? yen(x.amountYen) : '');
  const summary = (x: Record<string, unknown> | null) => [x?.date ?? x?.accrualDate, x?.categoryId ? title(String(x.categoryId)) : '', amount(x), x?.memo].filter((s) => typeof s === 'string' && s).join('　');
  const row = (r: RevisionRow, number: string): MasterRow => {
    if (r.subject === 'opening') {
      const opening = (x: Record<string, unknown> | null) => `${title(r.subjectId)}\u3000${String(x?.onDate ?? '')}\u3000${amount(x)}`;
      return { cells: [fmtDate(r.at), number, '期首残高の訂正', opening(r.before), opening(r.after), r.reason, ctx.nameOf(r.actorId)] };
    }
    const changes = r.subject === 'tx' ? txChanges(r, title) : itemChanges(r, title);
    const [before, after] =
      r.action === 'voided' ? [summary(r.before), '（取り消し）'] : r.action === 'restored' ? ['（取り消し）', summary(r.after)] : [changes.map((c) => `${c.label}：${c.before}`).join('\n'), changes.map((c) => `${c.label}：${c.after}`).join('\n')];
    return { cells: [fmtDate(r.at), number, ACTIONS[r.action] ?? r.action, before, after, r.reason, ctx.nameOf(r.actorId)] };
  };
  const found = [
    ...ledger.revisionsOfActions('tx', ['updated', 'recategorized', 'voided', 'restored'], MANY).map((r) => ({ r, number: ledger.tx(r.subjectId)?.number ?? '' })),
    ...ledger.revisionsOfActions('item', ['updated', 'remainder_closed', 'voided'], MANY).map((r) => {
      const item = ledger.item(r.subjectId);
      return { r, number: item ? ctx.numberOf(item) : '' };
    }),
    // 期首残高: a row says the account, since it has no number.
    ...ledger.revisionsOfActions('opening', ['updated'], MANY).map((r) => ({ r, number: '' })),
  ].filter(({ r }) => inYear(r.before) || inYear(r.after));
  found.sort((x, y) => x.r.id - y.r.id);
  return found.length === 0 ? [NOTHING] : found.map(({ r, number }) => row(r, number));
}

const ITEM_FIELDS = [
  ['accrualDate', '発生日'],
  ['dueDate', '期日'],
  ['amountYen', '金額'],
  ['categoryId', '科目'],
  ['counterparty', '相手先'],
  ['memo', '摘要'],
  ['department', '部局'],
] as const;

function itemChanges(r: RevisionRow, title: (id: string) => string): { label: string; before: string; after: string }[] {
  const shown = (field: string, v: unknown) => (v === null || v === undefined || v === '' ? '（なし）' : field === 'categoryId' ? title(String(v)) : typeof v === 'number' ? yen(v) : String(v));
  return ITEM_FIELDS.filter(([f]) => (r.before?.[f] ?? null) !== (r.after?.[f] ?? null)).map(([f, label]) => ({ label, before: shown(f, r.before?.[f]), after: shown(f, r.after?.[f]) }));
}

/** 勘定科目表: the accounts in use, and those not in use any more that the year has figures of. */
function accountRows(store: BooksStore, general: GeneralLedger, fiscalYear: number): MasterRow[] {
  const inYear = new Map(general.accounts.map((a) => [a.info.key, a]));
  const budget = new Map(store.budget(fiscalYear).map((b) => [b.account_name, b.amount_yen]));
  const named = new Set<string>();
  return store
    .accounts()
    .filter((a) => a.active === 1 || inYear.has(a.id))
    .map((a) => {
      const g = inYear.get(a.id);
      // The budget is a 科目's, its 補助科目 together: on the first of them.
      const planned = named.has(a.name) ? null : (budget.get(a.name) ?? null);
      named.add(a.name);
      return { cells: [accountTitle(a), ACCOUNT_KIND_LABELS[a.kind], a.grp, g && g.info.role !== 'category' ? onOwnSide(a.kind, g.opening) : null, planned] };
    });
}
